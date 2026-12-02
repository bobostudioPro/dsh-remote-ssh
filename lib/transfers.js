/**
 * transfers —— 上传 / 下载传输管理（CONTRACT §6.4）。
 *
 * RPC：transfer.beginUpload / beginDownload / cancel / list / pause / retry / clear
 * HTTP：POST /dsh-remote-ssh/upload?t=<transferId>&i=<index>   （body = 原始字节）
 *       GET  /dsh-remote-ssh/download?t=<transferId>&i=<index> （流式下载）
 *
 * 远程路径一律 POSIX；本地只有落盘历史（transfers.json）用 node:path。
 */

import fs from 'node:fs'
import path from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import {
  createThrottle,
  fail,
  isSameOrigin,
  parseUrl,
  sendJson,
  sendRpcFailure,
  sendRpcValue,
  toFailure
} from './util.js'
import {
  baseNameRemote,
  ensureRemoteDir,
  joinRemote,
  mapFsError,
  parentRemote,
  requireAbsoluteRemotePath,
  sanitizeRelativePath,
  withStreamSftp
} from './sftp.js'

const ROUTE_PREFIX = '/dsh-remote-ssh'
const UPLOAD_PATH = ROUTE_PREFIX + '/upload'
const DOWNLOAD_PATH = ROUTE_PREFIX + '/download'

const MAX_UPLOAD_FILES = 500
const MAX_DOWNLOAD_FILES = 2000
const MAX_FOLDER_DEPTH = 12
const HISTORY_LIMIT = 200
const PROGRESS_INTERVAL_MS = 200
const SPEED_WINDOW_MS = 2500
const SPEED_MAX_SAMPLES = 24
const RENAME_LIMIT = 200
const TRANSFERS_KEY = 'transfers'

const ITEM_STATUSES = new Set(['pending', 'active', 'done', 'failed', 'cancelled'])
const TERMINAL_STATUSES = new Set(['done', 'failed', 'cancelled'])

// ── 模块状态 ───────────────────────────────────────────────────────────────

let HUB = null
let SERVICES = null
/** transferId → 内部传输对象 */
const transfers = new Map()
let throttleProgress = () => {}

// ── 小工具 ─────────────────────────────────────────────────────────────────

function requireText(value, message) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) throw fail('input/invalid', message)
  return text
}

