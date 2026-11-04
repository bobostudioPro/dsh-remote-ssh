// dsh-remote-ssh — SFTP Promise 封装 + 远程 POSIX 路径工具（归属：host-files）
//
// ssh2 的 SFTP 是回调式 API，宿主侧其余模块（files / transfers / media）统一通过
// wrapSftp() 拿到的 Promise 版本工作。
//
// 关键约定：远程路径一律是 POSIX 字符串（'/' 分隔），**不要**用 node:path，
// 那会把分隔符变成 '\\'。本文件里的 joinRemote / parentRemote / baseNameRemote /
// normalizeRemote 与客户端 src/client/api.js 的同名函数保持完全一致的行为。
import { HubError, fail } from './util.js'

/** ssh2 SFTP 状态码（SFTP.js 里 STATUS_CODE 的子集）。 */
export const SFTP_STATUS = {
  OK: 0,
  EOF: 1,
  NO_SUCH_FILE: 2,
  PERMISSION_DENIED: 3,
  FAILURE: 4,
  BAD_MESSAGE: 5,
  NO_CONNECTION: 6,
  CONNECTION_LOST: 7,
  OP_UNSUPPORTED: 8
}

// ── 远程 POSIX 路径工具 ────────────────────────────────────────────────────

/** 规范化远程路径：折叠 '.' / '..' 与重复 '/'，保留是否绝对路径。 */
export function normalizeRemote(path) {
  const value = String(path === undefined || path === null ? '' : path).trim()
  if (!value) return '/'
  const absolute = value.startsWith('/')
  const out = []
  for (const segment of value.split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') {
      if (out.length) out.pop()
      continue
    }
    out.push(segment)
  }
  const joined = out.join('/')
  if (absolute) return '/' + joined
  return joined || '.'
}

/** 拼接远程路径（与客户端 api.js 完全一致的朴素拼接，不折叠 '..'）。 */
export function joinRemote(dir, name) {
  const base = dir || '/'
  const clean = String(name === undefined || name === null ? '' : name).replace(/^\/+/, '')
  if (!clean) return base
  return base.endsWith('/') ? base + clean : base + '/' + clean
}

/** 远程父目录；根目录的父目录仍是根目录。 */
export function parentRemote(path) {
  const value = String(path || '/')
  if (value === '/' || value === '') return '/'
  const trimmed = value.replace(/\/+$/, '')
  const index = trimmed.lastIndexOf('/')
  if (index <= 0) return '/'
  return trimmed.slice(0, index)
}

/** 远程路径最后一段；根目录返回 '/'。 */
export function baseNameRemote(path) {
  const value = String(path || '').replace(/\/+$/, '')
  const index = value.lastIndexOf('/')
  const name = index < 0 ? value : value.slice(index + 1)
  return name || '/'
}

/**
 * 把「相对路径」（上传时的 relPath，可含子目录）清洗成安全的 POSIX 相对路径：
 * 去掉前导 '/'、NUL 与控制字符、'..' 段；空结果抛 input/invalid。
 */
export function sanitizeRelativePath(relPath) {
  const raw = String(relPath === undefined || relPath === null ? '' : relPath)
    .replace(/\u0000/g, '')
    .replace(/\\/g, '/')
  const segments = []
  for (const segment of raw.split('/')) {
    if (!segment || segment === '.') continue
    if (segment === '..') continue
    segments.push(segment.replace(/[\u0000-\u001f]/g, ''))
  }
  const cleaned = segments.filter(Boolean).join('/')
  if (!cleaned) throw fail('input/invalid', '文件相对路径为空', { relPath: raw })
  return cleaned
}

/**
 * 媒体/下载路由用：校验远程绝对路径，拒绝路径穿越。
 * 「规范化后仍必须是绝对路径」——非绝对路径直接 failed。
 */
export function requireAbsoluteRemotePath(path) {
  const raw = String(path === undefined || path === null ? '' : path)
  if (!raw || raw.includes('\u0000')) {
    throw fail('fs/forbidden', '远程路径非法', { path: raw })
  }
  const normalized = normalizeRemote(raw)
  if (!normalized.startsWith('/')) {
    throw fail('fs/forbidden', '远程路径必须是绝对路径', { path: raw })
  }
  return normalized
}

// ── 错误映射 ───────────────────────────────────────────────────────────────

