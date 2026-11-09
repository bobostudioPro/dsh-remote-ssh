// dsh-remote-ssh — 服务器记录与连接类 RPC（host-core）
//
// 存储：<dataDir>/ssh-servers.json = { servers: [ServerRecord] }（见 docs/CONTRACT.md §5）
// 凭据只以密文形式落在 record.secret，ServerView 永不携带密码/私钥。
//
// 本文件同时导出供 ssh.js 复用的纯 helper（依赖方向 ssh -> servers，无循环）。
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import ssh2 from 'ssh2'

const DOC = 'servers'
const MAX_NAME = 64
const MAX_PATH = 4096
// 「测试连接」的握手 + 认证总超时（契约：默认 15s）。
const PROBE_TIMEOUT_MS = 15000

export function requireStore(hub) {
  const store = hub.services && hub.services.store
  if (!store) throw hub.fail('internal', '存储模块未就绪')
  return store
}

export function requireSecrets(hub) {
  const secrets = hub.services && hub.services.secrets
  if (!secrets) throw hub.fail('internal', '凭据模块未就绪')
  return secrets
}

export function loadServers(store) {
  const doc = store.read(DOC, { servers: [] })
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.servers)) return []
  return doc.servers.filter((item) => item && typeof item === 'object' && typeof item.id === 'string')
}

export function writeServers(store, servers) {
  store.write(DOC, { servers })
}

export function findServerRecord(store, id) {
  if (!id) return null
  return loadServers(store).find((item) => item.id === id) || null
}

export function mustFindServer(hub, store, id) {
  const serverId = typeof id === 'string' ? id.trim() : ''
  if (!serverId) throw hub.fail('input/invalid', '缺少服务器 id')
  const record = findServerRecord(store, serverId)
  if (!record) throw hub.fail('input/invalid', '服务器不存在：' + serverId, { id: serverId })
  return record
}

export function updateServerRecord(hub, store, id, patchFn) {
  const servers = loadServers(store)
  const index = servers.findIndex((item) => item.id === id)
  if (index < 0) throw hub.fail('input/invalid', '服务器不存在：' + id, { id })
  const current = servers[index]
  const next = patchFn({ ...current }) || current
  next.id = current.id
  next.createdAt = current.createdAt
  next.updatedAt = Date.now()
  servers[index] = next
  writeServers(store, servers)
  return next
}

export function setHostFingerprint(store, id, fingerprint) {
  if (!fingerprint || !fingerprint.sha256) return null
  const servers = loadServers(store)
  const index = servers.findIndex((item) => item.id === id)
  if (index < 0) return null
  const next = {
    ...servers[index],
    hostFingerprint: {
      algo: fingerprint.algo || 'unknown',
      sha256: fingerprint.sha256,
      acceptedAt: fingerprint.acceptedAt || Date.now()
    },
    updatedAt: Date.now()
  }
  servers[index] = next
  writeServers(store, servers)
  return next.hostFingerprint
}

export function touchServerConnected(store, id, at) {
  const servers = loadServers(store)
  const index = servers.findIndex((item) => item.id === id)
  if (index < 0) return null
  const next = { ...servers[index], lastConnectedAt: at || Date.now(), updatedAt: Date.now() }
  servers[index] = next
  writeServers(store, servers)
  return next.lastConnectedAt
}

/** 记录 → 渲染层视图（永不含 secret）。 */
export function buildServerView(record) {
  const secret = record && record.secret && typeof record.secret === 'object' ? record.secret : {}
  const passwordSet = !!secret.password
  const passphraseSet = !!secret.passphrase
  return {
    id: record.id,
    name: record.name || record.host || record.id,
    host: record.host || '',
    port: Number(record.port) || 22,
    username: record.username || '',
    auth: record.auth === 'key' ? 'key' : 'password',
    keyPath: record.keyPath || null,
    passwordSet,
    passphraseSet,
    hasStoredKey: !!secret.privateKey,
    // 兼容早期 prompt 里的命名（CONTRACT §5 的正式字段是 passwordSet/passphraseSet）
    hasPassword: passwordSet,
    hasPassphrase: passphraseSet,
    hostFingerprint: record.hostFingerprint
      ? {
          algo: record.hostFingerprint.algo || 'unknown',
          sha256: record.hostFingerprint.sha256 || '',
          acceptedAt: record.hostFingerprint.acceptedAt || 0
        }
      : null,
    lastConnectedAt: record.lastConnectedAt || 0,
    createdAt: record.createdAt || 0,
    updatedAt: record.updatedAt || 0
  }
}

