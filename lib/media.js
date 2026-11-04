/**
 * media —— 远程媒体预览（CONTRACT §6.4 的媒体接口）。
 *
 * GET /dsh-remote-ssh/media?server=<id>&path=<urlencoded>[&rev=<revision>][&inline=1]
 *
 * - 命中磁盘缓存（<dataDir>/media-cache，LRU 上限 512MB）直接由本地提供；
 * - 未命中时读远端，小文件整文件落盘后从磁盘流式返回（便于反复预览/拖时间轴）；
 * - 大文件直接从远端流式返回所需区间，不落盘；
 * - 支持 `Range: bytes=`：206 + Content-Range + Accept-Ranges，非法范围回 416；
 * - Content-Type 按扩展名推断；路径穿越由 requireAbsoluteRemotePath 拦住。
 */

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { fail, isSameOrigin, parseUrl, sendJson, toFailure } from './util.js'
import { baseNameRemote, mapFsError, requireAbsoluteRemotePath, withStreamSftp } from './sftp.js'

const ROUTE_PREFIX = '/dsh-remote-ssh'
const MEDIA_PATH = ROUTE_PREFIX + '/media'

/** 磁盘缓存上限（LRU）。 */
const CACHE_MAX_BYTES = 512 * 1024 * 1024
/** 超过该年龄的缓存条目直接清掉。 */
const CACHE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000
/** 小于该体积的文件整文件落盘缓存（图片 / 音频 / 小视频）。 */
const CACHE_FULL_MAX = 32 * 1024 * 1024
/** 临时文件残留清理年龄。 */
const TMP_MAX_AGE_MS = 24 * 60 * 60 * 1000
/** 两次自动清理的最小间隔。 */
const PRUNE_INTERVAL_MS = 60 * 1000

const MIME_BY_EXT = new Map(
  Object.entries({
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    jpe: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    bmp: 'image/bmp',
    svg: 'image/svg+xml; charset=utf-8',
    ico: 'image/x-icon',
    cur: 'image/x-icon',
    avif: 'image/avif',
    heic: 'image/heic',
    heif: 'image/heif',
    apng: 'image/apng',
    tif: 'image/tiff',
    tiff: 'image/tiff',
    mp4: 'video/mp4',
    m4v: 'video/mp4',
    webm: 'video/webm',
    ogv: 'video/ogg',
    mov: 'video/quicktime',
    mkv: 'video/x-matroska',
    avi: 'video/x-msvideo',
    wmv: 'video/x-ms-wmv',
    flv: 'video/x-flv',
    mpg: 'video/mpeg',
    mpeg: 'video/mpeg',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    ogg: 'audio/ogg',
    oga: 'audio/ogg',
    opus: 'audio/opus',
    flac: 'audio/flac',
    m4a: 'audio/mp4',
    aac: 'audio/aac',
    weba: 'audio/webm',
    mid: 'audio/midi',
    midi: 'audio/midi',
    amr: 'audio/amr',
    pdf: 'application/pdf',
    txt: 'text/plain; charset=utf-8',
    log: 'text/plain; charset=utf-8',
    md: 'text/markdown; charset=utf-8',
    markdown: 'text/markdown; charset=utf-8',
    csv: 'text/csv; charset=utf-8',
    json: 'application/json; charset=utf-8',
    jsonl: 'application/x-ndjson; charset=utf-8',
    yml: 'application/yaml; charset=utf-8',
    yaml: 'application/yaml; charset=utf-8',
    toml: 'application/toml; charset=utf-8',
    xml: 'application/xml; charset=utf-8',
    html: 'text/html; charset=utf-8',
    htm: 'text/html; charset=utf-8',
    css: 'text/css; charset=utf-8',
    js: 'text/javascript; charset=utf-8',
    mjs: 'text/javascript; charset=utf-8',
    ts: 'text/plain; charset=utf-8',
    zip: 'application/zip',
    gz: 'application/gzip',
    tgz: 'application/gzip',
    bz2: 'application/x-bzip2',
    xz: 'application/x-xz',
    '7z': 'application/x-7z-compressed',
    rar: 'application/vnd.rar',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ppt: 'application/vnd.ms-powerpoint',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    ttf: 'font/ttf',
    otf: 'font/otf',
    woff: 'font/woff',
    woff2: 'font/woff2',
    wasm: 'application/wasm',
    ics: 'text/calendar; charset=utf-8'
  })
)

