// dsh-remote-ssh — 通用小工具（Lead 维护）
import { randomBytes } from 'node:crypto'

/** RPC / HTTP 可抛错的统一错误类型。code 见 docs/CONTRACT.md §3。 */
export class HubError extends Error {
  constructor(code, message, details) {
    super(message || code)
    this.name = 'HubError'
    this.code = code || 'internal'
    if (details !== undefined) this.details = details
  }
}

export function fail(code, message, details) {
  return new HubError(code, message, details)
}

/** 把任意异常收敛成 { code, message, details }；非 HubError 一律 internal。 */
export function toFailure(error) {
  if (error instanceof HubError) {
    return { code: error.code, message: error.message, details: error.details ?? {} }
  }
  const message = String((error && error.message) || error)
  const details = error && error.code && typeof error.code === 'string' ? { native: error.code } : {}
  return { code: 'internal', message, details }
}

export function id(prefix = 'id') {
  return prefix + '_' + randomBytes(8).toString('hex')
}

export function b64(buf) {
  if (buf === undefined || buf === null) return ''
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf))
  return b.toString('base64')
}

export function fromB64(text) {
  if (!text) return Buffer.alloc(0)
  return Buffer.from(String(text), 'base64')
}

/** 读取 JSON body（带大小上限）。超限或非法 → HubError。 */
export function readJsonBody(req, limit = 16 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    let settled = false
    const done = (fn, value) => {
      if (settled) return
      settled = true
      fn(value)
    }
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        done(reject, fail('input/invalid', '请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw.trim()) return done(resolve, {})
      try {
        done(resolve, JSON.parse(raw))
      } catch {
        done(reject, fail('input/invalid', '请求体不是合法 JSON'))
      }
    })
    req.on('error', (error) => done(reject, fail('input/invalid', String((error && error.message) || error))))
    req.on('aborted', () => done(reject, fail('input/invalid', '请求被中断')))
  })
}

export function sendJson(res, status, value, headers) {
  if (res.writableEnded || res.destroyed) return
  const body = Buffer.from(JSON.stringify(value), 'utf8')
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store',
    ...(headers || {})
  })
  res.end(body)
}

export function sendRpcValue(res, value) {
  sendJson(res, 200, { ok: true, value: value === undefined ? null : value })
}

export function sendRpcFailure(res, failure) {
  sendJson(res, 200, { ok: false, error: failure })
}

/** 同源检查：跨站请求一律拒绝（防 CSRF）。桌面端 GUI 与路由同源。 */
export function isSameOrigin(req) {
  const origin = req.headers.origin
  if (!origin) return true
  try {
    const url = new URL(origin)
    const host = String(req.headers.host || '')
    return url.host === host
  } catch {
    return false
  }
}

export function parseUrl(req) {
  try {
    return new URL(req.url || '/', 'http://localhost')
  } catch {
    return new URL('http://localhost/')
  }
}

export function clamp(value, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return min
  return Math.min(max, Math.max(min, n))
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 文件名清洗：去掉路径分隔符与控制字符（用于上传落地命名）。 */
export function safeBaseName(name) {
  const raw = String(name || '').replace(/[\\/]+/g, '_').replace(/[\u0000-\u001f]/g, '')
  const trimmed = raw.trim()
  if (!trimmed || trimmed === '.' || trimmed === '..') return 'unnamed'
  return trimmed.slice(0, 200)
}

/** 简单节流：同一 key 最快每 ms 才真正执行一次（尾部会补最后一次）。 */
export function createThrottle(ms) {
  const state = new Map()
  return function throttle(key, fn) {
    const entry = state.get(key)
    const now = Date.now()
    if (!entry) {
      state.set(key, { last: now, timer: null })
      fn()
      return
    }
    const wait = ms - (now - entry.last)
    if (wait <= 0) {
      entry.last = now
      if (entry.timer) {
        clearTimeout(entry.timer)
        entry.timer = null
      }
      fn()
      return
    }
    if (entry.timer) return
    entry.timer = setTimeout(() => {
      entry.timer = null
      entry.last = Date.now()
      fn()
    }, wait)
  }
}