/** 解密出本次连接要用的凭据。解密失败不抛，用 broken 标记让上层给出可读提示。 */
export function readServerCredentials(secrets, record) {
  const secret = record && record.secret && typeof record.secret === 'object' ? record.secret : {}
  const decrypt = (blob) => {
    if (!blob) return null
    try {
      const text = secrets.decrypt(blob)
      return typeof text === 'string' && text ? text : null
    } catch {
      return null
    }
  }
  const password = decrypt(secret.password)
  const passphrase = decrypt(secret.passphrase)
  const privateKeyText = decrypt(secret.privateKey)
  return {
    password,
    passphrase,
    privateKeyText,
    keyPath: record.keyPath || null,
    stored: {
      password: !!secret.password,
      passphrase: !!secret.passphrase,
      privateKey: !!secret.privateKey
    },
    broken: (!!secret.password && !password) || (!!secret.passphrase && !passphrase) || (!!secret.privateKey && !privateKeyText)
  }
}

function expandKeyPath(keyPath) {
  const raw = String(keyPath || '').trim()
  if (!raw) return ''
  if (raw === '~') return homedir()
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return join(homedir(), raw.slice(2))
  return isAbsolute(raw) ? raw : raw
}

function normalizePort(value, hub) {
  if (value === undefined || value === null || value === '') return 22
  const port = Number(value)
  if (!Number.isFinite(port) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw hub.fail('input/invalid', '端口必须是 1-65535 之间的整数', { port: value })
  }
  return port
}

function normalizeHost(value, hub) {
  const host = typeof value === 'string' ? value.trim() : ''
  if (!host) throw hub.fail('input/invalid', '主机地址不能为空')
  if (host.length > 255) throw hub.fail('input/invalid', '主机地址过长')
  if (/[\s/\\]/.test(host)) throw hub.fail('input/invalid', '主机地址不能包含空格或路径分隔符', { host })
  if (host.includes('://')) throw hub.fail('input/invalid', '主机地址不要带协议前缀（如 ssh://）', { host })
  return host
}

function normalizeUsername(value, hub) {
  const username = typeof value === 'string' ? value.trim() : ''
  if (!username) throw hub.fail('input/invalid', '用户名不能为空')
  if (username.length > 128 || /[\s\r\n]/.test(username)) {
    throw hub.fail('input/invalid', '用户名不合法', { username })
  }
  return username
}

function normalizeKeyPath(value, hub) {
  if (value === undefined || value === null || value === '') return null
  const keyPath = String(value).trim()
  if (!keyPath) return null
  if (keyPath.length > MAX_PATH) throw hub.fail('input/invalid', '私钥路径过长')
  return expandKeyPath(keyPath)
}

// ── 「测试连接」探测辅助（与 ssh.js 的 TOFU 指纹算法保持一致） ──────────────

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

function readKeyFile(hub, keyPath) {
  try {
    return readFileSync(keyPath, 'utf8')
  } catch (error) {
    throw hub.fail('input/invalid', '读取私钥文件失败：' + keyPath, {
      keyPath,
      raw: String((error && error.message) || error)
    })
  }
}

/**
 * 探测连接的错误映射（契约见 docs/CONTRACT.md §6.1 servers.test）：
 * 只区分 connect-failed / auth-failed / timeout / hostkey-mismatch / input-invalid。
 */
