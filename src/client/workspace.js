// dsh-remote-ssh — 工作台：标签栏 + 分屏面板 + 快捷命令抽屉（client-shell）
//
// 组件树：
//   Workspace(server, state, onToast, registerOpenFile)
//     ├─ Banner（重连 n/6 次 / 停止重试）
//     ├─ TabBar（终端 / 文件 两类标签，可关闭、双击重命名）
//     ├─ Split（1~4 面板，左右或上下，gutter 拖动比例）
//     │    └─ Panel → TerminalPane | EditorPane
//     ├─ QuickCommands（quick.list/save/delete，点击只填入终端不执行）
//     ├─ TransfersDock（底部传输面板）
//     └─ 状态条（快捷键提示 + 终端底色色卡 + 主题切换）
// 远程文件浏览器不在这里：它由 app.js 作为左侧常驻面板渲染，点文件后通过 registerOpenFile 开本工作台的标签。

import { createElement as e, Fragment, useCallback, useEffect, useMemo, useRef, useState } from './react.js'
import { Badge, Btn, Empty, Field, Icon, IconBtn, Input, Spinner, Textarea, injectCss, useConfirm, useMenu } from './ui.js'
import { baseNameRemote, errorText, report, rpc } from './api.js'
import { TerminalPane, closeTerminalSession } from './terminal.js'
import { MODE_LABELS, MODES, terminalTheme, useAppearance } from './appearance.js'
import { statusMeta } from './servers-page.js'
import { EditorPane } from './editor.js'
import { TransfersDock } from './transfers-ui.js'
import { DiskChip, DiskPanel } from './disks.js'

const PANEL_MAX = 4
const PANEL_MIN_RATIO = 0.08

injectCss(
  'shell-workspace',
  [
    '.lssh-workbench{position:relative;}',
    '.lssh-tabbar{display:flex;align-items:center;gap:4px;flex:none;background:var(--lssh-layer1);border-bottom:1px solid var(--lssh-line);padding-right:6px;}',
    '.lssh-tabbar .lssh-tabs{flex:1;min-width:0;border-bottom:0;background:transparent;}',
    '.lssh-tabbar-actions{display:flex;align-items:center;gap:2px;flex:none;}',
    '.lssh-tab-icon{display:inline-flex;align-items:center;flex:none;color:var(--lssh-idle);}',
    '.lssh-tab.is-active .lssh-tab-icon{color:var(--lssh-brand);}',
    '.lssh-tab-dot{width:5px;height:5px;border-radius:50%;flex:none;background:var(--lssh-warn);}',
    '.lssh-tab-dot.is-error{background:var(--lssh-error);}',
    '.lssh-tab .lssh-input{height:20px;width:112px;font-size:11.5px;padding:0 4px;}',
    '.lssh-split{flex:1;min-height:0;min-width:0;}',
    '.lssh-pane.is-active-pane .lssh-pane-head{box-shadow:inset 0 -1px 0 var(--lssh-brand);}',
    // 面板标题条只在多面板时出现（单面板时和标签栏信息重复）
    '.lssh-pane-head{display:flex;align-items:center;gap:5px;flex:none;height:22px;padding:0 2px 0 8px;border-bottom:1px solid var(--lssh-line);background:var(--lssh-layer1);color:var(--lssh-text-2);font-size:11px;overflow:hidden;white-space:nowrap;}',
    '.lssh-pane-head .lssh-ico{flex:none;color:var(--lssh-idle);}',
    '.lssh-pane-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
    '.lssh-pane.is-active-pane .lssh-pane-head .lssh-ico{color:var(--lssh-brand);}',
    '.lssh-pane-head .lssh-icon-btn{width:18px;height:18px;}',
    '.lssh-pane-body{flex:1;min-height:0;display:flex;flex-direction:column;position:relative;overflow:hidden;}',
    '.lssh-pane-empty{padding:26px 16px;}',
    '.lssh-quick{position:absolute;right:12px;bottom:56px;width:440px;max-width:calc(100% - 24px);max-height:62%;display:flex;flex-direction:column;border:1px solid var(--lssh-line-strong);border-radius:12px;background:var(--lssh-overlay);box-shadow:var(--lssh-shadow);z-index:20;overflow:hidden;}',
    '.lssh-quick-head{display:flex;align-items:center;gap:6px;padding:8px 10px;border-bottom:1px solid var(--lssh-line);flex:none;}',
    '.lssh-quick-title{flex:1;min-width:0;font-size:12px;font-weight:600;}',
    '.lssh-quick-list{flex:1;min-height:0;overflow:auto;padding:6px;display:flex;flex-direction:column;gap:3px;}',
    '.lssh-quick-item{display:flex;align-items:flex-start;gap:7px;width:100%;padding:6px 8px;border:1px solid transparent;border-radius:8px;background:transparent;font:inherit;color:inherit;text-align:left;cursor:pointer;}',
    '.lssh-quick-item:hover{border-color:var(--lssh-line-strong);background:var(--lssh-layer2);}',
    '.lssh-quick-text{flex:1;min-width:0;font-family:var(--lssh-mono);font-size:11.5px;line-height:1.45;white-space:pre-wrap;word-break:break-all;}',
    '.lssh-quick-label{font-size:11px;color:var(--lssh-text-2);}',
    '.lssh-quick-form{display:flex;flex-direction:column;gap:8px;padding:8px 10px;border-top:1px solid var(--lssh-line);flex:none;background:var(--lssh-layer1);}',
    '.lssh-quick-row{display:flex;gap:8px;align-items:flex-end;}',
    '.lssh-quick-hint{font-size:11px;color:var(--lssh-text-2);line-height:1.4;}',
    '.lssh-workbench-status{display:flex;align-items:center;gap:8px;flex:none;height:24px;padding:0 6px 0 10px;border-top:1px solid var(--lssh-line);background:var(--lssh-layer1);color:var(--lssh-text-2);font-size:11px;overflow:hidden;white-space:nowrap;}',
    '.lssh-workbench-status .lssh-status-hints{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;display:flex;align-items:center;gap:6px;}',
    '.lssh-workbench-status .lssh-sep{opacity:.45;}',
    '.lssh-workbench-status .lssh-status-swatch{width:10px;height:10px;border-radius:3px;border:1px solid var(--lssh-line-strong);flex:none;}',
    '.lssh-banner .lssh-banner-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}'
  ].join('\n')
)

