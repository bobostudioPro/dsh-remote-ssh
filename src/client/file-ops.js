// dsh-remote-ssh — 文件操作（新建文件夹 / 重命名 / 删除 / 移动 / 权限 / 上传 / 下载）
//
// 只依赖 ui.js / api.js；供 files.js（远程文件面板）与 editor.js（下载回退）复用。
// 上传：transition.beginUpload → 8 并发 fetch(uploadUrl) → 进度/取消
// 下载：单文件 dialog.saveFile + writeLocal；多选/目录 dialog.pickDirectory + 逐项 writeLocal
import { useCallback, useEffect, useRef, useState } from './react.js'
import { e, Fragment, Btn, Checkbox, Field, Input, Modal, useConfirm, injectCss } from './ui.js'
import {
  rpc,
  errorText,
  report,
  fmtBytes,
  baseNameRemote,
  parentRemote,
  downloadUrl,
  uploadUrl
} from './api.js'
import filesCss from './styles-files.css'

injectCss('files', filesCss)

/** 上传并发度（与用户规格一致：8） */
export const UPLOAD_CONCURRENCY = 8
/** 超过这个体积的单文件下载，优先走浏览器原生下载（避免 base64 撑爆内存） */
export const MAX_LOCAL_WRITE = 50 * 1024 * 1024

// ── 通用小工具 ─────────────────────────────────────────────────────────────

/** onToast 既可能是 (level, message) 函数，也可能是 ui.js 的 toast api 对象 */
export function emitToast(onToast, level, message) {
  if (!onToast) return
  try {
    if (typeof onToast === 'function') {
      onToast(level, message)
      return
    }
    const fn = onToast[level]
    if (typeof fn === 'function') fn(message)
    else if (typeof onToast.push === 'function') onToast.push(level, message)
  } catch (error) {
    console.warn('[dsh-remote-ssh] toast 调用失败', error)
  }
}

export function isProtectedRemotePath(path, home) {
  const clean = String(path || '/').replace(/\/+$/, '') || '/'
  if (clean === '/') return true
  if (home) {
    const normalizedHome = String(home).replace(/\/+$/, '')
    if (normalizedHome && clean === normalizedHome) return true
  }
  return false
}

export function joinLocal(dir, relPath) {
  const base = String(dir || '').replace(/[\\/]+$/, '')
  const sep = base.includes('\\') ? '\\' : '/'
  const rel = String(relPath || '')
    .split(/[\\/]+/)
    .filter(Boolean)
    .join(sep)
  if (!rel) return base || sep
  return base + sep + rel
}

function bit(mode, shift) {
  return (Number(mode || 0) >> shift) & 1
}

/** 0o755 → '-rwxr-xr-x'（目录首字符 d） */
export function modeString(mode, isDir) {
  const group = (rShift, specialBit, specialChar) => {
    let out = ''
    out += bit(mode, rShift) ? 'r' : '-'
    out += bit(mode, rShift - 1) ? 'w' : '-'
    const executable = bit(mode, rShift - 2)
    if (bit(mode, specialBit)) out += executable ? specialChar : specialChar.toUpperCase()
    else out += executable ? 'x' : '-'
    return out
  }
  return (isDir ? 'd' : '-') + group(6, 11, 's') + group(3, 10, 's') + group(0, 9, 't')
}

/** '755' / '0755' → 0o755；非法返回 null */
export function parseOctal(text) {
  const clean = String(text || '').trim()
  if (!/^[0-7]{3,4}$/.test(clean)) return null
  const value = parseInt(clean, 8)
  if (!Number.isFinite(value) || value < 0 || value > 0o7777) return null
  return value
}

export function normalizeEntries(input) {
  if (!input) return []
  const list = Array.isArray(input) ? input : [input]
  const out = []
  const seen = new Set()
  for (const item of list) {
    if (!item) continue
    if (typeof item === 'string') {
      if (!seen.has(item)) {
        seen.add(item)
        out.push({ path: item, name: baseNameRemote(item), type: 'file' })
      }
      continue
    }
    const path = item.path || item.remotePath
    if (!path || seen.has(path)) continue
    seen.add(path)
    out.push({
      ...item,
      path,
      name: item.name || baseNameRemote(path),
      type: item.type || (item.isDirectory ? 'dir' : 'file')
    })
  }
  return out
}