function mapProbeError(hub, error, context) {
  const { host, port, username, auth, missingCredential, mismatch } = context
  const raw = String((error && error.message) || error || '未知错误')
  const code = error && error.code
  const level = error && error.level
  const details = { host, port, username, auth, raw }

  if (mismatch) {
    return hub.fail('ssh/hostkey-mismatch', '主机指纹与已保存的不一致，已在认证前中止连接（可能是中间人攻击，或服务器重装/更换了主机密钥）', {
      host,
      port,
      saved: mismatch.saved,
      actual: mismatch.actual
    })
  }
  if (level === 'client-authentication') {
    const message = missingCredential
      ? '认证失败：该服务器需要交互式认证（OTP/2FA），或还没有保存密码/私钥，请先在服务器设置里补齐凭据'
      : '认证失败：用户名、密码或私钥不正确'
    return hub.fail('ssh/auth-failed', message, details)
  }
  if (level === 'client-timeout' || /timed out/i.test(raw)) {
    return hub.fail('ssh/timeout', '测试连接超时（' + Math.round(PROBE_TIMEOUT_MS / 1000) + ' 秒内没有完成握手与认证）', {
      ...details,
      timeoutMs: PROBE_TIMEOUT_MS
    })
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || level === 'client-dns') {
    return hub.fail('ssh/connect-failed', '无法解析主机地址：' + host, details)
  }
  if (code === 'ECONNREFUSED') {
    return hub.fail('ssh/connect-failed', '连接被拒绝：' + host + ':' + port + ' 端口未开放或被防火墙拦截', details)
  }
  if (/Cannot parse|Unsupported key format|no passphrase|bad passphrase|Encrypted private key/i.test(raw)) {
    return hub.fail('input/invalid', '私钥无法解析（格式不支持，或缺少/错误的 passphrase）：' + raw, details)
  }
  if (/verification failed|Host denied|handshake failed/i.test(raw)) {
    return hub.fail('ssh/connect-failed', '主机公钥校验失败，已中止连接', details)
  }
  return hub.fail('ssh/connect-failed', '连接失败：' + raw, details)
}

function applySecret(payload, secret, secrets, hub) {
  const next = { ...secret }
  const setBlob = (field, value) => {
    const encrypted = secrets.encrypt(value)
    if (!encrypted) {
      hub.log('warn', '凭据加密失败，已跳过保存：' + field)
      return
    }
    next[field] = encrypted
  }
  if (payload.clearPassword) delete next.password
  if (typeof payload.password === 'string' && payload.password) setBlob('password', payload.password)
  if (payload.clearPassphrase) delete next.passphrase
  if (typeof payload.passphrase === 'string' && payload.passphrase) setBlob('passphrase', payload.passphrase)
  if (payload.clearPrivateKey) delete next.privateKey
  if (typeof payload.privateKeyText === 'string' && payload.privateKeyText.trim()) {
    setBlob('privateKey', payload.privateKeyText)
  }
  return next
}

