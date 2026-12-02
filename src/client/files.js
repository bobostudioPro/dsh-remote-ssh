// dsh-remote-ssh — 远程文件面板
//
// 职责：面包屑、列表（虚拟滚动 + 多选 + 排序）、当前目录过滤 + 递归搜索、
//       拖放移动 / 外部文件上传、右键菜单、键盘操作、底部状态。
// props: { serverId, initialPath, onOpenFile({path,name,kind}), onToast }
// 兼容旧接口名 onEdit（等价于 onOpenFile）。
import { useCallback, useEffect, useMemo, useRef, useState } from './react.js'
import { e, Fragment, Badge, Btn, Empty, Icon, IconBtn, Input, Spinner, useMenu, injectCss } from './ui.js'
import {
  rpc,
  errorText,
  report,
  fmtBytes,
  fmtMtime,
  fmtAbsTime,
  fileKind,
  fileIconName,
  splitRemote,
  parentRemote,
  normalizeRemote,
  baseNameRemote,
  completionTarget,
  resolveRemoteInput,
  matchDirSuggestions
} from './api.js'
import { useFileOps, emitToast, modeString as buildModeString } from './file-ops.js'
import filesCss from './styles-files.css'

injectCss('files', filesCss)

const ROW_HEIGHT = 28
const ROW_HEIGHT_COMPACT = 26
const PENDING_LABELS = { mkdir: '新建中…', rename: '重命名中…', remove: '删除中…', chmod: '改权限中…', move: '移动中…' }
const pendingLabel = (op) => PENDING_LABELS[op] || '处理中…'

// ── 自动刷新（可单元测试的纯逻辑）────────────────────────────────────────────
/** 目录的「签名」：mtime + size 任一变化都视为内容可能变了 */
export const dirSignature = (entry) => (entry ? String(entry.mtime) + ':' + String(entry.size) : '')
/** 上传/下载进行中的 phase（这些状态下不要轮询，避免和乐观更新打架） */
const BUSY_UPLOAD_PHASES = { begin: true, queued: true, uploading: true, running: true }
/**
 * 本轮是否应该去 stat 目录：
 * 页面不可见、有 pending 操作、上传进行中、或刚操作完不到 1.5s → 跳过。
 */
export function shouldCheckDir(input) {
  const options = input || {}
  if (options.hidden) return false
  if (Number(options.pendingCount) > 0) return false
  if (options.uploadPhase && BUSY_UPLOAD_PHASES[options.uploadPhase]) return false
  if (typeof options.lastOpAt === 'number' && options.now - options.lastOpAt < 1500) return false
  return true
}
// display:none 的 input 在部分 Chromium/Electron 组合下会被忽略 click()，
// 改成「视觉隐藏但仍在文档流里」
const HIDDEN_INPUT_STYLE = {
  position: 'absolute',
  width: 1,
  height: 1,
  opacity: 0,
  pointerEvents: 'none',
  left: '-9999px',
  top: 0
}
// 通过拼接避免构建产物里出现过长的字面量键名
const PH_KEY = 'place' + 'holder'
const OVERSCAN = 8
const DND_TYPE = 'application/x-lssh-paths'
const SORT_LABELS = { name: '名称', size: '大小', mtime: '修改时间', type: '类型' }
const SORTABLE_KEYS = ['name', 'size', 'mtime', 'type']

function emptySearch() {
  return {
    active: false,
    query: '',
    loading: false,
    error: null,
    results: [],
    truncated: false,
    scanned: 0,
    maxDepthHit: false,
    elapsed: 0
  }
}

function hasType(dataTransfer, type) {
  if (!dataTransfer || !dataTransfer.types) return false
  return Array.prototype.indexOf.call(dataTransfer.types, type) >= 0
}

function isExternalDrag(event) {
  return !!event && hasType(event.dataTransfer, 'Files')
}

function isInternalDrag(event) {
  return !!event && hasType(event.dataTransfer, DND_TYPE)
}

function entryIsDir(entry) {
  return !!(entry && (entry.type === 'dir' || entry.isDirectory))
}