export function normalizeUploadList(input) {
  if (!input) return []
  const raw = Array.isArray(input) ? input : typeof input.length === 'number' ? Array.from(input) : [input]
  const out = []
  for (const item of raw) {
    if (!item) continue
    const file = item.file ? item.file : item
    if (!file || typeof file.size !== 'number') continue
    out.push({
      file,
      relPath: item.relPath || item.webkitRelativePath || file.webkitRelativePath || file.name,
      size: typeof item.size === 'number' ? item.size : file.size
    })
  }
  return out
}

// ── 拖拽展开（DataTransferItem.webkitGetAsEntry）────────────────────────────

async function readAllEntries(reader) {
  const collected = []
  for (;;) {
    const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject))
    if (!batch || !batch.length) return collected
    collected.push(...batch)
  }
}

async function walkEntry(entry, prefix, out) {
  if (!entry) return
  if (entry.isFile) {
    const file = await new Promise((resolve, reject) => entry.file(resolve, reject))
    out.push({ file, relPath: prefix ? prefix + '/' + entry.name : entry.name, size: file.size })
    return
  }
  if (entry.isDirectory) {
    const dirPrefix = prefix ? prefix + '/' + entry.name : entry.name
    const reader = entry.createReader()
    let children = []
    try {
      children = await readAllEntries(reader)
    } catch (error) {
      report('file-ops', '读取拖拽目录失败', { dir: dirPrefix, message: errorText(error) })
      return
    }
    for (const child of children) await walkEntry(child, dirPrefix, out)
  }
}

/**
 * 把外部拖入的 DataTransfer 展开成 [{ file, relPath, size }]。
 * 目录用 webkitGetAsEntry 递归展开（readEntries 每次最多 100 条，这里循环取空）。
 */
export async function collectDroppedFiles(dataTransfer) {
  if (!dataTransfer) return []
  const out = []
  const items = dataTransfer.items
  if (!items || !items.length) {
    return Array.from(dataTransfer.files || []).map((file) => ({ file, relPath: file.name, size: file.size }))
  }
  const roots = []
  for (const item of Array.from(items)) {
    if (item.kind !== 'file') continue
    const entry = typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null
    if (entry) roots.push(entry)
    else {
      const file = item.getAsFile()
      if (file) out.push({ file, relPath: file.name, size: file.size })
    }
  }
  for (const root of roots) await walkEntry(root, '', out)
  return out
}

// ── base64 / 下载落盘 ──────────────────────────────────────────────────────

function bytesToBase64(bytes) {
  let binary = ''
  const step = 8192
  for (let index = 0; index < bytes.length; index += step) {
    binary += String.fromCharCode.apply(null, bytes.subarray(index, index + step))
  }
  return btoa(binary)
}

/** Blob → base64（3MB 分段，段长为 3 的倍数，可安全拼接） */
export async function blobToBase64(blob) {
  if (!blob || !blob.size) return ''
  const chunkSize = 3 * 1024 * 1024
  const parts = []
  for (let offset = 0; offset < blob.size; offset += chunkSize) {
    const buffer = await blob.slice(offset, offset + chunkSize).arrayBuffer()
    parts.push(bytesToBase64(new Uint8Array(buffer)))
  }
  return parts.join('')
}

async function fetchBlob(url) {
  const response = await fetch(url, { credentials: 'same-origin' })
  if (!response.ok) throw new Error('下载流返回 HTTP ' + response.status)
  return await response.blob()
}

async function safeCancel(transferId) {
  try {
    await rpc('transfer.cancel', { transferId })
  } catch (error) {
    /* 取消失败不影响主流程 */
  }
}

function browserDownload(url, name) {
  try {
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = name || ''
    anchor.rel = 'noopener'
    anchor.style.display = 'none'
    document.body.appendChild(anchor)
    anchor.click()
    setTimeout(() => {
      try {
        document.body.removeChild(anchor)
      } catch (error) {
        /* ignore */
      }
    }, 0)
    return true
  } catch (error) {
    report('file-ops', '浏览器下载失败', { message: errorText(error) })
    return false
  }
}

// ── 下载 ───────────────────────────────────────────────────────────────────

/**
 * 下载一个或多个远程文件/目录。
 * options: { serverId, entries, onToast, confirm, onProgress }
 *  - confirm(options) → Promise<boolean>：>50MB 单文件时询问是否改用浏览器下载
 */