function numberOr(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

/** 取传输对象；不存在时统一报 transfer/unknown。 */
function getTransfer(rawId, hint) {
  const id = requireText(rawId, (hint || '传输') + '缺少 transferId')
  const transfer = transfers.get(id)
  if (!transfer) throw fail('transfer/unknown', '传输不存在或已清理', { transferId: id })
  return transfer
}

function findItem(transfer, index) {
  const item = transfer.items.find((entry) => entry.index === index)
  if (!item) throw fail('transfer/unknown', '传输项不存在', { transferId: transfer.id, index })
  return item
}

function recordSample(transfer) {
  transfer.samples.push({ at: Date.now(), bytes: transfer.bytes })
  if (transfer.samples.length > SPEED_MAX_SAMPLES) {
    transfer.samples.splice(0, transfer.samples.length - SPEED_MAX_SAMPLES)
  }
}

/** 滑动窗口速度（字节/秒）。 */
function speedOf(transfer) {
  const samples = transfer.samples
  if (samples.length < 2) return 0
  const now = Date.now()
  const recent = samples.filter((sample) => now - sample.at <= SPEED_WINDOW_MS)
  const list = recent.length >= 2 ? recent : samples.slice(-2)
  const first = list[0]
  const last = list[list.length - 1]
  const seconds = (last.at - first.at) / 1000
  if (seconds <= 0) return 0
  const delta = last.bytes - first.bytes
  if (delta <= 0) return 0
  return Math.round(delta / seconds)
}

function snapshotOf(transfer) {
  const items = transfer.items.map((item) => {
    const view = {
      index: item.index,
      name: item.name,
      relPath: item.relPath,
      remotePath: item.remotePath,
      size: item.size,
      status: item.status,
      bytes: item.bytes
    }
    if (item.error) view.error = item.error
    return view
  })
  const snapshot = {
    id: transfer.id,
    kind: transfer.kind,
    serverId: transfer.serverId,
    status: transfer.status,
    paused: !!transfer.paused,
    total: items.length,
    completed: transfer.items.filter((item) => item.status === 'done').length,
    failed: transfer.items.filter((item) => item.status === 'failed').length,
    bytes: transfer.bytes,
    totalBytes: transfer.totalBytes,
    speedBps: transfer.status === 'running' ? speedOf(transfer) : 0,
    current: transfer.current.map((entry) => ({ index: entry.index, name: entry.name })),
    items,
    startedAt: transfer.startedAt,
    renamed: transfer.renamed
  }
  // 契约原文把该字段拼成 renammed，两个键都给，前端用哪个都不会踩空。
  snapshot.renammed = transfer.renamed
  if (transfer.endedAt) snapshot.endedAt = transfer.endedAt
  return snapshot
}

function emitProgress(transfer, force) {
  if (!HUB) return
  if (force) {
    HUB.emit({ type: 'transfer', transfer: snapshotOf(transfer) })
    return
  }
  throttleProgress(transfer.id, () => HUB.emit({ type: 'transfer', transfer: snapshotOf(transfer) }))
}

// ── 暂停 / 取消 ────────────────────────────────────────────────────────────

function waitWhilePaused(transfer) {
  if (!transfer.paused) return Promise.resolve()
  return new Promise((resolve) => {
    transfer.pauseWaiters.push(resolve)
  })
}

function releasePauseWaiters(transfer) {
  if (!transfer.pauseWaiters.length) return
  const waiters = transfer.pauseWaiters
  transfer.pauseWaiters = []
  for (const resolve of waiters) resolve()
}

function abortItem(transfer, item, reason) {
  const controller = transfer.streams.get(item.index)
  if (controller) {
    try {
      controller.cancel(reason)
    } catch {
      /* 已经结束 */
    }
  }
}

/** 所有项进入终态后收尾（状态机 running → done/failed/cancelled）。 */
function settleIfFinished(transfer) {
  if (transfer.status !== 'running') return
  const hasOpen = transfer.items.some((item) => item.status === 'pending' || item.status === 'active')
  if (hasOpen) return
  const failed = transfer.items.filter((item) => item.status === 'failed').length
  const cancelled = transfer.items.filter((item) => item.status === 'cancelled').length
  transfer.status = failed > 0 ? 'failed' : cancelled > 0 ? 'cancelled' : 'done'
  transfer.endedAt = Date.now()
  transfer.paused = false
  transfer.current = []
  transfer.streams.clear()
  releasePauseWaiters(transfer)
  persist()
  emitProgress(transfer, true)
  HUB.log(
    'info',
    '传输结束：' + transfer.id + '（' + transfer.status + '，完成 ' +
      transfer.items.filter((item) => item.status === 'done').length + '/' + transfer.items.length + '）'
  )
}

// ── 历史持久化（最近 200 条） ──────────────────────────────────────────────

function historyFile() {
  return path.join(HUB.dataDir, 'transfers.json')
}

function persist() {
  try {
    const list = [...transfers.values()]
      .filter((transfer) => transfer.status !== 'running')
      .sort((a, b) => (b.endedAt || b.startedAt) - (a.endedAt || a.startedAt))
      .slice(0, HISTORY_LIMIT)
      .map((transfer) => snapshotOf(transfer))
    const payload = { transfers: list }
    const store = SERVICES && SERVICES.store
    if (store && typeof store.write === 'function') {
      store.write(TRANSFERS_KEY, payload)
      return
    }
    const file = historyFile()
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = file + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8')
    fs.renameSync(tmp, file)
  } catch (error) {
    if (HUB) HUB.log('warn', '写入传输历史失败：' + (error && error.message ? error.message : String(error)))
  }
}

function normalizeHistoryItem(raw, index) {
  const source = raw && typeof raw === 'object' ? raw : {}
  const item = {
    index: Number.isFinite(Number(source.index)) ? Number(source.index) : index,
    name: String(source.name || 'file'),
    relPath: String(source.relPath || source.name || 'file'),
    remotePath: String(source.remotePath || ''),
    size: numberOr(source.size, 0),
    status: ITEM_STATUSES.has(source.status) ? source.status : 'failed',
    bytes: numberOr(source.bytes, 0)
  }
  if (source.error) item.error = String(source.error)
  return item
}

function normalizeHistory(raw) {
  if (!raw || typeof raw !== 'object') return null
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  if (!id) return null
  const items = Array.isArray(raw.items) ? raw.items.map((item, index) => normalizeHistoryItem(item, index)) : []
  let status = TERMINAL_STATUSES.has(raw.status) ? raw.status : 'failed'
  if (!TERMINAL_STATUSES.has(raw.status)) {
    // 进程重启前还在跑：一律标记失败，可重试。
    for (const item of items) {
      if (item.status === 'pending' || item.status === 'active') {
        item.status = 'failed'
        item.error = '进程重启，传输中断'
      }
    }
  }
  if (status === 'done' && items.some((item) => item.status === 'failed')) status = 'failed'
  const startedAt = Number(raw.startedAt) || Date.now()
  return {
    id,
    kind: raw.kind === 'download' ? 'download' : 'upload',
    serverId: String(raw.serverId || ''),
    status,
    items,
    totalBytes: numberOr(raw.totalBytes, items.reduce((sum, item) => sum + item.size, 0)),
    bytes: numberOr(raw.bytes, items.reduce((sum, item) => sum + item.bytes, 0)),
    renamed: numberOr(raw.renamed !== undefined ? raw.renamed : raw.renammed, 0),
    startedAt,
    endedAt: Number(raw.endedAt) || startedAt,
    paused: false,
    samples: [],
    pauseWaiters: [],
    streams: new Map(),
    current: []
  }
}

function loadHistory() {
  let value = null
  try {
    const store = SERVICES && SERVICES.store
    if (store && typeof store.read === 'function') {
      value = store.read(TRANSFERS_KEY, { transfers: [] })
    }
  } catch (error) {
    if (HUB) HUB.log('warn', '读取传输历史失败：' + (error && error.message ? error.message : String(error)))
  }
  if (!value || !Array.isArray(value.transfers)) {
    try {
      const file = historyFile()
      if (fs.existsSync(file)) value = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch (error) {
      if (HUB) HUB.log('warn', '解析传输历史失败：' + (error && error.message ? error.message : String(error)))
    }
  }
  const list = value && Array.isArray(value.transfers) ? value.transfers : []
  for (const raw of list.slice(0, HISTORY_LIMIT)) {
    const transfer = normalizeHistory(raw)
    if (!transfer) continue
    if (transfers.has(transfer.id)) continue
    transfers.set(transfer.id, transfer)
  }
  if (transfers.size) HUB.log('info', '传输历史已载入 ' + transfers.size + ' 条')
}

function createTransfer(base) {
  const transfer = {
    id: base.id,
    kind: base.kind,
    serverId: base.serverId,
    status: 'running',
    items: base.items,
    totalBytes: numberOr(base.totalBytes, base.items.reduce((sum, item) => sum + item.size, 0)),
    bytes: 0,
    renamed: numberOr(base.renamed, 0),
    startedAt: Date.now(),
    endedAt: null,
    paused: false,
    samples: [],
    pauseWaiters: [],
    streams: new Map(),
    current: []
  }
  transfers.set(transfer.id, transfer)
  return transfer
}

// ── 远程存在性 / 自动重命名 ────────────────────────────────────────────────

async function remoteExists(sftp, target) {
  try {
    await sftp.lstat(target)
    return true
  } catch (error) {
    const mapped = mapFsError(error, target)
    if (mapped.code === 'fs/not-found') return false
    throw mapped
  }
}

/**
 * 同名时自动找 `name (1).ext`、`name (2).ext` …；绝不覆盖已有文件。
 * taken 用于同批次内去重（这些目标还没真正创建）。
 */
async function uniqueRemotePath(sftp, target, taken) {
  if (!taken.has(target) && !(await remoteExists(sftp, target))) return target
  const dir = parentRemote(target)
  const name = baseNameRemote(target)
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  for (let n = 1; n <= RENAME_LIMIT; n++) {
    const candidate = joinRemote(dir, stem + ' (' + n + ')' + ext)
    if (taken.has(candidate)) continue
    if (!(await remoteExists(sftp, candidate))) return candidate
  }
  throw fail('fs/exists', '同名文件过多，无法自动重命名：' + target, { path: target })
}

// ── 上传 ───────────────────────────────────────────────────────────────────

async function uploadItem(transfer, item, req, res) {
  const remotePath = item.remotePath
  let received = 0
  let cancelled = false
  let abortReason = ''
  const holder = { stream: null }

  const controller = {
    pause() {
      try {
        req.pause()
      } catch {
        /* 忽略 */
      }
      try {
        holder.stream.pause()
      } catch {
        /* 忽略 */
      }
    },
    resume() {
      try {
        req.resume()
      } catch {
        /* 忽略 */
      }
      try {
        holder.stream.resume()
      } catch {
        /* 忽略 */
      }
    },
    cancel() {
      cancelled = true
      try {
        if (holder.stream) holder.stream.destroy(new Error('transfer cancelled'))
      } catch {
        /* 忽略 */
      }
      try {
        req.destroy()
      } catch {
        /* 忽略 */
      }
    }
  }

  transfer.streams.set(item.index, controller)
  item.status = 'active'
  item.error = undefined
  item.bytes = 0
  transfer.current = [{ index: item.index, name: item.name }]
  emitProgress(transfer, true)

  const declared = Number(req.headers['content-length'])
  const expected = numberOr(item.size, 0)

  try {
    await waitWhilePaused(transfer)
    if (cancelled || transfer.status === 'cancelled' || item.status === 'cancelled') {
      throw fail('transfer/unknown', '传输已取消', { transferId: transfer.id, index: item.index })
    }
    if (Number.isFinite(declared) && declared > 0 && expected > 0 && declared !== expected) {
      throw fail('fs/conflict', '上传长度与声明不一致（声明 ' + expected + ' 字节，实际 ' + declared + ' 字节）', {
        expected,
        actual: declared
      })
    }

    await withStreamSftp(
      SERVICES,
      transfer.serverId,
      async (sftp, context) => {
        await ensureRemoteDir(sftp, parentRemote(remotePath))
        const counter = new Transform({
          transform(chunk, _encoding, callback) {
            received += chunk.length
            item.bytes = received
            transfer.bytes += chunk.length
            recordSample(transfer)
            emitProgress(transfer)
            callback(null, chunk)
          }
        })
        const writable = sftp.createWriteStream(remotePath, { mode: 0o644, flags: 'w' })
        holder.stream = writable
        writable.on('error', () => {
          /* pipeline 会拿到错误 */
        })
        // 连接断开时立刻掐掉管道：断开后 2s 内必须失败收尾，不留悬挂句柄。
        if (context) {
          context.track(req)
          context.track(writable)
          // 只记原因、不置 cancelled：断线属于「失败」，不是用户取消；被 track 的流由
          // context.abort() 统一销毁，管道随即以错误结束。
          context.onAbort((reason) => {
            abortReason = reason || 'SSH 连接已断开'
          })
        }
        try {
          await pipeline(req, counter, writable)
        } catch (error) {
          // 半截文件不留在远端。
          try {
            await sftp.unlink(remotePath)
          } catch {
            /* 忽略 */
          }
          throw error
        }
      },
      remotePath
    )

    if (cancelled || transfer.status === 'cancelled') {
      throw fail('transfer/unknown', '传输已取消', { transferId: transfer.id, index: item.index })
    }

    item.status = 'done'
    item.bytes = received
    if (item.size !== received) {
      transfer.totalBytes += received - item.size
      item.size = received
    }
    transfer.streams.delete(item.index)
    transfer.current = []
    emitProgress(transfer, true)
    settleIfFinished(transfer)
    sendRpcValue(res, {
      ok: true,
      transferId: transfer.id,
      index: item.index,
      bytes: received,
      remotePath
    })
  } catch (error) {
    transfer.streams.delete(item.index)
    const failure = toFailure(error)
    const itemCancelled = cancelled || item.status === 'cancelled' || transfer.status === 'cancelled'
    if (itemCancelled) {
      item.status = 'cancelled'
      item.error = '已取消'
    } else if (abortReason) {
      item.status = 'failed'
      item.error = abortReason
    } else {
      item.status = 'failed'
      item.error = failure.message
    }
    transfer.bytes = Math.max(0, transfer.bytes - item.bytes)
    item.bytes = 0
    transfer.current = []
    settleIfFinished(transfer)
    persist()
    emitProgress(transfer, true)
    HUB.log('warn', '上传项失败 ' + transfer.id + '#' + item.index + '：' + failure.message)
    if (res.headersSent || res.writableEnded) {
      try {
        res.destroy()
      } catch {
        /* 忽略 */
      }
    } else {
      sendHttpFailure(
        res,
        itemCancelled
          ? { code: 'transfer/unknown', message: '传输已取消', details: { transferId: transfer.id, index: item.index } }
          : failure
      )
    }
  }
}

// ── 流式 HTTP 路由的错误响应 ───────────────────────────────────────────────
//
// RPC 通道固定 HTTP 200 + { ok:false, error }（前端按 body 判断）；但上传/下载
// 是浏览器 fetch 直连的裸流路由，失败必须给出真实的 4xx/5xx，否则用户侧只看到
// 「没反应」：网络面板里一片 200、前端等到超时。body 形状与 RPC 完全一致，
// 前端仍可统一按 {ok,error} 解析。
const HTTP_STATUS_BY_CODE = {
  'input/invalid': 400,
  'transfer/unknown': 404,
  'transfer/limit': 429,
  'ssh/not-connected': 503,
  'ssh/timeout': 504,
  'ssh/connect-failed': 502,
  'fs/not-found': 404,
  'fs/exists': 409,
  'fs/conflict': 409,
  'fs/forbidden': 403,
  'fs/too-large': 413,
  'dialog/failed': 500,
  internal: 500
}

function sendHttpFailure(res, failure) {
  const code = failure && failure.code
  const status = HTTP_STATUS_BY_CODE[code] || 500
  sendJson(res, status, { ok: false, error: failure })
}

async function handleUpload(req, res) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Cache-Control': 'no-store' })
    res.end()
    return
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { ok: false, error: { code: 'input/invalid', message: '上传只支持 POST' } })
    return
  }
  if (!isSameOrigin(req)) {
    sendJson(res, 403, { ok: false, error: { code: 'fs/forbidden', message: '跨站请求被拒绝' } })
    return
  }

  const url = parseUrl(req)
  let transfer = null
  let item = null
  try {
    transfer = getTransfer(url.searchParams.get('t'), '上传')
    if (transfer.kind !== 'upload') throw fail('transfer/unknown', '该传输不是上传任务', { transferId: transfer.id })
    const indexText = url.searchParams.get('i')
    if (indexText === null || !/^(0|[1-9]\d*)$/.test(indexText)) throw fail('input/invalid', '上传缺少有效的 i 参数')
    const index = Number(indexText)
    if (!Number.isSafeInteger(index)) throw fail('input/invalid', '上传缺少有效的 i 参数')
    item = findItem(transfer, index)
    if (transfer.status !== 'running') {
      throw fail('transfer/unknown', '传输已结束（' + transfer.status + '），请重试后再上传', { transferId: transfer.id })
    }
    if (item.status === 'done') throw fail('transfer/unknown', '该文件已经上传完成', { transferId: transfer.id, index })
    if (item.status === 'active') {
      throw fail('transfer/unknown', '该文件正在上传中', { transferId: transfer.id, index })
    }
  } catch (error) {
    try {
      req.resume()
    } catch {
      /* 忽略 */
    }
    sendHttpFailure(res, toFailure(error))
    return
  }

  await uploadItem(transfer, item, req, res)
}

