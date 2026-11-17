// 独立窗口外壳：把远程工作台弹到单独的浏览器窗口里，主窗口继续看对话。
//
// 这里只服务三个**固定**资源，路径写死在 ASSETS 表里，永远不拼接任何用户输入：
//   /dsh-remote-ssh/popout       → 内联 HTML 外壳
//   /dsh-remote-ssh/popout.js    → <pkg>/client/popout.js
//   /dsh-remote-ssh/popout.css   → <pkg>/client/popout.css
//
// 这些请求来自 <script src> / <link rel=stylesheet>，不带 Origin，所以不做同源校验；
// 但也因为如此，绝不能把它们做成通用静态服务器。

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sendJson } from './util.js'

const ROUTE_PREFIX = '/dsh-remote-ssh'

export const POPOUT_PATH = ROUTE_PREFIX + '/popout'
export const POPOUT_JS_PATH = ROUTE_PREFIX + '/popout.js'
export const POPOUT_CSS_PATH = ROUTE_PREFIX + '/popout.css'

const CONTENT_TYPE_HTML = 'text/html; charset=utf-8'
const CONTENT_TYPE_JS = 'application/javascript; charset=utf-8'
const CONTENT_TYPE_CSS = 'text/css; charset=utf-8'

const MISSING_MESSAGE = 'popout 资源缺失，请重新安装插件'

/** 用系统默认浏览器打开 URL（Windows: cmd /c start，macOS: open，其它: xdg-open）。 */
export function openInSystemBrowser(url) {
  const platform = process.platform
  const options = { detached: true, stdio: 'ignore', windowsHide: true }
  let child
  if (platform === 'win32') {
    // start 的第一个参数是窗口标题，必须留空字符串，否则含 & 的 URL 会被当成标题
    child = spawn('cmd.exe', ['/c', 'start', '', url], options)
  } else if (platform === 'darwin') {
    child = spawn('open', [url], options)
  } else {
    child = spawn('xdg-open', [url], options)
  }
  if (child && typeof child.unref === 'function') child.unref()
  return child
}

// 包根目录：lib/popout.js → ../ → <pkg>/
const PKG_ROOT = fileURLToPath(new URL('..', import.meta.url))

const POPOUT_HTML = [
  '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
  '<meta name="viewport" content="width=device-width,initial-scale=1">',
  '<title>DSH 远程工作台</title>',
  '<link rel="stylesheet" href="' + POPOUT_CSS_PATH + '">',
  '</head><body><div id="root"></div>',
  '<script src="' + POPOUT_JS_PATH + '"></script></body></html>',
].join('\n')

// 资源白名单：URL 路径 → 磁盘相对路径（file 为 null 表示内联内容）。
const ASSETS = new Map([
  [POPOUT_PATH, { file: null, contentType: CONTENT_TYPE_HTML }],
  [POPOUT_JS_PATH, { file: 'client/popout.js', contentType: CONTENT_TYPE_JS }],
  [POPOUT_CSS_PATH, { file: 'client/popout.css', contentType: CONTENT_TYPE_CSS }],
])

const HTML_ETAG =
  '"' +
  Buffer.byteLength(POPOUT_HTML).toString(16) +
  '-' +
  createHash('sha1').update(POPOUT_HTML).digest('hex').slice(0, 12) +
  '"'

// 内存缓存：urlPath → { etag, contentType, bytes, mtimeMs, size }，mtime/size 变了才重读盘。
const cache = new Map()

function headerValue(req, name) {
  const headers = (req && req.headers) || {}
  const value = headers[name]
  if (Array.isArray(value)) return value.join(', ')
  return typeof value === 'string' ? value : ''
}

export function ifNoneMatchHit(req, etag) {
  const header = headerValue(req, 'if-none-match')
  if (!header) return false
  return header
    .split(',')
    .map((part) => part.trim())
    .some((part) => part === '*' || part === etag || part === 'W/' + etag)
}