export async function downloadEntries(options) {
  const { serverId, onToast, confirm, onProgress } = options || {}
  const list = normalizeEntries(options && options.entries)
  if (!serverId) {
    emitToast(onToast, 'error', '服务器未连接，无法下载')
    return
  }
  if (!list.length) {
    emitToast(onToast, 'warn', '没有选中要下载的文件')
    return
  }
  let begin = null
  try {
    begin = await rpc('transfer.beginDownload', {
      serverId,
      paths: list.map((entry) => entry.path),
      kind: list.length === 1 && list[0].type === 'dir' ? 'folder' : 'files'
    })
  } catch (error) {
    emitToast(onToast, 'error', '下载失败：' + errorText(error))
    report('file-ops', 'download begin failed', {
      serverId,
      code: error && error.code,
      message: errorText(error)
    })
    return
  }
  const items = Array.isArray(begin.items) ? begin.items : []
  if (!items.length) {
    emitToast(onToast, 'warn', '宿主没有返回可下载的条目')
    return
  }
  const transferId = begin.transferId
  const single = items.length === 1 && list.length === 1 && list[0].type !== 'dir'
  try {
    if (single) {
      const item = items[0]
      const target = await rpc('dialog.saveFile', {
        defaultName: item.name || list[0].name || baseNameRemote(list[0].path)
      })
      if (!target || target.cancelled || !target.path) {
        await safeCancel(transferId)
        emitToast(onToast, 'info', '已取消下载')
        return
      }
      const url = downloadUrl({ transferId, index: item.index })
      const blob = await fetchBlob(url)
      if (blob.size > MAX_LOCAL_WRITE) {
        let useBrowser = true
        if (typeof confirm === 'function') {
          useBrowser = await confirm({
            title: '文件较大',
            message:
              '文件大小 ' +
              fmtBytes(blob.size) +
              ' 超过 50 MB。\n\n改用浏览器直接下载（保存到系统默认下载目录）更稳妥；继续写入所选路径会占用较多内存。',
            confirmText: '浏览器下载',
            cancelText: '仍然写入'
          })
        }
        if (useBrowser) {
          const name = target.path ? baseNameRemote(target.path.replace(/\\/g, '/')) : item.name
          if (browserDownload(url, name)) {
            emitToast(onToast, 'info', '已交给浏览器下载')
            return
          }
        }
      }
      if (onProgress) onProgress({ done: 0, total: 1, name: item.name || '', bytes: 0 })
      const base64 = await blobToBase64(blob)
      await rpc('dialog.writeLocal', { path: target.path, contentBase64: base64 })
      if (onProgress) onProgress({ done: 1, total: 1, name: item.name || '', bytes: blob.size })
      emitToast(onToast, 'success', '已保存到 ' + target.path)
      report('file-ops', 'download saved', { serverId, path: target.path, bytes: blob.size })
      return
    }

    const picked = await rpc('dialog.pickDirectory', { title: '选择保存目录' })
    if (!picked || picked.cancelled || !picked.path) {
      await safeCancel(transferId)
      emitToast(onToast, 'info', '已取消下载')
      return
    }
    let done = 0
    let failed = 0
    let bytes = 0
    for (const item of items) {
      const url = downloadUrl({ transferId, index: item.index })
      try {
        const blob = await fetchBlob(url)
        const localPath = joinLocal(picked.path, item.relPath || item.name || 'download')
        const base64 = await blobToBase64(blob)
        await rpc('dialog.writeLocal', { path: localPath, contentBase64: base64 })
        done += 1
        bytes += blob.size
      } catch (error) {
        failed += 1
        report('file-ops', 'download item failed', {
          transferId,
          index: item.index,
          message: errorText(error)
        })
      }
      if (onProgress) {
        onProgress({ done, failed, total: items.length, name: item.relPath || item.name || '', bytes })
      }
    }
    if (failed) emitToast(onToast, 'warn', '下载完成 ' + done + ' 项，失败 ' + failed + ' 项')
    else emitToast(onToast, 'success', '已下载 ' + done + ' 项（' + fmtBytes(bytes) + '）到 ' + picked.path)
    report('file-ops', 'download finished', { serverId, done, failed, bytes })
  } catch (error) {
    emitToast(onToast, 'error', '下载失败：' + errorText(error))
    report('file-ops', 'download failed', { code: error && error.code, message: errorText(error) })
    await safeCancel(transferId)
  }
}

// ── 上传 ───────────────────────────────────────────────────────────────────