// ── 下载 ───────────────────────────────────────────────────────────────────

function attachmentHeader(name) {
  const fallback = String(name || 'download').replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  return "attachment; filename=\"" + fallback + "\"; filename*=UTF-8''" + encodeURIComponent(String(name || 'download'))
}

async function downloadItem(transfer, item, req, res) {
  const remotePath = item.remotePath
  let sent = 0
  let cancelled = false
  let abortReason = ''
  const holder = { stream: null }

  const controller = {
    pause() {
      try {
        if (holder.stream) holder.stream.pause()
      } catch {
        /* 忽略 */
      }
    },
    resume() {
      try {
        if (holder.stream) holder.stream.resume()
      } catch {
        /* 忽略 */
      }
    },
    cancel() {
      cancelled = true
      try {
        if (holder.stream) holder.stream.destroy(new Error('transfer cancelled'))
      } catch {
        /* 忽略 */
      }
    }
  }

  transfer.streams.set(item.index, controller)
  item.status = 'active'
  item.error = undefined
  item.bytes = 0
  transfer.current = [{ index: item.index, name: item.name }]
  emitProgress(transfer, true)

  try {
    await waitWhilePaused(transfer)
    if (cancelled || transfer.status === 'cancelled' || item.status === 'cancelled') {
      throw fail('transfer/unknown', '传输已取消', { transferId: transfer.id, index: item.index })
    }

    await withStreamSftp(
      SERVICES,
      transfer.serverId,
      async (sftp, context) => {
        const stats = await sftp.stat(remotePath)
        if (stats && typeof stats.isDirectory === 'function' && stats.isDirectory()) {
          throw fail('fs/forbidden', '目标是目录，无法下载：' + remotePath, { path: remotePath })
        }
        const size = numberOr(stats && stats.size, item.size)
        item.size = size
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(size),
          'Content-Disposition': attachmentHeader(item.name),
          'X-Remote-Path': Buffer.from(remotePath, 'utf8').toString('base64url'),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff'
        })
        const counter = new Transform({
          transform(chunk, _encoding, callback) {
            sent += chunk.length
            item.bytes = sent
            transfer.bytes += chunk.length
            recordSample(transfer)
            emitProgress(transfer)
            callback(null, chunk)
          }
        })
        const readable = sftp.createReadStream(remotePath, { autoClose: true })
        holder.stream = readable
        readable.on('error', () => {
          /* pipeline 会拿到错误 */
        })
        // 连接断开时立刻掐掉管道，避免客户端一直挂着等数据。
        if (context) {
          context.track(res)
          context.track(readable)
          context.onAbort((reason) => {
            abortReason = reason || 'SSH 连接已断开'
          })
        }
        await pipeline(readable, counter, res)
      },
      remotePath
    )

    if (cancelled || transfer.status === 'cancelled') {
      throw fail('transfer/unknown', '传输已取消', { transferId: transfer.id, index: item.index })
    }

    item.status = 'done'
    item.bytes = sent
    if (item.size !== sent) {
      transfer.totalBytes += sent - item.size
      item.size = sent
    }
    transfer.streams.delete(item.index)
    transfer.current = []
    emitProgress(transfer, true)
    settleIfFinished(transfer)
  } catch (error) {
    transfer.streams.delete(item.index)
    const failure = toFailure(error)
    const itemCancelled = cancelled || item.status === 'cancelled' || transfer.status === 'cancelled'
    if (itemCancelled) {
      item.status = 'cancelled'
      item.error = '已取消'
    } else if (abortReason) {
      item.status = 'failed'
      item.error = abortReason
    } else if (failure.code === 'internal' && /premature close|aborted/i.test(failure.message)) {
      item.status = 'failed'
      item.error = '客户端中断了下载'
    } else {
      item.status = 'failed'
      item.error = failure.message
    }
    transfer.bytes = Math.max(0, transfer.bytes - item.bytes)
    item.bytes = 0
    transfer.current = []
    settleIfFinished(transfer)
    persist()
    emitProgress(transfer, true)
    HUB.log('warn', '下载项失败 ' + transfer.id + '#' + item.index + '：' + failure.message)
    if (res.headersSent || res.writableEnded) {
      try {
        res.destroy()
      } catch {
        /* 忽略 */
      }
    } else {
      sendHttpFailure(
        res,
        itemCancelled
          ? { code: 'transfer/unknown', message: '传输已取消', details: { transferId: transfer.id, index: item.index } }
          : failure
      )
    }
  }
}

