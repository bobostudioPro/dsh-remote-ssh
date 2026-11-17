// dsh-remote-ssh — 主面板（client-shell）
// 布局：topbar（全宽） / body = 左远程文件栏（可拖宽、可关） + 右工作台（Workspace）
// 服务器列表不再是常驻列，改成左侧抽屉（overlay，选中/ESC/点外部自动关）。
// 事件流只在这里 subscribe 一次，然后分发给子组件：
//   ssh / hostkey / auth / auth-done / toast  → 本地状态与弹窗
//   term / term-exit                          → terminal.js 的 emitTermEvent()
import { createElement as e, useCallback, useEffect, useRef, useState } from './react.js'
import { Badge, Btn, Empty, Icon, IconBtn, Spinner, injectCss, useToast } from './ui.js'
import { errorText, report, rpc, subscribe } from './api.js'
import { AuthDialog, HostKeyDialog, ServerDialog, ServersPage, statusMeta } from './servers-page.js'
import { Workspace } from './workspace.js'
import { FilesPanel } from './files.js'
import { emitTermEvent, markServerTerminalsDead } from './terminal.js'

const CSS = `
.lssh-shell{position:relative;display:flex;flex-direction:column;flex:1;min-height:0;height:100%;overflow:hidden}
.lssh-body{flex:1;min-height:0;display:flex;overflow:hidden}
.lssh-files-col{display:flex;flex-direction:column;min-height:0;min-width:0;flex:0 0 auto;overflow:hidden;border-right:1px solid var(--lssh-line);background:var(--lssh-layer1)}
.lssh-files-gutter{flex:0 0 4px;width:4px;cursor:col-resize;background:transparent;transition:background .12s}
.lssh-files-gutter:hover,.lssh-files-gutter.is-dragging{background:var(--lssh-brand)}
.lssh-main-col{flex:1;min-width:0;min-height:0;display:flex;flex-direction:column;background:var(--lssh-bg);position:relative}
.lssh-drawer{position:absolute;left:0;top:0;bottom:0;width:300px;z-index:30;display:flex;flex-direction:column;min-height:0;background:var(--lssh-layer1);border-right:1px solid var(--lssh-line-strong);box-shadow:var(--lssh-shadow);animation:lssh-drawer-in .14s ease-out}
@keyframes lssh-drawer-in{from{transform:translateX(-12px);opacity:.4}to{transform:translateX(0);opacity:1}}
.lssh-drawer-head{display:flex;align-items:center;gap:6px;padding:9px 6px 7px 12px;border-bottom:1px solid var(--lssh-line);flex:0 0 auto;background:var(--lssh-sidebar)}
.lssh-drawer-title{font-size:12px;font-weight:600;letter-spacing:.03em;color:var(--lssh-text-2);white-space:nowrap;flex:1;min-width:0}
.lssh-drawer-body{flex:1;min-height:0;overflow:auto}
.lssh-shell-title{display:flex;align-items:center;gap:8px;min-width:0;flex:1}
.lssh-shell-name{font-size:13px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:220px}
.lssh-shell-addr{font-family:var(--lssh-mono);font-size:11.5px;color:var(--lssh-text-2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.lssh-shell-tools{display:flex;align-items:center;gap:6px;flex:0 0 auto}
.lssh-topbar-nav{display:flex;align-items:center;gap:2px;flex:0 0 auto;margin-right:2px}
.lssh-topbar-sep{width:1px;height:16px;background:var(--lssh-line);flex:0 0 auto;margin:0 4px}
.lssh-shell-fill{flex:1;min-height:0;display:flex;flex-direction:column;align-items:center;justify-content:center;padding:24px;text-align:center;gap:10px}
.lssh-empty-actions{display:grid;gap:8px;width:200px;max-width:100%;justify-items:stretch;margin-top:2px}
.lssh-empty-actions>*{width:100%;justify-content:center}
.lssh-shell-banners{flex:0 0 auto;display:flex;flex-direction:column;gap:0}
.lssh-shell-banner{display:flex;align-items:center;gap:8px;padding:7px 12px;font-size:12px;border-bottom:1px solid var(--lssh-line)}
.lssh-shell-banner.is-error{background:var(--lssh-layer2);color:var(--lssh-error);box-shadow:inset 2px 0 0 var(--lssh-error)}
.lssh-shell-banner.is-warn{background:var(--lssh-layer2);color:var(--lssh-warn);box-shadow:inset 2px 0 0 var(--lssh-warn)}
.lssh-shell-banner.is-info{background:var(--lssh-layer1);color:var(--lssh-text-2)}
.lssh-shell-banner .lssh-shell-banner-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.lssh-stage-icon{display:flex;align-items:center;justify-content:center;width:56px;height:56px;border-radius:14px;background:var(--lssh-layer1);border:1px solid var(--lssh-line);color:var(--lssh-text-2)}
.lssh-stage-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;justify-content:center}
.lssh-stage-title{font-size:14px;font-weight:600}
.lssh-stage-text{font-size:12px;line-height:1.65;color:var(--lssh-text-2);max-width:460px}
.lssh-stage-meta{font-family:var(--lssh-mono);font-size:11.5px;color:var(--lssh-text-2);opacity:.85}
.lssh-stage-actions{display:flex;align-items:center;gap:8px;margin-top:4px}
`

injectCss('shell-app', CSS)