// ── 模块状态 ───────────────────────────────────────────────────────────────

let HUB = null
let SERVICES = null
let lastPruneAt = 0
let tmpSeq = 0

// ── 工具 ───────────────────────────────────────────────────────────────────

function mediaType(remotePath) {
  const name = baseNameRemote(remotePath)
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) return 'application/octet-stream'
  const ext = name.slice(dot + 1).toLowerCase()
  return MIME_BY_EXT.get(ext) || 'application/octet-stream'
}

function cacheKey(serverId, remotePath) {
  return createHash('sha256').update(serverId + '\u0000' + remotePath).digest('hex').slice(0, 40)
}

function cacheFiles(hub, key) {
  const dir = hub.cacheDir
  return {
    dir,
    bin: path.join(dir, key + '.bin'),
    meta: path.join(dir, key + '.json')
  }
}

function etagFor(key, rev) {
  return '"' + key.slice(0, 16) + '-' + String(rev).replace(/[^0-9a-z]/gi, '') + '"'
}

async function readCacheMeta(files) {
  try {
    const text = await fsp.readFile(files.meta, 'utf8')
    const meta = JSON.parse(text)
    if (!meta || typeof meta !== 'object') return null
    return meta
  } catch {
    return null
  }
}

async function cacheFileSize(file) {
  try {
    const stats = await fsp.stat(file)
    return stats.isFile() ? stats.size : -1
  } catch {
    return -1
  }
}

async function touchFiles(...files) {
  const now = new Date()
  for (const file of files) {
    if (!file) continue
    try {
      await fsp.utimes(file, now, now)
    } catch {
      /* 忽略 */
    }
  }
}

/**
 * 解析 Range 头。
 * 返回 null（没有 Range / 无法解析 → 按全量 200 处理）、{ start, end } 或 'unsatisfiable'。
 */
export function parseRange(header, size) {
  if (header === undefined || header === null || header === '') return null
  const text = String(header).trim()
  const match = /^bytes=(\d*)-(\d*)$/.exec(text)
  if (!match) return null // 多段 / 语法不认识 → 忽略 Range，回全量
  const total = Number(size)
  if (!Number.isFinite(total) || total < 0) return null
  const first = match[1]
  const second = match[2]
  if (!first && !second) return null

  let start
  let end
  if (!first) {
    // bytes=-N：最后 N 字节
    const suffix = Number(second)
    if (!Number.isFinite(suffix) || suffix <= 0) return 'unsatisfiable'
    if (total === 0) return 'unsatisfiable'
    start = Math.max(0, total - suffix)
    end = total - 1
  } else {
    start = Number(first)
    end = second ? Number(second) : total - 1
    if (!Number.isFinite(start) || !Number.isFinite(end)) return null
    if (total === 0 || start >= total) return 'unsatisfiable'
    if (end >= total) end = total - 1
    if (end < start) return 'unsatisfiable'
  }
  return { start, end }
}