async function handleDownload(req, res) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Cache-Control': 'no-store' })
    res.end()
    return
  }
  if (req.method !== 'GET') {
    sendJson(res, 405, { ok: false, error: { code: 'input/invalid', message: '下载只支持 GET' } })
    return
  }
  if (!isSameOrigin(req)) {
    sendJson(res, 403, { ok: false, error: { code: 'fs/forbidden', message: '跨站请求被拒绝' } })
    return
  }

  const url = parseUrl(req)
  let transfer = null
  let item = null
  try {
    transfer = getTransfer(url.searchParams.get('t'), '下载')
    if (transfer.kind !== 'download') throw fail('transfer/unknown', '该传输不是下载任务', { transferId: transfer.id })
    const index = Number(url.searchParams.get('i'))
    if (!Number.isInteger(index) || index < 0) throw fail('input/invalid', '下载缺少有效的 i 参数')
    item = findItem(transfer, index)
    if (transfer.status !== 'running') {
      throw fail('transfer/unknown', '传输已结束（' + transfer.status + '），请重试后再下载', { transferId: transfer.id })
    }
    if (item.status === 'done') throw fail('transfer/unknown', '该文件已经下载完成', { transferId: transfer.id, index })
    if (item.status === 'active') throw fail('transfer/unknown', '该文件正在下载中', { transferId: transfer.id, index })
  } catch (error) {
    sendHttpFailure(res, toFailure(error))
    return
  }

  await downloadItem(transfer, item, req, res)
}