const SELECTED_KEY = 'dsh-remote-ssh.selected'
const FILES_WIDTH_KEY = 'dsh-remote-ssh.filesWidth'
const FILES_WIDTH_DEFAULT = 280
const FILES_WIDTH_MIN = 220
const FILES_WIDTH_MAX = 560

function clampWidth(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return FILES_WIDTH_DEFAULT
  return Math.max(FILES_WIDTH_MIN, Math.min(FILES_WIDTH_MAX, Math.round(number)))
}

function readStored(key, fallback) {
  try {
    const value = window.localStorage.getItem(key)
    return value == null ? fallback : value
  } catch (error) {
    return fallback
  }
}

function writeStored(key, value) {
  try {
    window.localStorage.setItem(key, value)
  } catch (error) {
    /* localStorage 不可用时忽略 */
  }
}

function sameState(a, b) {
  if (a === b) return true
  if (!a || !b) return false
  return a.status === b.status && a.since === b.since && a.attempt === b.attempt
}

// ssh.states 返回的 pendings 形状做兼容处理
function normalizePendingHost(entry) {
  if (!entry) return null
  if (entry.pending) return { serverId: entry.serverId, pending: entry.pending }
  if (entry.host && entry.algo) return { serverId: entry.serverId, pending: entry }
  return null
}

function normalizePendingAuth(entry) {
  if (!entry) return null
  if (Array.isArray(entry.prompts) || entry.requestId) {
    return {
      serverId: entry.serverId,
      requestId: entry.requestId,
      name: entry.name || '',
      instructions: entry.instructions || '',
      prompts: entry.prompts || []
    }
  }
  if (entry.request && typeof entry.request === 'object') {
    return normalizePendingAuth(Object.assign({ serverId: entry.serverId }, entry.request))
  }
  return null
}

function ConnectStage({ server, state, onToast }) {
  const [busy, setBusy] = useState(false)
  const status = (state && state.status) || 'disconnected'
  const meta = statusMeta(status)
  const running = status === 'connecting' || status === 'authenticating'
  const retrying = status === 'retrying'
  const attempt = (state && state.attempt) || 1
  const maxAttempts = (state && state.maxAttempts) || 6

  const run = useCallback(
    async (endpoint, verb) => {
      setBusy(true)
      try {
        await rpc(endpoint, { id: server.id })
        report('app', verb + '请求已发送', { serverId: server.id, endpoint })
        onToast.info(verb + '…')
      } catch (error) {
        report('app', verb + '失败', { serverId: server.id, endpoint, message: errorText(error) })
        onToast.error(verb + '失败：' + errorText(error))
      } finally {
        setBusy(false)
      }
    },
    [server.id, onToast]
  )

  let text = '点击下方「连接」开始建立 SSH 连接。连接成功后会自动打开终端工作台。'
  if (running) text = '正在建立到 ' + server.host + ':' + String(server.port || 22) + ' 的连接…'
  if (status === 'authenticating') text = '正在认证…如果服务器要求交互式认证，会弹窗询问。'
  if (retrying) {
    text =
      '连接中断，正在重试（第 ' +
      attempt +
      '/' +
      maxAttempts +
      ' 次）' +
      (state && state.nextRetryAt ? '，下次尝试 ' + new Date(state.nextRetryAt).toLocaleTimeString() : '') +
      '。'
  }
  if (status === 'error') text = '连接失败：' + ((state && state.error && state.error.message) || '未知错误')

  const actions = []
  if (busy) {
    actions.push(e(Btn, { key: 'busy', size: 'sm', variant: 'soft', disabled: true }, '处理中…'))
  } else if (retrying) {
    actions.push(e(Btn, { key: 'stop', size: 'sm', variant: 'outline', icon: 'stop', onClick: () => run('servers.stopRetry', '停止重试') }, '停止重试'))
    actions.push(e(Btn, { key: 'rc', size: 'sm', variant: 'ghost', icon: 'retry', onClick: () => run('servers.reconnect', '重新连接') }, '立即重试'))
  } else if (running) {
    actions.push(e(Btn, { key: 'cancel', size: 'sm', variant: 'outline', icon: 'stop', onClick: () => run('servers.disconnect', '取消连接') }, '取消'))
  } else {
    actions.push(e(Btn, { key: 'conn', size: 'sm', variant: 'primary', icon: 'plug', onClick: () => run('servers.connect', '连接') }, status === 'error' ? '重新连接' : '连接'))
  }

  return e(
    'div',
    { className: 'lssh-shell-fill' },
    e(
      'div',
      { className: 'lssh-stage-icon' },
      running || retrying ? e(Spinner, { size: 22 }) : e(Icon, { name: server.auth === 'key' ? 'key' : 'server', size: 28 })
    ),
    e(
      'div',
      { className: 'lssh-stage-head' },
      e('span', { className: 'lssh-stage-title' }, (server.name || server.host) + ' · ' + meta.label),
      e(Badge, { tone: meta.tone }, meta.label)
    ),
    e('div', { className: 'lssh-stage-text' }, text),
    e('div', { className: 'lssh-stage-meta' }, server.username + '@' + server.host + ':' + String(server.port || 22)),
    e('div', { className: 'lssh-stage-actions' }, actions)
  )
}