async function uploadOne(handle, item, entry) {
  if (!entry || !entry.file) return false
  const controller = new AbortController()
  handle.controllers.add(controller)
  try {
    const response = await fetch(uploadUrl({ transferId: handle.transferId, index: item.index }), {
      method: 'POST',
      body: entry.file,
      credentials: 'same-origin',
      signal: controller.signal,
      headers: { 'content-type': 'application/octet-stream' }
    })
    let body = null
    try {
      body = await response.json()
    } catch (error) {
      body = null
    }
    if (!body || body.ok !== true) {
      const failure = (body && body.error) || {}
      report('file-ops', 'upload item failed', {
        index: item.index,
        relPath: item.relPath,
        status: response.status,
        code: failure.code,
        message: failure.message
      })
      return false
    }
    return true
  } catch (error) {
    if (!(handle.cancelled && error && error.name === 'AbortError')) {
      report('file-ops', 'upload item error', { index: item.index, message: errorText(error) })
    }
    return false
  } finally {
    handle.controllers.delete(controller)
  }
}

// ── 权限对话框 ─────────────────────────────────────────────────────────────

const CHMOD_GROUPS = [
  { key: 'u', label: '所有者 (u)', shift: 6, special: 11, specialChar: 's' },
  { key: 'g', label: '用户组 (g)', shift: 3, special: 10, specialChar: 's' },
  { key: 'o', label: '其他 (o)', shift: 0, special: 9, specialChar: 't' }
]

function ChmodDialog({ serverId, entries, home, onClose, onDone, onToast }) {
  const list = normalizeEntries(entries)
  const first = list[0] || {}
  const [mode, setMode] = useState(() => Number(first.mode || 0) & 0o7777 || 0o644)
  const [octal, setOctal] = useState(() => (Number(first.mode || 0) & 0o7777 || 0o644).toString(8))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const applyMode = (next) => {
    const value = Number(next) & 0o7777
    setMode(value)
    setOctal(value.toString(8))
  }
  const toggleBit = (shift) => applyMode(Number(mode) ^ (1 << shift))

  const submit = async () => {
    setBusy(true)
    setError('')
    try {
      const res = await rpc('files.chmod', { serverId, paths: list.map((entry) => entry.path), mode: Number(mode) })
      const failed = res.failed || []
      if (failed.length) {
        setError('部分失败：' + failed.map((item) => (item.path ? item.path + ' ' : '') + (item.message || item.code || '失败')).slice(0, 3).join('；'))
      }
      emitToast(onToast, failed.length ? 'warn' : 'success', failed.length ? '已修改 ' + (res.changed || []).length + ' 项，' + failed.length + ' 项失败' : '已修改 ' + (res.changed || []).length + ' 项权限')
      report('file-ops', 'chmod done', { serverId, mode: Number(mode), changed: (res.changed || []).length, failed: failed.length })
      if (!failed.length) onDone && onDone()
    } catch (err) {
      setError(errorText(err))
      emitToast(onToast, 'error', '修改权限失败：' + errorText(err))
      report('file-ops', 'chmod failed', { code: err && err.code, message: errorText(err) })
    } finally {
      setBusy(false)
    }
  }

  const isDir = first.type === 'dir'
  const octalText = modeString(mode, isDir)
  const title = list.length > 1 ? '修改权限（' + list.length + ' 项）' : '修改权限（' + (first.name || baseNameRemote(first.path)) + '）'

  return e(
    Modal,
    {
      title,
      subtitle: '根目录 / 主目录不可修改',
      width: 520,
      onClose,
      footer: e(
        Fragment,
        null,
        e(Btn, { onClick: onClose }, '取消'),
        e(Btn, { variant: 'primary', disabled: busy, onClick: submit }, busy ? '应用中…' : '应用')
      )
    },
    e(
      'div',
      { className: 'lssh-chmod-wrap' },
      e(
        'div',
        { className: 'lssh-chmod-grid' },
        e('span', { className: 'lssh-chmod-label' }, ''),
        e('span', { className: 'lssh-chmod-col' }, '读'),
        e('span', { className: 'lssh-chmod-col' }, '写'),
        e('span', { className: 'lssh-chmod-col' }, '执行'),
        CHMOD_GROUPS.map((group) =>
          e(
            Fragment,
            { key: group.key },
            e('span', { className: 'lssh-chmod-label' }, group.label),
            e(
              'span',
              { className: 'lssh-chmod-cell' },
              e(Checkbox, { checked: !!bit(mode, group.shift), onChange: () => toggleBit(group.shift) })
            ),
            e(
              'span',
              { className: 'lssh-chmod-cell' },
              e(Checkbox, { checked: !!bit(mode, group.shift - 1), onChange: () => toggleBit(group.shift - 1) })
            ),
            e(
              'span',
              { className: 'lssh-chmod-cell' },
              e(Checkbox, { checked: !!bit(mode, group.shift - 2), onChange: () => toggleBit(group.shift - 2) })
            )
          )
        )
      ),
      e(
        'div',
        { className: 'lssh-chmod-special' },
        e(Checkbox, { checked: !!bit(mode, 11), onChange: () => toggleBit(11), label: 'setuid (4)' }),
        e(Checkbox, { checked: !!bit(mode, 10), onChange: () => toggleBit(10), label: 'setgid (2)' }),
        e(Checkbox, { checked: !!bit(mode, 9), onChange: () => toggleBit(9), label: 'sticky (1)' })
      ),
      e(
        'div',
        { className: 'lssh-chmod-octal' },
        e('span', { className: 'lssh-chmod-label' }, '八进制'),
        e(Input, {
          className: 'lssh-chmod-octal-input',
          value: octal,
          maxLength: 4,
          onChange: (text) => {
            setOctal(text)
            const parsed = parseOctal(text)
            if (parsed !== null) setMode(parsed)
          }
        }),
        e('span', { className: 'lssh-chmod-preview' }, octalText + '  (' + mode.toString(8) + ')')
      ),
      e(
        'div',
        { className: 'lssh-chmod-presets' },
        [0o644, 0o755, 0o600, 0o700].map((value) =>
          e(
            Btn,
            { key: value, size: 'sm', variant: mode === value ? 'soft' : 'ghost', onClick: () => applyMode(value) },
            value.toString(8)
          )
        )
      ),
      list.length ? e('div', { className: 'lssh-dlg-hint' }, '目标：' + list.slice(0, 4).map((entry) => entry.name).join('、') + (list.length > 4 ? ' 等 ' + list.length + ' 项' : '')) : null,
      error ? e('div', { className: 'lssh-dlg-error' }, error) : null
    )
  )
}