export function createServers(hub, services) {
  const store = () => requireStore(hub)
  const secrets = () => requireSecrets(hub)
  const ssh = () => {
    const manager = hub.services && hub.services.ssh
    if (!manager) throw hub.fail('internal', 'SSH 模块未就绪')
    return manager
  }

  const list = () => {
    const servers = loadServers(store()).map(buildServerView)
    return { servers, now: Date.now() }
  }

  const save = (payload) => {
    const input = payload && payload.server
    if (!input || typeof input !== 'object') throw hub.fail('input/invalid', '缺少 server 参数')
    const storeRef = store()
    const secretsRef = secrets()
    const servers = loadServers(storeRef)
    const wantedId = typeof input.id === 'string' && input.id.trim() ? input.id.trim() : null
    const existing = wantedId ? servers.find((item) => item.id === wantedId) || null : null
    if (wantedId && !existing) throw hub.fail('input/invalid', '要更新的服务器不存在：' + wantedId, { id: wantedId })

    const host = normalizeHost(input.host !== undefined ? input.host : existing && existing.host, hub)
    const port = normalizePort(input.port !== undefined ? input.port : existing && existing.port, hub)
    const username = normalizeUsername(input.username !== undefined ? input.username : existing && existing.username, hub)
    const keyPath = normalizeKeyPath(input.keyPath !== undefined ? input.keyPath : existing && existing.keyPath, hub)

    let auth = input.auth
    if (auth !== 'password' && auth !== 'key') {
      if (auth !== undefined && auth !== null) {
        throw hub.fail('input/invalid', 'auth 必须是 password 或 key', { auth })
      }
      auth = existing ? existing.auth : keyPath ? 'key' : 'password'
    }
    if (auth !== 'key' && auth !== 'password') auth = 'password'

    let name = typeof input.name === 'string' ? input.name.trim().slice(0, MAX_NAME) : ''
    if (!name) name = (existing && existing.name) || host

    const now = Date.now()
    const record = existing
      ? { ...existing }
      : { id: hub.newId('srv'), createdAt: now, hostFingerprint: null, lastConnectedAt: 0 }

    record.name = name
    record.host = host
    record.port = port
    record.username = username
    record.auth = auth
    record.keyPath = keyPath
    record.secret = applySecret(payload, existing && existing.secret ? existing.secret : {}, secretsRef, hub)
    record.updatedAt = now
    if (!record.createdAt) record.createdAt = now

    if (auth === 'key' && !record.keyPath && !record.secret.privateKey) {
      throw hub.fail('input/invalid', '密钥登录需要选择私钥文件，或粘贴私钥内容', { id: record.id })
    }

    const index = servers.findIndex((item) => item.id === record.id)
    if (index >= 0) servers[index] = record
    else servers.push(record)
    writeServers(storeRef, servers)
    return { server: buildServerView(record) }
  }

  const remove = (payload) => {
    const id = payload && typeof payload.id === 'string' ? payload.id.trim() : ''
    if (!id) throw hub.fail('input/invalid', '缺少服务器 id')
    const storeRef = store()
    const servers = loadServers(storeRef)
    const target = servers.find((item) => item.id === id)
    if (!target) return { ok: true }

    // 先断开连接（清理终端、重连定时器），再删记录与凭据。
    try {
      const manager = hub.services && hub.services.ssh
      if (manager) manager.disconnect(id)
    } catch (error) {
      hub.log('warn', '删除服务器前断开失败（继续删除）：' + String((error && error.message) || error))
    }

    writeServers(
      storeRef,
      servers.filter((item) => item.id !== id)
    )
    try {
      const quick = hub.services && hub.services.quick
      if (quick && typeof quick.removeScope === 'function') quick.removeScope(id)
    } catch (error) {
      hub.log('warn', '清理该服务器的快捷命令失败：' + String((error && error.message) || error))
    }
    hub.log('info', '已删除服务器：' + (target.name || id))
    return { ok: true }
  }

  const connect = (payload) => {
    const id = requireServerId(payload, hub, store())
    const manager = ssh()
    void Promise.resolve(manager.connect(id)).catch((error) => {
      hub.log('warn', '连接失败（' + id + '）：' + String((error && error.message) || error))
      hub.emit({ type: 'toast', level: 'error', message: '连接失败：' + String((error && error.message) || error) })
    })
    return { state: manager.getState(id) }
  }

  const disconnect = async (payload) => {
    const id = requireServerId(payload, hub, store())
    const manager = ssh()
    await manager.disconnect(id)
    return { state: manager.getState(id) }
  }

  const reconnect = (payload) => {
    const id = requireServerId(payload, hub, store())
    const manager = ssh()
    void Promise.resolve(manager.reconnect(id)).catch((error) => {
      hub.log('warn', '重连失败（' + id + '）：' + String((error && error.message) || error))
      hub.emit({ type: 'toast', level: 'error', message: '重连失败：' + String((error && error.message) || error) })
    })
    return { state: manager.getState(id) }
  }

  const stopRetry = async (payload) => {
    const id = requireServerId(payload, hub, store())
    const manager = ssh()
    manager.stopRetry(id)
    return { state: manager.getState(id) }
  }

  const states = () => {
    const manager = ssh()
    const statesMap = typeof manager.listStates === 'function' ? manager.listStates() : {}
    return {
      states: statesMap,
      pendings: {
        hostkeys: typeof manager.listPendingHostkeys === 'function' ? manager.listPendingHostkeys() : [],
        auths: typeof manager.listPendingAuths === 'function' ? manager.listPendingAuths() : []
      }
    }
  }

  const answerHostKey = (payload) => {
    const manager = ssh()
    const serverId = payload && typeof payload.serverId === 'string' ? payload.serverId.trim() : ''
    if (!serverId) throw hub.fail('input/invalid', '缺少 serverId')
    const result = manager.answerHostKey(serverId, !!payload.accept, !!payload.remember)
    return { state: result && result.state ? result.state : manager.getState(serverId) }
  }

  const answerAuth = (payload) => {
    const manager = ssh()
    const serverId = payload && typeof payload.serverId === 'string' ? payload.serverId.trim() : ''
    const requestId = payload && typeof payload.requestId === 'string' ? payload.requestId.trim() : ''
    if (!serverId) throw hub.fail('input/invalid', '缺少 serverId')
    if (!requestId) throw hub.fail('input/invalid', '缺少 requestId')
    const responses = Array.isArray(payload.responses) ? payload.responses.map((item) => String(item ?? '')) : []
    manager.answerAuth(serverId, requestId, responses)
    return { ok: true }
  }

  const openTerminal = async (payload) => {
    const manager = ssh()
    const serverId = payload && typeof payload.serverId === 'string' ? payload.serverId.trim() : ''
    if (!serverId) throw hub.fail('input/invalid', '缺少 serverId')
    if (!findServerRecord(store(), serverId)) {
      throw hub.fail('input/invalid', '服务器不存在：' + serverId, { id: serverId })
    }
    const handle = await manager.openShell(serverId, {
      cols: payload.cols,
      rows: payload.rows,
      cwd: payload.cwd
    })
    return {
      terminalId: handle.id,
      cwd: handle.cwd || null,
      home: handle.home || null
    }
  }

  const inputTerminal = (payload) => {
    const manager = ssh()
    const terminalId = payload && typeof payload.terminalId === 'string' ? payload.terminalId.trim() : ''
    if (!terminalId) throw hub.fail('input/invalid', '缺少 terminalId')
    const data = payload && payload.data !== undefined && payload.data !== null ? payload.data : ''
    manager.writeTerminal(terminalId, Buffer.from(String(data), 'base64'))
    return { ok: true }
  }

  const resizeTerminal = (payload) => {
    const manager = ssh()
    const terminalId = payload && typeof payload.terminalId === 'string' ? payload.terminalId.trim() : ''
    if (!terminalId) throw hub.fail('input/invalid', '缺少 terminalId')
    const cols = Number(payload && payload.cols)
    const rows = Number(payload && payload.rows)
    if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols <= 0 || rows <= 0) {
      throw hub.fail('input/invalid', 'cols/rows 必须是正整数')
    }
    manager.resizeTerminal(terminalId, cols, rows)
    return { ok: true }
  }

  const closeTerminal = (payload) => {
    const manager = ssh()
    const terminalId = payload && typeof payload.terminalId === 'string' ? payload.terminalId.trim() : ''
    if (!terminalId) throw hub.fail('input/invalid', '缺少 terminalId')
    manager.closeTerminal(terminalId)
    return { ok: true }
  }

  const exec = async (payload) => {
    const manager = ssh()
    const serverId = payload && typeof payload.serverId === 'string' ? payload.serverId.trim() : ''
    if (!serverId) throw hub.fail('input/invalid', '缺少 serverId')
    const command = payload && typeof payload.command === 'string' ? payload.command : ''
    if (!command.trim()) throw hub.fail('input/invalid', '命令不能为空')
    return manager.exec(serverId, command)
  }

  const home = async (payload) => {
    const manager = ssh()
    const serverId = payload && typeof payload.serverId === 'string' ? payload.serverId.trim() : ''
    if (!serverId) throw hub.fail('input/invalid', '缺少 serverId')
    const value = typeof manager.getHome === 'function' ? await manager.getHome(serverId) : null
    return { home: value || null }
  }

  /**
   * 「测试连接」：开一个独立的临时 ssh2 连接做握手 + 认证探测。
   * - 不复用 createSshManager：不发 ssh 事件、不污染会话状态、不落 ssh-servers.json、不 touch lastConnectedAt；
   * - 探测连接在 ready / 失败时立即 end()（try/finally 语义由 finish 保证）；
   * - hostVerifier 做只读的 TOFU 校验：已保存指纹不一致 → 在认证前直接中止并抛 ssh/hostkey-mismatch。
   */
  const test = (payload) => {
    const input = payload && payload.server
    if (!input || typeof input !== 'object') throw hub.fail('input/invalid', '缺少 server 参数')
    const storeRef = store()
    const secretsRef = secrets()
    const wantedId = typeof input.id === 'string' && input.id.trim() ? input.id.trim() : null
    const existing = wantedId ? findServerRecord(storeRef, wantedId) : null
    if (wantedId && !existing) throw hub.fail('input/invalid', '服务器不存在：' + wantedId, { id: wantedId })

    const host = normalizeHost(input.host !== undefined ? input.host : existing && existing.host, hub)
    const port = normalizePort(input.port !== undefined ? input.port : existing && existing.port, hub)
    const username = normalizeUsername(input.username !== undefined ? input.username : existing && existing.username, hub)
    const typedKeyPath = input.keyPath !== undefined ? normalizeKeyPath(input.keyPath, hub) : null
    const storedKeyPath = existing ? normalizeKeyPath(existing.keyPath, hub) : null

    let auth = input.auth
    if (auth !== 'password' && auth !== 'key') {
      if (auth !== undefined && auth !== null) throw hub.fail('input/invalid', 'auth 必须是 password 或 key', { auth })
      auth = existing ? existing.auth : typedKeyPath || storedKeyPath ? 'key' : 'password'
    }
    if (auth !== 'key') auth = 'password'

    // 凭据优先级：本次输入 → 已存记录（解密）→ auth 对应的 keyPath。
    const stored = existing ? readServerCredentials(secretsRef, existing) : null
    const typedPassword = typeof payload.password === 'string' && payload.password ? payload.password : null
    const typedPassphrase = typeof payload.passphrase === 'string' && payload.passphrase ? payload.passphrase : null
    const typedKeyText = typeof payload.privateKeyText === 'string' && payload.privateKeyText.trim() ? payload.privateKeyText : null

    const config = {
      host,
      port,
      username,
      readyTimeout: PROBE_TIMEOUT_MS,
      tryKeyboard: false,
      keepaliveInterval: 0
    }
    let missingCredential = false
    const passphrase = typedPassphrase || (stored && stored.passphrase) || null

    if (auth === 'password') {
      const password = typedPassword || (stored && stored.password) || null
      if (stored && stored.stored.password && !stored.password) {
        throw hub.fail('input/invalid', '已保存的凭据无法解密，请重新填写密码', { id: existing.id })
      }
      if (password) config.password = password
      else missingCredential = true
    } else {
      let privateKeyText = typedKeyText || null
      if (!privateKeyText) {
        if (typedKeyPath) {
          privateKeyText = readKeyFile(hub, typedKeyPath)
        } else if (stored && stored.privateKeyText) {
          privateKeyText = stored.privateKeyText
        } else if (stored && stored.stored.privateKey && !stored.privateKeyText) {
          throw hub.fail('input/invalid', '已保存的私钥无法解密，请重新选择私钥文件或粘贴私钥内容', { id: existing.id })
        } else if (storedKeyPath) {
          privateKeyText = readKeyFile(hub, storedKeyPath)
        } else {
          throw hub.fail('input/invalid', '密钥登录需要选择私钥文件，或粘贴私钥内容')
        }
      }
      config.privateKey = Buffer.from(privateKeyText)
      if (passphrase) config.passphrase = passphrase
    }

    const savedFp =
      existing && existing.hostFingerprint && existing.hostFingerprint.sha256
        ? {
            algo: existing.hostFingerprint.algo || 'unknown',
            sha256: existing.hostFingerprint.sha256,
            acceptedAt: existing.hostFingerprint.acceptedAt || 0
          }
        : null
    const probe = { algo: 'unknown', sha256: '', mismatch: null }

    config.hostVerifier = (rawKey, verify) => {
      // 必须显式返回 undefined，否则 ssh2 会把返回值当作同步结果。
      try {
        if (!Buffer.isBuffer(rawKey) || rawKey.length === 0) {
          try {
            verify(false)
          } catch {
            /* 忽略 */
          }
          return undefined
        }
        const algo = keyAlgorithm(rawKey)
        const sha256 = fingerprintOf(rawKey)
        probe.algo = algo
        probe.sha256 = sha256
        if (savedFp && savedFp.sha256 !== sha256) {
          probe.mismatch = { saved: savedFp, actual: { algo, sha256 } }
          try {
            verify(false)
          } catch {
            /* 忽略 */
          }
          return undefined
        }
        verify(true)
        return undefined
      } catch (error) {
        hub.log('warn', '测试连接 hostVerifier 异常：' + String((error && error.message) || error))
        try {
          verify(false)
        } catch {
          /* 忽略 */
        }
        return undefined
      }
    }

    const authMethod = auth === 'key' ? 'publickey' : 'password'
    const ClientCtor = ssh2 && ssh2.Client ? ssh2.Client : null
    if (!ClientCtor) throw hub.fail('internal', 'ssh2 模块不可用')

    return new Promise((resolve, reject) => {
      const client = new ClientCtor()
      const startedAt = Date.now()
      let settled = false
      let timer = null

      const failNow = (error) => {
        finish(mapProbeError(hub, error, { host, port, username, auth, missingCredential, mismatch: probe.mismatch }))
      }
      const finish = (error, value) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        try {
          client.end()
        } catch {
          /* 忽略 */
        }
        if (error) reject(error)
        else resolve(value)
      }

      // 兜底超时（readyTimeout 覆盖握手与认证；这里再留 2s 余量防止事件丢失）。
      timer = setTimeout(() => {
        const timeoutError = new Error('测试连接超时（' + Math.round(PROBE_TIMEOUT_MS / 1000) + ' 秒）')
        timeoutError.level = 'client-timeout'
        failNow(timeoutError)
      }, PROBE_TIMEOUT_MS + 2000)
      if (typeof timer.unref === 'function') timer.unref()

      client.on('ready', () => {
        finish(null, {
          ok: true,
          host,
          port,
          username,
          authMethod,
          hostKeyAlgo: probe.algo,
          sha256: probe.sha256,
          ms: Date.now() - startedAt,
          trusted: !!(savedFp && savedFp.sha256 === probe.sha256)
        })
      })
      client.on('error', (error) => failNow(error))
      client.on('close', () => {
        if (settled) return
        failNow(new Error('连接已关闭（服务器提前结束了会话）'))
      })

      try {
        client.connect(config)
        // 与主连接一致：关闭 Nagle（探测只是一问一答，Nagle 会让 RTT 多出 ~40ms 假象）。
        if (typeof client.setNoDelay === 'function') client.setNoDelay(true)
      } catch (error) {
        failNow(error)
      }
    })
  }

  return {
    list,
    save,
    remove,
    test,
    connect,
    disconnect,
    reconnect,
    stopRetry,
    states,
    answerHostKey,
    answerAuth,
    openTerminal,
    inputTerminal,
    resizeTerminal,
    closeTerminal,
    exec,
    home
  }
}

