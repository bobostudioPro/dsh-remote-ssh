// dsh-remote-ssh — 宿主侧 RPC / SSE / HTTP 路由中枢（Lead 维护）
//
// 浏览器与宿主之间只有两条通道：
//   1) POST /dsh-remote-ssh/api       { endpoint, payload } → { ok, value } | { ok:false, error }
//   2) GET  /dsh-remote-ssh/events    text/event-stream，宿主 → 浏览器单向事件
// 另外各模块可自行挂 HTTP 路由（上传流、下载流、媒体 Range）。
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  HubError,
  fail,
  id as newId,
  isSameOrigin,
  parseUrl,
  readJsonBody,
  sendJson,
  sendRpcFailure,
  sendRpcValue,
  toFailure
} from './util.js'

export const ROUTE_PREFIX = '/dsh-remote-ssh'
export const API_PATH = ROUTE_PREFIX + '/api'
export const EVENTS_PATH = ROUTE_PREFIX + '/events'

const SSE_HEARTBEAT_MS = 25_000
const SSE_SOFT_LIMIT = 4 * 1024 * 1024

export function createHub({ ctx, config, dataDir, log }) {
  const endpoints = new Map()
  const disposers = []
  const streams = new Set()
  let heartbeat = null
  let disposed = false

  const cacheDir = join(dataDir, 'media-cache')
  const logsDir = join(dataDir, 'logs')
  try {
    mkdirSync(logsDir, { recursive: true })
  } catch {
    /* 日志目录失败不影响主流程 */
  }

  const LEVELS = new Set(['info', 'warn', 'error', 'debug'])
  const writeLog = (levelOrMessage, message, extra) => {
    // 兼容两种写法：log('info', 'msg', extra) 与 log('msg')
    let level = 'info'
    let text = ''
    let data = extra
    if (message === undefined) {
      text = String(levelOrMessage)
    } else if (LEVELS.has(String(levelOrMessage))) {
      level = String(levelOrMessage)
      text = String(message)
    } else {
      text = String(levelOrMessage)
      data = message
    }
    const line = JSON.stringify({
      at: new Date().toISOString(),
      level,
      message: text,
      ...(data === undefined ? {} : { extra: data })
    })
    try {
      appendFileSync(join(logsDir, 'dsh-remote-ssh.log'), line + '\n', 'utf8')
    } catch {
      /* 忽略 */
    }
    if (level === 'error') console.error('[dsh-remote-ssh]', text, data ?? '')
    else if (level === 'warn') console.warn('[dsh-remote-ssh]', text, data ?? '')
    else console.log('[dsh-remote-ssh]', text, data ?? '')
  }

  const hub = {
    ctx,
    config: config || {},
    dataDir,
    cacheDir,
    logsDir,
    now: () => Date.now(),
    fail,
    HubError,
    log: writeLog,
    onDispose(fn) {
      if (typeof fn === 'function') disposers.push(fn)
    },

    /** 注册 RPC 端点：handler(payload, req) → value | Promise<value>。 */
    rpc(endpoint, handler) {
      if (!handler) throw new Error('rpc(' + endpoint + ') 缺少 handler')
      endpoints.set(endpoint, handler)
      return () => endpoints.delete(endpoint)
    },

    /** 注册 HTTP 路由（kind: 'exact' | 'prefix'）。 */
    route(kind, path, handler) {
      const service = ctx.webServer
      const dispose = service.register({ kind, path, handler })
      disposers.push(typeof dispose === 'function' ? dispose : () => {})
      return dispose
    },

    /** 广播事件到所有 SSE 客户端。 */
    emit(event) {
      if (disposed || streams.size === 0) return
      let payload
      try {
        payload = 'data: ' + JSON.stringify(event) + '\n\n'
      } catch (error) {
        writeLog('error', '事件序列化失败：' + String(error && error.message), { type: event && event.type })
        return
      }
      for (const res of streams) {
        if (res.writableEnded || res.destroyed) {
          streams.delete(res)
          continue
        }
        // 慢客户端保护：缓冲堆积过多时丢弃本帧（终端会由后续帧追平）
        if (res.writableLength > SSE_SOFT_LIMIT) continue
        try {
          res.write(payload)
        } catch {
          streams.delete(res)
        }
      }
    },

    streamCount: () => streams.size,
    /** 由 index.js 在装配过程中填充的模块服务表。 */
    services: {}
  }

  // ── RPC 入口 ──────────────────────────────────────────────────────────────
  hub.route('exact', API_PATH, async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Cache-Control': 'no-store' })
      res.end()
      return
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: { code: 'input/invalid', message: '只支持 POST' } })
      return
    }
    if (!isSameOrigin(req)) {
      sendJson(res, 403, { ok: false, error: { code: 'fs/forbidden', message: '跨站请求被拒绝' } })
      return
    }
    let body
    try {
      body = await readJsonBody(req)
    } catch (error) {
      sendRpcFailure(res, toFailure(error))
      return
    }
    const endpoint = body && body.endpoint
    const payload = (body && body.payload) || {}
    if (typeof endpoint !== 'string' || !endpoint) {
      sendRpcFailure(res, { code: 'input/invalid', message: '缺少 endpoint', details: {} })
      return
    }
    // 客户端信标：浏览器侧异常/关键路径写入 logs/client.log，便于无 devtools 时排障。
    if (endpoint === 'debug.report') {
      const scope = payload && payload.scope ? String(payload.scope) : 'client'
      const message = payload && payload.message ? String(payload.message) : ''
      const line = JSON.stringify({ at: new Date().toISOString(), scope, message, detail: payload && payload.detail })
      try {
        appendFileSync(join(logsDir, 'client.log'), line + '\n', 'utf8')
      } catch {
        /* 忽略 */
      }
      sendRpcValue(res, { logged: true })
      return
    }

    const handler = endpoints.get(endpoint)
    if (!handler) {
      sendRpcFailure(res, { code: 'input/invalid', message: '未知 endpoint: ' + endpoint, details: { endpoint } })
      return
    }
    const started = Date.now()
    try {
      const value = await handler(payload, req)
      sendRpcValue(res, value)
    } catch (error) {
      const failure = toFailure(error)
      if (failure.code === 'internal') {
        writeLog('error', 'endpoint ' + endpoint + ' 抛错：' + failure.message, {
          stack: error && error.stack ? String(error.stack).split('\n').slice(0, 6).join(' | ') : undefined
        })
      }
      sendRpcFailure(res, failure)
    } finally {
      const cost = Date.now() - started
      if (cost > 3000) writeLog('warn', 'endpoint ' + endpoint + ' 耗时 ' + cost + 'ms')
    }
  })

  // ── 事件流 ────────────────────────────────────────────────────────────────
  hub.route('exact', EVENTS_PATH, (req, res) => {
    if (req.method !== 'GET') {
      sendJson(res, 405, { ok: false, error: { code: 'input/invalid', message: '只支持 GET' } })
      return
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    })
    try {
      res.write('retry: 1500\n\n')
      res.write('data: ' + JSON.stringify({ type: 'hello', at: Date.now() }) + '\n\n')
    } catch {
      /* 忽略 */
    }
    streams.add(res)
    writeLog('info', '事件流接入，当前 ' + streams.size + ' 个客户端')

    const drop = () => {
      streams.delete(res)
      writeLog('info', '事件流断开，当前 ' + streams.size + ' 个客户端')
    }
    req.on('close', drop)
    req.on('error', drop)
    res.on('error', drop)
    res.on('close', drop)
  })

  heartbeat = setInterval(() => {
    for (const res of streams) {
      if (res.writableEnded || res.destroyed) {
        streams.delete(res)
        continue
      }
      try {
        res.write(': ping\n\n')
      } catch {
        streams.delete(res)
      }
    }
  }, SSE_HEARTBEAT_MS)
  if (typeof heartbeat.unref === 'function') heartbeat.unref()

  hub.dispose = () => {
    if (disposed) return
    disposed = true
    if (heartbeat) clearInterval(heartbeat)
    for (const res of streams) {
      try {
        res.end()
      } catch {
        /* 忽略 */
      }
    }
    streams.clear()
    endpoints.clear()
    for (const fn of disposers.reverse()) {
      try {
        fn()
      } catch (error) {
        writeLog('warn', '清理失败：' + String((error && error.message) || error))
      }
    }
    disposers.length = 0
  }

  hub.newId = (prefix) => newId(prefix)
  return hub
}