/** 把 ssh2 / SFTP 的原始异常收敛成契约错误码（已处理异常安全）。 */
export function mapFsError(error, pathLike) {
  if (error instanceof HubError) return error
  const message = String((error && error.message) || error || '未知错误')
  const code = error && error.code
  const path = pathLike === undefined ? undefined : String(pathLike)
  const details = path === undefined ? {} : { path }
  if (code === SFTP_STATUS.NO_SUCH_FILE || /no such file/i.test(message)) {
    return fail('fs/not-found', '路径不存在' + (path ? '：' + path : ''), details)
  }
  if (code === SFTP_STATUS.PERMISSION_DENIED || /permission denied|access denied/i.test(message)) {
    return fail('fs/forbidden', '权限不足' + (path ? '：' + path : ''), details)
  }
  if (/already exists/i.test(message) || /file exists/i.test(message)) {
    return fail('fs/exists', '目标已存在' + (path ? '：' + path : ''), details)
  }
  if (/is a directory/i.test(message)) {
    return fail('fs/forbidden', '目标是目录，不能作为文件操作' + (path ? '：' + path : ''), details)
  }
  if (/not a directory/i.test(message)) {
    return fail('fs/not-found', '父路径不是目录' + (path ? '：' + path : ''), details)
  }
  if (/no space|quota/i.test(message)) {
    return fail('internal', '远端磁盘空间不足：' + message, { ...details, native: message })
  }
  if (code === SFTP_STATUS.CONNECTION_LOST || code === SFTP_STATUS.NO_CONNECTION) {
    return fail('ssh/not-connected', 'SFTP 连接已断开：' + message, { ...details, native: message })
  }
  return fail('internal', 'SFTP 操作失败：' + message, { ...details, native: message })
}

// ── Promise 化 ─────────────────────────────────────────────────────────────

function normalizeMode(mode) {
  const n = Number(mode)
  if (!Number.isFinite(n)) return undefined
  return n & 0o7777
}

function toBuffer(data, encoding) {
  if (Buffer.isBuffer(data)) return data
  if (data instanceof Uint8Array) return Buffer.from(data)
  return Buffer.from(String(data === undefined || data === null ? '' : data), encoding || 'utf8')
}

/**
 * 把 ssh2 原生 SFTP 对象包成 Promise 版本。
 * 返回的每个方法失败时一律抛 HubError（见 mapFsError），调用方不用再判断原生 code。
 *
 * @param {object} raw ssh2 的 SFTP 对象（services.ssh.withSftp 回调参数）
 */
export function wrapSftp(raw) {
  if (!raw || typeof raw.readdir !== 'function') {
    throw fail('ssh/not-connected', 'SFTP 会话不可用')
  }

  const call = (method, ...args) =>
    new Promise((resolve, reject) => {
      let settled = false
      const cb = (error, value) => {
        if (settled) return
        settled = true
        if (error) reject(error)
        else resolve(value)
      }
      try {
        raw[method](...args, cb)
      } catch (error) {
        cb(error)
      }
    })

  const withMode = (method, path, mode) => {
    const normalized = normalizeMode(mode)
    if (normalized === undefined) return call(method, path)
    return call(method, path, { mode: normalized })
  }

  const api = {
    raw,

    /** readdir → 原始条目数组（含 filename / longname / attrs）。 */
    list: (path) => call('readdir', path),
    stat: (path) => call('stat', path),
    lstat: (path) => call('lstat', path),
    readlink: (path) => call('readlink', path),
    mkdir: (path, mode) => withMode('mkdir', path, mode),
    rename: (from, to) => call('rename', from, to),
    unlink: (path) => call('unlink', path),
    rmdir: (path) => call('rmdir', path),
    chmod: (path, mode) => call('chmod', path, normalizeMode(mode) ?? 0o644),
    realpath: (path) => call('realpath', path),

    /**
     * 读取整个文件。超过 max 字节时抛 fs/too-large（先 stat，避免把大文件读进内存）。
     * 返回 Buffer。
     */
    async readFile(path, max) {
      const limit = Number.isFinite(Number(max)) && Number(max) > 0 ? Number(max) : Infinity
      if (Number.isFinite(limit)) {
        const stats = await api.stat(path)
        if (stats && stats.isDirectory && stats.isDirectory()) {
          throw fail('fs/forbidden', '目标是目录，不能读取为文件', { path })
        }
        const size = Number(stats && stats.size) || 0
        if (size > limit) {
          throw fail('fs/too-large', '文件过大（' + size + ' 字节，上限 ' + limit + '）', {
            path,
            size,
            maxBytes: limit
          })
        }
      }
      const buffer = await call('readFile', path, { encoding: null })
      return toBuffer(buffer)
    },

    /** 写入整个文件；mode 缺省时沿用 ssh2 默认（0o666）。 */
    writeFile: (path, data, mode) => {
      const payload = toBuffer(data)
      const normalized = normalizeMode(mode)
      if (normalized === undefined) return call('writeFile', path, payload)
      return call('writeFile', path, payload, { mode: normalized })
    },

    /** 读取流（opts: { start, end, autoClose, highWaterMark }）。 */
    createReadStream: (path, opts) => raw.createReadStream(path, opts || {}),
    /** 写入流（opts: { mode, flags, autoClose }）。 */
    createWriteStream: (path, opts) => raw.createWriteStream(path, opts || {}),

    /** 结束 SFTP 会话（仅本模块自己创建的会话需要调用；withSftp 由 host-core 管）。 */
    end() {
      try {
        raw.end()
      } catch {
        /* 已关闭 */
      }
    }
  }

  return api
}