function requireServerId(payload, hub, store) {
  const id = payload && typeof payload.id === 'string' ? payload.id.trim() : ''
  if (!id) throw hub.fail('input/invalid', '缺少服务器 id')
  if (!findServerRecord(store, id)) throw hub.fail('input/invalid', '服务器不存在：' + id, { id })
  return id
}

export function install(hub, services) {
  const servers = createServers(hub, services)
  services.servers = servers

  hub.rpc('servers.list', () => servers.list())
  hub.rpc('servers.save', (payload) => servers.save(payload || {}))
  hub.rpc('servers.delete', (payload) => servers.remove(payload || {}))
  hub.rpc('servers.connect', (payload) => servers.connect(payload || {}))
  hub.rpc('servers.test', (payload) => servers.test(payload || {}))
  hub.rpc('servers.disconnect', (payload) => servers.disconnect(payload || {}))
  hub.rpc('servers.reconnect', (payload) => servers.reconnect(payload || {}))
  hub.rpc('servers.stopRetry', (payload) => servers.stopRetry(payload || {}))

  hub.rpc('ssh.states', () => servers.states())
  hub.rpc('hostkey.answer', (payload) => servers.answerHostKey(payload || {}))
  hub.rpc('auth.answer', (payload) => servers.answerAuth(payload || {}))

  hub.rpc('ssh.openTerminal', (payload) => servers.openTerminal(payload || {}))
  hub.rpc('ssh.input', (payload) => servers.inputTerminal(payload || {}))
  hub.rpc('ssh.resize', (payload) => servers.resizeTerminal(payload || {}))
  hub.rpc('ssh.closeTerminal', (payload) => servers.closeTerminal(payload || {}))
  hub.rpc('ssh.exec', (payload) => servers.exec(payload || {}))
  hub.rpc('ssh.home', (payload) => servers.home(payload || {}))
}