export function App(props) {
  const toast = useToast()
  const toastRef = useRef(toast)
  toastRef.current = toast

  // 独立窗口（popout）：宿主用 /dsh-remote-ssh/popout?server=<id> 打开一个新页面，
  // 由 popout.js 渲染 <App standalone popoutServerId={id} />。此时不显示服务器列表/抽屉，
  // 也不写 SELECTED_KEY（别污染主窗口的选择）。
  const standalone = !!(props && props.standalone)
  const popoutServerId = (props && props.popoutServerId) || null
  const standaloneRef = useRef(standalone)
  standaloneRef.current = standalone

  // 宿主通过 entry.js 的 PanelRoot 传入 ctx（inject 已声明 'layout'）。
  // 极端情况下（被别处复用、ctx 缺失、layout 访问抛错）这里为 null，则隐藏「切换回对话」按钮，绝不抛错。
  let layoutCtx = null
  try {
    layoutCtx = (props && props.ctx && props.ctx.layout) || null
  } catch (error) {
    layoutCtx = null
  }
  const canSwitchToConversation = !!(layoutCtx && typeof layoutCtx.selectPanel === 'function')

  const [servers, setServers] = useState([])
  const [states, setStates] = useState({})
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState(null)
  const [selectedId, setSelectedId] = useState(() =>
    standalone ? popoutServerId : readStored(SELECTED_KEY, '') || null
  )
  // 服务器列表抽屉：默认打开（首次进入直接看到列表）；已有选中项时收起
  const [serversOpen, setServersOpen] = useState(true)
  const [filesOpen, setFilesOpen] = useState(true)
  const [filesWidth, setFilesWidth] = useState(() => clampWidth(readStored(FILES_WIDTH_KEY, FILES_WIDTH_DEFAULT)))
  // 文件面板 → 工作台 的「打开文件标签」通道（Workspace 挂载时把自己的 openFileTab 注册进来）
  const openFileRef = useRef(null)
  const [sseStatus, setSseStatus] = useState('connecting')
  const [hostkeyRequest, setHostkeyRequest] = useState(null)
  const [authRequest, setAuthRequest] = useState(null)
  // 首页空态直接弹「新建服务器」对话框（不等用户先进抽屉再点添加）
  const [createOpen, setCreateOpen] = useState(false)

  const mountedRef = useRef(true)
  const statesRef = useRef({})
  const serversRef = useRef([])
  const selectedRef = useRef(selectedId)
  selectedRef.current = selectedId
  serversRef.current = servers
  statesRef.current = states

  const load = useCallback(async (reason) => {
    report('app', '加载服务器列表', { reason })
    let listError = null
    let list = []
    try {
      const listValue = await rpc('servers.list')
      list = (listValue && Array.isArray(listValue.servers) ? listValue.servers : []) || []
    } catch (error) {
      listError = error
    }
    let stateMap = {}
    let pendings = null
    try {
      const stateValue = await rpc('ssh.states')
      stateMap = (stateValue && stateValue.states) || {}
      pendings = (stateValue && stateValue.pendings) || null
    } catch (error) {
      report('app', 'ssh.states 读取失败（继续使用事件流）', { message: errorText(error) })
    }
    if (!mountedRef.current) return
    setServers(list)
    if (!listError) {
      const mergedStates = Object.assign({}, statesRef.current, stateMap)
      statesRef.current = mergedStates
      setStates(mergedStates)
      setLoading(false)
      setLoadError(null)
    } else {
      setLoading(false)
      setLoadError(listError)
      report('app', '服务器列表加载失败', { message: errorText(listError), code: listError && listError.code })
      toastRef.current.error('服务器列表加载失败：' + errorText(listError))
    }
    if (pendings) {
      const hostEntry = (pendings.hostkeys || [])[0]
      const authEntry = (pendings.auths || [])[0]
      const host = normalizePendingHost(hostEntry)
      const auth = normalizePendingAuth(authEntry)
      if (host) setHostkeyRequest(host)
      if (auth) setAuthRequest(auth)
    }
    report('app', '服务器列表已就绪', { count: list.length, reason })
  }, [])

  const loadRef = useRef(load)
  loadRef.current = load

  // 首次挂载：拉取列表与状态
  useEffect(() => {
    mountedRef.current = true
    load('mount')
    return () => {
      mountedRef.current = false
    }
  }, [load])

  // 唯一的 SSE 订阅
  useEffect(() => {
    let openedBefore = false
    let refreshTimer = null

    const scheduleListRefresh = () => {
      if (refreshTimer) return
      refreshTimer = window.setTimeout(() => {
        refreshTimer = null
        if (!mountedRef.current) return
        rpc('servers.list')
          .then((value) => {
            if (!mountedRef.current) return
            const list = (value && Array.isArray(value.servers) ? value.servers : []) || []
            setServers(list)
          })
          .catch((error) => report('app', '刷新服务器列表失败', { message: errorText(error) }))
      }, 600)
    }

    const handleEvent = (event) => {
      if (!event || typeof event !== 'object' || typeof event.type !== 'string') return
      switch (event.type) {
        case 'hello': {
          report('app', '事件流已建立', { at: event.at })
          return
        }
        case 'ssh': {
          const serverId = event.serverId
          const nextState = event.state
          if (!serverId || !nextState) return
          const prevState = statesRef.current[serverId]
          const prevStatus = prevState && prevState.status
          if (sameState(prevState, nextState)) return
          const mergedStates = Object.assign({}, statesRef.current, { [serverId]: nextState })
          statesRef.current = mergedStates
          setStates(mergedStates)
          if (prevStatus !== nextState.status) {
            report('app', 'SSH 状态变化', {
              serverId,
              from: prevStatus || null,
              to: nextState.status,
              attempt: nextState.attempt,
              code: nextState.error && nextState.error.code
            })
            if (nextState.status === 'connected') {
              scheduleListRefresh()
              if (prevStatus && prevStatus !== 'connected') {
                toastRef.current.success('已连接到服务器')
              }
            }
            if (nextState.status === 'disconnected' || nextState.status === 'error') {
              markServerTerminalsDead(serverId)
            }
            if (nextState.status === 'error' && nextState.error && nextState.error.message) {
              toastRef.current.error('连接失败：' + nextState.error.message)
            }
          }
          return
        }
        case 'hostkey': {
          const pending = event.pending
          report('app', pending ? '收到主机指纹确认请求' : '主机指纹确认已结束', {
            serverId: event.serverId,
            kind: pending && pending.kind
          })
          setHostkeyRequest(pending ? { serverId: event.serverId, pending } : null)
          return
        }
        case 'auth': {
          report('app', '收到交互式认证请求', {
            serverId: event.serverId,
            requestId: event.requestId,
            promptCount: (event.prompts || []).length
          })
          setAuthRequest({
            serverId: event.serverId,
            requestId: event.requestId,
            name: event.name || '',
            instructions: event.instructions || '',
            prompts: event.prompts || []
          })
          return
        }
        case 'auth-done': {
          report('app', '交互式认证结束', { serverId: event.serverId, requestId: event.requestId, ok: event.ok })
          setAuthRequest((prev) => (prev && prev.requestId === event.requestId ? null : prev))
          if (!event.ok) toastRef.current.warn('交互式认证未通过（可能已取消或凭证错误）')
          return
        }
        case 'term':
        case 'term-exit': {
          emitTermEvent(event)
          return
        }
        case 'toast': {
          const level = event.level === 'error' || event.level === 'warn' ? event.level : 'info'
          toastRef.current.push(level, event.message || '')
          return
        }
        case 'transfer': {
          // TransfersDock 自行订阅
          return
        }
        default: {
          report('app', '未处理的事件类型', { type: event.type })
        }
      }
    }

    let off = null
    try {
      off = subscribe({
        onEvent: handleEvent,
        onStatus: (status) => {
          if (!mountedRef.current) return
          setSseStatus(status)
          report('app', '事件流状态', { status })
          if (status === 'open') {
            if (openedBefore) {
              report('app', '事件流已重连，重新同步状态')
              loadRef.current('sse-reopen')
            }
            openedBefore = true
          }
        }
      })
    } catch (error) {
      report('app', '订阅事件流失败', { message: errorText(error) })
      toastRef.current.error('订阅事件流失败：' + errorText(error))
    }

    return () => {
      if (refreshTimer) window.clearTimeout(refreshTimer)
      if (typeof off === 'function') off()
    }
  }, [])

  // 首次列表就绪后决定抽屉初始状态：没有可用选中项 → 抽屉打开
  const initialDrawerRef = useRef(false)
  useEffect(() => {
    if (loading || initialDrawerRef.current) return
    initialDrawerRef.current = true
    const hasSelected = !!(selectedId && servers.some((item) => item.id === selectedId))
    setServersOpen(!hasSelected)
    report('app', '初始抽屉状态', { open: !hasSelected, servers: servers.length, selected: selectedId || null })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, servers])

  // 选中即连接：除非会话已经在连/已连/重试中，否则自动发起 servers.connect。
  // 失败只 toast，不阻断选中（首次 TOFU 指纹弹窗、缺少凭据的 input/invalid 都走既有流程）。
  // 「切走再切回」的自动恢复也走这里（reason === 'resume'）：宿主进程里的 SSH 会话可能已被回收，
  // 所以挂载后如果本地记着的服务器不是 connected，就重新发一次 servers.connect。
  const connectNow = useCallback((server, reason) => {
    if (!server) return false
    const current = (statesRef.current && statesRef.current[server.id]) || {}
    const status = current.status || 'disconnected'
    const busy = status === 'connected' || status === 'connecting' || status === 'authenticating' || status === 'retrying'
    report(
      'app',
      reason === 'resume' ? '恢复会话：自动重连' : '选择服务器',
      { serverId: server.id, name: server.name, status, autoConnect: !busy, reason }
    )
    if (busy) return false
    // 先在本地判断凭据是否齐全，省掉一次必然失败的往返（仍允许用户手动连接）
    const missingPassword = server.auth !== 'key' && !server.passwordSet
    const missingKey = server.auth === 'key' && !server.keyPath && !server.hasStoredKey
    if (missingPassword || missingKey) {
      report('app', '自动连接被跳过（凭据未填写）', {
        serverId: server.id,
        auth: server.auth,
        missingPassword,
        missingKey
      })
      toastRef.current.warn(
        '「' + (server.name || server.host) + '」还没有保存' + (missingKey ? '私钥路径' : '密码') + '，请先编辑服务器补全认证信息'
      )
      return false
    }
    // 乐观置为 connecting，UI 立刻进入连接中（随后 SSE 的 ssh 事件会校正）
    const connectingStates = Object.assign({}, statesRef.current)
    connectingStates[server.id] = Object.assign({}, connectingStates[server.id] || {}, {
      status: 'connecting',
      since: Date.now()
    })
    statesRef.current = connectingStates
    setStates(connectingStates)
    rpc('servers.connect', { id: server.id }).then(
      (value) => {
        report('app', '已发起自动连接', { serverId: server.id, state: value && value.state && value.state.status })
      },
      (error) => {
        report('app', '自动连接失败', { serverId: server.id, message: errorText(error), code: error && error.code })
        toastRef.current.error('连接「' + (server.name || server.host) + '」失败：' + errorText(error))
        if (!statesRef.current[server.id]) return
        const failedStates = Object.assign({}, statesRef.current)
        failedStates[server.id] = Object.assign({}, failedStates[server.id], {
          status: 'error',
          since: Date.now(),
          error: { code: (error && error.code) || 'internal', message: errorText(error) }
        })
        statesRef.current = failedStates
        setStates(failedStates)
      }
    )
    return true
  }, [])

  // 记住选中的服务器：独立窗口（standalone）不写，避免把 popout 的服务器写回主窗口。
  const rememberSelected = useCallback((id) => {
    if (standaloneRef.current) return
    writeStored(SELECTED_KEY, id == null ? '' : id)
  }, [])

  // 选择服务器 = 记住选择 + 收起抽屉 + 立刻连接
  const selectServer = useCallback(
    (server) => {
      if (!server) return
      setSelectedId(server.id)
      rememberSelected(server.id)
      // 选中即收起抽屉：主区直接进入连接/工作台
      setServersOpen(false)
      connectNow(server, 'select')
    },
    [connectNow, rememberSelected]
  )

  // 切走再切回：selectedId 还在（localStorage 恢复的，或 popout 指定的），但会话没连上 → 自动重连一次。
  // 每个 selectedId 在本次挂载只尝试一次，失败不循环（SSE 会给出 error 状态，用户可手动重试）。
  const autoConnectRef = useRef(null)
  useEffect(() => {
    if (loading || !selectedId) return
    if (autoConnectRef.current === selectedId) return
    const server = servers.find((item) => item.id === selectedId)
    if (!server) return
    const current = (statesRef.current && statesRef.current[selectedId]) || {}
    const status = current.status || 'disconnected'
    autoConnectRef.current = selectedId
    if (status === 'connected' || status === 'connecting' || status === 'authenticating' || status === 'retrying') {
      report('app', '恢复会话：连接仍在，无需重连', { serverId: selectedId, status })
      return
    }
    connectNow(server, 'resume')
  }, [loading, servers, selectedId, connectNow])

  // 空态里的主按钮：开抽屉 + 直接弹新建对话框
  const openCreateServer = useCallback(() => {
    setServersOpen(true)
    setCreateOpen(true)
    report('app', '首页打开新建服务器对话框')
  }, [])

  const toggleServers = useCallback(() => {
    setServersOpen((prev) => {
      const next = !prev
      report('app', next ? '打开服务器抽屉' : '关闭服务器抽屉')
      return next
    })
  }, [])

  const toggleFiles = useCallback(() => {
    setFilesOpen((prev) => {
      const next = !prev
      report('app', next ? '显示文件面板' : '隐藏文件面板')
      return next
    })
  }, [])

  // 抽屉：ESC 关闭；点抽屉外部关闭（点 topbar 上的开关按钮除外，否则会关掉再打开）
  const drawerRef = useRef(null)
  const modalOpen = () => !!(document.querySelector && document.querySelector('.lssh-modal-backdrop'))
  useEffect(() => {
    if (!serversOpen) return undefined
    const onKeyDown = (event) => {
      if (event.key !== 'Escape' && event.key !== 'Esc') return
      // 抽屉里的对话框自己处理 ESC，别顺手把抽屉也关了
      if (modalOpen()) return
      setServersOpen(false)
      report('app', 'ESC 关闭服务器抽屉')
    }
    const onPointerDown = (event) => {
      if (modalOpen()) return
      const target = event.target
      if (target instanceof Element) {
        if (target.closest('.lssh-drawer')) return
        if (target.closest('[data-lssh-drawer-toggle]')) return
      }
      setServersOpen(false)
      report('app', '点击外部关闭服务器抽屉')
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [serversOpen])

  // 文件面板宽度：拖动分割条（rAF 节流），松手持久化，双击恢复 280
  const filesWidthRef = useRef(filesWidth)
  filesWidthRef.current = filesWidth
  const startFilesDrag = useCallback((event) => {
    if (event.button !== undefined && event.button !== 0) return
    event.preventDefault()
    const startX = event.clientX
    const startWidth = filesWidthRef.current
    const target = event.currentTarget
    if (target && target.classList) target.classList.add('is-dragging')
    let frame = 0
    let latest = startWidth
    const apply = () => {
      frame = 0
      setFilesWidth(clampWidth(latest))
    }
    const onMove = (moveEvent) => {
      latest = startWidth + (moveEvent.clientX - startX)
      if (frame) return
      frame = window.requestAnimationFrame(apply)
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      if (frame) window.cancelAnimationFrame(frame)
      if (target && target.classList) target.classList.remove('is-dragging')
      writeStored(FILES_WIDTH_KEY, String(filesWidthRef.current))
      report('app', '调整文件面板宽度', { width: filesWidthRef.current })
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }, [])

  const resetFilesWidth = useCallback(() => {
    setFilesWidth(FILES_WIDTH_DEFAULT)
    writeStored(FILES_WIDTH_KEY, String(FILES_WIDTH_DEFAULT))
    report('app', '文件面板宽度已重置', { width: FILES_WIDTH_DEFAULT })
  }, [])

  // 文件面板点开文件 → 交给工作台开/激活编辑器标签
  const openFileFromDock = useCallback((file) => {
    if (!file || !file.path) return
    const handler = openFileRef.current
    if (typeof handler !== 'function') {
      report('app', '打开文件被跳过（工作台未挂载）', { path: file.path })
      toast.warn('工作台还没就绪，请先连接服务器')
      return
    }
    try {
      handler(file)
      report('app', '文件面板请求打开文件', { path: file.path, kind: file.kind || null })
    } catch (error) {
      report('app', '打开文件失败', { path: file.path, message: errorText(error) })
      toast.error('打开文件失败：' + errorText(error))
    }
  }, [toast])

  // Workspace 挂载时把它的 openFileTab 注册上来（卸载时传 null）
  const registerOpenFile = useCallback((handler) => {
    openFileRef.current = typeof handler === 'function' ? handler : null
    report('app', typeof handler === 'function' ? '工作台文件标签通道已就绪' : '工作台文件标签通道已注销')
  }, [])

  const disconnectAndBack = useCallback(
    async (server) => {
      if (!server) return
      try {
        await rpc('servers.disconnect', { id: server.id })
        report('app', '已请求断开连接', { serverId: server.id })
        toast.success('已断开 ' + (server.name || server.host))
      } catch (error) {
        report('app', '断开连接失败', { serverId: server.id, message: errorText(error) })
        toast.error('断开失败：' + errorText(error))
      }
      setSelectedId(null)
      rememberSelected(null)
    },
    [rememberSelected, toast]
  )

  // 独立窗口（popout）：把当前服务器搬到新窗口，主窗口不动、连接不断
  const openPopout = useCallback(
    (server) => {
      if (!server) return
      const url = '/dsh-remote-ssh/popout?server=' + encodeURIComponent(server.id)
      let win = null
      try {
        win = window.open(url, 'lss-pop-' + server.id, 'width=1280,height=900,menubar=no,toolbar=no')
      } catch (error) {
        win = null
        report('app', '打开独立窗口异常', { serverId: server.id, message: errorText(error) })
      }
      report('app', '打开独立窗口', { serverId: server.id, blocked: !win })
      if (win) return
      // 宿主内嵌浏览器常把 window.open 拦掉：改由宿主用系统默认浏览器打开同一个 URL。
      rpc('popout.open', { id: server.id })
        .then((result) => {
          report('app', '宿主打开独立窗口', { serverId: server.id, url: result && result.url })
          toast.info('已在系统浏览器打开独立窗口')
        })
        .catch((error) => {
          report('app', '宿主打开独立窗口失败', { serverId: server.id, message: errorText(error) })
          toast.warn('无法打开独立窗口：' + errorText(error))
        })
    },
    [toast]
  )

  // 独立窗口里的「关闭窗口」：只关窗口不断开连接（连接属于宿主进程）。
  // 直接手输 URL 打开的标签页不允许脚本关闭，这时退回提示。
  const closeWindow = useCallback(() => {
    report('app', '独立窗口：请求关闭')
    try {
      window.close()
    } catch (error) {
      report('app', '独立窗口关闭被拒绝', { message: errorText(error) })
    }
    window.setTimeout(() => {
      try {
        if (!document.hidden) toast.warn('浏览器阻止了自动关闭，请手动关闭此标签页')
      } catch (error) {
        /* ignore */
      }
    }, 400)
  }, [toast])

  const refreshClick = useCallback(() => {
    load('manual')
  }, [load])

  // 切回对话：不做破坏性操作（不断开连接），只切宿主面板；失败只 toast。
  const switchToConversation = useCallback(() => {
    if (!layoutCtx || typeof layoutCtx.selectPanel !== 'function') {
      report('app', '切换回对话被跳过（ctx.layout 不可用）')
      toast.warn('当前环境不支持切换回对话')
      return
    }
    try {
      layoutCtx.selectPanel('conversation')
      report('app', '已切换回对话面板')
    } catch (error) {
      report('app', '切换回对话面板失败', { message: errorText(error) })
      toast.warn('切换回对话失败：' + errorText(error))
    }
  }, [layoutCtx, toast])

  const selected = servers.find((item) => item.id === selectedId) || null
  const selectedState = (selected && states[selected.id]) || null
  const selectedMeta = statusMeta(selectedState && selectedState.status)

  // 独立窗口：把服务器名写进标签页标题，任务栏里好区分（普通面板不动宿主标题）
  useEffect(() => {
    if (!standalone) return undefined
    const name = selected ? selected.name || selected.host : '远程服务器'
    let previous = ''
    try {
      previous = document.title
      document.title = name + ' · 远程 SSH'
    } catch (error) {
      /* 无 document 的环境直接忽略 */
    }
    return () => {
      try {
        document.title = previous
      } catch (error) {
        /* ignore */
      }
    }
  }, [standalone, selected])
  const sseTone = sseStatus === 'open' ? 'success' : sseStatus === 'reconnecting' ? 'warn' : 'error'
  const sseLabel =
    sseStatus === 'open' ? '已连接宿主' : sseStatus === 'reconnecting' ? '正在重连宿主…' : sseStatus === 'closed' ? '宿主连接已断开' : '事件流异常'

  const hostkeyNode = hostkeyRequest
    ? e(HostKeyDialog, {
        key: 'hostkey-' + hostkeyRequest.serverId,
        request: hostkeyRequest,
        serverName: (servers.find((item) => item.id === hostkeyRequest.serverId) || {}).name || '',
        onDone: () => setHostkeyRequest(null),
        onToast: toast
      })
    : null

  const authNode = authRequest
    ? e(AuthDialog, {
        key: 'auth-' + authRequest.requestId,
        request: authRequest,
        serverName: (servers.find((item) => item.id === authRequest.serverId) || {}).name || '',
        onDone: () => setAuthRequest(null),
        onToast: toast
      })
    : null

  // 首页「添加服务器」直接弹出的新建对话框（保存后立即选中 → 自动连接）
  const createNode = createOpen
    ? e(ServerDialog, {
        key: 'create-server',
        mode: 'create',
        server: null,
        onClose: () => setCreateOpen(false),
        onSaved: (saved) => {
          setCreateOpen(false)
          report('app', '新建服务器成功', { serverId: saved && saved.id, name: saved && saved.name })
          load('created')
          if (saved) selectServer(saved)
        },
        onToast: toast
      })
    : null

  const banners = []
  if (sseStatus === 'reconnecting') {
    banners.push(
      e(
        'div',
        { key: 'sse-retry', className: 'lssh-shell-banner is-warn' },
        e(Icon, { name: 'alert', size: 14 }),
        e('span', { className: 'lssh-shell-banner-text' }, '与宿主的事件流已断开，正在自动重连…')
      )
    )
  } else if (sseStatus === 'closed' || sseStatus === 'error') {
    banners.push(
      e(
        'div',
        { key: 'sse-closed', className: 'lssh-shell-banner is-error' },
        e(Icon, { name: 'plugOff', size: 14 }),
        e('span', { className: 'lssh-shell-banner-text' }, '与宿主的事件流已断开，终端与状态可能不是最新的。'),
        e(Btn, { size: 'sm', variant: 'ghost', onClick: refreshClick }, '重新同步')
      )
    )
  }
  if (loadError) {
    banners.push(
      e(
        'div',
        { key: 'load-error', className: 'lssh-shell-banner is-error' },
        e(Icon, { name: 'alert', size: 14 }),
        e('span', { className: 'lssh-shell-banner-text' }, '服务器列表加载失败：' + errorText(loadError)),
        e(Btn, { size: 'sm', variant: 'ghost', onClick: refreshClick }, '重试')
      )
    )
  }

  let mainBody = null
  if (standalone && !selected && !loading) {
    // 独立窗口只服务一台服务器：找不到就别给「选择服务器」的空态（这里没有列表）
    mainBody = e(
      'div',
      { className: 'lssh-shell-fill' },
      e(Empty, {
        icon: 'server',
        title: '找不到这台服务器',
        hint: '它可能已被删除。关闭此窗口，回主窗口重新选择服务器。'
      }),
      e(
        'div',
        { className: 'lssh-empty-actions' },
        e(Btn, { variant: 'outline', icon: 'close', onClick: closeWindow }, '关闭窗口')
      )
    )
  } else if (loading && !servers.length) {
    mainBody = e(
      'div',
      { className: 'lssh-shell-fill' },
      e(Spinner, { size: 20 }),
      e('div', { className: 'lssh-muted' }, '正在读取服务器列表…')
    )
  } else if (!servers.length) {
    mainBody = e(
      'div',
      { className: 'lssh-shell-fill' },
      e(Empty, {
        icon: 'server',
        title: '还没有远程服务器',
        hint: '点击「添加服务器」，填写名称、主机、端口、用户名与认证方式，即可使用终端与远程文件。'
      }),
      // 首页就能直接新建，不用先进抽屉；两个按钮等宽
      e(
        'div',
        { className: 'lssh-empty-actions' },
        e(Btn, { variant: 'primary', icon: 'plus', onClick: openCreateServer }, '添加服务器'),
        e(Btn, { variant: 'ghost', icon: 'server', onClick: toggleServers }, '打开服务器列表')
      )
    )
  } else if (!selected) {
    mainBody = e(
      'div',
      { className: 'lssh-shell-fill' },
      e(Empty, {
        icon: 'terminal',
        title: '选择一个服务器开始',
        hint: '从左下「服务器」里点一台即可直接连接。连接成功后这里是终端工作台，左侧可以浏览远程文件。'
      }),
      e(
        'div',
        { className: 'lssh-empty-actions' },
        e(Btn, { variant: 'primary', icon: 'plus', onClick: openCreateServer }, '添加服务器'),
        e(Btn, { variant: 'outline', icon: 'server', onClick: toggleServers }, '打开服务器列表')
      )
    )
  } else if (
    (selectedState && selectedState.status === 'connected') ||
    (selectedState && selectedState.status === 'retrying')
  ) {
    // retrying 时保持工作台挂载：终端历史仍在，横幅显示重连进度与「停止重试」
    // key=serverId：切换服务器（或独立窗口打开另一台）时重建工作台，避免上一台的标签串台
    mainBody = e(Workspace, {
      key: selected.id,
      server: selected,
      state: selectedState,
      onToast: toast,
      registerOpenFile
    })
  } else {
    mainBody = e(ConnectStage, { server: selected, state: selectedState, onToast: toast })
  }

  // 远程文件栏只在对当前服务器有可用会话时出现（浏览远端文件本身就需要 SSH 连接）
  const canBrowseFiles = !!(selected && selectedState && (selectedState.status === 'connected' || selectedState.status === 'retrying'))
  const showFiles = filesOpen && canBrowseFiles
  const filesBadge = filesOpen && !canBrowseFiles ? '（连接服务器后可用）' : ''

  const filesColumn = showFiles
    ? [
        e(
          'div',
          {
            key: 'files',
            className: 'lssh-files-col',
            style: { width: filesWidth + 'px', flexBasis: filesWidth + 'px', maxWidth: FILES_WIDTH_MAX + 'px' }
          },
          e(FilesPanel, {
            serverId: selected.id,
            initialPath: undefined,
            compact: true,
            onOpenFile: openFileFromDock,
            onToast: toast
          })
        ),
        e('div', {
          key: 'gutter',
          className: 'lssh-files-gutter',
          title: '拖动调整宽度，双击恢复 ' + FILES_WIDTH_DEFAULT + 'px',
          onMouseDown: startFilesDrag,
          onDoubleClick: resetFilesWidth
        })
      ]
    : null

  const drawerNode = serversOpen && !standalone
    ? e(
        'div',
        { className: 'lssh-drawer', ref: drawerRef },
        e(
          'div',
          { className: 'lssh-drawer-head' },
          // 只保留这一套头部：ServersPage 在抽屉里以 headless 渲染，避免两行「服务器」标题 + 两个 server 图标
          e('span', { className: 'lssh-drawer-title' }, '服务器' + (servers.length ? ' · ' + servers.length : '')),
          e(IconBtn, { icon: 'refresh', title: '刷新列表', onClick: refreshClick }),
          e(IconBtn, { icon: 'close', title: '关闭（ESC）', onClick: () => setServersOpen(false) })
        ),
        e(
          'div',
          { className: 'lssh-drawer-body' },
          e(ServersPage, {
            servers,
            states,
            selectedId,
            loading,
            headless: true,
            error: loadError ? errorText(loadError) : null,
            onSelect: selectServer,
            onReload: () => load('reload'),
            onToast: toast
          })
        )
      )
    : null

  return e(
    'div',
    { className: 'lssh-root' },
    e(
      'div',
      { className: 'lssh-shell' },
      e(
        'div',
        { className: 'lssh-topbar' },
        e(
          'div',
          { className: 'lssh-topbar-nav' },
          // 独立窗口没有服务器列表：这颗按钮整颗不渲染
          standalone
            ? null
            : e(IconBtn, {
                icon: 'server',
                title: '服务器列表',
                active: serversOpen,
                onClick: toggleServers,
                'data-lssh-drawer-toggle': '1'
              }),
          e(IconBtn, {
            icon: 'folder',
            title: (filesOpen ? '隐藏文件面板' : '显示文件面板') + filesBadge,
            active: showFiles,
            disabled: !canBrowseFiles,
            onClick: toggleFiles
          })
        ),
        e('span', { className: 'lssh-topbar-sep' }),
        e(
          'div',
          { className: 'lssh-shell-title' },
          // 不再放图标：左侧两个导航按钮（服务器 / 文件）已经表达得很清楚，标题里再放图标会显得重复
          e('span', { className: 'lssh-shell-name' }, selected ? selected.name || selected.host : '远程工作台'),
          selected
            ? e(
                'span',
                { className: 'lssh-shell-addr' },
                selected.username + '@' + selected.host + ':' + String(selected.port || 22)
              )
            : null,
          selected ? e(Badge, { tone: selectedMeta.tone }, selectedMeta.label) : null
        ),
        e(
          'div',
          { className: 'lssh-shell-tools' },
          e(Badge, { tone: sseTone }, sseLabel),
          // 独立窗口里没有「对话面板」可切，按钮直接不渲染
          canSwitchToConversation && !standalone
            ? e(IconBtn, { icon: 'conversation', title: '切换回对话', onClick: switchToConversation })
            : null,
          selected && !standalone
            ? e(IconBtn, {
                icon: 'popout',
                title: '在独立窗口打开',
                onClick: () => openPopout(selected)
              })
            : null,
          standalone
            ? e(
                Btn,
                { size: 'sm', variant: 'outline', icon: 'close', onClick: closeWindow },
                '关闭窗口'
              )
            : selected
              ? e(
                  Btn,
                  {
                    size: 'sm',
                    variant: 'outline',
                    icon: 'plugOff',
                    onClick: () => disconnectAndBack(selected)
                  },
                  '断开并返回列表'
                )
              : null
        )
      ),
      banners.length ? e('div', { className: 'lssh-shell-banners' }, banners) : null,
      e('div', { className: 'lssh-body' }, filesColumn, e('div', { className: 'lssh-main-col' }, mainBody)),
      drawerNode
    ),
    hostkeyNode,
    authNode,
    createNode
  )
}

export default App
