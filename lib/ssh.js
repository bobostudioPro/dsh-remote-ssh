// dsh-remote-ssh — SSH 连接管理（host-core）
//
// 一个 serverId 对应一条持久连接（ssh2 Client）：
//   - 认证：密码 / 私钥文件 + passphrase / 内联私钥文本 / keyboard-interactive 回退
//   - TOFU：首次连接挂起等待用户确认指纹；已保存指纹变化时阻止连接并广播变更事件
//   - 断线自动重连：指数退避 1s→2s→…→30s，最多 6 次；重连成功后按 terminalId 重开终端
//   - withSftp 串行（同一 serverId 避免 ssh2 SFTP 并发问题）；acquireSftp 则绕过串行锁，
//     供上传/下载/媒体三条长时间流式路由独占使用
//
// 连接状态变化一律走 hub.emit({type:'ssh',...})；终端/指纹/认证事件见 docs/CONTRACT.md §4。
import ssh2 from 'ssh2'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { HubError } from './util.js'
import {
  findServerRecord,
  loadServers,
  mustFindServer,
  readServerCredentials,
  setHostFingerprint,
  touchServerConnected
} from './servers.js'

const READY_TIMEOUT = 20000
const KEEPALIVE_INTERVAL = 15000
const KEEPALIVE_COUNT_MAX = 3
const MAX_RETRIES = 6
const RETRY_BASE_MS = 1000
const RETRY_MAX_MS = 30000
const HOSTKEY_TIMEOUT = 120000
const AUTH_TIMEOUT = 180000
const MAX_EXEC_OUTPUT = 4 * 1024 * 1024
const EXEC_TIMEOUT = 120000
const TERM_TYPE = 'xterm-256color'

function clampInt(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.round(number)))
}

function fingerprintOf(rawKey) {
  const digest = createHash('sha256').update(rawKey).digest('base64').replace(/=+$/, '')
  return 'SHA256:' + digest
}

/** 从公钥 blob 头部读出算法名（`<len><type><key…>`）。 */
function keyAlgorithm(rawKey) {
  try {
    if (Buffer.isBuffer(rawKey) && rawKey.length > 4) {
      const length = rawKey.readUInt32BE(0)
      if (length > 0 && length <= rawKey.length - 4) {
        const type = rawKey.subarray(4, 4 + length).toString('ascii')
        if (/^[A-Za-z0-9@._-]+$/.test(type)) return type
      }
    }
  } catch {
    /* 落到 unknown */
  }
  return 'unknown'
}

function readableKeyPath(keyPath) {
  const raw = String(keyPath || '')
  if (!raw) return ''
  if (raw === '~') return homedir()
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return join(homedir(), raw.slice(2))
  return raw
}