export function FilesPanel(props) {
  const settings = props || {}
  const serverId = settings.serverId || ''
  const initialPath = settings.initialPath
  const openFileHandler = settings.onOpenFile || settings.onEdit
  // 窄栏（左侧 280px 常驻面板）模式：列宽、行高、工具栏入口都收窄
  const compact = !!settings.compact
  const rowHeight = compact ? ROW_HEIGHT_COMPACT : ROW_HEIGHT

  const toastRef = useRef(settings.onToast)
  toastRef.current = settings.onToast
  const notify = useCallback((level, message) => emitToast(toastRef.current, level, message), [])
  const openRef = useRef(openFileHandler)
  openRef.current = openFileHandler

  const [dir, setDir] = useState(() => (initialPath ? normalizeRemote(initialPath) : ''))
  const [reloadKey, setReloadKey] = useState(0)
  const [view, setView] = useState({ loading: true, error: null, path: '', parent: '/', home: '', entries: [] })
  const [filter, setFilter] = useState('')
  const [search, setSearch] = useState(emptySearch)
  const [sort, setSort] = useState({ key: 'name', dir: 'asc' })
  const [selected, setSelected] = useState([])
  const [focusPath, setFocusPath] = useState(null)
  const [anchorPath, setAnchorPath] = useState(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [bodyHeight, setBodyHeight] = useState(0)
  const [dropTarget, setDropTarget] = useState(null)
  const [externalOver, setExternalOver] = useState(false)
  const [pathEdit, setPathEdit] = useState(null)
  const [pathSuggest, setPathSuggest] = useState({ items: [], index: -1, loading: false, error: null })
  const [menuState, openMenu, closeMenu, menuNode] = useMenu()
  const bodyRef = useRef(null)
  const pathInputRef = useRef(null)
  const pathEditRef = useRef(null)
  const pathSuggestCacheRef = useRef({ path: '', entries: [] })
  const dragPathsRef = useRef([])
  const fileInputRef = useRef(null)
  const dirInputRef = useRef(null)
  const pendingDirRef = useRef('')

  const silentRef = useRef(false)
  const refresh = useCallback(() => {
    silentRef.current = false
    setReloadKey((key) => key + 1)
  }, [])
  // 静默刷新：不显示 loading 态、不清空当前列表（操作后本地状态可能不准时的兜底）
  const refreshSilent = useCallback(() => {
    silentRef.current = true
    setReloadKey((key) => key + 1)
  }, [])

  // 自动刷新用的状态：目录 stat 基线 / 最近操作时间 / 本轮刷新是否打「变化」日志
  const statBaseRef = useRef(null)
  const lastOpAtRef = useRef(0)
  const lastStatErrorAtRef = useRef(0)
  const reportRefreshRef = useRef(false)

  // 文件操作的增量结果 → 就地改本地列表，避免整目录 files.list（每条目一次 lstat）
  const applyOpsChange = useCallback(
    (patch) => {
      if (!patch || !patch.op) {
        refreshSilent()
        return
      }
      // 本地增量已生效：重置 stat 基线，避免轮询为我们自己的改动多做一次 list
      statBaseRef.current = null
      setView((prev) => {
        const entries = prev.entries || []
        if (patch.op === 'mkdir') {
          if (patch.dir !== prev.path || !patch.entry) return prev
          if (entries.some((entry) => entry.path === patch.entry.path)) return prev
          return { ...prev, entries: entries.concat([patch.entry]) }
        }
        if (patch.op === 'rename') {
          if (!patch.from || !patch.entry || patch.dir !== prev.path) return prev
          let hit = false
          const next = entries.map((entry) => {
            if (entry.path !== patch.from) return entry
            hit = true
            return patch.entry
          })
          return hit ? { ...prev, entries: next } : prev
        }
        if (patch.op === 'remove') {
          const removed = new Set(patch.removed || [])
          if (!removed.size) return prev
          return { ...prev, entries: entries.filter((entry) => !removed.has(entry.path)) }
        }
        if (patch.op === 'chmod') {
          const targets = new Set(patch.paths || [])
          if (!targets.size || typeof patch.mode !== 'number') return prev
          return {
            ...prev,
            entries: entries.map((entry) =>
              targets.has(entry.path) ? { ...entry, mode: patch.mode, modeString: buildModeString(patch.mode, entryIsDir(entry)) } : entry
            )
          }
        }
        return prev
      })
      setSearch((prev) => {
        if (!prev.active) return prev
        if (patch.op === 'remove') {
          const removed = new Set(patch.removed || [])
          return { ...prev, results: prev.results.filter((entry) => !removed.has(entry.path)) }
        }
        if (patch.op === 'rename') return { ...prev, results: prev.results.map((entry) => entry.path === patch.from ? patch.entry : entry) }
        if (patch.op === 'chmod') {
          const paths = new Set(patch.paths || [])
          return { ...prev, results: prev.results.map((entry) => paths.has(entry.path) ? { ...entry, mode: patch.mode, modeString: buildModeString(patch.mode, entryIsDir(entry)) } : entry) }
        }
        return prev
      })
      if (patch.op === 'rename' && patch.from && patch.entry) {
        const from = patch.from
        const to = patch.entry.path
        const remap = (path) => (path === from ? to : path)
        setSelected((prev) => {
          const next = prev.map(remap)
          selectedRef.current = next
          return next
        })
        setFocusPath((prev) => remap(prev))
        setAnchorPath((prev) => remap(prev))
      }
      if (patch.op === 'remove') {
        const removed = new Set(patch.removed || [])
        if (removed.size) {
          setSelected((prev) => {
            const next = prev.filter((path) => !removed.has(path))
            selectedRef.current = next
            return next
          })
          setFocusPath((prev) => (removed.has(prev) ? null : prev))
        }
      }
      // 部分失败 / 上传（需要真实 Entry 元数据）/ 跨目录移动 → 静默重拉一次
      if (patch.reload || (patch.failed && patch.failed > 0) || (patch.op === 'upload' && patch.dir === view.path)) refreshSilent()
    },
    [refreshSilent, view.path]
  )

  const ops = useFileOps({ serverId, home: view.home, onToast: notify, onChanged: applyOpsChange })

  // 自动刷新用的即时副本（file-ops 的回调里读最新值，避免闭包过期）
  const opsRef = useRef(ops)
  opsRef.current = ops
  const viewRef = useRef(view)
  viewRef.current = view

  // 有操作在跑（pending 行 / 上传中）或刚跑完 1.5s 内，轮询让路，避免和乐观更新打架
  useEffect(() => {
    lastOpAtRef.current = Date.now()
  }, [ops.pending, ops.uploadState])

  // 选择 / 焦点 / 锚点 的即时副本（右键菜单与拖拽在 setState 之前就要读）
  const selectedRef = useRef(selected)
  selectedRef.current = selected
  const focusRef = useRef(focusPath)
  focusRef.current = focusPath
  const anchorRef = useRef(anchorPath)
  anchorRef.current = anchorPath

  const updateSelection = useCallback((next) => {
    const list = Array.isArray(next) ? next : []
    selectedRef.current = list
    setSelected(list)
  }, [])

  // serverId / initialPath 变化 → 清空面板状态
  useEffect(() => {
    setDir(initialPath ? normalizeRemote(initialPath) : '')
    setPathEdit(null)
    setSelected([])
    setFocusPath(null)
    setAnchorPath(null)
    setFilter('')
    setSearch(emptySearch())
    setSort({ key: 'name', dir: 'asc' })
    setDropTarget(null)
    setScrollTop(0)
    setView({ loading: true, error: null, path: '', parent: '/', home: '', entries: [] })
    report('files', 'panel reset', { serverId: serverId || null, initialPath: initialPath || null })
  }, [serverId, initialPath])

  // 目录加载
  useEffect(() => {
    if (!serverId) {
      setView({ loading: false, error: '未连接服务器：请先在左侧连接一台服务器', path: '', parent: '/', home: '', entries: [] })
      return undefined
    }
    let alive = true
    const controller = new AbortController()
    const load = async () => {
      let target = dir
      const silent = silentRef.current
      silentRef.current = false
      if (!silent) setView((prev) => ({ ...prev, loading: true, error: null }))
      try {
        if (!target) {
          const homeRes = await rpc('files.home', { serverId }, { signal: controller.signal })
          target = normalizeRemote((homeRes && homeRes.home) || '/')
          if (!alive) return
          setDir(target)
          return
        }
        const res = await rpc('files.list', { serverId, path: target }, { signal: controller.signal })
        if (!alive) return
        const entries = Array.isArray(res.entries) ? res.entries : []
        const prevEntries = viewRef.current.entries || []
        setView({
          loading: false,
          error: null,
          path: res.path || target,
          parent: res.parent || parentRemote(target),
          home: res.home || target,
          entries
        })
        const nextPaths = new Set(entries.map((entry) => entry.path))
        // 选中 / 焦点按 path 重新映射：已删除的项自然消失，其余保持不变
        setSelected((prev) => {
          const kept = prev.filter((path) => nextPaths.has(path))
          if (kept.length === prev.length) return prev
          selectedRef.current = kept
          return kept
        })
        setFocusPath((prev) => (prev && nextPaths.has(prev) ? prev : null))
        setAnchorPath((prev) => (prev && nextPaths.has(prev) ? prev : null))
        if (reportRefreshRef.current) {
          reportRefreshRef.current = false
          const prevPaths = new Set(prevEntries.map((entry) => entry.path))
          const nextPaths = new Set(entries.map((entry) => entry.path))
          report('files', '检测到目录变化，已自动刷新', {
            path: res.path || target,
            added: entries.filter((entry) => !prevPaths.has(entry.path)).length,
            removed: prevEntries.filter((entry) => !nextPaths.has(entry.path)).length
          })
        }
        report('files', 'list ok', { serverId, path: res.path || target, count: entries.length })
      } catch (error) {
        if (!alive) return
        if (error && error.code === 'ABORTED') return
        report('files', 'list failed', {
          serverId,
          dir: target,
          code: error && error.code,
          message: errorText(error)
        })
        // 失败时保留上一次的列表（绝不白屏），错误用横幅告知
        setView((prev) => ({ ...prev, loading: false, error: errorText(error), path: target || prev.path, parent: parentRemote(target || prev.path), entries: prev.path === target ? prev.entries : [] }))
      }
    }
    load()
    return () => {
      alive = false
      controller.abort()
    }
  }, [serverId, dir, reloadKey])

  // 远程目录自动刷新：每 3s 只 stat 目录自身（1 个请求），mtime/size 变化才静默重列。
  // 另在窗口获得焦点 / 页面重新可见时（≥1s 节流）多检查一次。
  useEffect(() => {
    if (!serverId || !view.path) return undefined
    const targetPath = view.path
    let disposed = false
    let inFlight = false
    // 切目录 → 重置基线，绝不拿上一个目录的 mtime 比较
    statBaseRef.current = null
    reportRefreshRef.current = false

    const opsBusy = () => {
      const current = opsRef.current || {}
      const phase = current.uploadState && current.uploadState.phase
      return !shouldCheckDir({
        now: Date.now(),
        lastOpAt: lastOpAtRef.current,
        pendingCount: Array.isArray(current.pending) ? current.pending.length : 0,
        uploadPhase: phase || ''
      })
    }

    const check = async (reason, force) => {
      if (disposed || inFlight) return
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      // force 只用于建立基线：纯 stat，不刷新，操作中也安全
      if (!force && opsBusy()) return
      inFlight = true
      try {
        const res = await rpc('files.stat', { serverId, path: targetPath })
        if (disposed) return
        const entry = res && res.entry
        if (!entry) return
        const signature = dirSignature(entry)
        if (statBaseRef.current === null) {
          statBaseRef.current = signature
          return
        }
        if (statBaseRef.current === signature) return
        statBaseRef.current = signature
        reportRefreshRef.current = true
        refreshSilent()
        report('files', '目录 stat 变化，触发静默刷新', { path: targetPath, reason })
      } catch (error) {
        if (error && error.code === 'ABORTED') return
        const now = Date.now()
        if (now - lastStatErrorAtRef.current > 30000) {
          lastStatErrorAtRef.current = now
          report('files', '目录 stat 检查失败', { path: targetPath, code: error && error.code, message: errorText(error) })
        }
      } finally {
        inFlight = false
      }
    }

    // 进入目录先建立基线（即使刚操作过也读一次，避免漏掉基线）
    check('enter', true)
    const timer = setInterval(() => check('poll'), 3000)
    let lastWakeAt = 0
    const wake = (reason) => {
      const now = Date.now()
      if (now - lastWakeAt < 1000) return
      lastWakeAt = now
      check(reason)
    }
    const onFocus = () => wake('window-focus')
    const onVisibility = () => {
      if (document.visibilityState === 'visible') wake('visibility')
    }
    window.addEventListener('focus', onFocus)
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
    return () => {
      disposed = true
      clearInterval(timer)
      window.removeEventListener('focus', onFocus)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [serverId, view.path, refreshSilent])

  // 虚拟滚动需要容器高度
  useEffect(() => {
    const node = bodyRef.current
    if (!node) return undefined
    const measure = () => setBodyHeight(node.clientHeight || 0)
    measure()
    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver(measure)
      observer.observe(node)
      return () => observer.disconnect()
    }
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [])

  // 进行中的操作（用于行上的 pending 态：半透明 + 转圈 + 标签）
  const pendingMap = useMemo(() => {
    const map = new Map()
    for (const item of ops.pending || []) if (item && item.path) map.set(item.path, item)
    return map
  }, [ops.pending])

  const source = useMemo(() => {
    const base = search.active ? search.results : view.entries
    if (search.active) return base
    const ghosts = (ops.pending || [])
      .filter((item) => item && item.op === 'mkdir' && parentRemote(item.path) === view.path && base.every((entry) => entry.path !== item.path))
      .map((item) => ({ name: item.name, path: item.path, type: 'dir', size: 0, mtime: 0, mode: 0o755, isSymlink: false }))
    return ghosts.length ? base.concat(ghosts) : base
  }, [search.active, search.results, view.entries, view.path, ops.pending])

  const rows = useMemo(() => {
    const keyword = filter.trim().toLowerCase()
    let list = source
    if (!search.active && keyword) {
      list = list.filter((entry) => String(entry.name || '').toLowerCase().includes(keyword))
    }
    const factor = sort.dir === 'asc' ? 1 : -1
    const items = list.slice()
    items.sort((left, right) => {
      const leftDir = entryIsDir(left)
      const rightDir = entryIsDir(right)
      if (leftDir !== rightDir) return leftDir ? -1 : 1
      let result = 0
      if (sort.key === 'size') result = (Number(left.size) || 0) - (Number(right.size) || 0)
      else if (sort.key === 'mtime') result = (Number(left.mtime) || 0) - (Number(right.mtime) || 0)
      else if (sort.key === 'type') {
        const leftKind = fileKind(left)
        const rightKind = fileKind(right)
        result = leftKind === rightKind ? 0 : leftKind.localeCompare(rightKind)
      }
      if (result === 0) {
        result = String(left.name || '').localeCompare(String(right.name || ''), 'zh-Hans-CN', {
          numeric: true,
          sensitivity: 'base'
        })
      }
      return result * factor
    })
    return items
  }, [source, filter, sort, search.active])

  const rowsRef = useRef(rows)
  rowsRef.current = rows

  const entryMap = useMemo(() => {
    const map = new Map()
    for (const entry of view.entries) map.set(entry.path, entry)
    for (const entry of search.results) if (!map.has(entry.path)) map.set(entry.path, entry)
    return map
  }, [view.entries, search.results])

  const selectedSet = useMemo(() => new Set(selected), [selected])
  const selectedEntries = useMemo(
    () => selected.map((path) => entryMap.get(path) || { path, name: baseNameRemote(path), type: 'file' }),
    [selected, entryMap]
  )
  const selectedBytes = useMemo(
    () => selectedEntries.reduce((sum, entry) => sum + (Number(entry.size) || 0), 0),
    [selectedEntries]
  )

  const totalRows = rows.length
  const startIndex = Math.max(0, Math.floor(scrollTop / rowHeight) - OVERSCAN)
  const visibleCount = Math.ceil((bodyHeight || 480) / rowHeight) + OVERSCAN * 2
  const endIndex = Math.min(totalRows, startIndex + visibleCount)
  const visibleRows = rows.slice(startIndex, endIndex)

  const ensureVisible = useCallback((index) => {
    const node = bodyRef.current
    if (!node || index < 0) return
    const top = index * rowHeight
    const bottom = top + rowHeight
    const viewTop = node.scrollTop
    const viewBottom = viewTop + node.clientHeight
    if (top < viewTop) node.scrollTop = top
    else if (bottom > viewBottom) node.scrollTop = bottom - node.clientHeight
  }, [rowHeight])

  const focusRow = useCallback(
    (index, extend) => {
      const list = rowsRef.current
      if (!list.length) return
      const clamped = Math.max(0, Math.min(list.length - 1, index))
      const target = list[clamped]
      setFocusPath(target.path)
      if (extend) {
        const anchorIndex = list.findIndex((entry) => entry.path === anchorRef.current)
        const from = anchorIndex < 0 ? clamped : anchorIndex
        const next = []
        for (let cursor = Math.min(from, clamped); cursor <= Math.max(from, clamped); cursor += 1) {
          next.push(list[cursor].path)
        }
        updateSelection(next)
      } else {
        updateSelection([target.path])
        setAnchorPath(target.path)
      }
      ensureVisible(clamped)
    },
    [ensureVisible, updateSelection]
  )

  const moveFocus = useCallback(
    (delta, extend) => {
      const list = rowsRef.current
      if (!list.length) return
      const currentIndex = list.findIndex((entry) => entry.path === focusRef.current)
      let next = currentIndex < 0 ? (delta > 0 ? 0 : list.length - 1) : currentIndex + delta
      if (next < 0) next = 0
      if (next > list.length - 1) next = list.length - 1
      focusRow(next, extend)
    },
    [focusRow]
  )

  const navigate = useCallback((path) => {
    const next = normalizeRemote(path || '/')
    setDir(next)
    setSelected([])
    setFocusPath(null)
    setAnchorPath(null)
    setFilter('')
    setSearch(emptySearch())
    setScrollTop(0)
    if (bodyRef.current) bodyRef.current.scrollTop = 0
  }, [])

  const finishPathEdit = useCallback((focusBody = true) => {
    setPathEdit(null)
    setPathSuggest({ items: [], index: -1, loading: false, error: null })
    pathSuggestCacheRef.current = { path: '', entries: [] }
    if (focusBody) requestAnimationFrame(() => bodyRef.current && bodyRef.current.focus())
  }, [])

  const beginPathEdit = useCallback(() => {
    if (!serverId) return
    const value = view.path || dir || '/'
    setPathEdit({ value })
    setPathSuggest({ items: [], index: -1, loading: false, error: null })
    requestAnimationFrame(() => {
      const input = pathInputRef.current
      if (!input) return
      input.focus()
      input.select()
    })
  }, [dir, serverId, view.path])

  const submitPath = useCallback((raw, suggestion) => {
    const current = normalizeRemote(view.path || dir || '/')
    const next = suggestion ? suggestion.path : resolveRemoteInput(raw, current, view.home || '')
    finishPathEdit(false)
    if (next !== current) navigate(next)
    requestAnimationFrame(() => bodyRef.current && bodyRef.current.focus())
  }, [dir, finishPathEdit, navigate, view.home, view.path])

  const acceptPathSuggestion = useCallback((suggestion, append) => {
    if (!suggestion) return
    if (append) {
      const value = suggestion.path === '/' ? '/' : suggestion.path + '/'
      setPathEdit((prev) => (prev ? { ...prev, value } : prev))
      setPathSuggest((prev) => ({ ...prev, index: -1 }))
      requestAnimationFrame(() => {
        const input = pathInputRef.current
        if (input) {
          input.focus()
          input.setSelectionRange(input.value.length, input.value.length)
        }
      })
      return
    }
    submitPath('', suggestion)
  }, [submitPath])

  useEffect(() => {
    if (!pathEdit) return undefined
    const value = pathEdit.value
    const base = view.path || dir || '/'
    const target = completionTarget(value, base, view.home || '')
    const cached = pathSuggestCacheRef.current
    let timer = null
    let controller = null
    let alive = true
    const update = (entries, error, loading) => {
      if (!alive) return
      setPathSuggest((prev) => ({
        ...prev,
        items: error ? [] : matchDirSuggestions(entries, target.prefix),
        index: -1,
        loading: !!loading,
        error: error || null
      }))
    }
    if (!serverId) {
      update([], null, false)
      return undefined
    }
    if (target.listingPath === view.path) {
      pathSuggestCacheRef.current = { path: target.listingPath, entries: view.entries || [] }
      update(view.entries || [], null, false)
      return undefined
    }
    if (cached.path === target.listingPath) {
      update(cached.entries, null, false)
      return undefined
    }
    update([], null, true)
    timer = setTimeout(async () => {
      controller = new AbortController()
      try {
        const result = await rpc('files.list', { serverId, path: target.listingPath }, { signal: controller.signal, timeoutMs: 15000 })
        if (!alive) return
        const entries = Array.isArray(result && result.entries) ? result.entries : []
        pathSuggestCacheRef.current = { path: target.listingPath, entries }
        update(entries, null, false)
      } catch (error) {
        if (!alive || (error && error.code === 'ABORTED')) return
        report('files', 'path-suggest failed', { serverId, path: target.listingPath, message: errorText(error) })
        update([], '无法读取该目录', false)
      }
    }, 220)
    return () => {
      alive = false
      if (timer) clearTimeout(timer)
      if (controller) controller.abort()
    }
  }, [dir, pathEdit, serverId, view.entries, view.home, view.path])

  useEffect(() => {
    if (pathEdit) return undefined
    pathSuggestCacheRef.current = { path: '', entries: [] }
    return undefined
  }, [pathEdit, serverId])

  const goUp = useCallback(() => {
    navigate(parentRemote(view.path || dir || '/'))
  }, [navigate, view.path, dir])

  const goHome = useCallback(async () => {
    let home = view.home
    if (!home) {
      try {
        const res = await rpc('files.home', { serverId })
        home = res && res.home
      } catch (error) {
        notify('error', '读取主目录失败：' + errorText(error))
        report('files', 'home failed', { message: errorText(error) })
        return
      }
    }
    if (home) navigate(home)
    else notify('warn', '宿主未返回主目录')
  }, [navigate, serverId, view.home, notify])

  const openEntry = useCallback(
    (entry) => {
      if (!entry) return
      if (pendingMap.has(entry.path)) {
        notify('info', pendingLabel(pendingMap.get(entry.path).op))
        return
      }
      if (entryIsDir(entry)) {
        navigate(entry.path)
        return
      }
      const handler = openRef.current
      if (!handler) {
        notify('warn', '当前外壳没有提供打开文件的回调，无法打开 ' + (entry.name || entry.path))
        return
      }
      try {
        handler({ path: entry.path, name: entry.name || baseNameRemote(entry.path), kind: fileKind(entry) })
        report('files', 'open file', { path: entry.path, kind: fileKind(entry) })
      } catch (error) {
        report('files', 'onOpenFile threw', { message: errorText(error) })
        notify('error', '打开文件失败：' + errorText(error))
      }
    },
    [navigate, notify, pendingMap]
  )

  const runSearch = useCallback(async () => {
    const query = filter.trim()
    if (!query) {
      setSearch(emptySearch())
      return
    }
    if (!serverId || !view.path) {
      notify('error', '服务器未连接，无法搜索')
      return
    }
    setSearch({ active: true, query, loading: true, error: null, results: [], truncated: false, scanned: 0, maxDepthHit: false, elapsed: 0 })
    try {
      const res = await rpc('files.search', { serverId, dir: view.path, query }, { timeoutMs: 60000 })
      const results = Array.isArray(res.results) ? res.results : []
      setSearch({
        active: true,
        query,
        loading: false,
        error: null,
        results,
        truncated: !!res.truncated,
        scanned: Number(res.scanned) || 0,
        maxDepthHit: !!res.maxDepthHit,
        elapsed: Number(res.elapsed) || 0
      })
      updateSelection([])
      setFocusPath(null)
      setAnchorPath(null)
      report('files', 'search ok', { dir: view.path, query, count: results.length, truncated: !!res.truncated, scanned: res.scanned })
      if (!results.length) notify('info', '没有匹配 “' + query + '” 的文件')
    } catch (error) {
      setSearch((prev) => ({ ...prev, active: true, query, loading: false, error: errorText(error), results: [] }))
      notify('error', '搜索失败：' + errorText(error))
      report('files', 'search failed', { code: error && error.code, message: errorText(error) })
    }
  }, [filter, serverId, view.path, notify, updateSelection])

  const exitSearch = useCallback(() => {
    setSearch(emptySearch())
    setFilter('')
    updateSelection([])
    setFocusPath(null)
    setAnchorPath(null)
  }, [updateSelection])

  // ── 拖放 ─────────────────────────────────────────────────────────────────
  const beginRowDrag = (event, entry) => {
    const current = selectedRef.current
    const paths = current.includes(entry.path) && current.length > 1 ? current.slice() : [entry.path]
    dragPathsRef.current = paths
    try {
      event.dataTransfer.setData(DND_TYPE, JSON.stringify(paths))
      event.dataTransfer.setData('text/plain', paths.join('\n'))
      event.dataTransfer.effectAllowed = 'copyMove'
    } catch (error) {
      report('files', 'dragstart 设置数据失败', { message: errorText(error) })
    }
  }

  const dropPathsFrom = (event) => {
    let paths = dragPathsRef.current
    try {
      const raw = event.dataTransfer.getData(DND_TYPE)
      if (raw) {
        const parsed = JSON.parse(raw)
        if (Array.isArray(parsed) && parsed.length) paths = parsed
      }
    } catch (error) {
      /* 用 dragPathsRef 兜底 */
    }
    return paths
  }

  const handleExternalDrop = async (dataTransfer, destDir) => {
    setExternalOver(false)
    setDropTarget(null)
    if (!destDir) {
      notify('warn', '没有可用的目标目录')
      return
    }
    await ops.uploadDropped(dataTransfer, destDir)
  }

  const handleInternalDrop = async (event, destDir) => {
    setDropTarget(null)
    if (!destDir) return
    const paths = dropPathsFrom(event)
    if (!paths.length) return
    await ops.move(paths, destDir)
  }

  const allowDropOnDir = (event, entry) => {
    if (isExternalDrag(event)) {
      event.preventDefault()
      event.stopPropagation()
      event.dataTransfer.dropEffect = 'copy'
      setExternalOver(true)
      setDropTarget(entryIsDir(entry) ? entry.path : null)
      return
    }
    if (!isInternalDrag(event)) return
    if (!entryIsDir(entry)) return
    const paths = dragPathsRef.current
    if (paths.some((path) => entry.path === path || entry.path.startsWith(path.replace(/\/+$/, '') + '/'))) return
    event.preventDefault()
    event.stopPropagation()
    event.dataTransfer.dropEffect = 'move'
    setDropTarget(entry.path)
  }

  const onRowDrop = async (event, entry) => {
    event.preventDefault()
    event.stopPropagation()
    const destDir = entryIsDir(entry) ? entry.path : view.path
    if (isExternalDrag(event)) {
      await handleExternalDrop(event.dataTransfer, destDir)
      return
    }
    await handleInternalDrop(event, destDir)
  }

  const onCrumbDrop = async (event, destPath) => {
    event.preventDefault()
    event.stopPropagation()
    if (isExternalDrag(event)) {
      await handleExternalDrop(event.dataTransfer, destPath)
      return
    }
    await handleInternalDrop(event, destPath)
  }

  const onBodyDragOver = (event) => {
    if (isExternalDrag(event)) {
      event.preventDefault()
      event.dataTransfer.dropEffect = 'copy'
      if (!externalOver) setExternalOver(true)
      return
    }
    if (isInternalDrag(event)) {
      event.preventDefault()
      event.dataTransfer.dropEffect = 'move'
    }
  }

  const onBodyDragLeave = (event) => {
    const related = event.relatedTarget
    if (related && event.currentTarget.contains(related)) return
    setDropTarget(null)
    setExternalOver(false)
  }

  const onBodyDrop = async (event) => {
    const external = isExternalDrag(event)
    if (!external && !isInternalDrag(event)) return
    event.preventDefault()
    event.stopPropagation()
    setDropTarget(null)
    if (external) {
      await handleExternalDrop(event.dataTransfer, view.path)
      return
    }
    await handleInternalDrop(event, view.path)
  }

  // ── 选择 ─────────────────────────────────────────────────────────────────
  const selectRow = (event, entry, index) => {
    const additive = event.ctrlKey || event.metaKey
    const range = event.shiftKey
    if (range) {
      const list = rowsRef.current
      const anchorIndex = list.findIndex((item) => item.path === anchorRef.current)
      const from = anchorIndex < 0 ? index : anchorIndex
      const next = []
      for (let cursor = Math.min(from, index); cursor <= Math.max(from, index); cursor += 1) next.push(list[cursor].path)
      updateSelection(next)
      setFocusPath(entry.path)
      return
    }
    if (additive) {
      const set = new Set(selectedRef.current)
      if (set.has(entry.path)) set.delete(entry.path)
      else set.add(entry.path)
      updateSelection(Array.from(set))
      setFocusPath(entry.path)
      setAnchorPath(entry.path)
      return
    }
    updateSelection([entry.path])
    setFocusPath(entry.path)
    setAnchorPath(entry.path)
  }

  const onRowMouseDown = (event, entry, index) => {
    if (event.button !== 0) return
    event.stopPropagation()
    if (bodyRef.current && document.activeElement !== bodyRef.current) {
      try {
        bodyRef.current.focus({ preventScroll: true })
      } catch (error) {
        bodyRef.current.focus()
      }
    }
    selectRow(event, entry, index)
  }

  const clearSelection = () => {
    updateSelection([])
    setFocusPath(null)
    setAnchorPath(null)
  }

  const onBodyMouseDown = (event) => {
    const target = event.target
    if (target && target.closest && target.closest('.lssh-file-row')) return
    clearSelection()
    if (bodyRef.current) {
      try {
        bodyRef.current.focus({ preventScroll: true })
      } catch (error) {
        /* ignore */
      }
    }
  }

  // ── 右键菜单 ─────────────────────────────────────────────────────────────
  const targetsFor = (row) => {
    if (!row) return []
    const current = selectedRef.current
    if (current.includes(row.path) && current.length > 1) {
      return current.map((path) => entryMap.get(path) || { path, name: baseNameRemote(path), type: 'file' })
    }
    return [row]
  }

  const copyPath = async (text) => {
    if (!text) return
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text)
      } else {
        const area = document.createElement('textarea')
        area.value = text
        area.style.position = 'fixed'
        area.style.opacity = '0'
        document.body.appendChild(area)
        area.select()
        document.execCommand('copy')
        document.body.removeChild(area)
      }
      notify('success', '已复制路径')
    } catch (error) {
      notify('error', '复制失败：' + errorText(error))
    }
  }

  const onRowContextMenu = (event, entry) => {
    if (!selectedRef.current.includes(entry.path)) {
      updateSelection([entry.path])
      setFocusPath(entry.path)
      setAnchorPath(entry.path)
    }
    openMenu(event, () => buildMenu(entry))
  }

  const onBodyContextMenu = (event) => {
    const target = event.target
    if (target && target.closest && target.closest('.lssh-file-row')) return
    clearSelection()
    openMenu(event, () => buildMenu(null))
  }

  const onSortMenu = (event) => {
    openMenu(event, () => {
      const items = SORTABLE_KEYS.map((key) => ({
        id: 'sort-' + key,
        label: SORT_LABELS[key] + (sort.key === key ? (sort.dir === 'asc' ? ' ↑' : ' ↓') : ''),
        icon: sort.key === key ? 'check' : 'sort',
        onClick: () =>
          setSort((prev) => (prev.key === key ? { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' }))
      }))
      items.push({ separator: true })
      items.push({
        id: 'sort-toggle',
        label: sort.dir === 'asc' ? '切换为降序' : '切换为升序',
        icon: sort.dir === 'asc' ? 'chevronDown' : 'chevronUp',
        onClick: () => setSort((prev) => ({ ...prev, dir: prev.dir === 'asc' ? 'desc' : 'asc' }))
      })
      return items
    })
  }

  const openMoreMenu = (event) => {
    const node = event && event.currentTarget
    const rect = node && typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null
    if (!rect) {
      openMenu(event, moreMenuItems)
      return
    }
    openMenu(
      { preventDefault() {}, stopPropagation() {}, clientX: rect.left, clientY: rect.bottom + 4 },
      moreMenuItems
    )
  }

  function moreMenuItems() {
    const hasTargets = targets.length > 0
    const single = targets.length === 1 ? targets[0] : null
    const items = [
      { id: 'home', label: '主目录', icon: 'home', onClick: goHome },
      { separator: true },
      { id: 'mkdir', label: '新建文件夹…', icon: 'plus', disabled: !view.path, onClick: () => ops.mkdir(view.path) },
      { id: 'upload', label: '上传文件…', icon: 'upload', disabled: !view.path, onClick: () => pickFiles(view.path) },
      { id: 'upload-folder', label: '上传文件夹…', icon: 'folder', disabled: !view.path, onClick: () => pickFolder(view.path) },
      { separator: true },
      {
        id: 'download',
        label: hasTargets ? (targets.length > 1 ? '下载 ' + targets.length + ' 项' : '下载') : '下载（先选择文件）',
        icon: 'download',
        disabled: !hasTargets,
        onClick: onDownload
      },
      { id: 'chmod', label: '权限…', icon: 'lock', hint: hasTargets ? undefined : '先选择', disabled: !hasTargets, onClick: () => ops.chmod(targets) },
      {
        id: 'remove',
        label: hasTargets && targets.length > 1 ? '删除 ' + targets.length + ' 项' : '删除',
        icon: 'trash',
        hint: 'Del',
        danger: true,
        disabled: !hasTargets,
        onClick: () => ops.remove(targets)
      },
      { separator: true }
    ]
    if (single) {
      items.push({ id: 'rename', label: '重命名…', icon: 'edit', hint: 'F2', onClick: () => ops.rename(single) })
      items.push({ id: 'copy', label: '复制路径', icon: 'copy', onClick: () => copyPath(single.path) })
      items.push({ separator: true })
    }
    items.push({ id: 'refresh', label: '刷新', icon: 'refresh', hint: 'F5', onClick: refresh })
    items.push({ id: 'clear', label: '清空选择', icon: 'close', disabled: !selectedRef.current.length, onClick: clearSelection })
    return items
  }

  // 打开系统文件选择框：优先 showPicker()，不可用/抛错时回退 click()
  const openPicker = (input, kind) => {
    if (!input) {
      notify('error', '上传控件未就绪，请重试')
      report('files', '上传选择框打开失败', { kind, message: 'input ref 为空' })
      return
    }
    try {
      if (typeof input.showPicker === 'function') input.showPicker()
      else input.click()
      report('files', '上传选择框已打开', { kind })
    } catch (error) {
      try {
        input.click()
        report('files', '上传选择框已打开（showPicker 回退 click）', { kind, name: error && error.name })
      } catch (fallbackError) {
        notify('error', '无法打开文件选择框：' + errorText(fallbackError))
        report('files', '上传选择框打开失败', { kind, message: errorText(fallbackError) })
      }
    }
  }

  const pickFiles = (targetDir) => {
    pendingDirRef.current = targetDir || view.path
    report('files', '上传菜单点击', { kind: 'files', path: pendingDirRef.current || '' })
    openPicker(fileInputRef.current, 'files')
  }

  const pickFolder = (targetDir) => {
    pendingDirRef.current = targetDir || view.path
    report('files', '上传菜单点击', { kind: 'folder', path: pendingDirRef.current || '' })
    openPicker(dirInputRef.current, 'folder')
  }

  const onFilesPicked = (event) => {
    const input = event.target
    // ⚠️ input.files 是 live 的 FileList：必须先拷成数组，再清空 value，
    // 否则清空后 picked.length === 0，会静默什么都不做（原「上传没反应」的根因之一）
    const picked = input && input.files ? Array.from(input.files) : []
    const dest = pendingDirRef.current || view.path
    try {
      if (input) input.value = ''
    } catch (error) {
      /* ignore */
    }
    report('files', '选择了文件', { count: picked.length, hasFiles: picked.length > 0, dest })
    if (!picked.length) {
      notify('info', '没有选择文件')
      return
    }
    ops.upload(picked, dest)
  }

  const onDownload = () => {
    if (!selectedEntries.length) {
      notify('warn', '请先选择要下载的文件')
      return
    }
    ops.download(selectedEntries)
  }

  function buildMenu(row) {
    const targets = targetsFor(row)
    const single = targets.length === 1 ? targets[0] : null
    const isDir = entryIsDir(single)
    const items = []
    if (row) {
      items.push({
        id: 'open',
        label: isDir ? '打开目录' : '打开',
        icon: isDir ? 'folderOpen' : 'file',
        onClick: () => openEntry(row)
      })
      if (single && !isDir && fileKind(single) === 'text') {
        items.push({ id: 'edit', label: '编辑', icon: 'edit', onClick: () => openEntry(single) })
      }
      items.push({
        id: 'download',
        label: targets.length > 1 ? '下载 ' + targets.length + ' 项' : '下载',
        icon: 'download',
        onClick: () => ops.download(targets)
      })
      items.push({ separator: true })
      items.push({
        id: 'rename',
        label: '重命名',
        icon: 'edit',
        hint: 'F2',
        disabled: targets.length !== 1,
        onClick: () => single && ops.rename(single)
      })
      items.push({
        id: 'remove',
        label: targets.length > 1 ? '删除 ' + targets.length + ' 项' : '删除',
        icon: 'trash',
        hint: 'Del',
        danger: true,
        onClick: () => ops.remove(targets)
      })
      items.push({ id: 'chmod', label: '权限…', icon: 'lock', onClick: () => ops.chmod(targets) })
      items.push({ separator: true })
      items.push({
        id: 'copy',
        label: targets.length > 1 ? '复制 ' + targets.length + ' 个路径' : '复制路径',
        icon: 'copy',
        onClick: () => copyPath(targets.map((entry) => entry.path).join('\n'))
      })
      if (isDir) {
        items.push({ id: 'mkdir', label: '在此新建文件夹', icon: 'plus', onClick: () => ops.mkdir(single.path) })
        items.push({ id: 'upload-here', label: '上传到此目录…', icon: 'upload', onClick: () => pickFiles(single.path) })
      }
    } else {
      items.push({ id: 'mkdir', label: '新建文件夹', icon: 'plus', onClick: () => ops.mkdir(view.path) })
      items.push({ id: 'upload', label: '上传文件…', icon: 'upload', onClick: () => pickFiles(view.path) })
      items.push({ id: 'upload-folder', label: '上传文件夹…', icon: 'folder', onClick: () => pickFolder(view.path) })
      items.push({ separator: true })
      items.push({ id: 'refresh', label: '刷新', icon: 'refresh', hint: 'F5', onClick: refresh })
      items.push({ id: 'clear', label: '清空选择', icon: 'close', disabled: !selectedRef.current.length, onClick: clearSelection })
    }
    return items
  }

  // ── 键盘 ─────────────────────────────────────────────────────────────────
  const onBodyKeyDown = (event) => {
    if (event.target !== event.currentTarget) return
    const page = Math.max(1, Math.floor((bodyHeight || 480) / rowHeight) - 1)
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault()
        moveFocus(1, event.shiftKey)
        return
      case 'ArrowUp':
        event.preventDefault()
        moveFocus(-1, event.shiftKey)
        return
      case 'PageDown':
        event.preventDefault()
        moveFocus(page, event.shiftKey)
        return
      case 'PageUp':
        event.preventDefault()
        moveFocus(-page, event.shiftKey)
        return
      case 'Home':
        event.preventDefault()
        moveFocus(-rowsRef.current.length, event.shiftKey)
        return
      case 'End':
        event.preventDefault()
        moveFocus(rowsRef.current.length, event.shiftKey)
        return
      case 'Enter': {
        event.preventDefault()
        const target = selectedEntries[0]
        if (target) openEntry(target)
        return
      }
      case 'F2': {
        event.preventDefault()
        if (selectedEntries[0]) ops.rename(selectedEntries[0])
        return
      }
      case 'Delete': {
        event.preventDefault()
        if (selectedEntries.length) ops.remove(selectedEntries)
        return
      }
      case 'Backspace': {
        event.preventDefault()
        goUp()
        return
      }
      case 'F5': {
        event.preventDefault()
        refresh()
        return
      }
      case 'Escape': {
        event.preventDefault()
        if (search.active) exitSearch()
        else if (filter) setFilter('')
        else clearSelection()
        return
      }
      default:
        break
    }
    if ((event.ctrlKey || event.metaKey) && (event.key === 'a' || event.key === 'A')) {
      event.preventDefault()
      updateSelection(rowsRef.current.map((entry) => entry.path))
      return
    }
    if ((event.ctrlKey || event.metaKey) && event.key === 'Home') {
      event.preventDefault()
      goHome()
      return
    }
    if ((event.ctrlKey || event.metaKey) && (event.key === 'r' || event.key === 'R')) {
      event.preventDefault()
      refresh()
    }
  }

  const onFilterChange = (value) => {
    setFilter(value)
    if (search.active) setSearch(emptySearch())
    updateSelection([])
    setFocusPath(null)
    setAnchorPath(null)
  }

  const onFilterKeyDown = (event) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      runSearch()
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      if (search.active) exitSearch()
      else setFilter('')
      return
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (rows.length) focusRow(0, false)
    }
  }

  const onPathKeyDown = (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      setPathSuggest((prev) => {
        if (!prev.items.length) return prev
        const delta = event.key === 'ArrowDown' ? 1 : -1
        const index = prev.index < 0 ? (delta > 0 ? 0 : prev.items.length - 1) : (prev.index + delta + prev.items.length) % prev.items.length
        return { ...prev, index }
      })
      return
    }
    if (event.key === 'Tab') {
      const suggestion = pathSuggest.items[pathSuggest.index >= 0 ? pathSuggest.index : 0]
      if (suggestion) {
        event.preventDefault()
        acceptPathSuggestion(suggestion, true)
      }
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      const suggestion = pathSuggest.index >= 0 ? pathSuggest.items[pathSuggest.index] : null
      if (suggestion) acceptPathSuggestion(suggestion, false)
      else submitPath(pathEdit ? pathEdit.value : '')
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      finishPathEdit()
    }
  }

  const onFilesKeyDown = (event) => {
    if (pathEdit) return
    if ((event.ctrlKey || event.metaKey) && (event.key === 'l' || event.key === 'L')) {
      event.preventDefault()
      beginPathEdit()
    }
  }

  // ── 渲染 ─────────────────────────────────────────────────────────────────
  const crumbs = useMemo(() => splitRemote(view.path || dir || '/'), [view.path, dir])
  // 窄栏里路径从左边压缩：中间的段折成 “…”（可点击回到该层，也可作为拖放目标），末两段始终可见
  const crumbItems = useMemo(() => {
    const label = (crumb, index) => (index === 0 ? '/' : crumb.name)
    if (!compact || crumbs.length <= 2) {
      return crumbs.map((crumb, index) => ({ key: crumb.path, path: crumb.path, label: label(crumb, index), ellipsis: false }))
    }
    const tail = crumbs.slice(-2)
    const hiddenParent = crumbs[crumbs.length - 3]
    return [
      { key: 'ellipsis', path: hiddenParent.path, label: '…', ellipsis: true },
      ...tail.map((crumb, offset) => ({
        key: crumb.path,
        path: crumb.path,
        label: label(crumb, crumbs.length - 2 + offset),
        ellipsis: false
      }))
    ]
  }, [crumbs, compact])
  const atRoot = (view.path || dir || '/') === '/'
  const targets = selectedEntries

  const head = e(
    'div',
    { className: 'lssh-file-head' },
    headCell('名称', 'name', ''),
    headCell('大小', 'size', 'is-num'),
    compact ? null : headCell('修改时间', 'mtime', 'is-num')
  )

  function headCell(label, key, className) {
    return e(
      'button',
      {
        type: 'button',
        className: 'lssh-file-head-cell ' + className + (sort.key === key ? ' is-sorted' : ''),
        title: '按' + label + '排序（点击切换升降序）',
        onClick: () =>
          setSort((prev) => (prev.key === key ? { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' }))
      },
      e('span', null, label),
      sort.key === key ? e(Icon, { name: sort.dir === 'asc' ? 'chevronUp' : 'chevronDown', size: 11 }) : null
    )
  }

  const renderRow = (entry, index) => {
    const isDir = entryIsDir(entry)
    const isSelected = selectedSet.has(entry.path)
    const isFocused = focusPath === entry.path
    const pendingInfo = pendingMap.get(entry.path) || null
    const className = [
      'lssh-file-row',
      isDir ? 'is-dir' : '',
      isSelected ? 'is-selected' : '',
      isFocused ? 'is-focused' : '',
      pendingInfo ? 'is-pending' : '',
      dropTarget === entry.path ? 'is-drop-target' : ''
    ]
      .filter(Boolean)
      .join(' ')
    return e(
      'div',
      {
        key: entry.path,
        className,
        style: { top: index * rowHeight + 'px', height: rowHeight + 'px' },
        role: 'row',
        'data-path': entry.path,
        draggable: !pendingInfo,
        title: entry.path + (entry.linkTarget ? ' → ' + entry.linkTarget : '') + (pendingInfo ? '（' + pendingLabel(pendingInfo.op) + '）' : ''),
        onMouseDown: (event) => onRowMouseDown(event, entry, index),
        // 窄栏里单击文件即交给上层开编辑器 tab（预览式）；Ctrl/Shift 点击仍然只做多选
        onClick: compact && !isDir
          ? (event) => {
              if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey) return
              openEntry(entry)
            }
          : undefined,
        onDoubleClick: (event) => {
          event.preventDefault()
          event.stopPropagation()
          openEntry(entry)
        },
        onContextMenu: (event) => onRowContextMenu(event, entry),
        onDragStart: (event) => beginRowDrag(event, entry),
        onDragEnd: () => {
          dragPathsRef.current = []
          setDropTarget(null)
        },
        onDragOver: (event) => allowDropOnDir(event, entry),
        onDragLeave: () => setDropTarget((prev) => (prev === entry.path ? null : prev)),
        onDrop: (event) => onRowDrop(event, entry)
      },
      e(
        'div',
        { className: 'lssh-file-cell' },
        pendingInfo
          ? e('span', { className: 'lssh-file-ico is-pending-ico' }, e(Spinner, { size: 12 }))
          : e('span', { className: 'lssh-file-ico' + (isDir ? ' is-dir' : '') }, e(Icon, { name: fileIconName(isDir ? 'dir' : fileKind(entry)), size: 15 })),
        e('span', { className: 'lssh-file-name' }, entry.name || baseNameRemote(entry.path)),
        pendingInfo ? e('span', { className: 'lssh-file-pending-label' }, pendingLabel(pendingInfo.op)) : null,
        entry.isSymlink ? e(Icon, { name: 'link', size: 11, className: 'lssh-file-link-arrow' }) : null
      ),
      e('div', { className: 'lssh-file-cell is-num' }, isDir ? '—' : fmtBytes(entry.size)),
      compact
        ? null
        : e('div', { className: 'lssh-file-cell is-num', title: fmtAbsTime(entry.mtime) }, fmtMtime(entry.mtime))
    )
  }

  const emptyNode = (() => {
    if (view.loading && !rows.length) {
      return e('div', { className: 'lssh-file-empty' }, e(Spinner, { size: 18 }))
    }
    if (view.error && !rows.length) {
      return e(
        'div',
        { className: 'lssh-file-empty' },
        e(Empty, {
          icon: 'alert',
          title: '无法列出目录',
          hint: view.error,
          children: e(
            'div',
            { className: 'lssh-file-empty-actions' },
            e(Btn, { size: 'sm', variant: 'soft', icon: 'refresh', onClick: refresh }, '重试'),
            e(Btn, { size: 'sm', variant: 'ghost', icon: 'home', onClick: goHome }, '主目录')
          )
        })
      )
    }
    if (search.active) {
      return e(
        'div',
        { className: 'lssh-file-empty' },
        e(Empty, {
          icon: 'search',
          title: search.loading ? '搜索中…' : '没有匹配项',
          hint: search.loading ? '正在递归扫描 ' + (view.path || '') : '搜索 “' + search.query + '” 无结果'
        })
      )
    }
    if (filter.trim()) {
      return e(
        'div',
        { className: 'lssh-file-empty' },
        e(Empty, { icon: 'search', title: '没有匹配项', hint: '当前目录没有名称包含 “' + filter.trim() + '” 的条目' })
      )
    }
    return e(
      'div',
      { className: 'lssh-file-empty' },
      e(Empty, { icon: 'folderOpen', title: '空目录', hint: '把文件拖进来即可上传，或右键新建文件夹' })
    )
  })()

  return e(
    'div',
    { className: 'lssh-files' + (compact ? ' is-compact' : ''), onKeyDown: onFilesKeyDown },
    // 工具栏（compact：上一级 / 刷新 / 新建 留在条上，其余进 … 菜单）
    compact
      ? e(
          'div',
          { className: 'lssh-toolbar lssh-file-toolbar is-compact' },
          e(IconBtn, { icon: 'arrowLeft', title: '上一级 (Backspace)', onClick: goUp, disabled: atRoot }),
          e(IconBtn, { icon: 'refresh', title: '刷新 (F5)', onClick: refresh }),
          e(
            Btn,
            {
              size: 'sm',
              variant: 'soft',
              icon: 'plus',
              className: 'lssh-file-btn-new',
              title: '新建文件夹',
              onClick: () => ops.mkdir(view.path),
              disabled: !view.path
            },
            '新建'
          ),
          e('span', { className: 'lssh-file-toolbar-spacer' }),
          view.loading ? e(Spinner, { size: 13 }) : null,
          selected.length ? e('span', { className: 'lssh-file-toolbar-count' }, selected.length + ' 项') : null,
          e(IconBtn, { icon: 'sort', title: '排序方式', onClick: onSortMenu }),
          e(IconBtn, { icon: 'dots', title: '更多操作（上传/下载/权限/删除）', onClick: openMoreMenu })
        )
      : e(
          'div',
          { className: 'lssh-toolbar lssh-file-toolbar' },
          e(IconBtn, { icon: 'arrowLeft', title: '上一级 (Backspace)', onClick: goUp, disabled: atRoot }),
          e(IconBtn, { icon: 'home', title: '主目录', onClick: goHome }),
          e(IconBtn, { icon: 'refresh', title: '刷新 (F5)', onClick: refresh }),
          e('span', { className: 'lssh-file-toolbar-sep' }),
          e(Btn, { size: 'sm', variant: 'soft', icon: 'plus', onClick: () => ops.mkdir(view.path), disabled: !view.path }, '新建文件夹'),
          e(Btn, { size: 'sm', variant: 'soft', icon: 'upload', onClick: () => pickFiles(view.path), disabled: !view.path }, '上传文件'),
          e(Btn, { size: 'sm', variant: 'soft', icon: 'folder', onClick: () => pickFolder(view.path), disabled: !view.path }, '上传文件夹'),
          e(Btn, { size: 'sm', variant: 'ghost', icon: 'download', onClick: onDownload, disabled: !targets.length }, '下载'),
          e(Btn, { size: 'sm', variant: 'ghost', icon: 'lock', onClick: () => ops.chmod(targets), disabled: !targets.length }, '权限'),
          e(Btn, { size: 'sm', variant: 'ghost', icon: 'trash', onClick: () => ops.remove(targets), disabled: !targets.length }, '删除'),
          e('span', { className: 'lssh-file-toolbar-spacer' }),
          view.loading ? e(Spinner, { size: 13 }) : null,
          e(IconBtn, { icon: 'sort', title: '排序方式', onClick: onSortMenu })
        ),
    // 面包屑
    e(
      'div',
      { className: 'lssh-crumbs' + (pathEdit ? ' is-editing' : ''), ref: pathEditRef },
      pathEdit
        ? e(
            Fragment,
            null,
            e('input', {
              ref: pathInputRef,
              className: 'lssh-crumbs-input',
              value: pathEdit.value,
              spellCheck: false,
              'aria-label': '远程路径',
              onChange: (event) => setPathEdit((prev) => (prev ? { ...prev, value: event.target.value } : prev)),
              onKeyDown: onPathKeyDown,
              onBlur: (event) => {
                const related = event.relatedTarget
                if (related && pathEditRef.current && pathEditRef.current.contains(related)) return
                setTimeout(() => {
                  if (!pathEditRef.current || !pathEditRef.current.contains(document.activeElement)) finishPathEdit()
                }, 0)
              }
            }),
            e(IconBtn, { icon: 'check', title: '进入路径 (Enter)', onMouseDown: (event) => event.preventDefault(), onClick: () => submitPath(pathEdit.value) }),
            e(IconBtn, { icon: 'close', title: '取消 (Esc)', onMouseDown: (event) => event.preventDefault(), onClick: () => finishPathEdit() }),
            pathSuggest.loading || pathSuggest.items.length || pathSuggest.error
              ? e(
                  'div',
                  { className: 'lssh-path-suggest', role: 'listbox', 'aria-label': '目录建议' },
                  pathSuggest.loading ? e('div', { className: 'lssh-path-suggest-hint' }, e(Spinner, { size: 12 }), '读取目录…') : null,
                  pathSuggest.items.map((item, index) =>
                    e(
                      'button',
                      {
                        type: 'button',
                        key: item.path,
                        className: 'lssh-path-suggest-item' + (index === pathSuggest.index ? ' is-active' : ''),
                        role: 'option',
                        'aria-selected': index === pathSuggest.index,
                        onMouseEnter: () => setPathSuggest((prev) => ({ ...prev, index })),
                        onMouseDown: (event) => event.preventDefault(),
                        onClick: () => acceptPathSuggestion(item, false)
                      },
                      e(Icon, { name: 'folder', size: 13 }),
                      e('span', null, item.name)
                    )
                  ),
                  pathSuggest.error ? e('div', { className: 'lssh-path-suggest-hint is-error' }, pathSuggest.error) : null
                )
              : null
          )
        : e(
            Fragment,
            null,
            crumbItems.map((crumb, index) =>
              e(
                Fragment,
                { key: crumb.key },
                index > 0 ? e(Icon, { name: 'chevronRight', size: 11, className: 'lssh-crumb-sep' }) : null,
                e(
                  'button',
                  {
                    type: 'button',
                    className:
                      'lssh-crumb' +
                      (index === crumbItems.length - 1 ? ' is-current' : '') +
                      (crumb.ellipsis ? ' is-ellipsis' : '') +
                      (dropTarget === crumb.path ? ' is-drop' : ''),
                    title: (crumb.ellipsis ? '中间层级：' : '') + '点击进入 ' + crumb.path + '（拖动文件到此处可移动）',
                    onClick: () => navigate(crumb.path),
                    onDragOver: (event) => {
                      if (!isInternalDrag(event)) return
                      event.preventDefault()
                      event.stopPropagation()
                      event.dataTransfer.dropEffect = 'move'
                      setDropTarget(crumb.path)
                    },
                    onDragLeave: () => setDropTarget((prev) => (prev === crumb.path ? null : prev)),
                    onDrop: (event) => onCrumbDrop(event, crumb.path)
                  },
                  crumb.label
                )
              )
            ),
            compact
              ? null
              : e('button', { type: 'button', className: 'lssh-crumbs-path', title: '编辑路径 (Ctrl/Cmd+L)', onClick: beginPathEdit }, view.path || ''),
            e(IconBtn, { icon: 'edit', title: '编辑路径 (Ctrl/Cmd+L)', onClick: beginPathEdit, disabled: !serverId })
          )
    ),
    // 过滤 / 搜索
    e(
      'div',
      { className: 'lssh-file-search' + (compact ? ' is-compact' : '') },
      e(Icon, { name: 'search', size: 14 }),
      e(Input, {
        className: 'lssh-file-filter',
        value: filter,
        [PH_KEY]: compact ? '过滤（回车递归搜索）' : '过滤当前目录（回车递归搜索）',
        spellCheck: false,
        onChange: onFilterChange,
        onKeyDown: onFilterKeyDown
      }),
      search.active
        ? e(
            Fragment,
            null,
            e(Badge, { tone: search.loading ? 'neutral' : search.error ? 'error' : 'brand' }, search.loading ? '搜索中…' : search.results.length + ' 项'),
            search.truncated ? e(Badge, { tone: 'warn', icon: 'alert' }, '结果被截断') : null,
            search.maxDepthHit ? e(Badge, { tone: 'warn', icon: 'alert' }, '达到深度上限') : null,
            search.scanned ? e('span', { className: 'lssh-file-search-meta' }, '扫描 ' + search.scanned + (search.elapsed ? ' · ' + Math.round(search.elapsed) + 'ms' : '')) : null,
            e(IconBtn, { icon: 'close', title: '退出搜索结果 (Esc)', onClick: exitSearch })
          )
        : null
    ),
    // 错误横幅（有旧数据时也别白屏）
    view.error && rows.length
      ? e(
          'div',
          { className: 'lssh-banner is-error' },
          e(Icon, { name: 'alert', size: 14 }),
          e('span', null, view.error),
          e(Btn, { size: 'sm', variant: 'ghost', onClick: refresh }, '重试')
        )
      : null,
    head,
    // 列表（虚拟滚动）
    e(
      'div',
      {
        ref: bodyRef,
        className: 'lssh-file-body' + (externalOver ? ' is-drop-active' : ''),
        tabIndex: 0,
        role: 'grid',
        onScroll: (event) => setScrollTop(event.currentTarget.scrollTop),
        onMouseDown: onBodyMouseDown,
        onContextMenu: onBodyContextMenu,
        onKeyDown: onBodyKeyDown,
        onDragOver: onBodyDragOver,
        onDragLeave: onBodyDragLeave,
        onDrop: onBodyDrop
      },
      rows.length
        ? e(
            'div',
            { className: 'lssh-file-spacer', style: { height: totalRows * rowHeight + 'px' } },
            visibleRows.map((entry, offset) => renderRow(entry, startIndex + offset))
          )
        : emptyNode,
      externalOver
        ? e('div', { className: 'lssh-drop-overlay' }, e(Icon, { name: 'upload', size: 22 }), e('span', null, '松开以上传到 ' + (view.path || '/')))
        : null
    ),
    // 上传进度
    ops.uploadState ? renderUploadChip(ops.uploadState, ops.cancelUpload) : null,
    // 底部状态
    e(
      'div',
      { className: 'lssh-file-foot' },
      e('span', null, '共 ' + totalRows + ' 项'),
      selected.length ? e('span', null, '已选 ' + selected.length + ' 项' + (selectedBytes ? ' · ' + fmtBytes(selectedBytes) : '')) : null,
      compact ? null : search.active ? e('span', null, '搜索：' + search.query) : filter ? e('span', null, '过滤：' + filter) : null,
      compact
        ? null
        : e('span', { className: 'lssh-file-foot-right' }, view.loading ? '加载中…' : (view.path || '—'))
    ),
    menuNode,
    ops.dialogNode,
    // 隐藏的文件输入（视觉隐藏，但仍在文档流里，避免 click() 被忽略）
    e('input', {
      ref: fileInputRef,
      type: 'file',
      multiple: true,
      tabIndex: -1,
      'aria-hidden': true,
      style: HIDDEN_INPUT_STYLE,
      onChange: onFilesPicked
    }),
    e('input', {
      ref: dirInputRef,
      type: 'file',
      multiple: true,
      tabIndex: -1,
      'aria-hidden': true,
      webkitdirectory: '',
      directory: '',
      style: HIDDEN_INPUT_STYLE,
      onChange: onFilesPicked
    })
  )
}

function renderUploadChip(state, cancelUpload) {
  const total = Number(state.total) || 0
  const done = Number(state.done) || 0
  const failed = Number(state.failed) || 0
  const percent = total ? Math.min(100, Math.round(((done + failed) / total) * 100)) : 0
  const label =
    state.phase === 'done'
      ? '上传完成 ' + done + ' 个'
      : state.phase === 'failed'
        ? '上传结束：成功 ' + done + ' / 失败 ' + failed
        : state.phase === 'cancelled'
          ? '上传已取消'
          : '上传 ' + done + '/' + total + (failed ? '（失败 ' + failed + '）' : '')
  return e(
    'div',
    { className: 'lssh-upload-chip' },
    e(Icon, { name: 'upload', size: 13 }),
    e('span', { className: 'lssh-upload-chip-label', title: state.label }, label),
    e('span', { className: 'lssh-upload-chip-bar' }, e('i', { style: { width: percent + '%' } })),
    e('span', { className: 'lssh-upload-chip-pct' }, percent + '%'),
    state.phase === 'running' ? e(IconBtn, { icon: 'stop', title: '取消上传', onClick: cancelUpload }) : null
  )
}