// ── 新建文件夹 / 重命名 对话框 ──────────────────────────────────────────────

function MkdirDialog({ serverId, dir, onClose, onDone, onToast }) {
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const submit = async () => {
    const value = name.trim()
    if (!value) {
      setError('请输入文件夹名称')
      return
    }
    if (value.includes('/')) {
      setError('名称不能包含 /')
      return
    }
    setBusy(true)
    setError('')
    try {
      const res = await rpc('files.mkdir', { serverId, dir, name: value })
      emitToast(onToast, 'success', '已创建 ' + (res.path || value))
      report('file-ops', 'mkdir done', { serverId, dir, name: value })
      onDone && onDone()
    } catch (err) {
      setError(errorText(err))
      if (err && err.code === 'fs/exists') emitToast(onToast, 'warn', '同名目录已存在')
      report('file-ops', 'mkdir failed', { code: err && err.code, message: errorText(err) })
    } finally {
      setBusy(false)
    }
  }

  return e(
    Modal,
    {
      title: '新建文件夹',
      subtitle: dir,
      width: 440,
      onClose,
      footer: e(
        Fragment,
        null,
        e(Btn, { onClick: onClose }, '取消'),
        e(Btn, { variant: 'primary', disabled: busy, onClick: submit }, busy ? '创建中…' : '创建')
      )
    },
    e(
      Field,
      { label: '文件夹名称', error },
      e(Input, {
        value: name,
        autoFocus: true,
        placeholder: '例如 logs',
        onChange: setName,
        onKeyDown: (event) => {
          if (event.key === 'Enter') submit()
        }
      })
    )
  )
}

function RenameDialog({ serverId, entry, onClose, onDone, onToast }) {
  const target = normalizeEntries(entry)[0] || {}
  const [name, setName] = useState(target.name || '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const submit = async () => {
    const value = name.trim()
    if (!value) {
      setError('请输入新的名称')
      return
    }
    if (value.includes('/')) {
      setError('名称不能包含 /（移动请直接拖放）')
      return
    }
    if (value === target.name) {
      onClose()
      return
    }
    setBusy(true)
    setError('')
    try {
      const res = await rpc('files.rename', { serverId, from: target.path, name: value })
      emitToast(onToast, 'success', '已重命名为 ' + (res.path || value))
      report('file-ops', 'rename done', { serverId, from: target.path, name: value })
      onDone && onDone()
    } catch (err) {
      setError(err && err.code === 'fs/exists' ? '同名文件或目录已存在' : errorText(err))
      report('file-ops', 'rename failed', { code: err && err.code, message: errorText(err) })
    } finally {
      setBusy(false)
    }
  }

  return e(
    Modal,
    {
      title: '重命名',
      subtitle: target.path,
      width: 440,
      onClose,
      footer: e(
        Fragment,
        null,
        e(Btn, { onClick: onClose }, '取消'),
        e(Btn, { variant: 'primary', disabled: busy, onClick: submit }, busy ? '保存中…' : '重命名')
      )
    },
    e(
      Field,
      { label: '新名称', error },
      e(Input, {
        value: name,
        autoFocus: true,
        onChange: setName,
        onSelect: (event) => {
          try {
            event.target.select()
          } catch (err) {
            /* ignore */
          }
        },
        onKeyDown: (event) => {
          if (event.key === 'Enter') submit()
          if (event.key === 'Escape') onClose()
        }
      })
    )
  )
}