function shellQuote(text) {
  return "'" + String(text).replace(/'/g, "'\\''") + "'"
}

function messageOf(error) {
  return String((error && error.message) || error || '未知错误')
}

export function createSshManager(hub, services) {
  const sessions = new Map()
  const terminalIndex = new Map()
  const homeCache = new Map()
  const stateListeners = new Set()

  // ── 基础访问 ───────────────────────────────────────────────────────────────
  function store() {
    const value = hub.services && hub.services.store
    if (!value) throw hub.fail('internal', '存储模块未就绪')
    return value
  }

  function secrets() {
    const value = hub.services && hub.services.secrets
    if (!value) throw hub.fail('internal', '凭据模块未就绪')
    return value
  }

  function serverRecord(serverId) {
    if (!serverId) return null
    try {
      return findServerRecord(store(), serverId)
    } catch {
      return null
    }
  }

  function asHubError(error) {
    if (error instanceof HubError) return error
    return hub.fail('ssh/connect-failed', messageOf(error), {
      native: error && error.code ? String(error.code) : undefined
    })
  }

  // ── 状态 ───────────────────────────────────────────────────────────────────
  function createSession(serverId) {
    return {
      serverId,
      status: 'disconnected',
      since: Date.now(),
      error: null,
      attempt: 0,
      nextRetryAt: 0,
      lastConnectedAt: 0,
      fingerprint: null,
      trustedFingerprint: null,
      client: null,
      connected: false,
      everConnected: false,
      connecting: false,
      manualStop: false,
      generation: 0,
      retryCount: 0,
      retryTimer: null,
      readyPromise: null,
      handshake: null,
      lastError: null,
      hostKeyError: null,
      authAttempts: 0,
      credentials: null,
      home: null,
      sftp: null,
      sftpClient: null,
      sftpPending: null,
      sftpRefs: 0,
      sftpChain: Promise.resolve(),
      terminals: new Map(),
      pendingHostKey: null,
      pendingAuth: null
    }
  }

  function ensureSession(serverId) {
    let session = sessions.get(serverId)
    if (!session) {
      session = createSession(serverId)
      sessions.set(serverId, session)
    }
    return session
  }

  function stateOf(session) {
    const state = { status: session.status, since: session.since }
    if (session.error && session.error.code) {
      state.error = { code: session.error.code, message: session.error.message }
    }
    if (session.status === 'retrying') {
      state.attempt = session.attempt
      state.maxAttempts = MAX_RETRIES
      if (session.nextRetryAt) state.nextRetryAt = session.nextRetryAt
    }
    if (session.lastConnectedAt) state.lastConnectedAt = session.lastConnectedAt
    if (session.fingerprint) {
      state.fingerprint = { algo: session.fingerprint.algo, sha256: session.fingerprint.sha256 }
    }
    if (session.pendingHostKey) state.hostKeyPending = true
    if (session.pendingAuth) state.authPending = true
    return state
  }

  function emitState(session) {
    const state = stateOf(session)
    hub.emit({ type: 'ssh', serverId: session.serverId, state })
    for (const listener of stateListeners) {
      try {
        listener(session.serverId, state)
      } catch (error) {
        hub.log('warn', 'onStateChange 回调抛错：' + messageOf(error))
      }
    }
  }

  function sameError(a, b) {
    if (!a && !b) return true
    if (!a || !b) return false
    return a.code === b.code && a.message === b.message
  }

  function setStatus(session, status, patch) {
    let changed = false
    if (session.status !== status) {
      session.status = status
      session.since = Date.now()
      changed = true
    }
    if (patch) {
      if ('error' in patch && !sameError(session.error, patch.error)) {
        session.error = patch.error
        changed = true
      }
      if ('attempt' in patch && session.attempt !== patch.attempt) {
        session.attempt = patch.attempt
        changed = true
      }
      if ('nextRetryAt' in patch && session.nextRetryAt !== patch.nextRetryAt) {
        session.nextRetryAt = patch.nextRetryAt
        changed = true
      }
    }
    if (changed) emitState(session)
  }

  function getState(serverId) {
    const session = sessions.get(serverId)
    if (session) return stateOf(session)
    const state = { status: 'disconnected', since: Date.now() }
    const record = serverRecord(serverId)
    if (record) {
      if (record.hostFingerprint && record.hostFingerprint.sha256) {
        state.fingerprint = { algo: record.hostFingerprint.algo || 'unknown', sha256: record.hostFingerprint.sha256 }
      }
      if (record.lastConnectedAt) state.lastConnectedAt = record.lastConnectedAt
    }
    return state
  }

  function listStates() {
    const out = {}
    let records = []
    try {
      records = loadServers(store())
    } catch {
      records = []
    }
    for (const record of records) out[record.id] = getState(record.id)
    for (const serverId of sessions.keys()) {
      if (!out[serverId]) out[serverId] = getState(serverId)
    }
    return out
  }

  function listPendingHostkeys() {
    const out = []
    for (const session of sessions.values()) {
      const pending = session.pendingHostKey
      if (!pending) continue
      out.push({
        serverId: session.serverId,
        pending: {
          host: pending.host,
          port: pending.port,
          algo: pending.algo,
          sha256: pending.sha256,
          kind: pending.kind,
          previous: pending.previous
        }
      })
    }
    return out
  }

  function listPendingAuths() {
    const out = []
    for (const session of sessions.values()) {
      const pending = session.pendingAuth
      if (!pending) continue
      out.push({
        serverId: session.serverId,
        requestId: pending.requestId,
        name: pending.name,
        instructions: pending.instructions,
        prompts: pending.prompts.map((item) => ({ prompt: String(item.prompt || ''), echo: !!item.echo }))
      })
    }
    return out
  }

  // ── 主机指纹（TOFU） ───────────────────────────────────────────────────────
  function requestHostKeyDecision(session, info, verify) {
    if (session.pendingHostKey) settlePendingHostKey(session, false)
    const pending = {
      host: info.host,
      port: info.port,
      algo: info.algo,
      sha256: info.sha256,
      kind: info.kind,
      previous: info.previous,
      verify,
      timer: null
    }
    session.pendingHostKey = pending
    emitState(session)
    hub.emit({
      type: 'hostkey',
      serverId: session.serverId,
      pending: {
        host: pending.host,
        port: pending.port,
        algo: pending.algo,
        sha256: pending.sha256,
        kind: pending.kind,
        previous: pending.previous
      }
    })
    hub.emit({
      type: 'toast',
      level: pending.kind === 'changed' ? 'error' : 'warn',
      message:
        pending.kind === 'changed'
          ? '警告：服务器主机指纹发生变化，已暂停连接'
          : '首次连接该服务器，请确认主机指纹'
    })
    pending.timer = setTimeout(() => {
      if (session.pendingHostKey !== pending) return
      session.pendingHostKey = null
      session.hostKeyError = hub.fail('ssh/hostkey-untrusted', '等待主机指纹确认超时，已取消连接', {
        serverId: session.serverId
      })
      try {
        pending.verify(false)
      } catch {
        /* 忽略 */
      }
      emitState(session)
      hub.emit({ type: 'hostkey', serverId: session.serverId, pending: null })
    }, HOSTKEY_TIMEOUT)
    if (pending.timer.unref) pending.timer.unref()
  }

  function settlePendingHostKey(session, accept) {
    const pending = session.pendingHostKey
    if (!pending) return false
    session.pendingHostKey = null
    if (pending.timer) clearTimeout(pending.timer)
    try {
      pending.verify(!!accept)
    } catch (error) {
      hub.log('warn', 'hostVerifier 回调抛错：' + messageOf(error))
    }
    emitState(session)
    hub.emit({ type: 'hostkey', serverId: session.serverId, pending: null })
    return true
  }

  function answerHostKey(serverId, accept, remember) {
    const session = sessions.get(serverId)
    const pending = session && session.pendingHostKey
    if (!session || !pending) {
      throw hub.fail('input/invalid', '当前没有等待确认的主机指纹', { serverId })
    }
    if (accept) {
      const fingerprint = { algo: pending.algo, sha256: pending.sha256, acceptedAt: Date.now() }
      session.trustedFingerprint = fingerprint
      session.fingerprint = { algo: fingerprint.algo, sha256: fingerprint.sha256 }
      if (remember) {
        try {
          setHostFingerprint(store(), serverId, fingerprint)
        } catch (error) {
          hub.log('warn', '保存主机指纹失败：' + messageOf(error))
        }
      }
      session.hostKeyError = null
    } else {
      const changed = pending.kind === 'changed'
      session.hostKeyError = hub.fail(
        changed ? 'ssh/hostkey-mismatch' : 'ssh/hostkey-untrusted',
        changed ? '主机指纹与已保存的不一致，连接已被拒绝' : '未确认主机指纹，连接已取消',
        { host: pending.host, port: pending.port, sha256: pending.sha256, previous: pending.previous }
      )
      session.trustedFingerprint = null
    }
    session.pendingHostKey = null
    if (pending.timer) clearTimeout(pending.timer)
    try {
      pending.verify(!!accept)
    } catch (error) {
      hub.log('warn', 'hostVerifier 回调抛错：' + messageOf(error))
    }
    emitState(session)
    hub.emit({ type: 'hostkey', serverId, pending: null })
    hub.emit({
      type: 'toast',
      level: accept ? 'info' : 'warn',
      message: accept
        ? remember
          ? '已信任并保存主机指纹'
          : '本次会话已信任该主机指纹（未保存）'
        : '已拒绝该主机指纹，连接取消'
    })
    return { state: stateOf(session) }
  }

  function makeHostVerifier(session, record, port) {
    return function hostVerifier(rawKey, verify) {
      if (!Buffer.isBuffer(rawKey) || rawKey.length === 0) {
        try {
          verify(false)
        } catch {
          /* 忽略 */
        }
        return undefined
      }
      let algo = 'unknown'
      let sha256 = ''
      try {
        algo = keyAlgorithm(rawKey)
        sha256 = fingerprintOf(rawKey)
      } catch (error) {
        hub.log('warn', '计算主机指纹失败：' + messageOf(error))
        verify(false)
        return undefined
      }
      session.fingerprint = { algo, sha256 }

      if (session.trustedFingerprint && session.trustedFingerprint.sha256 === sha256) return true

      const fresh = serverRecord(session.serverId)
      const freshFp = fresh && fresh.hostFingerprint && fresh.hostFingerprint.sha256 ? fresh.hostFingerprint : null
      const recordFp = record && record.hostFingerprint && record.hostFingerprint.sha256 ? record.hostFingerprint : null
      const known = freshFp || recordFp
      if (known && known.sha256 === sha256) return true

      const previous = session.trustedFingerprint || known
      requestHostKeyDecision(
        session,
        {
          host: record.host,
          port,
          algo,
          sha256,
          kind: previous ? 'changed' : 'new',
          previous: previous ? previous.sha256 : undefined
        },
        verify
      )
      return undefined
    }
  }

  // ── 键盘交互认证 ───────────────────────────────────────────────────────────
  function handleKeyboardInteractive(session, info) {
    const prompts = Array.isArray(info.prompts) ? info.prompts : []
    const password = session.credentials && session.credentials.password
    const simple = prompts.length === 1 && !prompts[0].echo && password
    if (simple && session.authAttempts === 0) {
      // 服务器用 keyboard-interactive 走密码认证：自动填充一次，避免无意义弹窗。
      session.authAttempts += 1
      try {
        info.finish([password])
      } catch (error) {
        hub.log('warn', 'keyboard-interactive 自动填充失败：' + messageOf(error))
      }
      return
    }
    if (session.pendingAuth) finishPendingAuth(session, false)
    const pending = {
      requestId: hub.newId('auth'),
      name: info.name || 'keyboard-interactive',
      instructions: info.instructions || '',
      prompts,
      finish: info.finish,
      timer: null
    }
    session.pendingAuth = pending
    emitState(session)
    hub.emit({
      type: 'auth',
      serverId: session.serverId,
      requestId: pending.requestId,
      name: pending.name,
      instructions: pending.instructions,
      prompts: prompts.map((item) => ({ prompt: String(item.prompt || ''), echo: !!item.echo }))
    })
    pending.timer = setTimeout(() => {
      if (session.pendingAuth !== pending) return
      finishPendingAuth(session, false)
    }, AUTH_TIMEOUT)
    if (pending.timer.unref) pending.timer.unref()
  }

  function finishPendingAuth(session, responses) {
    const pending = session.pendingAuth
    if (!pending) return false
    session.pendingAuth = null
    if (pending.timer) clearTimeout(pending.timer)
    emitState(session)
    hub.emit({
      type: 'auth-done',
      serverId: session.serverId,
      requestId: pending.requestId,
      ok: !!responses
    })
    try {
      pending.finish(Array.isArray(responses) ? responses : [])
    } catch (error) {
      hub.log('warn', 'keyboard-interactive 回填失败：' + messageOf(error))
    }
    return true
  }

  function answerAuth(serverId, requestId, responses) {
    const session = sessions.get(serverId)
    const pending = session && session.pendingAuth
    if (!pending || pending.requestId !== requestId) {
      throw hub.fail('input/invalid', '没有等待中的认证请求', { serverId, requestId })
    }
    finishPendingAuth(session, Array.isArray(responses) ? responses.map((item) => String(item ?? '')) : [])
    return { ok: true }
  }

  // ── 错误映射 ───────────────────────────────────────────────────────────────
  function mapClientError(session, error) {
    if (session.hostKeyError) return session.hostKeyError
    const level = error && error.level
    const nativeCode = error && error.code ? String(error.code) : ''
    const message = messageOf(error)
    const record = serverRecord(session.serverId)
    const target = record ? record.username + '@' + record.host + ':' + record.port : ''

    if (level === 'client-authentication' || /All configured authentication methods failed/i.test(message)) {
      const creds = session.credentials
      const missingPassword =
        record && record.auth === 'password' && (!creds || (!creds.password && !creds.stored.password))
      if (missingPassword) {
        return hub.fail('ssh/auth-failed', '认证失败：该服务器还没有保存密码，请先在服务器设置里填写密码', {
          reason: message,
          serverId: session.serverId
        })
      }
      return hub.fail('ssh/auth-failed', '认证失败：用户名、密码或私钥不正确' + (target ? '（' + target + '）' : ''), {
        reason: message
      })
    }
    if (level === 'client-timeout' || /timed out|timeout/i.test(message)) {
      return hub.fail('ssh/timeout', '连接超时：服务器无响应或网络不通' + (target ? '（' + target + '）' : ''), {
        reason: message
      })
    }
    if (level === 'client-dns' || nativeCode === 'ENOTFOUND' || nativeCode === 'EAI_AGAIN') {
      return hub.fail('ssh/connect-failed', '无法解析主机名' + (record ? '：' + record.host : ''), {
        reason: message,
        native: nativeCode || undefined
      })
    }
    if (/verification failed/i.test(message)) {
      return hub.fail('ssh/hostkey-untrusted', '主机指纹校验未通过，连接已拒绝', { reason: message })
    }
    if (
      level === 'client-socket' ||
      ['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'EPIPE'].includes(nativeCode)
    ) {
      return hub.fail(
        'ssh/connect-failed',
        '无法连接到服务器' + (target ? '（' + target + '）' : '') + '：' + (message || nativeCode),
        { reason: message, native: nativeCode || undefined }
      )
    }
    return hub.fail(
      'ssh/connect-failed',
      'SSH 连接失败' + (target ? '（' + target + '）' : '') + '：' + (message || '未知错误'),
      { reason: message, native: nativeCode || undefined }
    )
  }

  // ── 连接配置 ───────────────────────────────────────────────────────────────
  function buildClientConfig(session, record, credentials) {
    const port = clampInt(record.port, 1, 65535, 22)
    const config = {
      host: record.host,
      port,
      username: record.username,
      readyTimeout: READY_TIMEOUT,
      keepaliveInterval: KEEPALIVE_INTERVAL,
      keepaliveCountMax: KEEPALIVE_COUNT_MAX,
      tryKeyboard: true,
      hostVerifier: makeHostVerifier(session, record, port)
    }
    if (record.auth === 'key') {
      let privateKey = credentials.privateKeyText
      if (!privateKey && credentials.keyPath) {
        const target = readableKeyPath(credentials.keyPath)
        try {
          privateKey = readFileSync(target)
        } catch (error) {
          throw hub.fail('input/invalid', '无法读取私钥文件：' + target, {
            path: target,
            reason: String((error && error.code) || messageOf(error))
          })
        }
      }
      if (!privateKey) {
        if (credentials.stored.privateKey) {
          throw hub.fail('ssh/auth-failed', '已保存的私钥无法解密（可能更换了机器或用户），请重新选择私钥或粘贴私钥内容', {
            serverId: record.id
          })
        }
        throw hub.fail('input/invalid', '密钥登录缺少私钥：请在服务器设置里选择私钥文件或粘贴私钥内容', {
          serverId: record.id
        })
      }
      config.privateKey = privateKey
      if (credentials.passphrase) config.passphrase = credentials.passphrase
      // 私钥 + 密码双保险：服务器只允许密码、或私钥 passphrase 就是登录密码时都能过
      if (credentials.password) config.password = credentials.password
    } else {
      if (!credentials.password && credentials.stored.password) {
        throw hub.fail('ssh/auth-failed', '已保存的密码无法解密（可能更换了机器或用户），请重新填写密码', {
          serverId: record.id
        })
      }
      // 没有保存密码时仍然允许连接：部分服务器只用 keyboard-interactive（OTP/二次验证），
      // 由 on('keyboard-interactive') 弹 auth 询问再回填；密码型服务器会在认证阶段报
      // ssh/auth-failed，此时 mapClientError 会提示"请先填写密码"。
      if (credentials.password) config.password = credentials.password
    }
    return config
  }

  // ── 连接建立 / 断线重连 ────────────────────────────────────────────────────
  function clearRetry(session) {
    if (session.retryTimer) {
      clearTimeout(session.retryTimer)
      session.retryTimer = null
    }
  }

  function closeSftp(session) {
    const sftp = session.sftp
    session.sftp = null
    session.sftpClient = null
    session.sftpPending = null
    session.sftpRefs = 0
    if (sftp) {
      try {
        sftp.end()
      } catch {
        /* 忽略 */
      }
    }
  }

  function scheduleRetry(session) {
    if (session.manualStop) return
    if (session.retryTimer) return
    session.retryCount += 1
    if (session.retryCount > MAX_RETRIES) {
      session.attempt = MAX_RETRIES
      const failure = session.lastError || hub.fail('ssh/connect-failed', '连接已断开，重连失败')
      setStatus(session, 'error', { error: { code: failure.code, message: failure.message }, attempt: MAX_RETRIES, nextRetryAt: 0 })
      closeAllTerminals(session, -1)
      hub.emit({ type: 'toast', level: 'error', message: '连接已断开，自动重连 ' + MAX_RETRIES + ' 次均失败' })
      return
    }
    const delay = Math.min(RETRY_BASE_MS * Math.pow(2, session.retryCount - 1), RETRY_MAX_MS)
    session.attempt = session.retryCount
    session.nextRetryAt = Date.now() + delay
    setStatus(session, 'retrying', { nextRetryAt: session.nextRetryAt })
    session.retryTimer = setTimeout(() => {
      session.retryTimer = null
      void runRetry(session)
    }, delay)
    if (session.retryTimer.unref) session.retryTimer.unref()
  }

  async function runRetry(session) {
    if (session.manualStop || session.connected) return
    const record = serverRecord(session.serverId)
    if (!record) {
      setStatus(session, 'error', {
        error: { code: 'input/invalid', message: '服务器已被删除' },
        attempt: 0,
        nextRetryAt: 0
      })
      closeAllTerminals(session, -1)
      return
    }
    session.nextRetryAt = 0
    try {
      await establish(session, record, true)
    } catch (error) {
      session.lastError = asHubError(error)
      if (!session.manualStop && !session.connected) scheduleRetry(session)
    }
  }

  function establish(session, record, isRetry) {
    return new Promise((resolve, reject) => {
      const generation = ++session.generation
      const current = () => session.generation === generation
      let settled = false
      const settle = (error) => {
        if (settled) return
        settled = true
        session.handshake = null
        session.connecting = false
        if (error) reject(error)
        else resolve()
      }
      session.handshake = { settle }
      session.connecting = true
      session.hostKeyError = null
      session.authAttempts = 0
      session.credentials = null

      if (!isRetry) setStatus(session, 'connecting', { error: null, attempt: 0, nextRetryAt: 0 })
      else {
        session.attempt = session.retryCount
        setStatus(session, 'retrying', { nextRetryAt: 0 })
      }

      let config
      try {
        const credentials = readServerCredentials(secrets(), record)
        session.credentials = credentials
        config = buildClientConfig(session, record, credentials)
      } catch (error) {
        const failure = asHubError(error)
        if (!isRetry) setStatus(session, 'error', { error: { code: failure.code, message: failure.message }, attempt: 0, nextRetryAt: 0 })
        settle(failure)
        return
      }

      let client
      try {
        client = new ssh2.Client()
      } catch (error) {
        settle(asHubError(error))
        return
      }
      session.client = client
      session.connected = false

      client.on('keyboard-interactive', (name, instructions, _lang, prompts, finish) => {
        if (!current()) return
        handleKeyboardInteractive(session, { name, instructions, prompts, finish })
      })

      // 握手（含主机密钥校验）完成后进入认证阶段：把状态从 connecting 推进到 authenticating。
      client.on('handshake', () => {
        if (!current()) return
        if (session.status === 'connecting') setStatus(session, 'authenticating', { error: null })
      })

      client.on('ready', () => {
        if (!current()) return
        // 双保险：连接建立后再确保一次（覆盖 setNoDelay 在 connect 早期被 _sock 尚未就绪而忽略的情况）。
        try {
          if (typeof client.setNoDelay === 'function') client.setNoDelay(true)
        } catch (error) {
          hub.log('warn', 'setNoDelay 失败：' + messageOf(error))
        }
        session.connected = true
        session.everConnected = true
        session.retryCount = 0
        session.attempt = 0
        session.nextRetryAt = 0
        session.error = null
        session.lastError = null
        session.hostKeyError = null
        session.lastConnectedAt = Date.now()
        const known = session.fingerprint || record.hostFingerprint || null
        if (known) session.fingerprint = { algo: known.algo || 'unknown', sha256: known.sha256 }
        setStatus(session, 'connected')
        hub.log(
          'info',
          'SSH 已连接：' +
            (record.name || record.id) +
            '（' +
            record.username +
            '@' +
            record.host +
            ':' +
            record.port +
            '）'
        )
        try {
          touchServerConnected(store(), session.serverId, session.lastConnectedAt)
        } catch (error) {
          hub.log('warn', '更新 lastConnectedAt 失败：' + messageOf(error))
        }
        void deriveHome(session)
        settle(null)
        if (session.terminals.size > 0) void reopenTerminals(session)
      })

      client.on('error', (error) => {
        if (!current()) return
        const failure = mapClientError(session, error)
        session.lastError = failure
        hub.log(
          'warn',
          'SSH 错误[' +
            session.serverId +
            '] level=' +
            String((error && error.level) || '-') +
            ' code=' +
            String((error && error.code) || '-') +
            '：' +
            messageOf(error)
        )
        if (!isRetry && !session.connected) {
          setStatus(session, 'error', {
            error: { code: failure.code, message: failure.message },
            attempt: 0,
            nextRetryAt: 0
          })
        }
        settle(failure)
      })

      client.on('close', () => {
        if (!current()) return
        const wasConnected = session.everConnected
        session.connected = false
        session.client = null
        closeSftp(session)
        const failure = session.lastError || mapClientError(session, new Error('连接已关闭'))
        if (session.handshake) {
          // 握手阶段断开：以错误结束本次连接尝试
          if (!isRetry) {
            setStatus(session, 'error', {
              error: { code: failure.code, message: failure.message },
              attempt: 0,
              nextRetryAt: 0
            })
          }
          settle(failure)
          return
        }
        if (!wasConnected) {
          if (!isRetry && !session.manualStop) {
            setStatus(session, 'error', { error: { code: failure.code, message: failure.message } })
          }
          return
        }
        if (session.manualStop) {
          setStatus(session, 'disconnected', { error: null, attempt: 0, nextRetryAt: 0 })
          closeAllTerminals(session, 0)
          return
        }
        scheduleRetry(session)
      })

      try {
        client.connect(config)
        // 关闭 Nagle（ssh2 从不主动 setNoDelay）：否则小包会被攒到 ~40ms 才发，
        // 终端按键/回显会出现 40~50ms 的固定地板延迟。
        if (typeof client.setNoDelay === 'function') client.setNoDelay(true)
      } catch (error) {
        session.client = null
        const failure = mapClientError(session, error)
        session.lastError = failure
        if (!isRetry) {
          setStatus(session, 'error', { error: { code: failure.code, message: failure.message } })
        }
        settle(failure)
      }
    })
  }

  function startConnect(session, record, isRetry) {
    let resolveReady = null
    let rejectReady = null
    const readyPromise = new Promise((resolve, reject) => {
      resolveReady = resolve
      rejectReady = reject
    })
    readyPromise.catch(() => {
      /* 由 establish 的调用方/状态事件处理，避免 unhandled rejection */
    })
    session.readyPromise = readyPromise
    establish(session, record, isRetry).then(
      () => {
        if (session.readyPromise === readyPromise) session.readyPromise = null
        session.connecting = false
        resolveReady()
      },
      (error) => {
        if (session.readyPromise === readyPromise) session.readyPromise = null
        session.connecting = false
        rejectReady(error)
      }
    )
  }

  function connect(serverId) {
    const record = mustFindServer(hub, store(), serverId)
    const session = ensureSession(serverId)
    if (session.connected || session.connecting) return getState(serverId)
    clearRetry(session)
    // 丢弃可能残留的旧客户端（推进 generation，让旧回调全部失效）
    session.generation += 1
    const stale = session.client
    session.client = null
    session.connected = false
    closeSftp(session)
    if (stale) {
      try {
        stale.end()
      } catch {
        /* 忽略 */
      }
      const timer = setTimeout(() => {
        try {
          stale.destroy()
        } catch {
          /* 忽略 */
        }
      }, 800)
      if (timer.unref) timer.unref()
    }
    session.manualStop = false
    session.everConnected = false
    session.retryCount = 0
    session.attempt = 0
    session.nextRetryAt = 0
    session.lastError = null
    session.hostKeyError = null
    startConnect(session, record, false)
    return getState(serverId)
  }

  function disconnect(serverId) {
    const session = sessions.get(serverId)
    if (!session) return getState(serverId)
    session.manualStop = true
    session.generation += 1
    clearRetry(session)
    settlePendingHostKey(session, false)
    finishPendingAuth(session, false)
    session.connected = false
    const client = session.client
    session.client = null
    closeSftp(session)
    closeAllTerminals(session, 0)
    if (client) {
      try {
        client.end()
      } catch {
        /* 忽略 */
      }
      const timer = setTimeout(() => {
        try {
          client.destroy()
        } catch {
          /* 忽略 */
        }
      }, 800)
      if (timer.unref) timer.unref()
    }
    setStatus(session, 'disconnected', { error: null, attempt: 0, nextRetryAt: 0 })
    return stateOf(session)
  }

  function reconnect(serverId) {
    const record = mustFindServer(hub, store(), serverId)
    disconnect(serverId)
    const session = ensureSession(serverId)
    session.manualStop = false
    session.everConnected = false
    session.retryCount = 0
    session.attempt = 0
    session.nextRetryAt = 0
    session.lastError = null
    session.hostKeyError = null
    startConnect(session, record, false)
    return getState(serverId)
  }

  function stopRetry(serverId) {
    const session = sessions.get(serverId)
    if (!session) return getState(serverId)
    session.manualStop = true
    session.generation += 1
    clearRetry(session)
    session.attempt = 0
    session.nextRetryAt = 0
    session.retryCount = 0
    closeAllTerminals(session, -1)
    setStatus(session, 'disconnected', { error: null, attempt: 0, nextRetryAt: 0 })
    hub.emit({ type: 'toast', level: 'info', message: '已停止自动重连' })
    return stateOf(session)
  }

  // ── 就绪 / 主目录 ──────────────────────────────────────────────────────────
  async function requireReady(serverId) {
    const session = sessions.get(serverId)
    if (!session) {
      throw hub.fail('ssh/not-connected', '服务器未连接，请先连接', { serverId })
    }
    if (session.connected && session.client) {
      return { client: session.client, home: homeCache.get(serverId) || session.home || null }
    }
    if (session.readyPromise && (session.status === 'connecting' || session.status === 'authenticating')) {
      await session.readyPromise
      if (session.connected && session.client) {
        return { client: session.client, home: homeCache.get(serverId) || session.home || null }
      }
    }
    throw hub.fail(
      'ssh/not-connected',
      session.status === 'retrying' ? '连接已断开，正在自动重连' : '服务器未连接，请先连接',
      { serverId, status: session.status }
    )
  }

  async function deriveHome(session) {
    const cached = homeCache.get(session.serverId)
    if (cached) return cached
    if (!session.connected || !session.client) return null
    let home = null
    try {
      const result = await execRaw(session, 'pwd', 5000)
      const text = String(result.stdout || '')
        .trim()
        .split(/\r?\n/)
        .pop()
      if (text && text.startsWith('/')) home = text
    } catch {
      /* pwd 失败 → 走 sftp realpath */
    }
    if (!home) {
      try {
        const raw = await ensureSftp(session)
        home = await new Promise((resolve, reject) => {
          raw.realpath('.', (error, path) => (error ? reject(error) : resolve(path)))
        })
      } catch {
        /* 推导失败就返回 null，调用方用 / 兜底 */
      }
    }
    if (typeof home === 'string' && home.startsWith('/')) {
      homeCache.set(session.serverId, home)
      session.home = home
      return home
    }
    return null
  }

  async function getHome(serverId) {
    const cached = homeCache.get(serverId)
    if (cached) return cached
    const ready = await requireReady(serverId)
    const session = sessions.get(serverId)
    if (ready.home) return ready.home
    if (!session) return null
    return deriveHome(session)
  }

  // ── SFTP ───────────────────────────────────────────────────────────────────
  function attachSftpClose(session, raw) {
    const invalidate = () => {
      if (session.sftp === raw) {
        session.sftp = null
        session.sftpClient = null
        session.sftpRefs = 0
      }
    }
    try {
      raw.on('close', invalidate)
      raw.on('end', invalidate)
      raw.on('error', (error) => {
        invalidate()
        hub.log('warn', 'SFTP 通道错误（' + session.serverId + '）：' + messageOf(error))
      })
    } catch {
      /* 某些 ssh2 版本 SFTP 对象不可监听，忽略 */
    }
  }

  function ensureSftp(session) {
    const client = session.client
    if (!client || !session.connected) {
      return Promise.reject(hub.fail('ssh/not-connected', '服务器未连接，请先连接', { serverId: session.serverId }))
    }
    if (session.sftp && session.sftpClient === client) return Promise.resolve(session.sftp)
    if (session.sftpPending) return session.sftpPending
    const pending = new Promise((resolve, reject) => {
      try {
        client.sftp((error, raw) => {
          if (session.sftpPending === pending) session.sftpPending = null
          if (error) {
            reject(hub.fail('ssh/not-connected', '打开 SFTP 通道失败：' + messageOf(error), { serverId: session.serverId }))
            return
          }
          if (session.client !== client || !session.connected) {
            try {
              raw.end()
            } catch {
              /* 忽略 */
            }
            reject(hub.fail('ssh/not-connected', '连接已断开', { serverId: session.serverId }))
            return
          }
          session.sftp = raw
          session.sftpClient = client
          session.sftpRefs = 0
          attachSftpClose(session, raw)
          resolve(raw)
        })
      } catch (error) {
        if (session.sftpPending === pending) session.sftpPending = null
        reject(asHubError(error))
      }
    })
    session.sftpPending = pending
    return pending
  }

  /** 串行执行；fn 返回的 Promise 会被完整等待后才释放串行锁。 */
  function withSftp(serverId, fn) {
    if (typeof fn !== 'function') return Promise.reject(hub.fail('input/invalid', 'withSftp 需要一个回调函数'))
    const session = sessions.get(serverId)
    if (!session) {
      return Promise.reject(hub.fail('ssh/not-connected', '服务器未连接，请先连接', { serverId }))
    }
    const run = async () => {
      await requireReady(serverId)
      const raw = await ensureSftp(session)
      return fn(raw, session)
    }
    const chained = session.sftpChain.then(run, run)
    session.sftpChain = chained.then(
      () => undefined,
      () => undefined
    )
    return chained
  }

  /** 绕过串行锁借用 SFTP（上传/下载/媒体流用）；release 幂等，不关闭通道。 */
  async function acquireSftp(serverId) {
    const session = sessions.get(serverId)
    if (!session) throw hub.fail('ssh/not-connected', '服务器未连接，请先连接', { serverId })
    await requireReady(serverId)
    const raw = await ensureSftp(session)
    session.sftpRefs += 1
    let released = false
    return {
      sftp: raw,
      release() {
        if (released) return
        released = true
        session.sftpRefs = Math.max(0, session.sftpRefs - 1)
      }
    }
  }

  // ── exec ───────────────────────────────────────────────────────────────────
  function execRaw(session, command, timeoutMs) {
    return new Promise((resolve, reject) => {
      const client = session.client
      if (!client || !session.connected) {
        reject(hub.fail('ssh/not-connected', '服务器未连接，请先连接', { serverId: session.serverId }))
        return
      }
      let settled = false
      let stream = null
      const out = []
      const err = []
      let outLength = 0
      let errLength = 0
      let truncated = false

      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              if (settled) return
              settled = true
              try {
                if (stream) stream.close()
              } catch {
                /* 忽略 */
              }
              reject(hub.fail('ssh/timeout', '命令执行超时：' + String(command).slice(0, 80), { serverId: session.serverId }))
            }, timeoutMs)
          : null
      if (timer && timer.unref) timer.unref()

      const finish = (error, value) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        if (error) reject(error)
        else resolve(value)
      }

      const collect = (list, chunk, room) => {
        if (!Buffer.isBuffer(chunk)) chunk = Buffer.from(String(chunk))
        if (room.used >= MAX_EXEC_OUTPUT) {
          truncated = true
          return
        }
        const take = Math.min(chunk.length, MAX_EXEC_OUTPUT - room.used)
        list.push(chunk.subarray(0, take))
        room.used += take
        if (take < chunk.length) truncated = true
      }
      const outRoom = {
        get used() {
          return outLength
        },
        set used(value) {
          outLength = value
        }
      }
      const errRoom = {
        get used() {
          return errLength
        },
        set used(value) {
          errLength = value
        }
      }

      try {
        client.exec(command, (error, channel) => {
          if (error) {
            finish(mapClientError(session, error))
            return
          }
          stream = channel
          channel.on('data', (chunk) => collect(out, chunk, outRoom))
          if (channel.stderr) channel.stderr.on('data', (chunk) => collect(err, chunk, errRoom))
          channel.on('close', (code, signal) => {
            finish(null, {
              code: typeof code === 'number' ? code : signal ? -1 : 0,
              stdout: Buffer.concat(out).toString('utf8'),
              stderr: Buffer.concat(err).toString('utf8'),
              truncated
            })
          })
          channel.on('error', (error2) => finish(mapClientError(session, error2)))
        })
      } catch (error) {
        finish(asHubError(error))
      }
    })
  }

  async function exec(serverId, command) {
    await requireReady(serverId)
    const session = sessions.get(serverId)
    if (!session) throw hub.fail('ssh/not-connected', '服务器未连接，请先连接', { serverId })
    return execRaw(session, command, EXEC_TIMEOUT)
  }

  // ── 终端 ───────────────────────────────────────────────────────────────────
  function finishTerminal(session, term, code) {
    if (term.closed) return
    term.closed = true
    term.detached = false
    if (session.terminals.get(term.id) === term) session.terminals.delete(term.id)
    terminalIndex.delete(term.id)
    const stream = term.stream
    term.stream = null
    if (stream) {
      try {
        stream.end()
      } catch {
        /* 忽略 */
      }
      try {
        stream.destroy()
      } catch {
        /* 忽略 */
      }
    }
    hub.emit({
      type: 'term-exit',
      terminalId: term.id,
      serverId: session.serverId,
      code: typeof code === 'number' ? code : 0
    })
  }

  function closeAllTerminals(session, code) {
    for (const term of [...session.terminals.values()]) finishTerminal(session, term, code)
  }

  function attachTerminalStream(session, term, stream) {
    term.stream = stream
    term.detached = false
    stream.on('data', (chunk) => {
      if (term.closed || term.stream !== stream) return
      hub.emit({
        type: 'term',
        terminalId: term.id,
        serverId: session.serverId,
        data: Buffer.from(chunk).toString('base64')
      })
    })
    stream.on('exit', (code) => {
      if (typeof code === 'number') term.exitCode = code
    })
    stream.on('error', (error) => {
      hub.log('warn', '终端流错误（' + term.id + '）：' + messageOf(error))
    })
    stream.on('close', () => {
      if (term.closed || term.stream !== stream) return
      const code = typeof term.exitCode === 'number' ? term.exitCode : 0
      // 等一拍：连接断开时 channel close 可能先于 client close，避免误判为"用户关闭终端"。
      const timer = setTimeout(() => {
        if (term.closed || term.stream !== stream) return
        if (term.closing) {
          finishTerminal(session, term, code)
          return
        }
        const reconnecting = !!session.retryTimer || session.status === 'retrying'
        if (session.connected && !reconnecting) {
          finishTerminal(session, term, code)
          return
        }
        if (session.manualStop || session.status === 'error' || !session.everConnected) {
          finishTerminal(session, term, code)
          return
        }
        // 等自动重连成功后按原 terminalId 重开
        term.detached = true
      }, 150)
      if (timer.unref) timer.unref()
    })
  }

  function openShellStream(session, options) {
    return new Promise((resolve, reject) => {
      const client = session.client
      if (!client || !session.connected) {
        reject(hub.fail('ssh/not-connected', '服务器未连接，请先连接', { serverId: session.serverId }))
        return
      }
      try {
        client.shell({ term: TERM_TYPE, cols: options.cols, rows: options.rows }, (error, stream) => {
          if (error) {
            reject(asHubError(error))
            return
          }
          try {
            stream.setWindow(options.rows, options.cols, 0, 0)
          } catch {
            /* 忽略 */
          }
          resolve(stream)
        })
      } catch (error) {
        reject(asHubError(error))
      }
    })
  }

  async function reopenTerminals(session) {
    const targets = [...session.terminals.values()].filter((term) => !term.closed && (term.detached || !term.stream))
    if (targets.length === 0) return
    let opened = 0
    for (const term of targets) {
      if (!session.connected) break
      try {
        const stream = await openShellStream(session, { cols: term.cols, rows: term.rows })
        term.closing = false
        term.exitCode = null
        attachTerminalStream(session, term, stream)
        if (term.cwd) {
          try {
            stream.write('cd ' + shellQuote(term.cwd) + '\r')
          } catch {
            /* 忽略 */
          }
        }
        hub.emit({
          type: 'term',
          terminalId: term.id,
          serverId: session.serverId,
          data: Buffer.from('\r\n[连接已恢复]\r\n').toString('base64')
        })
        opened += 1
      } catch (error) {
        hub.log('warn', '终端重开失败（' + term.id + '）：' + messageOf(error))
        finishTerminal(session, term, -1)
      }
    }
    hub.emit({
      type: 'toast',
      level: opened > 0 ? 'info' : 'error',
      message: opened > 0 ? '连接已恢复（' + opened + ' 个终端已重开）' : '连接已恢复，但终端重开失败'
    })
  }

  async function openShell(serverId, options) {
    const opts = options && typeof options === 'object' ? options : {}
    const ready = await requireReady(serverId)
    const session = sessions.get(serverId)
    if (!session) throw hub.fail('ssh/not-connected', '服务器未连接，请先连接', { serverId })
    const cols = clampInt(opts.cols, 20, 400, 100)
    const rows = clampInt(opts.rows, 5, 200, 28)
    const home = ready.home || session.home || null
    let cwd = typeof opts.cwd === 'string' && opts.cwd.trim() ? opts.cwd.trim() : null
    if (cwd && !cwd.startsWith('/')) cwd = home || '/'
    if (!cwd) cwd = home
    const stream = await openShellStream(session, { cols, rows })
    const id = hub.newId('term')
    const term = {
      id,
      serverId,
      stream: null,
      cols,
      rows,
      cwd: cwd || null,
      closed: false,
      closing: false,
      detached: false,
      exitCode: null
    }
    session.terminals.set(id, term)
    terminalIndex.set(id, { serverId, term })
    attachTerminalStream(session, term, stream)
    if (cwd) {
      try {
        stream.write('cd ' + shellQuote(cwd) + '\r')
      } catch {
        /* 忽略 */
      }
    }
    return {
      id,
      cwd: term.cwd,
      home,
      write(data) {
        writeTerminal(id, data)
      },
      resize(nextCols, nextRows) {
        resizeTerminal(id, nextCols, nextRows)
      },
      close() {
        closeTerminal(id)
      }
    }
  }

  function lookupTerminal(terminalId) {
    const entry = terminalIndex.get(terminalId)
    if (!entry) throw hub.fail('input/invalid', '终端不存在或已关闭', { terminalId })
    return entry
  }

  function writeTerminal(terminalId, data) {
    const { term } = lookupTerminal(terminalId)
    if (term.closed || !term.stream) throw hub.fail('input/invalid', '终端已关闭', { terminalId })
    try {
      term.stream.write(data)
    } catch (error) {
      throw hub.fail('ssh/not-connected', '终端写入失败：' + messageOf(error), { terminalId })
    }
    return { ok: true }
  }

  function resizeTerminal(terminalId, cols, rows) {
    const { term } = lookupTerminal(terminalId)
    if (term.closed || !term.stream) throw hub.fail('input/invalid', '终端已关闭', { terminalId })
    const width = clampInt(cols, 20, 400, term.cols || 100)
    const height = clampInt(rows, 5, 200, term.rows || 28)
    term.cols = width
    term.rows = height
    try {
      term.stream.setWindow(height, width, 0, 0)
    } catch (error) {
      throw hub.fail('ssh/not-connected', '调整终端窗口失败：' + messageOf(error), { terminalId })
    }
    return { ok: true }
  }

  function closeTerminal(terminalId) {
    const { term } = lookupTerminal(terminalId)
    if (term.closed) return { ok: true }
    term.closing = true
    try {
      term.stream.end()
    } catch {
      /* 忽略 */
    }
    const timer = setTimeout(() => {
      const session = sessions.get(term.serverId)
      if (session) finishTerminal(session, term, 0)
    }, 800)
    if (timer.unref) timer.unref()
    return { ok: true }
  }

  // ── 生命周期 ───────────────────────────────────────────────────────────────
  function onStateChange(callback) {
    if (typeof callback !== 'function') return () => {}
    stateListeners.add(callback)
    return () => stateListeners.delete(callback)
  }

  function dispose() {
    for (const session of sessions.values()) {
      session.manualStop = true
      session.generation += 1
      clearRetry(session)
      if (session.pendingHostKey && session.pendingHostKey.timer) clearTimeout(session.pendingHostKey.timer)
      if (session.pendingAuth && session.pendingAuth.timer) clearTimeout(session.pendingAuth.timer)
      session.pendingHostKey = null
      session.pendingAuth = null
      closeSftp(session)
      closeAllTerminals(session, 0)
      const client = session.client
      session.client = null
      if (client) {
        try {
          client.end()
        } catch {
          /* 忽略 */
        }
      }
    }
    sessions.clear()
    terminalIndex.clear()
    stateListeners.clear()
  }

  hub.onDispose(dispose)

  const manager = {
    getState,
    listStates,
    listPendingHostkeys,
    listPendingAuths,
    connect,
    disconnect,
    reconnect,
    stopRetry,
    requireReady,
    withSftp,
    acquireSftp,
    exec,
    getHome,
    openShell,
    writeTerminal,
    resizeTerminal,
    closeTerminal,
    answerHostKey,
    answerAuth,
    onStateChange
  }
  return manager
}

export function install(hub, services) {
  // services.ssh 必须尽早可用：files/transfers/media 在后续模块里会直接取用。
  services.ssh = createSshManager(hub, services)
  hub.log('info', 'ssh 模块就绪（readyTimeout=' + READY_TIMEOUT + 'ms, keepalive=' + KEEPALIVE_INTERVAL + 'ms）')
}