/**
 * 递归创建远程目录（mkdir -p）。目录已存在不算失败；其它错误照原样抛。
 */
export async function ensureRemoteDir(sftp, dir, mode = 0o755) {
  const target = normalizeRemote(dir)
  if (!target || target === '/') return '/'
  const segments = target.split('/').filter(Boolean)
  let current = ''
  for (const segment of segments) {
    current = current + '/' + segment
    try {
      const stats = await sftp.stat(current)
      if (stats && stats.isDirectory && !stats.isDirectory()) {
        throw fail('fs/forbidden', '路径已存在且不是目录：' + current, { path: current })
      }
      continue
    } catch (error) {
      const mapped = mapFsError(error, current)
      if (mapped.code !== 'fs/not-found') throw mapped
    }
    try {
      await sftp.mkdir(current, mode)
    } catch (error) {
      const mapped = mapFsError(error, current)
      // 并发创建时可能刚好被别人建出来，容忍 exists。
      if (mapped.code !== 'fs/exists') throw mapped
    }
  }
  return target
}

// ── 流式操作专用会话 ───────────────────────────────────────────────────────

/** 取 SshManager；未装配时给统一错误。 */
export function sshTransport(services) {
  const ssh = services && services.ssh
  if (!ssh || typeof ssh.withSftp !== 'function') {
    throw fail('ssh/not-connected', 'SSH 服务尚未就绪，请先连接服务器')
  }
  return ssh
}

// ── 断线中止：让进行中的上传 / 下载 / 媒体流尽快收尾 ──────────────────────

/** host-core 的 state.status 里这些值代表「链路已经不可用」。 */
const DISCONNECTED_STATUSES = new Set(['disconnected', 'error', 'retrying'])

/** serverId → Set<abortContext>，正在消费 SFTP 的流式会话。 */
const STREAM_CONTEXTS = new Map()

let HUB = null
let stateHookInstalled = false

function destroyNodeStream(stream) {
  if (!stream) return
  try {
    if (typeof stream.destroy === 'function') stream.destroy()
    else if (typeof stream.end === 'function') stream.end()
  } catch {
    /* 已关闭 */
  }
}

/** 中止某台服务器上所有进行中的流式会话；返回被中止的数量。 */
export function abortServerStreams(serverId, reason) {
  const contexts = STREAM_CONTEXTS.get(serverId)
  if (!contexts || contexts.size === 0) return 0
  let aborted = 0
  for (const context of Array.from(contexts)) {
    try {
      if (context.abort(reason)) aborted += 1
    } catch {
      /* 单个会话失败不影响其它 */
    }
  }
  return aborted
}

/** 订阅 host-core 的连接状态事件（幂等；宿主没有该接口时静默跳过）。 */
function installStateHook(services) {
  if (stateHookInstalled) return
  const ssh = services && services.ssh
  if (!ssh || typeof ssh.onStateChange !== 'function') return
  try {
    // host-core 的签名锁定为 listener(serverId, state)，state 是 SshState 原样对象；
    // 这里兼容性地接受纯字符串，避免未来包裹层变了就静默失去 2s 中止保证。
    ssh.onStateChange((serverId, state) => {
      const status = String((state && state.status) || (typeof state === 'string' ? state : '') || '')
      if (!DISCONNECTED_STATUSES.has(status)) return
      const reason = status === 'retrying' ? 'SSH 连接已断开，正在自动重连' : 'SSH 连接已断开'
      const aborted = abortServerStreams(serverId, reason)
      if (aborted > 0 && HUB) {
        HUB.log('warn', '连接断开，已中止 ' + aborted + ' 条进行中的传输流（' + serverId + '）')
      }
    })
    stateHookInstalled = true
  } catch {
    /* 老版本宿主没有 onStateChange：继续靠底层错误冒泡 */
  }
}

/**
 * 一条流式会话的中止上下文：track 登记 Node 流，onAbort 登记清理回调，
 * abort 时统一销毁，保证连接断开后管道立刻以错误结束。
 */