function respondRangeNotSatisfiable(res, size) {
  sendJson(
    res,
    416,
    { ok: false, error: { code: 'input/invalid', message: '请求的 Range 超出文件大小', details: { size } } },
    { 'Content-Range': 'bytes */' + size, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' }
  )
}

function baseHeaders(ctx) {
  const headers = {
    'Content-Type': ctx.contentType,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=0, must-revalidate',
    ETag: etagFor(ctx.key, ctx.rev),
    'Last-Modified': new Date(ctx.mtimeMs || Date.now()).toUTCString(),
    'X-Remote-Path': Buffer.from(ctx.remotePath, 'utf8').toString('base64url'),
    'X-Remote-Revision': String(ctx.rev),
    'X-Content-Type-Options': 'nosniff'
  }
  if (ctx.inline) {
    headers['Content-Disposition'] = "inline; filename*=UTF-8''" + encodeURIComponent(baseNameRemote(ctx.remotePath))
  }
  return headers
}

function ifNoneMatchHit(req, etag) {
  const raw = req.headers['if-none-match']
  if (!raw) return false
  if (raw.trim() === '*') return true
  return raw
    .split(',')
    .map((part) => part.trim())
    .some((part) => part === etag || part === 'W/' + etag)
}

/** 从磁盘缓存提供内容（含 Range / HEAD / 304）。 */
async function serveFromCache(req, res, binPath, ctx) {
  const headers = baseHeaders(ctx)
  if (ifNoneMatchHit(req, headers.ETag)) {
    res.writeHead(304, { ETag: headers.ETag, 'Cache-Control': headers['Cache-Control'] })
    res.end()
    return
  }
  const range = parseRange(req.headers.range, ctx.size)
  if (range === 'unsatisfiable') {
    respondRangeNotSatisfiable(res, ctx.size)
    return
  }
  if (req.method === 'HEAD') {
    res.writeHead(200, { ...headers, 'Content-Length': String(ctx.size) })
    res.end()
    return
  }
  if (!range) {
    res.writeHead(200, { ...headers, 'Content-Length': String(ctx.size) })
    await pipeline(fs.createReadStream(binPath), res)
    return
  }
  const length = range.end - range.start + 1
  res.writeHead(206, {
    ...headers,
    'Content-Range': 'bytes ' + range.start + '-' + range.end + '/' + ctx.size,
    'Content-Length': String(length)
  })
  await pipeline(fs.createReadStream(binPath, { start: range.start, end: range.end }), res)
}

/** 远端 → 磁盘缓存（整文件），先写临时文件再 rename，避免半截缓存被命中。 */
async function downloadToCache(sftp, remotePath, files, info) {
  await fsp.mkdir(files.dir, { recursive: true })
  tmpSeq += 1
  const tmp = files.bin + '.' + process.pid + '.' + tmpSeq + '.tmp'
  const readable = sftp.createReadStream(remotePath, { autoClose: true })
  readable.on('error', () => {
    /* pipeline 会拿到错误 */
  })
  try {
    await pipeline(readable, fs.createWriteStream(tmp))
    await fsp.rename(tmp, files.bin)
    const meta = {
      serverId: info.serverId,
      path: remotePath,
      size: info.size,
      mtime: info.mtimeMs,
      rev: String(info.rev),
      cachedAt: Date.now()
    }
    const metaTmp = files.meta + '.' + process.pid + '.tmp'
    await fsp.writeFile(metaTmp, JSON.stringify(meta), 'utf8')
    await fsp.rename(metaTmp, files.meta)
    await touchFiles(files.bin, files.meta)
    schedulePrune()
  } catch (error) {
    try {
      await fsp.unlink(tmp)
    } catch {
      /* 忽略 */
    }
    throw mapFsError(error, remotePath)
  }
}

// ── 缓存清理（LRU 512MB + 过期 + 残留临时文件） ────────────────────────────

async function pruneCache(hub) {
  const dir = hub.cacheDir
  let names
  try {
    names = await fsp.readdir(dir)
  } catch {
    return
  }
  const now = Date.now()
  const entries = new Map()
  const junk = []

  for (const name of names) {
    const full = path.join(dir, name)
    let stats
    try {
      stats = await fsp.stat(full)
    } catch {
      continue
    }
    if (!stats.isFile()) continue
    if (name.endsWith('.tmp') || name.endsWith('.part')) {
      if (now - stats.mtimeMs > TMP_MAX_AGE_MS) junk.push(full)
      continue
    }
    if (name.endsWith('.bin')) {
      const key = name.slice(0, -4)
      const entry = entries.get(key) || { key }
      entry.bin = full
      entry.size = stats.size
      entry.mtimeMs = stats.mtimeMs
      entries.set(key, entry)
    } else if (name.endsWith('.json')) {
      const key = name.slice(0, -5)
      const entry = entries.get(key) || { key }
      entry.meta = full
      entries.set(key, entry)
    }
  }

  const removals = []
  const keep = []
  let total = 0
  for (const entry of entries.values()) {
    if (!entry.bin) {
      if (entry.meta) removals.push(entry.meta)
      continue
    }
    if (now - entry.mtimeMs > CACHE_MAX_AGE_MS) {
      removals.push(entry.bin)
      if (entry.meta) removals.push(entry.meta)
      continue
    }
    total += entry.size
    keep.push(entry)
  }

  if (total > CACHE_MAX_BYTES) {
    keep.sort((a, b) => a.mtimeMs - b.mtimeMs)
    let remaining = total
    for (const entry of keep) {
      if (remaining <= CACHE_MAX_BYTES) break
      removals.push(entry.bin)
      if (entry.meta) removals.push(entry.meta)
      remaining -= entry.size
    }
    total = remaining
  }

  removals.push(...junk)

  let removed = 0
  for (const file of removals) {
    try {
      await fsp.unlink(file)
      removed += 1
    } catch {
      /* 忽略 */
    }
  }
  if (removed > 0) {
    hub.log('info', '媒体缓存清理：删除 ' + removed + ' 个文件，缓存约 ' + Math.round(total / 1024 / 1024) + 'MB')
  }
}

function schedulePrune() {
  const now = Date.now()
  if (now - lastPruneAt < PRUNE_INTERVAL_MS) return
  lastPruneAt = now
  if (!HUB) return
  void pruneCache(HUB).catch(() => {})
}

// ── 路由 ───────────────────────────────────────────────────────────────────

async function serveMedia(req, res, url, serverId, remotePath) {
  const key = cacheKey(serverId, remotePath)
  const files = cacheFiles(HUB, key)
  const contentType = mediaType(remotePath)
  const inline = url.searchParams.get('inline') === '1' || url.searchParams.get('inline') === 'true'
  const clientRev = url.searchParams.get('rev') || ''
  const isHead = req.method === 'HEAD'
  const cached = await readCacheMeta(files)

  // 快路径：客户端带来的 revision 与缓存一致 → 不碰 SSH，直接从磁盘给。
  if (cached && clientRev && String(cached.rev) === clientRev) {
    const size = await cacheFileSize(files.bin)
    if (size >= 0 && size === Number(cached.size)) {
      await touchFiles(files.bin, files.meta)
      await serveFromCache(req, res, files.bin, {
        key,
        remotePath,
        size: Number(cached.size),
        mtimeMs: Number(cached.mtime) || 0,
        rev: String(cached.rev),
        contentType,
        inline
      })
      return
    }
  }

  await withStreamSftp(
    SERVICES,
    serverId,
    async (sftp, context) => {
      const stats = await sftp.stat(remotePath)
      if (stats && typeof stats.isDirectory === 'function' && stats.isDirectory()) {
        throw fail('fs/forbidden', '目标是目录，无法预览：' + remotePath, { path: remotePath })
      }
      const size = Number(stats && stats.size) || 0
      const mtimeMs = Math.round((Number(stats && stats.mtime) || 0) * 1000)
      const rev = size + ':' + mtimeMs
      const cacheFresh = !!cached && String(cached.rev) === rev && Number(cached.size) === size

      if (cacheFresh && !isHead) {
        const onDisk = await cacheFileSize(files.bin)
        if (onDisk === size) {
          await touchFiles(files.bin, files.meta)
          await serveFromCache(req, res, files.bin, {
            key,
            remotePath,
            size,
            mtimeMs,
            rev,
            contentType,
            inline
          })
          return
        }
      }

      // 小文件整文件落盘后再从磁盘提供；大文件直接远端流式。
      if (!isHead && size <= CACHE_FULL_MAX) {
        await downloadToCache(sftp, remotePath, files, { serverId, size, mtimeMs, rev })
        await serveFromCache(req, res, files.bin, { key, remotePath, size, mtimeMs, rev, contentType, inline })
        return
      }

      const ctx = { key, remotePath, size, mtimeMs, rev, contentType, inline }
      const headers = baseHeaders(ctx)
      if (ifNoneMatchHit(req, headers.ETag)) {
        res.writeHead(304, { ETag: headers.ETag, 'Cache-Control': headers['Cache-Control'] })
        res.end()
        return
      }
      const range = parseRange(req.headers.range, size)
      if (range === 'unsatisfiable') {
        respondRangeNotSatisfiable(res, size)
        return
      }
      if (isHead) {
        res.writeHead(200, { ...headers, 'Content-Length': String(size) })
        res.end()
        return
      }
      if (!range) {
        res.writeHead(200, { ...headers, 'Content-Length': String(size) })
        const readable = sftp.createReadStream(remotePath, { autoClose: true })
        readable.on('error', () => {
          /* pipeline 会拿到错误 */
        })
        if (context) {
          context.track(res)
          context.track(readable)
        }
        await pipeline(readable, res)
        return
      }
      const length = range.end - range.start + 1
      res.writeHead(206, {
        ...headers,
        'Content-Range': 'bytes ' + range.start + '-' + range.end + '/' + size,
        'Content-Length': String(length)
      })
      const readable = sftp.createReadStream(remotePath, { start: range.start, end: range.end, autoClose: true })
      readable.on('error', () => {
        /* pipeline 会拿到错误 */
      })
      if (context) {
        context.track(res)
        context.track(readable)
      }
      await pipeline(readable, res)
    },
    remotePath
  )
}

async function handleMedia(req, res) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Cache-Control': 'no-store' })
    res.end()
    return
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 405, { ok: false, error: { code: 'input/invalid', message: '媒体预览只支持 GET/HEAD' } })
    return
  }
  if (!isSameOrigin(req)) {
    sendJson(res, 403, { ok: false, error: { code: 'fs/forbidden', message: '跨站请求被拒绝' } })
    return
  }

  const url = parseUrl(req)
  try {
    const serverId = String(url.searchParams.get('server') || '').trim()
    if (!serverId) throw fail('input/invalid', '缺少 server 参数')
    const rawPath = url.searchParams.get('path')
    if (!rawPath) throw fail('input/invalid', '缺少 path 参数')
    const remotePath = requireAbsoluteRemotePath(rawPath)
    await serveMedia(req, res, url, serverId, remotePath)
  } catch (error) {
    const failure = toFailure(error)
    if (res.headersSent || res.writableEnded) {
      try {
        res.destroy()
      } catch {
        /* 忽略 */
      }
      return
    }
    const status =
      failure.code === 'fs/forbidden'
        ? 403
        : failure.code === 'fs/not-found'
          ? 404
          : failure.code === 'fs/too-large'
            ? 413
            : failure.code === 'input/invalid'
              ? 400
              : failure.code === 'ssh/not-connected'
                ? 503
                : 500
    if (status >= 500 && HUB) HUB.log('warn', '媒体预览失败：' + failure.message)
    sendJson(res, status, { ok: false, error: failure })
  }
}

// ── 模块装配 ───────────────────────────────────────────────────────────────

export function install(hub, services) {
  HUB = hub
  SERVICES = services

  try {
    fs.mkdirSync(hub.cacheDir, { recursive: true })
  } catch (error) {
    hub.log('warn', '创建媒体缓存目录失败：' + (error && error.message ? error.message : String(error)))
  }

  hub.route('exact', MEDIA_PATH, handleMedia)

  hub.onDispose(() => {
    HUB = null
  })

  // 启动后异步清一遍磁盘缓存（按 mtime 做 LRU），不阻塞装配。
  const timer = setTimeout(() => {
    lastPruneAt = Date.now()
    void pruneCache(hub).catch(() => {})
  }, 2000)
  if (timer && typeof timer.unref === 'function') timer.unref()

  hub.log('info', 'media 模块就绪（GET ' + MEDIA_PATH + '，缓存 ' + Math.round(CACHE_MAX_BYTES / 1024 / 1024) + 'MB LRU）')
}