function missResponse(res) {
  sendJson(
    res,
    503,
    { ok: false, error: { code: 'popout/missing', message: MISSING_MESSAGE } },
    { 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' },
  )
}

function sendAsset(req, res, asset) {
  if (ifNoneMatchHit(req, asset.etag)) {
    res.writeHead(304, { ETag: asset.etag, 'Cache-Control': 'no-cache' })
    res.end()
    return
  }
  res.writeHead(200, {
    'Content-Type': asset.contentType,
    'Content-Length': String(asset.bytes.length),
    ETag: asset.etag,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  })
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  res.end(asset.bytes)
}

export async function loadDiskAsset(pkgRoot, urlPath, spec) {
  const cached = cache.get(urlPath)
  const absolute = join(pkgRoot, ...String(spec.file).split('/'))
  const stats = await fs.stat(absolute)
  const mtimeMs = Math.round(stats.mtimeMs)
  const size = stats.size
  if (cached && cached.mtimeMs === mtimeMs && cached.size === size) return cached
  const bytes = await fs.readFile(absolute)
  const asset = {
    bytes,
    contentType: spec.contentType,
    etag: '"' + size + '-' + mtimeMs + '"',
    mtimeMs,
    size,
  }
  cache.set(urlPath, asset)
  return asset
}

export function createPopoutHandler(hub, options = {}) {
  const pkgRoot =
    typeof options.pkgRoot === 'string' && options.pkgRoot ? options.pkgRoot : PKG_ROOT

  return async function handlePopout(req, res) {
    const method = (req && req.method) || 'GET'
    if (method !== 'GET' && method !== 'HEAD') {
      const body = JSON.stringify({
        ok: false,
        error: { code: 'input/invalid', message: '只支持 GET/HEAD 请求' },
      })
      res.writeHead(405, {
        Allow: 'GET, HEAD',
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': String(Buffer.byteLength(body)),
        'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
      })
      res.end(body)
      return
    }

    const urlPath = String((req && req.url) || '').split('?')[0]
    const spec = ASSETS.get(urlPath)
    if (!spec) {
      // 路由是 exact 注册的，理论上不会走到这里；仍给出可读响应而不是 500。
      missResponse(res)
      return
    }

    try {
      if (spec.file === null) {
        sendAsset(req, res, {
          bytes: Buffer.from(POPOUT_HTML, 'utf8'),
          contentType: spec.contentType,
          etag: HTML_ETAG,
        })
        return
      }
      const asset = await loadDiskAsset(pkgRoot, urlPath, spec)
      sendAsset(req, res, asset)
    } catch (error) {
      const code = error && error.code ? error.code : ''
      const message = error && error.message ? error.message : String(error)
      if (hub && typeof hub.log === 'function') {
        hub.log(
          'warn',
          code === 'ENOENT'
            ? 'popout 资源缺失：' + urlPath + '（' + message + '）'
            : 'popout 资源读取失败：' + urlPath + '（' + message + '）',
        )
      }
      if (!res.headersSent) {
        missResponse(res)
        return
      }
      try {
        res.end()
      } catch {
        /* 忽略 */
      }
    }
  }
}

export function install(hub, services) {
  const handler = createPopoutHandler(hub)

  hub.route('exact', POPOUT_PATH, handler)
  hub.route('exact', POPOUT_JS_PATH, handler)
  hub.route('exact', POPOUT_CSS_PATH, handler)

  // 宿主内嵌浏览器（Electron）默认拦截 window.open，前端退回调用这个端点，
  // 由宿主用系统默认浏览器打开同一个 URL —— 那才是真正的"独立窗口"。
  hub.rpc('popout.open', async (payload) => {
    const id = String((payload && payload.id) || '').trim()
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
      throw hub.fail('input/invalid', '服务器 id 不合法', { id })
    }
    const origin = String(hub.ctx.webServer.getOrigin() || '').replace(/\/+$/, '')
    const url = origin + POPOUT_PATH + '?server=' + encodeURIComponent(id)
    openInSystemBrowser(url)
    hub.log('info', '用系统浏览器打开独立窗口', { url })
    return { ok: true, url }
  })

  hub.log(
    'info',
    'popout 模块就绪（GET ' +
      POPOUT_PATH +
      '、' +
      POPOUT_JS_PATH +
      '、' +
      POPOUT_CSS_PATH +
      '）',
  )
}

export const popoutInternals = {
  ASSETS,
  PKG_ROOT,
  POPOUT_HTML,
  HTML_ETAG,
  cache,
  createPopoutHandler,
  loadDiskAsset,
  ifNoneMatchHit,
}
