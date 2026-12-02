// dsh-remote-ssh — 客户端传输层与格式化工具（Lead 维护，团队只读使用）

export const RPC_PATH = '/dsh-remote-ssh/api'
export const EVENTS_PATH = '/dsh-remote-ssh/events'
export const MEDIA_PATH = '/dsh-remote-ssh/media'
export const UPLOAD_PATH = '/dsh-remote-ssh/upload'
export const DOWNLOAD_PATH = '/dsh-remote-ssh/download'

export class ApiError extends Error {
  constructor(message, code, details) {
    super(message || '请求失败')
    this.name = 'ApiError'
    this.code = code || 'INTERNAL'
    this.details = details
  }
}

let requestSeq = 0

/**
 * 调用宿主 RPC。失败时抛出 ApiError（带 code / details），调用方用 errorText() 展示。
 * @param {string} endpoint 见 CONTRACT.md 的端点表
 * @param {object} [payload]
 * @param {{signal?: AbortSignal, timeoutMs?: number}} [options]
 */
export async function rpc(endpoint, payload, options) {
  const opts = options || {}
  const controller = new AbortController()
  const timeoutMs = opts.timeoutMs === undefined ? 120000 : opts.timeoutMs
  let timer = null
  if (timeoutMs > 0) {
    timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs)
  }
  const onAbort = () => controller.abort(opts.signal ? opts.signal.reason : new Error('aborted'))
  if (opts.signal) {
    if (opts.signal.aborted) onAbort()
    else opts.signal.addEventListener('abort', onAbort, { once: true })
  }
  const seq = ++requestSeq
  try {
    let requestBody
    try {
      requestBody = JSON.stringify({ endpoint, payload: payload === undefined ? {} : payload })
    } catch (error) {
      // 典型成因：参数里混进了 DOM 事件 / React 元素（循环引用），给出可读的中文原因
      throw new ApiError('请求数据无法序列化（参数里混入了 DOM 事件或元素）', 'input/invalid', { endpoint })
    }
    const response = await fetch(RPC_PATH, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: requestBody,
      signal: controller.signal
    })
    let body = null
    try {
      body = await response.json()
    } catch (error) {
      throw new ApiError('宿主返回了无法解析的响应（HTTP ' + response.status + '）', 'BAD_RESPONSE')
    }
    if (!body || body.ok !== true) {
      const failure = (body && body.error) || {}
      throw new ApiError(failure.message || '请求失败', failure.code || 'INTERNAL', failure.details)
    }
    return body.value
  } catch (error) {
    if (error instanceof ApiError) throw error
    if (error && (error.name === 'AbortError' || (controller.signal.aborted && timer === null))) {
      throw new ApiError('请求已取消', 'ABORTED')
    }
    if (timer && controller.signal.aborted) throw new ApiError('请求超时（' + Math.round(timeoutMs / 1000) + 's）', 'TIMEOUT')
    throw new ApiError((error && error.message) || '网络请求失败', 'NETWORK')
  } finally {
    if (timer) clearTimeout(timer)
    if (opts.signal) opts.signal.removeEventListener('abort', onAbort)
  }
}

/**
 * 订阅宿主事件流（SSE）。自动重连由浏览器负责，这里额外暴露连接状态。
 * @param {{onEvent:(event:any)=>void, onStatus?:(status:string)=>void}} handlers
 * @returns {() => void} 取消订阅
 */
export function subscribe(handlers) {
  const onEvent = handlers.onEvent || (() => {})
  const onStatus = handlers.onStatus || (() => {})
  let source = null
  let closed = false
  let retry = 0

  const open = () => {
    if (closed) return
    try {
      source = new EventSource(EVENTS_PATH, { withCredentials: true })
    } catch (error) {
      onStatus('error')
      return
    }
    source.onopen = () => {
      retry = 0
      onStatus('open')
    }
    source.onerror = () => {
      onStatus(source && source.readyState === 2 ? 'closed' : 'reconnecting')
    }
    source.onmessage = (message) => {
      if (!message.data) return
      let parsed = null
      try {
        parsed = JSON.parse(message.data)
      } catch (error) {
        console.warn('[dsh-remote-ssh] 无法解析事件帧', error)
        return
      }
      if (parsed && parsed.type === 'ping') return
      onEvent(parsed)
    }
  }

  open()

  // EventSource 在 readyState=CLOSED 时不会自己重连，这里补一个退避重连。
  const watchdog = setInterval(() => {
    if (closed) return
    if (source && source.readyState === 2) {
      retry += 1
      onStatus('reconnecting')
      const delay = Math.min(30000, 1000 * Math.pow(2, Math.min(retry, 5)))
      try {
        source.close()
      } catch (error) {
        /* ignore */
      }
      source = null
      setTimeout(() => {
        if (!closed) open()
      }, delay)
    }
  }, 3000)

  return () => {
    closed = true
    clearInterval(watchdog)
    if (source) {
      try {
        source.close()
      } catch (error) {
        /* ignore */
      }
      source = null
    }
  }
}