function createAbortContext(serverId) {
  const streams = new Set()
  const handlers = new Set()
  let aborted = false
  let reason = ''

  const context = {
    serverId,
    get aborted() {
      return aborted
    },
    get reason() {
      return reason
    },
    track(stream) {
      if (!stream) return stream
      if (aborted) {
        destroyNodeStream(stream)
        return stream
      }
      streams.add(stream)
      if (typeof stream.once === 'function') {
        const drop = () => streams.delete(stream)
        stream.once('close', drop)
        stream.once('end', drop)
      }
      return stream
    },
    untrack(stream) {
      streams.delete(stream)
    },
    onAbort(handler) {
      if (typeof handler !== 'function') return () => {}
      if (aborted) {
        try {
          handler(reason)
        } catch {
          /* 忽略 */
        }
        return () => {}
      }
      handlers.add(handler)
      return () => handlers.delete(handler)
    },
    abort(text) {
      if (aborted) return false
      aborted = true
      reason = text || 'SSH 连接已断开'
      for (const handler of Array.from(handlers)) {
        try {
          handler(reason)
        } catch {
          /* 清理回调失败不阻塞其它 */
        }
      }
      handlers.clear()
      for (const stream of Array.from(streams)) destroyNodeStream(stream)
      streams.clear()
      return true
    },
    dispose() {
      handlers.clear()
      streams.clear()
      const set = STREAM_CONTEXTS.get(serverId)
      if (!set) return
      set.delete(context)
      if (set.size === 0) STREAM_CONTEXTS.delete(serverId)
    }
  }

  const existing = STREAM_CONTEXTS.get(serverId)
  if (existing) existing.add(context)
  else STREAM_CONTEXTS.set(serverId, new Set([context]))
  return context
}

/** 当前正在消费 SFTP 的流式会话数（排障 / 测试用）。 */
export function streamContextCount(serverId) {
  if (serverId === undefined) {
    let total = 0
    for (const set of STREAM_CONTEXTS.values()) total += set.size
    return total
  }
  const set = STREAM_CONTEXTS.get(serverId)
  return set ? set.size : 0
}

/**
 * 借用 SFTP 通道跑一次「长流式」操作（上传 / 下载 / 媒体 Range）。
 *
 * 优先用 host-core 的 `acquireSftp(serverId) → { sftp, release }`：它不进
 * withSftp 的串行链，整条 HTTP 流期间同机的 files.* 不会排队等锁；
 * 宿主版本较旧时回退到 `withSftp(serverId, fn)`（语义正确但占锁）。
 *
 * fn 收到 `(sftp, context)`：sftp 是 wrapSftp() 包装后的 Promise 化对象；
 * context 可 track Node 流 / onAbort 登记清理，连接断开时会立刻 abort。
 * 错误统一映射成 HubError。
 */
export async function withStreamSftp(services, serverId, fn, pathHint) {
  const ssh = sshTransport(services)
  installStateHook(services)
  const context = createAbortContext(serverId)
  try {
    if (typeof ssh.acquireSftp === 'function') {
      const lease = await ssh.acquireSftp(serverId)
      const raw = lease && lease.sftp ? lease.sftp : lease
      const release = lease && typeof lease.release === 'function' ? lease.release.bind(lease) : null
      if (!raw) throw fail('ssh/not-connected', 'SSH 服务尚未就绪，请先连接服务器')
      try {
        return await fn(wrapSftp(raw), context)
      } finally {
        if (release) {
          try {
            release()
          } catch {
            /* 引用计数已减，忽略 */
          }
        }
      }
    }
    return await ssh.withSftp(serverId, (raw) => fn(wrapSftp(raw), context))
  } catch (error) {
    throw mapFsError(error, pathHint)
  } finally {
    context.dispose()
  }
}

// ── 模块装配 ───────────────────────────────────────────────────────────────

/**
 * sftp 模块本身不注册 RPC/HTTP 端点，只是把包装器与路径工具挂到 services，
 * 供后续模块与排障使用（模块之间也直接 import 本文件，不依赖装配顺序）。
 */
export function install(hub, services) {
  HUB = hub
  services.sftp = services.sftp || {
    wrapSftp,
    joinRemote,
    parentRemote,
    baseNameRemote,
    normalizeRemote,
    requireAbsoluteRemotePath,
    sanitizeRelativePath,
    mapFsError,
    withStreamSftp,
    streamContextCount,
    abortServerStreams
  }
  // 连接断开时中止进行中的上传/下载/媒体流（host-core 有 onStateChange 才生效）。
  installStateHook(services)
  if (typeof hub.onDispose === 'function') {
    hub.onDispose(() => {
      for (const serverId of Array.from(STREAM_CONTEXTS.keys())) {
        abortServerStreams(serverId, '宿主正在退出')
      }
      stateHookInstalled = false
      HUB = null
    })
  }
  hub.log('info', 'sftp 模块就绪（wrapSftp + POSIX 路径工具 + 断线中止）')
}