function normalizeSizes(input) {
  const list = (input || []).map((value) => (Number.isFinite(value) && value > 0 ? value : 1))
  const sum = list.reduce((total, value) => total + value, 0) || 1
  return list.map((value) => value / sum)
}

// ── 布局持久化（按 serverId）─────────────────────────────────────────────────
// 面板卸载（切到对话面板、切服务器、独立窗口关掉）会让 tabs/panels 这些组件 state 丢掉；
// 终端 PTY 与输出历史在 terminal.js 的模块级 sessions/transcripts 里本就不丢，
// 所以只要把「标签 + 面板 + 比例 + 活动面板」按 serverId 存起来，重新挂载就能接着用。
// 终端标签的 id 同时就是 paneKey（terminal.js 用它找会话），因此恢复 id 即恢复原 PTY 视图。
const LAYOUT_PREFIX = 'dsh-remote-ssh.layout.'
const LAYOUT_WRITE_DELAY_MS = 600

function layoutStorageKey(serverId) {
  return LAYOUT_PREFIX + String(serverId || 'unknown')
}

function readLayout(serverId) {
  try {
    const raw = window.localStorage.getItem(layoutStorageKey(serverId))
    if (!raw) return null
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch (error) {
    return null
  }
}

function writeLayout(serverId, snapshot) {
  try {
    window.localStorage.setItem(layoutStorageKey(serverId), JSON.stringify(snapshot))
    return true
  } catch (error) {
    // localStorage 不可用 / 配额满：布局就不持久化，不影响使用
    return false
  }
}

/**
 * 把 localStorage 里的布局还原成能直接用的 state：
 * 1) 结构清洗：丢掉形状不对的标签/面板、去重、file 标签必须有 path；
 * 2) 语义校验：交给 repairLayout()（面板必须显示着存在的标签，否则收掉空面板或补一个新终端）。
 * 返回 null 表示这份存档不可用，调用方回落默认布局。
 */
function restoreLayout(raw, makeTerminal) {
  if (!raw || typeof raw !== 'object') return null
  const tabIds = new Set()
  const tabs = []
  for (const item of Array.isArray(raw.tabs) ? raw.tabs : []) {
    if (!item || typeof item !== 'object') continue
    const id = typeof item.id === 'string' && item.id ? item.id : null
    if (!id || tabIds.has(id)) continue
    const kind = item.kind === 'file' ? 'file' : 'term'
    if (kind === 'file' && (typeof item.path !== 'string' || !item.path)) continue
    tabIds.add(id)
    if (kind === 'term') {
      tabs.push({ id, kind, title: typeof item.title === 'string' && item.title ? item.title : '终端', paneKey: id })
    } else {
      tabs.push({
        id,
        kind,
        title: typeof item.title === 'string' && item.title ? item.title : item.path,
        path: item.path,
        fileKind: typeof item.fileKind === 'string' ? item.fileKind : null
      })
    }
  }
  if (!tabs.length) return null
  const panelKeys = new Set()
  const panels = []
  ;(Array.isArray(raw.panels) ? raw.panels : []).forEach((item, index) => {
    if (!item || typeof item !== 'object') return
    const key = typeof item.key === 'string' && item.key ? item.key : 'p' + (index + 1)
    if (panelKeys.has(key)) return
    panelKeys.add(key)
    const tabId = typeof item.tabId === 'string' && tabIds.has(item.tabId) ? item.tabId : null
    panels.push({ key, tabId })
  })
  const ratios = Array.isArray(raw.ratios) ? raw.ratios : Array.isArray(raw.sizes) ? raw.sizes : []
  const activeKey = typeof raw.activeKey === 'string' ? raw.activeKey : null
  const fixed = repairLayout({ tabs, panels, ratios, activeKey, makeTerminal })
  return {
    tabs: fixed.tabs,
    panels: fixed.panels,
    sizes: fixed.sizes,
    activeKey: fixed.activeKey,
    direction: raw.direction === 'column' ? 'column' : 'row',
    repaired: fixed.repaired
  }
}

/**
 * 关闭标签 / 面板之后修缮布局，保证「不留空面板」：
 * 1) 至少一个面板还显示着标签 → 把空面板收掉（按剩余面板的旧比例归一化尺寸）；
 * 2) 全空了 → 自动新建一个终端标签绑到一个面板上（多面板塌缩成一个），绝不留下 `.lssh-pane-empty`。
 * 纯函数：不碰 state，便于 closeTab / closePanel 共用同一套收尾逻辑。
 */
function repairLayout(options) {
  const tabs = options.tabs || []
  const panels = options.panels || []
  const ratios = options.ratios || []
  const makeTerminal = options.makeTerminal
  const activeKey = options.activeKey
  if (!panels.length) {
    const tab = makeTerminal()
    const key = 'p1'
    return { tabs: tabs.concat(tab), panels: [{ key, tabId: tab.id }], sizes: [1], activeKey: key, repaired: 'empty' }
  }
  const tabIds = new Set(tabs.map((tab) => tab.id))
  const shows = (panel) => !!(panel.tabId && tabIds.has(panel.tabId))
  const visible = panels.filter(shows)
  if (visible.length === panels.length) {
    return { tabs, panels, sizes: normalizeSizes(ratios), activeKey: activeKey || panels[0].key, repaired: null }
  }
  if (visible.length > 0) {
    const kept = panels
      .map((panel, index) => ({ panel, ratio: ratios[index] || 1 }))
      .filter((entry) => shows(entry.panel))
    const nextPanels = kept.map((entry) => entry.panel)
    const nextActive = nextPanels.some((panel) => panel.key === activeKey) ? activeKey : nextPanels[0].key
    return {
      tabs,
      panels: nextPanels,
      sizes: normalizeSizes(kept.map((entry) => entry.ratio)),
      activeKey: nextActive,
      repaired: 'collapse'
    }
  }
  // 全部为空 → 优先复用还活着的标签，没有就补一个新的终端，只留一个面板
  const reused = tabs.length ? tabs[0] : null
  const tab = reused || makeTerminal()
  const base = panels.find((panel) => panel.key === activeKey) || panels[0]
  return {
    tabs: reused ? tabs : tabs.concat(tab),
    panels: [{ key: base.key, tabId: tab.id }],
    sizes: [1],
    activeKey: base.key,
    repaired: reused ? 'refill-reuse' : 'refill'
  }
}

function iconForTab(tab) {
  if (!tab) return 'terminal'
  if (tab.kind === 'term') return 'terminal'
  return tab.fileKind === 'image' ? 'image' : tab.fileKind === 'video' ? 'video' : tab.fileKind === 'audio' ? 'audio' : tab.fileKind === 'archive' ? 'zip' : 'file'
}

// ── 快捷命令抽屉 ────────────────────────────────────────────────────────────
function QuickCommands({ serverId, onInsert, onToast, onClose }) {
  const [items, setItems] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [draft, setDraft] = useState('')
  const [label, setLabel] = useState('')
  const [scope, setScope] = useState('global')
  const [busy, setBusy] = useState(false)
  const [confirm, confirmNode] = useConfirm()

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const value = await rpc('quick.list')
      const commands = (value && value.commands) || []
      setItems(commands)
      setError(null)
      report('quick', '已加载快捷命令', { count: commands.length })
    } catch (err) {
      const message = errorText(err)
      setError(message)
      report('quick', '加载快捷命令失败', { message, code: err && err.code })
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  const save = useCallback(async () => {
    const text = String(draft || '').trim()
    if (!text) {
      if (onToast) onToast.warn('请输入命令内容')
      return
    }
    setBusy(true)
    try {
      await rpc('quick.save', { command: { text, label: String(label || '').trim() || undefined, scope } })
      report('quick', '已保存快捷命令', { scope, length: text.length })
      setDraft('')
      setLabel('')
      if (onToast) onToast.success('已保存快捷命令')
      load()
    } catch (err) {
      const message = errorText(err)
      report('quick', '保存快捷命令失败', { message, code: err && err.code })
      if (onToast) onToast.error('保存失败：' + message)
    } finally {
      setBusy(false)
    }
  }, [draft, label, load, onToast, scope])

  const remove = useCallback(
    async (command) => {
      const ok = await confirm({
        title: '删除快捷命令',
        message: '确定删除「' + (command.label || command.text) + '」？',
        confirmText: '删除',
        danger: true
      })
      if (!ok) return
      try {
        await rpc('quick.delete', { id: command.id })
        report('quick', '已删除快捷命令', { id: command.id })
        load()
      } catch (err) {
        const message = errorText(err)
        report('quick', '删除快捷命令失败', { message })
        if (onToast) onToast.error('删除失败：' + message)
      }
    },
    [confirm, load, onToast]
  )

  const visible = items.filter((command) => command.scope === 'global' || command.scope === serverId)

  return e(
    'div',
    { className: 'lssh-quick' },
    e(
      'div',
      { className: 'lssh-quick-head' },
      e(Icon, { name: 'hist', size: 14 }),
      e('span', { className: 'lssh-quick-title' }, '快捷命令 · 点击填入终端（不执行）'),
      e(IconBtn, { icon: 'refresh', title: '刷新', onClick: load }),
      e(IconBtn, { icon: 'close', title: '关闭', onClick: onClose })
    ),
    e(
      'div',
      { className: 'lssh-quick-list lssh-scroll' },
      error
        ? e(
            'div',
            { className: 'lssh-alert is-danger' },
            e('span', null, '加载失败：' + error),
            e(Btn, { size: 'sm', variant: 'ghost', icon: 'retry', onClick: load }, '重试')
          )
        : loading
          ? e('div', { style: { display: 'flex', justifyContent: 'center', padding: 14 } }, e(Spinner, { size: 15 }))
          : visible.length === 0
            ? e(
                'div',
                { className: 'lssh-quick-hint', style: { padding: '8px 4px' } },
                '还没有快捷命令。在下面输入内容并保存，之后点击即可填入当前终端（不会自动执行）。'
              )
            : visible.map((command) =>
                e(
                  'div',
                  { key: command.id, className: 'lssh-quick-item', role: 'button', tabIndex: 0, onClick: () => onInsert(command.text) },
                  e(Icon, { name: 'terminal', size: 13 }),
                  e(
                    'div',
                    { style: { flex: 1, minWidth: 0 } },
                    command.label ? e('div', { className: 'lssh-quick-label' }, command.label) : null,
                    e('div', { className: 'lssh-quick-text' }, command.text)
                  ),
                  e('span', { className: 'lssh-quick-label' }, command.scope === 'global' ? '全局' : '本机'),
                  e(IconBtn, {
                    icon: 'trash',
                    size: 13,
                    title: '删除',
                    onClick: (event) => {
                      event.stopPropagation()
                      remove(command)
                    }
                  })
                )
              )
    ),
    e(
      'div',
      { className: 'lssh-quick-form' },
      e(Textarea, {
        value: draft,
        rows: 2,
        placeholder: '例如：tail -f /var/log/nginx/error.log',
        onChange: setDraft
      }),
      e(
        'div',
        { className: 'lssh-quick-row' },
        e('div', { style: { flex: 1, minWidth: 0 } }, e(Input, {
          value: label,
          placeholder: '备注（可选）',
          onInput: setLabel
        })),
        e(Btn, {
          size: 'sm',
          variant: scope === 'global' ? 'soft' : 'outline',
          icon: 'server',
          onClick: () => setScope(scope === 'global' ? serverId : 'global')
        }, scope === 'global' ? '全局' : '仅本机'),
        e(Btn, { size: 'sm', variant: 'primary', icon: 'save', onClick: save, disabled: busy }, busy ? '保存中…' : '保存')
      )
    ),
    confirmNode
  )
}

// ── 工作台 ──────────────────────────────────────────────────────────────────
/** props: { server, state, onToast } */
export function Workspace({ server, state, onToast, registerOpenFile }) {
  const serverId = server.id
  const [tabs, setTabs] = useState([])
  const [panels, setPanels] = useState([])
  const [activeKey, setActiveKey] = useState(null)
  const [direction, setDirection] = useState('row')
  const [sizes, setSizes] = useState([1])
  const [quickOpen, setQuickOpen] = useState(false)
  // 底部磁盘面板：默认收起，状态条的胶囊和标签栏按钮都能开合
  const [disksOpen, setDisksOpen] = useState(false)
  const [paneStatus, setPaneStatus] = useState({})
  const [renaming, setRenaming] = useState(null)
  // 外观：终端与编辑器共用（appearance.js 默认 dark，浅色应用里终端也不会变白）
  const [appearanceMode, setAppearanceMode] = useAppearance()
  // 每个面板里终端当前字号（状态条显示活动面板的）
  const [fontSizes, setFontSizes] = useState({})

  const tabsRef = useRef(tabs)
  tabsRef.current = tabs
  const panelsRef = useRef(panels)
  panelsRef.current = panels
  const activeKeyRef = useRef(activeKey)
  activeKeyRef.current = activeKey
  const sizesRef = useRef(sizes)
  sizesRef.current = sizes
  const directionRef = useRef(direction)
  directionRef.current = direction

  const splitRef = useRef(null)
  const tabSeqRef = useRef(0)
  const panelSeqRef = useRef(0)
  const termCountRef = useRef(0)
  const bootedRef = useRef(false)
  const apisRef = useRef({})
  const registrarCacheRef = useRef(new Map())

  const [menuState, openMenu, closeMenu, menuNode] = useMenu()

  const nextTabId = () => {
    tabSeqRef.current += 1
    return 't' + tabSeqRef.current + '-' + Math.random().toString(36).slice(2, 7)
  }
  const nextPanelKey = () => {
    panelSeqRef.current += 1
    return 'p' + panelSeqRef.current
  }
  const createTerminalTab = () => {
    termCountRef.current += 1
    const id = nextTabId()
    return { id, kind: 'term', title: '终端 ' + termCountRef.current, paneKey: id }
  }

  // ── 外观（深色 / 浅色 / 跟随应用，终端 + 编辑器一起换）──────────────────────
  const cycleAppearance = useCallback(() => {
    const index = MODES.indexOf(appearanceMode)
    const next = MODES[(index + 1) % MODES.length]
    try {
      setAppearanceMode(next)
    } catch (error) {
      report('workspace', '切换配色失败', { message: String((error && error.message) || error) })
      return
    }
    report('workspace', '切换配色', { from: appearanceMode, to: next })
  }, [appearanceMode, setAppearanceMode])

  // 终端字号变化（状态条显示活动面板的当前字号）
  const handleFontSize = useCallback((panelKey, size) => {
    setFontSizes((prev) => (prev[panelKey] === size ? prev : { ...prev, [panelKey]: size }))
  }, [])

  const focusActivePanelTab = useCallback((tabId) => {
    const key = activeKeyRef.current || (panelsRef.current[0] && panelsRef.current[0].key)
    if (!key) return
    setPanels((prev) => prev.map((panel) => (panel.key === key ? { ...panel, tabId } : panel)))
    setActiveKey(key)
  }, [])

  // 一次性提交一整套布局（标签 / 面板 / 比例 / 活动面板）：关闭标签、关闭面板都走这里，
  // 避免在同一个事件里多次 setState 互相覆盖（例如先 closeTab 再 setPanels 会把刚修好的布局冲掉）。
  const commitLayout = useCallback((next) => {
    if (!next) return
    if (next.tabs) setTabs(next.tabs)
    if (next.panels) setPanels(next.panels)
    if (next.sizes && next.sizes.length) setSizes(next.sizes)
    if ('activeKey' in next) setActiveKey(next.activeKey || null)
  }, [])

  // 初始化：优先恢复这台服务器上次的布局（终端标签的 id 就是 paneKey，能直接接回原 PTY 的历史输出），
  // 没有存档或存档不可用才开一个终端 + 一个面板。
  const persistTimerRef = useRef(0)
  const pendingLayoutRef = useRef(null)
  useEffect(() => {
    if (bootedRef.current) return
    bootedRef.current = true
    const stored = readLayout(serverId)
    const restored = restoreLayout(stored, createTerminalTab)
    let next = restored
    if (!next) {
      const tab = createTerminalTab()
      const panelKey = nextPanelKey()
      next = {
        tabs: [tab],
        panels: [{ key: panelKey, tabId: tab.id }],
        sizes: [1],
        activeKey: panelKey,
        direction: 'row'
      }
    }
    // 自增计数器推到存档已用编号之后，避免新建标签/面板时撞号（id 形如 t12-ab3df / p3）
    let termTabs = 0
    next.tabs.forEach((tab) => {
      const tabMatch = /^t(\d+)-/.exec(tab.id || '')
      if (tabMatch) tabSeqRef.current = Math.max(tabSeqRef.current, Number(tabMatch[1]) || 0)
      if (tab.kind === 'term') {
        termTabs += 1
        const titleMatch = /(\d+)\s*$/.exec(tab.title || '')
        if (titleMatch) termCountRef.current = Math.max(termCountRef.current, Number(titleMatch[1]) || 0)
      }
    })
    termCountRef.current = Math.max(termCountRef.current, termTabs)
    next.panels.forEach((panel) => {
      const panelMatch = /^p(\d+)$/.exec(panel.key || '')
      if (panelMatch) panelSeqRef.current = Math.max(panelSeqRef.current, Number(panelMatch[1]) || 0)
    })
    setTabs(next.tabs)
    setPanels(next.panels)
    setActiveKey(next.activeKey)
    setSizes(next.sizes)
    setDirection(next.direction || 'row')
    report('workspace', restored ? '恢复上次布局' : '工作台已初始化', {
      serverId,
      restored: !!restored,
      repaired: restored ? restored.repaired : null,
      tabs: next.tabs.length,
      panels: next.panels.length,
      activeKey: next.activeKey
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 布局写回 localStorage：节流 ≥600ms（拖动 gutter / 连续开标签时不做无谓写入）
  useEffect(() => {
    if (!bootedRef.current) return
    if (!panels.length) return
    pendingLayoutRef.current = {
      tabs: tabs.map((tab) => ({
        id: tab.id,
        kind: tab.kind,
        title: tab.title,
        path: tab.path,
        fileKind: tab.fileKind
      })),
      panels: panels.map((panel) => ({ key: panel.key, tabId: panel.tabId })),
      ratios: sizes,
      activeKey,
      direction
    }
    if (persistTimerRef.current) return
    persistTimerRef.current = window.setTimeout(() => {
      persistTimerRef.current = 0
      const snapshot = pendingLayoutRef.current
      if (!snapshot) return
      writeLayout(serverId, snapshot)
    }, LAYOUT_WRITE_DELAY_MS)
  }, [tabs, panels, sizes, activeKey, direction, serverId])

  // 卸载（切到对话面板 / 切服务器 / 独立窗口关闭）前把最后一份布局落盘
  useEffect(() => {
    return () => {
      if (persistTimerRef.current) {
        window.clearTimeout(persistTimerRef.current)
        persistTimerRef.current = 0
      }
      const snapshot = pendingLayoutRef.current
      if (!snapshot) return
      if (writeLayout(serverId, snapshot)) {
        report('workspace', '布局已保存', { serverId, tabs: snapshot.tabs.length, panels: snapshot.panels.length })
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverId])

  const addTerminalTab = useCallback(() => {
    const tab = createTerminalTab()
    setTabs((prev) => prev.concat(tab))
    focusActivePanelTab(tab.id)
    report('workspace', '新建终端标签', { serverId, tabId: tab.id })
  }, [focusActivePanelTab, serverId])

  const activateTab = useCallback(
    (tabId) => {
      const shown = panelsRef.current.find((panel) => panel.tabId === tabId)
      if (shown) {
        setActiveKey(shown.key)
        return
      }
      focusActivePanelTab(tabId)
    },
    [focusActivePanelTab]
  )

  const closeTab = useCallback(
    (tabId) => {
      const tab = tabsRef.current.find((item) => item.id === tabId)
      if (tab && tab.kind === 'term') closeTerminalSession(tabId)
      setPaneStatus((prev) => {
        if (!(tabId in prev)) return prev
        const next = { ...prev }
        delete next[tabId]
        return next
      })
      delete apisRef.current[tabId]
      registrarCacheRef.current.delete(tabId)

      const nextTabs = tabsRef.current.filter((item) => item.id !== tabId)
      const nextPanels = panelsRef.current.map((panel) => (panel.tabId === tabId ? { ...panel, tabId: null } : panel))
      const next = repairLayout({
        tabs: nextTabs,
        panels: nextPanels,
        ratios: sizesRef.current.slice(),
        activeKey: activeKeyRef.current,
        makeTerminal: createTerminalTab
      })
      commitLayout(next)
      report('workspace', '关闭标签', {
        tabId,
        kind: tab && tab.kind,
        tabs: next.tabs.length,
        panels: next.panels.length,
        layout: next.repaired || 'unchanged'
      })
    },
    [commitLayout]
  )

  const closePanel = useCallback(
    (panelKey) => {
      const prevPanels = panelsRef.current
      if (prevPanels.length <= 1) return
      const panel = prevPanels.find((item) => item.key === panelKey)
      let nextTabs = tabsRef.current
      if (panel && panel.tabId) {
        const closingId = panel.tabId
        const tab = nextTabs.find((item) => item.id === closingId)
        if (tab && tab.kind === 'term') closeTerminalSession(closingId)
        setPaneStatus((prev) => {
          if (!(closingId in prev)) return prev
          const next = { ...prev }
          delete next[closingId]
          return next
        })
        delete apisRef.current[closingId]
        registrarCacheRef.current.delete(closingId)
        nextTabs = nextTabs.filter((item) => item.id !== closingId)
      }
      const ratios = prevPanels
        .map((item, index) => ({ key: item.key, ratio: sizesRef.current[index] || 1 }))
        .filter((entry) => entry.key !== panelKey)
        .map((entry) => entry.ratio)
      const rest = prevPanels.filter((item) => item.key !== panelKey)
      const fallbackKey = rest[0] ? rest[0].key : null
      const next = repairLayout({
        tabs: nextTabs,
        panels: rest,
        ratios,
        activeKey: activeKeyRef.current === panelKey ? fallbackKey : activeKeyRef.current,
        makeTerminal: createTerminalTab
      })
      commitLayout(next)
      report('workspace', '关闭面板', { panelKey, panels: next.panels.length, layout: next.repaired || 'unchanged' })
    },
    [commitLayout]
  )

  const splitPane = useCallback(
    (nextDirection) => {
      if (panelsRef.current.length >= PANEL_MAX) {
        if (onToast) onToast.warn('最多同时显示 ' + PANEL_MAX + ' 个面板')
        return
      }
      const tab = createTerminalTab()
      const panelKey = nextPanelKey()
      const dir = nextDirection === 'column' ? 'column' : 'row'
      setTabs((prev) => prev.concat(tab))
      setPanels((prev) => prev.concat({ key: panelKey, tabId: tab.id }))
      setDirection(dir)
      setSizes(normalizeSizes(panelsRef.current.concat({ key: panelKey }).map(() => 1)))
      setActiveKey(panelKey)
      report('workspace', '新增分屏面板', { dir, panels: panelsRef.current.length + 1, tabId: tab.id })
    },
    [onToast]
  )

  // 拖动 gutter 调整比例
  const startDrag = useCallback((index, event) => {
    if (event.button !== undefined && event.button !== 0) return
    event.preventDefault()
    const container = splitRef.current
    if (!container) return
    const rect = container.getBoundingClientRect()
    const vertical = directionRef.current === 'column'
    const total = vertical ? rect.height : rect.width
    const startSizes = sizesRef.current.slice()
    if (!total || startSizes.length < index + 2) return
    const startPos = vertical ? event.clientY : event.clientX
    const target = event.currentTarget
    if (target && target.classList) target.classList.add('is-dragging')
    let frame = 0
    let latest = null
    const apply = () => {
      frame = 0
      if (latest === null) return
      const delta = (latest - startPos) / total
      const next = startSizes.slice()
      next[index] = Math.max(PANEL_MIN_RATIO, startSizes[index] + delta)
      next[index + 1] = Math.max(PANEL_MIN_RATIO, startSizes[index + 1] - delta)
      setSizes(normalizeSizes(next))
    }
    const onMove = (moveEvent) => {
      latest = vertical ? moveEvent.clientY : moveEvent.clientX
      if (frame) return
      frame = window.requestAnimationFrame(apply)
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      if (frame) window.cancelAnimationFrame(frame)
      if (target && target.classList) target.classList.remove('is-dragging')
      report('workspace', '调整分屏比例', { sizes: sizesRef.current.map((value) => Math.round(value * 1000) / 1000) })
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }, [])

  // 打开文件标签（左侧文件面板 App-level 的 onOpenFile → 经 registerOpenFile 转进来）
  const openFileTab = useCallback(
    (file) => {
      if (!file || !file.path) return
      const existing = tabsRef.current.find((tab) => tab.kind === 'file' && tab.path === file.path)
      if (existing) {
        activateTab(existing.id)
        return
      }
      const tab = {
        id: nextTabId(),
        kind: 'file',
        title: file.name || baseNameRemote(file.path) || file.path,
        path: file.path,
        fileKind: file.kind || null
      }
      setTabs((prev) => prev.concat(tab))
      focusActivePanelTab(tab.id)
      report('workspace', '打开文件标签', { serverId, path: file.path, kind: file.kind })
    },
    [activateTab, focusActivePanelTab, serverId]
  )

  // 把「打开文件标签」注册给 app.js：文件面板由 App 渲染（左侧常驻列），不在本组件的树里
  const registerOpenFileRef = useRef(registerOpenFile)
  registerOpenFileRef.current = registerOpenFile
  useEffect(() => {
    const register = registerOpenFileRef.current
    if (typeof register !== 'function') return undefined
    const handler = (file) => openFileTab(file)
    try {
      register(handler)
    } catch (error) {
      report('workspace', '注册打开文件回调失败', { message: String((error && error.message) || error) })
    }
    return () => {
      try {
        register(null)
      } catch (error) {
        /* 卸载时注册失败可忽略 */
      }
    }
  }, [openFileTab])

  const registerTerminalApi = useCallback((tabId) => {
    const cache = registrarCacheRef.current
    let registrar = cache.get(tabId)
    if (!registrar) {
      registrar = (api) => {
        if (api) apisRef.current[tabId] = api
        else delete apisRef.current[tabId]
      }
      cache.set(tabId, registrar)
    }
    return registrar
  }, [])

  const insertToActiveTerminal = useCallback(
    (text) => {
      const activePanel =
        panelsRef.current.find((panel) => panel.key === activeKeyRef.current) || panelsRef.current[0]
      let tabId = activePanel && activePanel.tabId
      let api = tabId ? apisRef.current[tabId] : null
      if (!api) {
        const fallback = tabsRef.current.find((tab) => tab.kind === 'term' && apisRef.current[tab.id])
        if (fallback) {
          api = apisRef.current[fallback.id]
          tabId = fallback.id
        }
      }
      if (!api) {
        if (onToast) onToast.warn('请先打开一个终端面板')
        return false
      }
      try {
        api.insert(String(text || ''))
        api.focus()
      } catch (error) {
        report('workspace', '填入快捷命令失败', { message: String((error && error.message) || error) })
        if (onToast) onToast.error('填入失败：' + errorText(error))
        return false
      }
      report('workspace', '快捷命令已填入终端（未执行）', { tabId, length: String(text || '').length })
      if (onToast) onToast.info('已填入终端，按 Enter 才会执行')
      return true
    },
    [onToast]
  )

  const commitRename = useCallback((value) => {
    setRenaming((current) => {
      if (!current) return null
      const title = String(value === undefined ? current.value : value).trim()
      if (title) {
        setTabs((prev) => prev.map((tab) => (tab.id === current.tabId ? { ...tab, title } : tab)))
        report('workspace', '重命名标签', { tabId: current.tabId, title })
      }
      return null
    })
  }, [])

  // 状态横幅
  const status = (state && state.status) || 'disconnected'
  // 磁盘/内存等系统信息只有真正做到会话的服务器才读得到
  const isConnected = status === 'connected'
  const meta = statusMeta(status)
  let banner = null
  if (status === 'retrying') {
    banner = e(
      'div',
      { className: 'lssh-banner is-warn' },
      e(Spinner, { size: 13 }),
      e(
        'span',
        { className: 'lssh-banner-text' },
        '连接已断开，正在重连（第 ' + ((state && state.attempt) || 1) + '/' + ((state && state.maxAttempts) || 6) + ' 次）'
      ),
      e(
        Btn,
        {
          size: 'sm',
          variant: 'ghost',
          icon: 'stop',
          onClick: () => {
            rpc('servers.stopRetry', { id: serverId }).catch((error) => {
              report('workspace', '停止重试失败', { message: errorText(error) })
              if (onToast) onToast.error('停止重试失败：' + errorText(error))
            })
          }
        },
        '停止重试'
      )
    )
  } else if (status === 'error') {
    banner = e(
      'div',
      { className: 'lssh-banner is-error' },
      e(Icon, { name: 'alert', size: 13 }),
      e(
        'span',
        { className: 'lssh-banner-text' },
        '连接失败：' + ((state && state.error && state.error.message) || '未知错误')
      ),
      e(
        Btn,
        {
          size: 'sm',
          variant: 'ghost',
          icon: 'retry',
          onClick: () => {
            rpc('servers.reconnect', { id: serverId }).catch((error) => {
              report('workspace', '重连失败', { message: errorText(error) })
              if (onToast) onToast.error('重连失败：' + errorText(error))
            })
          }
        },
        '重试'
      )
    )
  } else if (status === 'connecting' || status === 'authenticating') {
    banner = e(
      'div',
      { className: 'lssh-banner is-ok' },
      e(Spinner, { size: 13 }),
      e('span', { className: 'lssh-banner-text' }, status === 'authenticating' ? '正在认证…' : '正在连接服务器…')
    )
  } else if (status === 'disconnected') {
    banner = e(
      'div',
      { className: 'lssh-banner is-warn' },
      e(Icon, { name: 'plugOff', size: 13 }),
      e('span', { className: 'lssh-banner-text' }, '尚未连接，终端会在连接成功后自动打开'),
      e(
        Btn,
        {
          size: 'sm',
          variant: 'ghost',
          icon: 'plug',
          onClick: () => {
            rpc('servers.connect', { id: serverId }).catch((error) => {
              report('workspace', '连接失败', { message: errorText(error) })
              if (onToast) onToast.error('连接失败：' + errorText(error))
            })
          }
        },
        '连接'
      )
    )
  }

  const addMenuItems = [
    { id: 'term', label: '新建终端', icon: 'terminal', hint: '标签', onClick: addTerminalTab },
    { separator: true },
    { id: 'splitH', label: '左右分屏', icon: 'splitH', disabled: panels.length >= PANEL_MAX, onClick: () => splitPane('row') },
    { id: 'splitV', label: '上下分屏', icon: 'splitV', disabled: panels.length >= PANEL_MAX, onClick: () => splitPane('column') }
  ]

  const activeTabId = (() => {
    const activePanel = panels.find((panel) => panel.key === activeKey)
    return activePanel ? activePanel.tabId : null
  })()
  const activeTab = tabs.find((tab) => tab.id === activeTabId) || null
  const activeFontSize = activeKey && fontSizes[activeKey]
  // follow 模式下宿主主题切换要重新取色（terminalTheme 在 follow 时会探测宿主 --lssh-bg）
  const [hostProbe, setHostProbe] = useState(0)
  useEffect(() => {
    if (appearanceMode !== 'follow') return undefined
    let observer = null
    try {
      observer = new MutationObserver(() => setHostProbe((n) => n + 1))
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['class', 'style', 'data-theme', 'data-dsw-theme', 'data-color-scheme']
      })
    } catch (error) {
      /* 探测失败时用当前配色即可 */
    }
    return () => {
      if (observer) observer.disconnect()
    }
  }, [appearanceMode])
  const terminalBackground = useMemo(() => terminalTheme(appearanceMode), [appearanceMode, hostProbe]).background

  const renderPaneHead = (panel) => {
    const tab = tabs.find((item) => item.id === panel.tabId) || null
    return e(
      'div',
      { className: 'lssh-pane-head' },
      e(Icon, { name: iconForTab(tab), size: 12 }),
      e('span', { className: 'lssh-pane-title', title: tab ? tab.title : '空面板' }, tab ? tab.title : '空面板'),
      e(IconBtn, {
        icon: 'dots',
        title: '面板操作',
        onClick: (event) =>
          openMenu(event, () => [
            { id: 'switch', label: '切换到当前标签', icon: 'link', disabled: !activeTabId || !activeKey || activeKey === panel.key, onClick: () => { if (activeTabId) { setPanels((prev) => prev.map((item) => (item.key === panel.key ? { ...item, tabId: activeTabId } : item))); report('workspace', '面板切换标签', { panelKey: panel.key, tabId: activeTabId }) } } },
            { id: 'term', label: '在本面板新建终端', icon: 'terminal', onClick: () => { const tab = createTerminalTab(); setTabs((prev) => prev.concat(tab)); setPanels((prev) => prev.map((item) => (item.key === panel.key ? { ...item, tabId: tab.id } : item))); setActiveKey(panel.key) } },
            { separator: true },
            { id: 'splitH', label: '左右分屏', icon: 'splitH', disabled: panels.length >= PANEL_MAX, onClick: () => splitPane('row') },
            { id: 'splitV', label: '上下分屏', icon: 'splitV', disabled: panels.length >= PANEL_MAX, onClick: () => splitPane('column') },
            { separator: true },
            { id: 'closePanel', label: '关闭此面板', icon: 'close', danger: true, disabled: panels.length <= 1, onClick: () => closePanel(panel.key) }
          ])
      })
    )
  }

  const renderPaneBody = (panel) => {
    const tab = tabs.find((item) => item.id === panel.tabId) || null
    if (!tab) {
      return e(
        'div',
        { className: 'lssh-pane-empty' },
        e(Empty, {
          icon: 'terminal',
          title: '空面板',
          hint: '从上方标签栏选择标签，或在这里新建终端。'
        }, [
          e(Btn, { key: 'term', size: 'sm', variant: 'soft', icon: 'terminal', onClick: () => { const next = createTerminalTab(); setTabs((prev) => prev.concat(next)); setPanels((prev) => prev.map((item) => (item.key === panel.key ? { ...item, tabId: next.id } : item))) } }, '新建终端')
        ])
      )
    }
    if (tab.kind === 'term') {
      return e(TerminalPane, {
        serverId,
        paneKey: tab.id,
        active: panel.key === activeKey,
        state,
        onToast,
        onFontSize: (size) => handleFontSize(panel.key, size),
        registerApi: registerTerminalApi(tab.id),
        onStatus: (payload) => {
          const phase = payload && payload.phase
          setPaneStatus((prev) => (prev[tab.id] === phase ? prev : { ...prev, [tab.id]: phase }))
        }
      })
    }
    return e(EditorPane, {
      serverId,
      path: tab.path,
      onClose: () => closeTab(tab.id),
      onToast
    })
  }

  return e(
    'div',
    { className: 'lssh-workbench' },
    banner,
    e(
      'div',
      { className: 'lssh-tabbar' },
      e(
        'div',
        { className: 'lssh-tabs' },
        tabs.map((tab) => {
          const isActive = tab.id === activeTabId
          const phase = paneStatus[tab.id]
          return e(
            'div',
            {
              key: tab.id,
              className: 'lssh-tab' + (isActive ? ' is-active' : ''),
              role: 'tab',
              title: effectTitle(tab),
              onClick: () => activateTab(tab.id),
              onDoubleClick: () => setRenaming({ tabId: tab.id, value: tab.title }),
              onAuxClick: (event) => {
                if (event.button === 1) closeTab(tab.id)
              }
            },
            e('span', { className: 'lssh-tab-icon' }, e(Icon, { name: iconForTab(tab), size: 12 })),
            renaming && renaming.tabId === tab.id
              ? e(Input, {
                  value: renaming.value,
                  autoFocus: true,
                  onInput: (value) => setRenaming({ tabId: tab.id, value }),
                  onKeyDown: (event) => {
                    if (event.key === 'Enter') commitRename()
                    else if (event.key === 'Escape') setRenaming(null)
                  },
                  onBlur: () => commitRename()
                })
              : e('span', { className: 'lssh-ellipsis' }, tab.title),
            phase === 'error' || phase === 'exited'
              ? e('span', { className: 'lssh-tab-dot' + (phase === 'error' ? ' is-error' : '') })
              : null,
            e(
              'span',
              {
                className: 'lssh-tab-close',
                role: 'button',
                title: '关闭标签',
                onClick: (event) => {
                  event.stopPropagation()
                  closeTab(tab.id)
                }
              },
              e(Icon, { name: 'close', size: 11 })
            )
          )
        })
      ),
      e(
        'div',
        { className: 'lssh-tabbar-actions' },
        e(IconBtn, {
          icon: 'plus',
          title: '新建标签',
          onClick: (event) => openMenu(event, () => addMenuItems)
        }),
        e(IconBtn, {
          icon: 'splitH',
          title: '左右分屏',
          active: direction === 'row' && panels.length > 1,
          onClick: () => splitPane('row')
        }),
        e(IconBtn, {
          icon: 'splitV',
          title: '上下分屏',
          active: direction === 'column' && panels.length > 1,
          onClick: () => splitPane('column')
        }),
        e(IconBtn, {
          icon: 'hist',
          title: '快捷命令',
          active: quickOpen,
          onClick: () => setQuickOpen((open) => !open)
        }),
        e(IconBtn, {
          icon: 'disk',
          title: disksOpen ? '收起磁盘面板' : '磁盘与内存（实时）',
          active: disksOpen,
          onClick: () => setDisksOpen((open) => !open)
        })
      )
    ),
    e(
      'div',
      { className: 'lssh-split' + (direction === 'column' ? ' is-vertical' : ''), ref: splitRef },
      panels.map((panel, index) => {
        const paneTab = tabs.find((item) => item.id === panel.tabId) || null
        const isTermPane = !!(paneTab && paneTab.kind === 'term')
        return e(
          Fragment,
          { key: panel.key },
          index > 0
            ? e('div', { className: 'lssh-gutter', onMouseDown: (event) => startDrag(index - 1, event) })
            : null,
          e(
            'div',
            {
              className: 'lssh-pane' + (panel.key === activeKey ? ' is-active-pane' : ''),
              style: {
                flexGrow: String(sizes[index] || 1),
                flexBasis: '0%',
                minWidth: 0,
                // 终端面板整块用终端底色（xterm 的 theme 只管 canvas，四周 padding 会露出宿主白底）
                background: isTermPane ? terminalBackground : undefined
              },
              onMouseDownCapture: () => {
                if (activeKeyRef.current !== panel.key) setActiveKey(panel.key)
              }
            },
            // 单面板时隐藏标题条：它和标签栏显示的是同一个标签，多一行只会显得杂乱
            panels.length > 1 ? renderPaneHead(panel) : null,
            e('div', { className: 'lssh-pane-body' }, renderPaneBody(panel))
          )
        )
      })
    ),
    // 底部磁盘面板（实时）：放在分屏区与状态条之间，收起时不占高度、也不轮询
    disksOpen
      ? e(DiskPanel, {
          serverId,
          active: !!isConnected,
          onClose: () => setDisksOpen(false),
          onToast
        })
      : null,
    // 全工作台唯一的状态条：快捷键提示 + 主题切换（终端的提示行上移到这里，避免每个终端面板重复一条）
    e(
      'div',
      { className: 'lssh-workbench-status' },
      e(
        'span',
        { className: 'lssh-status-hints' },
        e('span', null, 'Ctrl+Shift+F 搜索'),
        e('span', { className: 'lssh-sep' }, '·'),
        e('span', null, 'Ctrl+Shift+± 字号' + (activeTab && activeTab.kind === 'term' && activeFontSize ? ' ' + activeFontSize + 'px' : '')),
        e('span', { className: 'lssh-sep' }, '·'),
        e('span', null, 'Ctrl+Shift+C/V 复制粘贴'),
        e('span', { className: 'lssh-sep' }, '·'),
        e('span', null, '右键更多')
      ),
      e(DiskChip, {
        serverId,
        active: !!isConnected,
        open: disksOpen,
        onClick: () => setDisksOpen((open) => !open)
      }),
      e('span', {
        className: 'lssh-status-swatch',
        title: '当前终端底色 ' + terminalBackground,
        style: { background: terminalBackground }
      }),
      e(
        Btn,
        {
          size: 'sm',
          variant: 'ghost',
          icon: 'eye',
          title: '终端与编辑器配色（跟随应用=使用应用主题的亮暗）',
          onClick: cycleAppearance
        },
        '主题：' + (MODE_LABELS[appearanceMode] || appearanceMode)
      )
    ),
    quickOpen
      ? e(QuickCommands, {
          serverId,
          onToast,
          onInsert: (text) => insertToActiveTerminal(text),
          onClose: () => setQuickOpen(false)
        })
      : null,
    e(TransfersDock, { onToast }),
    menuNode
  )
}

function effectTitle(tab) {
  if (!tab) return ''
  if (tab.kind === 'term') return tab.title + '（双击重命名）'
  return tab.path || tab.title
}