/**
 * 客户端信标：把关键路径/异常写到宿主 <dataDir>/logs/client.log。
 * 无 devtools 时这是唯一可靠的排障通道，重要节点都该打一条。
 */
export function report(scope, message, detail) {
  try {
    const body = JSON.stringify({ endpoint: 'debug.report', payload: { scope, message, detail } })
    void fetch(RPC_PATH, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body,
      keepalive: true
    }).catch(() => {})
  } catch (error) {
    /* 信标失败不能影响主流程 */
  }
}

export function mediaUrl({ serverId, path, revision, inline }) {
  const params = new URLSearchParams({ server: serverId, path })
  if (revision !== undefined && revision !== null) params.set('rev', String(revision))
  if (inline) params.set('inline', '1')
  return MEDIA_PATH + '?' + params.toString()
}

export function downloadUrl({ transferId, index }) {
  return DOWNLOAD_PATH + '?' + new URLSearchParams({ t: transferId, i: String(index) }).toString()
}

export function uploadUrl({ transferId, index }) {
  return UPLOAD_PATH + '?' + new URLSearchParams({ t: transferId, i: String(index) }).toString()
}

// ── 格式化 ─────────────────────────────────────────────────────────────────
export function fmtBytes(size) {
  const value = Number(size)
  if (!Number.isFinite(value) || value < 0) return '—'
  if (value < 1024) return value + ' B'
  const units = ['KB', 'MB', 'GB', 'TB', 'PB']
  let index = -1
  let rest = value
  do {
    rest /= 1024
    index += 1
  } while (rest >= 1024 && index < units.length - 1)
  return (rest >= 100 ? rest.toFixed(0) : rest >= 10 ? rest.toFixed(1) : rest.toFixed(2)) + ' ' + units[index]
}

export function fmtRate(bytesPerSecond) {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return '—'
  return fmtBytes(bytesPerSecond) + '/s'
}