// ── hook：文件操作聚合 ─────────────────────────────────────────────────────

/**
 * useFileOps({ serverId, home, onToast, onChanged })
 * 返回 { dialogNode, mkdir, rename, remove, move, chmod, download, upload, uploadDropped, cancelUpload, uploadState }
 */
export function useFileOps(options) {
  const settings = options || {}
  const { serverId } = settings
  const toastRef = useRef(settings.onToast)
  toastRef.current = settings.onToast
  const changedRef = useRef(settings.onChanged)
  changedRef.current = settings.onChanged
  const homeRef = useRef(settings.home)
  homeRef.current = settings.home

  const notify = useCallback((level, message) => emitToast(toastRef.current, level, message), [])
  const changed = useCallback(() => {
    try {
      if (changedRef.current) changedRef.current()
    } catch (error) {
      console.warn('[dsh-remote-ssh] onChanged 回调异常', error)
    }
  }, [])

  const [dialog, setDialog] = useState(null)
  const [uploadState, setUploadState] = useState(null)
  const uploadRef = useRef(null)
  const finishTimer = useRef(null)
  const [confirm, confirmNode] = useConfirm()

  useEffect(
    () => () => {
      if (finishTimer.current) clearTimeout(finishTimer.current)
      if (uploadRef.current) {
        uploadRef.current.cancelled = true
        for (const controller of Array.from(uploadRef.current.controllers)) {
          try {
            controller.abort()
          } catch (error) {
            /* ignore */
          }
        }
      }
    },
    []
  )

  // 新建文件夹
  const mkdir = useCallback((dir) => {
    if (!serverId) {
      notify('error', '服务器未连接')
      return
    }
    setDialog({ kind: 'mkdir', dir: dir || '/' })
  }, [serverId, notify])

  // 重命名
  const rename = useCallback((entry) => {
    const target = normalizeEntries(entry)[0]
    if (!target || !serverId) {
      notify('error', '请选择一个文件或目录')
      return
    }
    if (isProtectedRemotePath(target.path, homeRef.current)) {
      notify('error', '不能重命名根目录或主目录本身')
      return
    }
    setDialog({ kind: 'rename', entry: target })
  }, [serverId, notify])

  // 权限
  const chmod = useCallback((entries) => {
    const list = normalizeEntries(entries)
    if (!list.length || !serverId) {
      notify('warn', '请先选择要修改权限的文件')
      return
    }
    const blocked = list.filter((entry) => isProtectedRemotePath(entry.path, homeRef.current))
    if (blocked.length) {
      notify('error', '不能修改根目录 / 主目录的权限')
      return
    }
    setDialog({ kind: 'chmod', entries: list })
  }, [serverId, notify])

  // 删除（二次确认 + 保护 / 与主目录）
  const remove = useCallback(async (entries) => {
    const list = normalizeEntries(entries)
    if (!list.length || !serverId) {
      notify('warn', '请先选择要删除的文件')
      return
    }
    const blocked = list.filter((entry) => isProtectedRemotePath(entry.path, homeRef.current))
    if (blocked.length) {
      notify('error', '禁止删除根目录 / 主目录本身：' + blocked.map((entry) => entry.path).join('、'))
      return
    }
    const title = list.length > 1 ? '删除 ' + list.length + ' 项' : '删除「' + list[0].name + '」'
    const message =
      '删除后不可恢复。\n\n' +
      list.slice(0, 8).map((entry) => '· ' + entry.path).join('\n') +
      (list.length > 8 ? '\n… 其余 ' + (list.length - 8) + ' 项' : '')
    const ok = await confirm({ title, message, danger: true, confirmText: '删除', width: 460 })
    if (!ok) return
    try {
      const res = await rpc('files.remove', { serverId, paths: list.map((entry) => entry.path) })
      const failed = res.failed || []
      const removed = res.removed || []
      if (failed.length) {
        notify('warn', '已删除 ' + removed.length + ' 项，' + failed.length + ' 项失败：' + failed.slice(0, 3).map((item) => (item.message || item.code || '失败')).join('；'))
      } else {
        notify('success', '已删除 ' + removed.length + ' 项')
      }
      report('file-ops', 'remove done', { serverId, removed: removed.length, failed: failed.length })
      changed()
    } catch (error) {
      notify('error', '删除失败：' + errorText(error))
      report('file-ops', 'remove failed', { code: error && error.code, message: errorText(error) })
    }
  }, [serverId, notify, confirm, changed])

  // 批量移动（拖放用）
  const move = useCallback(async (paths, toDir) => {
    const list = (Array.isArray(paths) ? paths : [paths]).filter(Boolean)
    if (!list.length || !toDir || !serverId) return
    const invalid = list.filter((path) => toDir === path || toDir.startsWith(path.replace(/\/+$/, '') + '/'))
    if (invalid.length) {
      notify('error', '不能把目录移动到它自己或它的子目录里')
      return
    }
    if (list.every((path) => parentRemote(path) === toDir)) {
      notify('info', '已经在目标目录里了')
      return
    }
    try {
      const res = await rpc('files.move', { serverId, paths: list, toDir })
      const failed = res.failed || []
      const moved = res.moved || []
      if (failed.length) {
        notify('warn', '已移动 ' + moved.length + ' 项，' + failed.length + ' 项失败：' + failed.slice(0, 3).map((item) => item.message || item.code || '失败').join('；'))
      } else {
        notify('success', '已移动 ' + moved.length + ' 项到 ' + toDir)
      }
      report('file-ops', 'move done', { serverId, toDir, moved: moved.length, failed: failed.length })
      changed()
    } catch (error) {
      notify('error', '移动失败：' + errorText(error))
      report('file-ops', 'move failed', { code: error && error.code, message: errorText(error) })
    }
  }, [serverId, notify, changed])

  // 下载
  const download = useCallback(async (entries) => {
    await downloadEntries({
      serverId,
      entries,
      onToast: (level, message) => notify(level, message),
      confirm,
      onProgress: (progress) => {
        if (progress && progress.total > 1) notify('info', '下载中 ' + progress.done + '/' + progress.total + ' ' + (progress.name || ''))
      }
    })
  }, [serverId, notify, confirm])

  // 上传：input(FileList) / 拖拽展开后的列表 → beginUpload + 8 并发
  const upload = useCallback(async (input, destDir) => {
    if (!serverId) {
      notify('error', '服务器未连接，无法上传')
      return
    }
    if (uploadRef.current) {
      notify('warn', '已有上传任务进行中，请等待或先取消')
      return
    }
    const files = normalizeUploadList(input)
    if (!files.length) {
      notify('warn', '没有可上传的文件')
      return
    }
    const targetDir = destDir || '/'
    const totalBytes = files.reduce((sum, item) => sum + (item.size || 0), 0)
    setUploadState({
      phase: 'begin',
      label: '上传到 ' + targetDir,
      total: files.length,
      done: 0,
      failed: 0,
      bytes: 0,
      totalBytes,
      cancelled: false,
      renamed: 0
    })
    let begin = null
    try {
      begin = await rpc('transfer.beginUpload', {
        serverId,
        destDir: targetDir,
        entries: files.map((item) => ({ relPath: item.relPath, size: item.size })),
        presetRename: true
      })
    } catch (error) {
      setUploadState(null)
      notify('error', '上传失败：' + errorText(error))
      report('file-ops', 'upload begin failed', { code: error && error.code, message: errorText(error) })
      return
    }
    const items = Array.isArray(begin.items) ? begin.items.slice() : []
    if (!items.length) {
      setUploadState(null)
      notify('warn', '宿主没有返回可上传的条目')
      return
    }
    const renamed = items.filter((item) => item.renamed).length
    const handle = { transferId: begin.transferId, cancelled: false, controllers: new Set() }
    uploadRef.current = handle
    let done = 0
    let failed = 0
    let bytes = 0
    const pushState = () => {
      setUploadState({
        phase: 'running',
        label: '上传到 ' + targetDir,
        total: items.length,
        done,
        failed,
        bytes,
        totalBytes,
        cancelled: handle.cancelled,
        renamed
      })
    }
    pushState()
    if (renamed) notify('info', '有 ' + renamed + ' 个同名文件已由宿主自动重命名')
    // 宿主可能拒收/跳过部分条目导致 index 与本地数组错位，优先按 relPath 匹配
    const byRelPath = new Map()
    for (const file of files) {
      if (file.relPath && !byRelPath.has(file.relPath)) byRelPath.set(file.relPath, file)
    }
    const resolveEntry = (item) => (item.relPath && byRelPath.get(item.relPath)) || files[item.index] || null
    const queue = items.sort((a, b) => a.index - b.index)
    const limit = Math.max(1, Math.min(UPLOAD_CONCURRENCY, queue.length))
    report('file-ops', 'upload begin', { serverId, destDir: targetDir, files: files.length, renamed, transferId: begin.transferId })

    await new Promise((resolve) => {
      let active = 0
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        resolve()
      }
      const pump = () => {
        if (handle.cancelled) {
          if (active === 0) finish()
          return
        }
        while (active < limit && queue.length) {
          const item = queue.shift()
          const entry = resolveEntry(item)
          active += 1
          uploadOne(handle, item, entry)
            .then((ok) => {
              if (ok) {
                done += 1
                bytes += entry ? entry.size || 0 : 0
              } else {
                failed += 1
              }
            })
            .catch(() => {
              failed += 1
            })
            .then(() => {
              active -= 1
              pushState()
              if (!queue.length && active === 0) finish()
              else pump()
            })
        }
        if (!queue.length && active === 0) finish()
      }
      pump()
    })

    uploadRef.current = null
    const cancelled = handle.cancelled
    const phase = cancelled ? 'cancelled' : failed > 0 ? 'failed' : 'done'
    setUploadState({
      phase,
      label: '上传到 ' + targetDir,
      total: items.length,
      done,
      failed,
      bytes,
      totalBytes,
      cancelled,
      renamed
    })
    if (phase === 'done') notify('success', '上传完成：' + done + ' 个文件（' + fmtBytes(bytes) + '）')
    else if (phase === 'failed') notify('warn', '上传结束：成功 ' + done + '，失败 ' + failed)
    else notify('info', '上传已取消：完成 ' + done + '/' + items.length)
    report('file-ops', 'upload finished', { transferId: begin.transferId, done, failed, cancelled })
    changed()
    if (finishTimer.current) clearTimeout(finishTimer.current)
    finishTimer.current = setTimeout(() => setUploadState(null), 6000)
  }, [serverId, notify, changed])

  const uploadDropped = useCallback(async (dataTransfer, destDir) => {
    try {
      const list = await collectDroppedFiles(dataTransfer)
      if (!list.length) {
        notify('warn', '没有识别到可上传的文件')
        return
      }
      await upload(list, destDir)
    } catch (error) {
      notify('error', '读取拖入文件失败：' + errorText(error))
      report('file-ops', 'drop collect failed', { message: errorText(error) })
    }
  }, [upload, notify])

  const cancelUpload = useCallback(async () => {
    const handle = uploadRef.current
    if (!handle) return
    handle.cancelled = true
    for (const controller of Array.from(handle.controllers)) {
      try {
        controller.abort()
      } catch (error) {
        /* ignore */
      }
    }
    try {
      await rpc('transfer.cancel', { transferId: handle.transferId })
    } catch (error) {
      report('file-ops', 'cancel upload failed', { message: errorText(error) })
    }
    notify('info', '正在取消上传…')
  }, [notify])

  const dialogNode =
    dialog && dialog.kind === 'mkdir'
      ? e(MkdirDialog, {
          serverId,
          dir: dialog.dir,
          onToast: notify,
          onClose: () => setDialog(null),
          onDone: () => {
            setDialog(null)
            changed()
          }
        })
      : dialog && dialog.kind === 'rename'
        ? e(RenameDialog, {
            serverId,
            entry: dialog.entry,
            onToast: notify,
            onClose: () => setDialog(null),
            onDone: () => {
              setDialog(null)
              changed()
            }
          })
        : dialog && dialog.kind === 'chmod'
          ? e(ChmodDialog, {
              serverId,
              entries: dialog.entries,
              home: homeRef.current,
              onToast: notify,
              onClose: () => setDialog(null),
              onDone: () => {
                setDialog(null)
                changed()
              }
            })
          : null

  return {
    dialogNode: e(Fragment, null, dialogNode, confirmNode),
    mkdir,
    rename,
    remove,
    move,
    chmod,
    download,
    upload,
    uploadDropped,
    cancelUpload,
    uploadState
  }
}