// ── 远程目录遍历（beginDownload 用） ───────────────────────────────────────

function isDirStats(stats) {
  return !!(stats && typeof stats.isDirectory === 'function' && stats.isDirectory())
}

async function walkRemoteDir(sftp, dir, relBase, depth, out) {
  if (depth > MAX_FOLDER_DEPTH) return
  let entries
  try {
    entries = await sftp.list(dir)
  } catch (error) {
    const mapped = mapFsError(error, dir)
    if (mapped.code === 'fs/not-found' || mapped.code === 'fs/forbidden') return
    throw mapped
  }
  for (const entry of entries) {
    if (!entry || !entry.filename || entry.filename === '.' || entry.filename === '..') continue
    const childPath = joinRemote(dir, entry.filename)
    const relPath = relBase + '/' + entry.filename
    const stats = entry.attrs || entry
    if (isDirStats(stats)) {
      // 不跟随符号链接目录，避免环路。
      const isLink = typeof stats.isSymbolicLink === 'function' && stats.isSymbolicLink()
      if (isLink) continue
      await walkRemoteDir(sftp, childPath, relPath, depth + 1, out)
    } else {
      out.push({
        name: entry.filename,
        relPath,
        remotePath: childPath,
        size: numberOr(stats && stats.size, 0)
      })
    }
    if (out.length > MAX_DOWNLOAD_FILES) return
  }
}