export function fmtDuration(ms) {
  const total = Math.max(0, Math.round((Number(ms) || 0) / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  if (hours > 0) return hours + ' 小时 ' + minutes + ' 分'
  if (minutes > 0) return minutes + ' 分 ' + seconds + ' 秒'
  return seconds + ' 秒'
}

export function fmtTime(value) {
  if (!value) return '从未连接'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  const now = Date.now()
  const diff = now - date.getTime()
  if (diff < 60000) return '刚刚'
  if (diff < 3600000) return Math.floor(diff / 60000) + ' 分钟前'
  if (diff < 86400000) return Math.floor(diff / 3600000) + ' 小时前'
  const pad = (n) => String(n).padStart(2, '0')
  const sameYear = date.getFullYear() === new Date().getFullYear()
  const time = pad(date.getHours()) + ':' + pad(date.getMinutes())
  if (diff < 86400000 * 7) return Math.floor(diff / 86400000) + ' 天前'
  return (sameYear ? '' : date.getFullYear() + '-') + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + time
}

export function fmtAbsTime(value) {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (n) => String(n).padStart(2, '0')
  return (
    date.getFullYear() +
    '-' +
    pad(date.getMonth() + 1) +
    '-' +
    pad(date.getDate()) +
    ' ' +
    pad(date.getHours()) +
    ':' +
    pad(date.getMinutes()) +
    ':' +
    pad(date.getSeconds())
  )
}

export function fmtMtime(value) {
  if (!value) return '—'
  const date = new Date(typeof value === 'number' ? value : String(value))
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (n) => String(n).padStart(2, '0')
  return pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes())
}

// ── 远程路径工具 ───────────────────────────────────────────────────────────
export function joinRemote(dir, name) {
  const base = dir || '/'
  const clean = String(name || '').replace(/^\/+/, '')
  if (!clean) return base
  return base.endsWith('/') ? base + clean : base + '/' + clean
}

export function parentRemote(path) {
  const value = String(path || '/')
  if (value === '/' || value === '') return '/'
  const trimmed = value.replace(/\/+$/, '')
  const index = trimmed.lastIndexOf('/')
  if (index <= 0) return '/'
  return trimmed.slice(0, index)
}

export function baseNameRemote(path) {
  const value = String(path || '').replace(/\/+$/, '')
  const index = value.lastIndexOf('/')
  return index < 0 ? value : value.slice(index + 1) || '/'
}

export function splitRemote(path) {
  const value = String(path || '/')
  const parts = value.split('/').filter(Boolean)
  const list = [{ name: '/', path: '/' }]
  let acc = ''
  parts.forEach((part) => {
    acc += '/' + part
    list.push({ name: part, path: acc })
  })
  return list
}

export function normalizeRemote(path) {
  const value = String(path || '/').trim()
  if (!value) return '/'
  const absolute = value.startsWith('/')
  const out = []
  value.split('/').forEach((segment) => {
    if (!segment || segment === '.') return
    if (segment === '..') {
      if (out.length) out.pop()
      return
    }
    out.push(segment)
  })
  return (absolute ? '/' : '') + out.join('/') || (absolute ? '/' : '.')
}

export function expandRemoteHome(value, home) {
  const raw = String(value || '').trim()
  const base = String(home || '').trim()
  if (!base || (raw !== '~' && !raw.startsWith('~/'))) return raw
  return raw === '~' ? base : joinRemote(base, raw.slice(2))
}

export function resolveRemoteInput(value, base, home) {
  const raw = expandRemoteHome(value, home)
  if (!raw) return normalizeRemote(base || '/')
  if (raw.startsWith('/')) return normalizeRemote(raw)
  return normalizeRemote(joinRemote(base || '/', raw))
}

export function completionTarget(value, base, home) {
  const source = String(value || '').trim()
  const raw = expandRemoteHome(source, home)
  if (source === '/') return { listingPath: '/', prefix: '' }
  if (source === '~') return { listingPath: normalizeRemote(home || base || '/'), prefix: '' }
  const slash = raw.lastIndexOf('/')
  const trailing = raw.endsWith('/')
  const dirRaw = trailing ? raw.slice(0, -1) : slash >= 0 ? raw.slice(0, slash) : ''
  const prefix = trailing ? '' : slash >= 0 ? raw.slice(slash + 1) : raw
  const listingPath = dirRaw ? resolveRemoteInput(dirRaw, base, home) : normalizeRemote(base || '/')
  return { listingPath, prefix }
}

export function matchDirSuggestions(entries, prefix, limit = 8) {
  const needle = String(prefix || '').toLocaleLowerCase()
  return (Array.isArray(entries) ? entries : [])
    .filter((entry) => entry && entry.type === 'dir' && String(entry.name || '').toLocaleLowerCase().startsWith(needle))
    .sort((left, right) => String(left.name || '').localeCompare(String(right.name || ''), 'zh-Hans-CN', { numeric: true, sensitivity: 'base' }))
    .slice(0, Math.max(0, Number(limit) || 0))
    .map((entry) => ({ name: entry.name || baseNameRemote(entry.path), path: entry.path }))
}

// ── 文件类型判断 ───────────────────────────────────────────────────────────
const IMAGE_EXT = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'ico', 'avif']
const VIDEO_EXT = ['mp4', 'webm', 'mov', 'mkv', 'm4v', 'ogv', 'avi']
const AUDIO_EXT = ['mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac', 'opus']
const TEXT_EXT = [
  'txt', 'md', 'markdown', 'json', 'jsonc', 'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'env', 'properties',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'vue', 'svelte', 'css', 'scss', 'sass', 'less', 'html', 'htm', 'xml',
  'svg', 'sql', 'sh', 'bash', 'zsh', 'fish', 'py', 'rb', 'php', 'go', 'rs', 'java', 'kt', 'kts', 'c', 'h', 'cc',
  'cpp', 'hpp', 'cs', 'm', 'mm', 'swift', 'lua', 'pl', 'r', 'dart', 'ex', 'exs', 'erl', 'hs', 'clj', 'scala',
  'vim', 'gitignore', 'dockerfile', 'makefile', 'gradle', 'lock', 'csv', 'tsv', 'log', 'diff', 'patch', 'tex',
  'proto', 'graphql', 'gql', 'nginx', 'service', 'desktop', 'editorconfig', 'prettierrc', 'eslintrc', 'babelrc'
]
const TEXT_NAMES = ['caddyfile']
const ARCHIVE_EXT = ['zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', '7z', 'rar', 'zst']

export function fileExt(name) {
  const value = String(name || '')
  const index = value.lastIndexOf('.')
  if (index <= 0 || index === value.length - 1) return ''
  return value.slice(index + 1).toLowerCase()
}

/** 返回 dir / image / video / audio / text / archive / binary */
export function fileKind(entry) {
  if (!entry) return 'binary'
  if (entry.type === 'dir' || entry.isDirectory) return 'dir'
  const ext = fileExt(entry.name || entry.path)
  const name = baseNameRemote(entry.name || entry.path).toLowerCase()
  if (IMAGE_EXT.includes(ext)) return 'image'
  if (VIDEO_EXT.includes(ext)) return 'video'
  if (AUDIO_EXT.includes(ext)) return 'audio'
  if (ARCHIVE_EXT.includes(ext)) return 'archive'
  if (TEXT_EXT.includes(ext) || TEXT_NAMES.includes(name)) return 'text'
  const type = String(entry.contentType || '')
  if (type.startsWith('image/')) return 'image'
  if (type.startsWith('video/')) return 'video'
  if (type.startsWith('audio/')) return 'audio'
  if (type.startsWith('text/') || type.includes('json') || type.includes('xml')) return 'text'
  return 'binary'
}

export function fileIconName(kind) {
  if (kind === 'dir') return 'folder'
  if (kind === 'image') return 'image'
  if (kind === 'video') return 'video'
  if (kind === 'audio') return 'audio'
  if (kind === 'archive') return 'zip'
  return 'file'
}

export function errorText(error) {
  if (!error) return '未知错误'
  if (error instanceof ApiError) return error.message
  if (typeof error === 'string') return error
  if (error.message) return error.message
  return String(error)
}