// ── 模块装配 ───────────────────────────────────────────────────────────────

export function install(hub, services) {
  HUB = hub
  SERVICES = services
  throttleProgress = createThrottle(PROGRESS_INTERVAL_MS)
  loadHistory()

  // 上传 ------------------------------------------------------------------
  hub.rpc('transfer.beginUpload', async (payload) => {
    const serverId = requireText(payload && payload.serverId, '缺少 serverId')
    const destDir = requireAbsoluteRemotePath((payload && payload.destDir) || '')
    const entries = Array.isArray(payload && payload.entries) ? payload.entries : []
    if (entries.length === 0) throw fail('input/invalid', '没有要上传的文件')
    if (entries.length > MAX_UPLOAD_FILES) {
      throw fail('transfer/limit', '单次最多上传 ' + MAX_UPLOAD_FILES + ' 个文件', {
        maxFiles: MAX_UPLOAD_FILES,
        requested: entries.length
      })
    }
    const presetRename = payload && payload.presetRename === true
    const checkConflicts = payload && payload.checkConflicts === true
    const taken = new Set()
    const planned = []
    const conflicts = []

    await withStreamSftp(
      services,
      serverId,
      async (sftp) => {
        let dirStats = null
        try {
          dirStats = await sftp.stat(destDir)
        } catch (error) {
          throw mapFsError(error, destDir)
        }
        if (!isDirStats(dirStats)) {
          throw fail('fs/forbidden', '上传目标不是目录：' + destDir, { path: destDir })
        }
        for (const raw of entries) {
          const suppliedPath = raw && raw.relPath
          if (typeof suppliedPath !== 'string' || !suppliedPath || suppliedPath.startsWith('/') || /[\u0000-\u001f\\]/.test(suppliedPath) || suppliedPath.split('/').some((part) => !part || part === '.' || part === '..')) {
            throw fail('input/invalid', '上传路径无效', { relPath: suppliedPath })
          }
          const relPath = sanitizeRelativePath(suppliedPath)
          const baseName = baseNameRemote(relPath)
          if (!baseName) throw fail('input/invalid', '上传项缺少文件名：' + relPath)
          let remotePath = joinRemote(destDir, relPath)
          let renamed = false
          const exists = checkConflicts || presetRename ? await remoteExists(sftp, remotePath) : false
          if (exists && checkConflicts) conflicts.push({ relPath, name: baseNameRemote(remotePath), remotePath })
          if (presetRename) {
            const unique = await uniqueRemotePath(sftp, remotePath, taken)
            renamed = unique !== remotePath
            remotePath = unique
          }
          taken.add(remotePath)
          planned.push({
            relPath,
            name: baseNameRemote(remotePath),
            remotePath,
            size: numberOr(raw && raw.size, 0),
            renamed
          })
        }
      },
      destDir
    )

    if (checkConflicts && conflicts.length) {
      return { conflicts, destDir }
    }

    const transfer = createTransfer({
      id: hub.newId('upl'),
      kind: 'upload',
      serverId,
      items: planned.map((entry, index) => ({
        index,
        name: entry.name,
        relPath: entry.relPath,
        remotePath: entry.remotePath,
        size: entry.size,
        status: 'pending',
        bytes: 0
      })),
      totalBytes: planned.reduce((sum, entry) => sum + entry.size, 0),
      renamed: planned.filter((entry) => entry.renamed).length
    })

    persist()
    emitProgress(transfer, true)
    hub.log(
      'info',
      '上传任务已创建：' + transfer.id + '（' + transfer.items.length + ' 个文件 → ' + destDir +
        (transfer.renamed ? '，自动重命名 ' + transfer.renamed + ' 个' : '') + '）'
    )

    return {
      transferId: transfer.id,
      items: transfer.items.map((item) => ({
        index: item.index,
        relPath: item.relPath,
        name: item.name,
        remotePath: item.remotePath,
        renamed: planned[item.index] ? planned[item.index].renamed : false
      })),
      maxFiles: MAX_UPLOAD_FILES
    }
  })

  // 下载 ------------------------------------------------------------------
  hub.rpc('transfer.beginDownload', async (payload) => {
    const serverId = requireText(payload && payload.serverId, '缺少 serverId')
    const rawPaths = Array.isArray(payload && payload.paths) ? payload.paths : []
    if (rawPaths.length === 0) throw fail('input/invalid', '请选择要下载的文件或目录')
    const paths = rawPaths.map((entry) => requireAbsoluteRemotePath(String(entry || '')))
    const kind = payload && payload.kind === 'folder' ? 'folder' : 'files'
    const collected = []

    await withStreamSftp(
      services,
      serverId,
      async (sftp) => {
        for (const remotePath of paths) {
          let stats = null
          try {
            stats = await sftp.stat(remotePath)
          } catch (error) {
            throw mapFsError(error, remotePath)
          }
          if (isDirStats(stats)) {
            const base = baseNameRemote(remotePath) || 'root'
            await walkRemoteDir(sftp, remotePath, base, 1, collected)
          } else {
            collected.push({
              name: baseNameRemote(remotePath) || 'file',
              relPath: baseNameRemote(remotePath) || 'file',
              remotePath,
              size: numberOr(stats && stats.size, 0)
            })
          }
          if (collected.length > MAX_DOWNLOAD_FILES) {
            throw fail('transfer/limit', '单次最多下载 ' + MAX_DOWNLOAD_FILES + ' 个文件，请分批下载', {
              maxFiles: MAX_DOWNLOAD_FILES,
              collected: collected.length
            })
          }
        }
      },
      paths[0]
    )

    if (collected.length === 0) throw fail('input/invalid', '没有可下载的文件')

    const transfer = createTransfer({
      id: hub.newId('dl'),
      kind: 'download',
      serverId,
      items: collected.map((entry, index) => ({
        index,
        name: entry.name,
        relPath: entry.relPath,
        remotePath: entry.remotePath,
        size: entry.size,
        status: 'pending',
        bytes: 0
      })),
      totalBytes: collected.reduce((sum, entry) => sum + entry.size, 0),
      renamed: 0
    })

    persist()
    emitProgress(transfer, true)
    hub.log(
      'info',
      '下载任务已创建：' + transfer.id + '（' + transfer.items.length + ' 个文件，' +
        formatBytes(transfer.totalBytes) + '，kind=' + kind + '）'
    )

    return {
      transferId: transfer.id,
      items: transfer.items.map((item) => ({
        index: item.index,
        name: item.name,
        relPath: item.relPath,
        size: item.size
      })),
      total: transfer.items.length,
      totalBytes: transfer.totalBytes
    }
  })

  // 列表 ------------------------------------------------------------------
  hub.rpc('transfer.list', async () => {
    const list = [...transfers.values()]
      .sort((a, b) => {
        const aRunning = a.status === 'running' ? 1 : 0
        const bRunning = b.status === 'running' ? 1 : 0
        if (aRunning !== bRunning) return bRunning - aRunning
        return (b.endedAt || b.startedAt) - (a.endedAt || a.startedAt)
      })
      .slice(0, HISTORY_LIMIT * 2)
      .map((transfer) => snapshotOf(transfer))
    return { transfers: list }
  })

  // 取消 ------------------------------------------------------------------
  hub.rpc('transfer.cancel', async (payload) => {
    const transfer = getTransfer(payload && payload.transferId, '取消传输')
    const rawIndex = payload && payload.index
    if (rawIndex !== undefined && rawIndex !== null) {
      const index = Number(rawIndex)
      if (!Number.isInteger(index) || index < 0) throw fail('input/invalid', 'index 无效')
      const item = findItem(transfer, index)
      if (!TERMINAL_STATUSES.has(item.status)) {
        item.status = 'cancelled'
        item.error = '已取消'
        abortItem(transfer, item, 'cancelled')
      }
      if (transfer.status === 'running') {
        transfer.current = transfer.current.filter((entry) => entry.index !== index)
        settleIfFinished(transfer)
        persist()
        emitProgress(transfer, true)
      }
      return { ok: true }
    }

    for (const item of transfer.items) {
      if (TERMINAL_STATUSES.has(item.status)) continue
      item.status = 'cancelled'
      item.error = '已取消'
      abortItem(transfer, item, 'cancelled')
    }
    transfer.status = 'cancelled'
    transfer.endedAt = Date.now()
    transfer.paused = false
    transfer.current = []
    transfer.streams.clear()
    releasePauseWaiters(transfer)
    persist()
    emitProgress(transfer, true)
    hub.log('info', '传输已取消：' + transfer.id)
    return { ok: true }
  })

  // 重试 ------------------------------------------------------------------
  hub.rpc('transfer.retry', async (payload) => {
    const transfer = getTransfer(payload && payload.transferId, '重试传输')
    const retryable = transfer.items.filter((item) => item.status === 'failed' || item.status === 'cancelled')
    if (retryable.length === 0) throw fail('input/invalid', '没有需要重试的传输项', { transferId: transfer.id })
    if (transfer.status === 'running') throw fail('input/invalid', '传输仍在进行中，无法重试', { transferId: transfer.id })
    for (const item of retryable) {
      item.status = 'pending'
      item.bytes = 0
      delete item.error
    }
    transfer.streams.clear()
    transfer.samples = []
    transfer.pauseWaiters = []
    transfer.bytes = transfer.items.reduce((sum, item) => (item.status === 'done' ? sum + item.bytes : sum), 0)
    transfer.status = 'running'
    transfer.paused = false
    transfer.endedAt = null
    transfer.current = []
    persist()
    emitProgress(transfer, true)
    hub.log('info', '传输重试：' + transfer.id + '（' + retryable.length + ' 项）')
    return { transfer: snapshotOf(transfer) }
  })

  // 暂停 / 继续 -----------------------------------------------------------
  hub.rpc('transfer.pause', async (payload) => {
    const transfer = getTransfer(payload && payload.transferId, '暂停传输')
    if (transfer.status !== 'running') return { ok: true, paused: false }
    transfer.paused = !transfer.paused
    if (transfer.paused) {
      for (const controller of transfer.streams.values()) {
        try {
          controller.pause()
        } catch {
          /* 忽略 */
        }
      }
    } else {
      releasePauseWaiters(transfer)
      for (const controller of transfer.streams.values()) {
        try {
          controller.resume()
        } catch {
          /* 忽略 */
        }
      }
    }
    emitProgress(transfer, true)
    hub.log('info', '传输' + (transfer.paused ? '暂停' : '继续') + '：' + transfer.id)
    return { ok: true, paused: transfer.paused }
  })

  // 清理历史 --------------------------------------------------------------
  hub.rpc('transfer.clear', async () => {
    let removed = 0
    for (const [id, transfer] of [...transfers]) {
      if (transfer.status === 'running') continue
      transfers.delete(id)
      removed += 1
    }
    persist()
    hub.log('info', '传输历史已清理：' + removed + ' 条')
    return { ok: true }
  })

  // HTTP 流式路由 ---------------------------------------------------------
  hub.route('exact', UPLOAD_PATH, handleUpload)
  hub.route('exact', DOWNLOAD_PATH, handleDownload)

  hub.onDispose(() => {
    for (const transfer of transfers.values()) {
      if (transfer.status !== 'running') continue
      for (const item of transfer.items) {
        if (item.status === 'pending' || item.status === 'active') {
          item.status = 'cancelled'
          item.error = '宿主已退出'
          abortItem(transfer, item, 'dispose')
        }
      }
      transfer.status = 'cancelled'
      transfer.endedAt = Date.now()
      transfer.paused = false
      releasePauseWaiters(transfer)
    }
    try {
      persist()
    } catch {
      /* 忽略 */
    }
  })

  hub.log('info', 'transfers 模块就绪（upload/download 流式路由 + 7 个 RPC）')
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0
  if (n < 1024) return n + ' B'
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB'
  if (n < 1024 * 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB'
  return (n / (1024 * 1024 * 1024)).toFixed(2) + ' GB'
}
