// dsh-remote-ssh — 服务器列表 / 服务器对话框 / 主机指纹确认 / keyboard-interactive 认证（client-shell）
//
// 本文件是叶子模块的边界：只依赖 ui.js / api.js / react.js，
// 并导出 statusMeta() 给 workspace.js 与 app.js 复用（避免循环依赖）。

import { createElement as e, useCallback, useEffect, useMemo, useState } from './react.js'
import {
  Badge,
  Btn,
  Checkbox,
  Empty,
  Field,
  Icon,
  IconBtn,
  Input,
  Modal,
  PasswordInput,
  Select,
  Spinner,
  Textarea,
  injectCss,
  useConfirm,
  useMenu
} from './ui.js'
import { errorText, fmtAbsTime, report, rpc } from './api.js'

injectCss(
  'shell-servers',
  [
    '.lssh-side-inner{display:flex;flex-direction:column;flex:1;min-height:0;min-width:0;}',
    '.lssh-side-head{display:flex;align-items:center;gap:6px;padding:8px 10px;border-bottom:1px solid var(--lssh-line);flex:none;}',
    '.lssh-side-title{flex:1;min-width:0;font-size:12px;font-weight:600;color:var(--lssh-text-2);letter-spacing:.02em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
    '.lssh-side-body{flex:1;min-height:0;overflow:auto;padding:6px;display:flex;flex-direction:column;gap:6px;}',
    '.lssh-side-foot{padding:8px;border-top:1px solid var(--lssh-line);flex:none;}',
    '.lssh-side-foot .lssh-btn{width:100%;}',
    '.lssh-side-empty{padding:18px 10px;}',
    '.lssh-srv{display:flex;flex-direction:column;gap:3px;padding:7px 8px;border:1px solid transparent;border-radius:var(--lssh-radius);background:var(--lssh-layer1);cursor:pointer;text-align:left;font:inherit;color:inherit;}',
    '.lssh-srv:hover{border-color:var(--lssh-line-strong);}',
    '.lssh-srv.is-active{border-color:var(--lssh-brand);background:var(--lssh-layer2);}',
    '.lssh-srv-top{display:flex;align-items:center;gap:6px;min-width:0;}',
    '.lssh-srv-name{flex:1;min-width:0;font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
    '.lssh-srv-flag{display:inline-flex;align-items:center;gap:3px;flex:none;color:var(--lssh-text-2);font-size:10.5px;}',
    '.lssh-srv-addr{font-family:var(--lssh-mono);font-size:11.5px;color:var(--lssh-text-2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
    '.lssh-srv-meta{display:flex;align-items:center;gap:5px;font-size:11px;color:var(--lssh-text-2);min-width:0;flex-wrap:wrap;}',
    '.lssh-srv-meta .lssh-state-dot{margin-right:1px;}',
    '.lssh-srv-meta-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
    '.lssh-srv-actions{display:flex;align-items:center;gap:4px;margin-top:3px;}',
    '.lssh-srv-actions .lssh-btn{height:22px;padding:0 7px;font-size:11.5px;gap:3px;}',
    '.lssh-srv-err{font-size:11px;color:var(--lssh-error);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
    '.lssh-form-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px 12px;}',
    '.lssh-form-grid .is-full{grid-column:1 / -1;}',
    '.lssh-form-note{font-size:11.5px;color:var(--lssh-text-2);line-height:1.5;}',
    '.lssh-key-row{display:flex;gap:6px;align-items:flex-start;}',
    '.lssh-key-row > *:first-child{flex:1;min-width:0;}',
    '.lssh-alert{display:flex;gap:8px;padding:9px 11px;border-radius:9px;font-size:12px;line-height:1.5;border:1px solid var(--lssh-line-strong);background:var(--lssh-layer1);color:var(--lssh-text-2);}',
    '.lssh-alert .lssh-alert-ico{flex:none;margin-top:1px;}',
    '.lssh-alert.is-warn{border-color:var(--lssh-warn);color:var(--lssh-warn);}',
    '.lssh-alert.is-danger{border-color:var(--lssh-error);color:var(--lssh-error);}',
    '.lssh-alert.is-success{border-color:var(--lssh-success);color:var(--lssh-success);}',
    '.lssh-alert b{font-weight:600;}',
    '.lssh-alert-body{display:flex;flex-direction:column;gap:3px;min-width:0;flex:1;}',
    '.lssh-alert-title{font-weight:600;}',
    '.lssh-alert-sub{font-family:var(--lssh-mono);font-size:11px;color:var(--lssh-text-2);line-height:1.5;word-break:break-all;}',
    '.lssh-alert-note{font-size:11.5px;color:var(--lssh-text-2);line-height:1.5;}',
    '.lssh-dialog-foot{display:flex;align-items:center;gap:8px;width:100%;}',
    '.lssh-dialog-foot-left{display:flex;align-items:center;gap:6px;flex:1;min-width:0;}',
    '.lssh-dialog-foot-right{display:flex;align-items:center;gap:8px;flex:none;}',
    '.lssh-kv{display:grid;grid-template-columns:auto 1fr;gap:3px 10px;padding:9px 11px;border-radius:9px;background:var(--lssh-layer1);border:1px solid var(--lssh-line);font-size:11.5px;}',
    '.lssh-kv-key{color:var(--lssh-text-2);white-space:nowrap;}',
    '.lssh-kv-val{font-family:var(--lssh-mono);word-break:break-all;color:var(--lssh-text);}',
    '.lssh-kv-val.is-old{color:var(--lssh-text-2);text-decoration:line-through;}',
    '.lssh-kv-val.is-new{color:var(--lssh-error);}',
    '.lssh-auth-prompts{display:flex;flex-direction:column;gap:10px;}',
    '.lssh-auth-instructions{font-size:12px;line-height:1.55;color:var(--lssh-text-2);white-space:pre-wrap;}'
  ].join('\n')
)

// ── 状态元信息（workspace / app 复用）────────────────────────────────────────
export function statusMeta(status) {
  switch (status) {
    case 'connecting':
      return { label: '连接中', tone: 'brand', dot: 'is-retry', busy: true, live: false }
    case 'authenticating':
      return { label: '认证中', tone: 'brand', dot: 'is-retry', busy: true, live: false }
    case 'connected':
      return { label: '已连接', tone: 'success', dot: 'is-online', busy: false, live: true }
    case 'retrying':
      return { label: '重连中', tone: 'warn', dot: 'is-retry', busy: true, live: false }
    case 'error':
      return { label: '连接失败', tone: 'error', dot: 'is-error', busy: false, live: false }
    default:
      return { label: '未连接', tone: 'neutral', dot: '', busy: false, live: false }
  }
}

function formatLastConnected(server) {
  if (!server || !server.lastConnectedAt) return '从未连接'
  try {
    return '最近 ' + fmtAbsTime(server.lastConnectedAt)
  } catch (error) {
    return '最近连接时间未知'
  }
}

function sortServers(servers) {
  return (servers || [])
    .slice()
    .sort((a, b) => {
      const left = a.lastConnectedAt || 0
      const right = b.lastConnectedAt || 0
      if (left !== right) return right - left
      const leftName = a.name || a.host || ''
      const rightName = b.name || b.host || ''
      return leftName.localeCompare(rightName, 'zh-Hans-CN')
    })
}

// ── 单张服务器卡片 ──────────────────────────────────────────────────────────
function ServerCard({ server, state, selected, onSelect, onAction, onEdit, onRemove, onCopyAddress }) {
  const status = (state && state.status) || 'disconnected'
  const meta = statusMeta(status)
  const [menuState, openMenu, closeMenu, menuNode] = useMenu()
  const busy = meta.busy

  const address = (server.username || '') + '@' + (server.host || '') + ':' + (server.port || 22)
  const errorMessage = state && state.error && state.error.message ? state.error.message : null

  let primary = null
  if (status === 'connected') {
    primary = { label: '断开', icon: 'plugOff', endpoint: 'servers.disconnect', verb: '断开连接' }
  } else if (status === 'retrying') {
    primary = { label: '停止重试', icon: 'stop', endpoint: 'servers.stopRetry', verb: '停止重试' }
  } else if (status === 'connecting' || status === 'authenticating') {
    primary = { label: '取消', icon: 'close', endpoint: 'servers.disconnect', verb: '取消连接' }
  } else {
    primary = { label: '连接', icon: 'plug', endpoint: 'servers.connect', verb: '连接服务器' }
  }

  const menuItems = [
    { id: 'edit', label: '编辑服务器', icon: 'edit', onClick: () => onEdit(server) },
    { id: 'copy', label: '复制地址', icon: 'copy', onClick: () => onCopyAddress(server) },
    {
      id: 'reconnect',
      label: '重新连接',
      icon: 'retry',
      disabled: status === 'connected' || status === 'connecting',
      onClick: () => onAction('servers.reconnect', server, '重连')
    },
    { separator: true },
    { id: 'remove', label: '删除服务器', icon: 'trash', danger: true, onClick: () => onRemove(server) }
  ]

  return e(
    'div',
    {
      className: 'lssh-srv' + (selected ? ' is-active' : ''),
      role: 'button',
      tabIndex: 0,
      title: address,
      onClick: () => onSelect(server),
      onKeyDown: (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onSelect(server)
        }
      }
    },
    e(
      'div',
      { className: 'lssh-srv-top' },
      e('span', {
        className: 'lssh-state-dot ' + meta.dot,
        title: meta.label
      }),
      e('span', { className: 'lssh-srv-name' }, server.name || server.host || '(未命名)'),
      server.hostFingerprint
        ? e(
            'span',
            {
              className: 'lssh-srv-flag',
              title: '主机指纹已锁定：' + (server.hostFingerprint.algo || '') + ' ' + (server.hostFingerprint.sha256 || '')
            },
            e(Icon, { name: 'lock', size: 12 })
          )
        : e(
            'span',
            { className: 'lssh-srv-flag', title: '尚未确认主机指纹（首次连接时会弹出确认）' },
            e(Icon, { name: 'unlock', size: 12 })
          ),
      e(IconBtn, {
        icon: 'dots',
        size: 13,
        title: '更多操作',
        onClick: (event) => {
          event.stopPropagation()
          openMenu(event, () => menuItems)
        }
      })
    ),
    e('div', { className: 'lssh-srv-addr' }, address),
    e(
      'div',
      { className: 'lssh-srv-meta' },
      e('span', { className: 'lssh-srv-meta-text' }, meta.label),
      e('span', { className: 'lssh-srv-meta-text' }, '·'),
      e('span', { className: 'lssh-srv-meta-text' }, formatLastConnected(server))
    ),
    errorMessage ? e('div', { className: 'lssh-srv-err', title: errorMessage }, errorMessage) : null,
    e(
      'div',
      { className: 'lssh-srv-actions', onClick: (event) => event.stopPropagation() },
      e(
        Btn,
        {
          size: 'sm',
          variant: status === 'connected' ? 'outline' : 'soft',
          icon: primary.icon,
          onClick: () => onAction(primary.endpoint, server, primary.verb)
        },
        primary.label
      ),
      busy
        ? e(
            Btn,
            {
              size: 'sm',
              variant: 'ghost',
              icon: 'retry',
              onClick: () => onAction('servers.reconnect', server, '重连')
            },
            '重连'
          )
        : null,
      e('span', { style: { flex: 1 } }),
      e(IconBtn, {
        icon: 'edit',
        size: 13,
        title: '编辑服务器',
        onClick: (event) => {
          event.stopPropagation()
          onEdit(server)
        }
      })
    ),
    menuNode
  )
}

// ── 服务器列表（左侧栏内容）──────────────────────────────────────────────────
/** props: { servers, states, selectedId, loading, error, onSelect, onReload, onToast } */
export function ServersPage(props) {
  // headless：嵌在 app.js 的服务器抽屉里时用，头部由抽屉自己渲染（避免两套「服务器 · N」标题）
  const { servers, states, selectedId, loading, error, onSelect, onReload, onToast, headless } = props
  const [dialog, setDialog] = useState(null)
  const [pendingServerId, setPendingServerId] = useState(null)
  const [confirm, confirmNode] = useConfirm()

  const sorted = useMemo(() => sortServers(servers), [servers])

  const callAction = useCallback(
    async (endpoint, server, verb) => {
      setPendingServerId(server.id)
      try {
        await rpc(endpoint, { id: server.id })
        report('servers', verb + ' 请求已发送', { serverId: server.id, endpoint })
      } catch (error) {
        const message = errorText(error)
        report('servers', verb + '失败', { serverId: server.id, endpoint, message, code: error && error.code })
        if (onToast) onToast.error(verb + '失败：' + message)
      } finally {
        setPendingServerId(null)
      }
    },
    [onToast]
  )

  const copyAddress = useCallback(
    async (server) => {
      const text = (server.username || '') + '@' + (server.host || '') + ':' + (server.port || 22)
      try {
        await navigator.clipboard.writeText(text)
        if (onToast) onToast.success('已复制 ' + text)
      } catch (error) {
        if (onToast) onToast.warn('复制失败，请手动选择文本')
      }
    },
    [onToast]
  )

  const removeServer = useCallback(
    async (server) => {
      const ok = await confirm({
        title: '删除服务器',
        message: '确定删除「' + (server.name || server.host) + '」？已保存的密码 / 私钥会一并删除，且不可恢复。',
        confirmText: '删除',
        danger: true
      })
      if (!ok) return
      try {
        await rpc('servers.delete', { id: server.id })
        report('servers', '已删除服务器', { serverId: server.id })
        if (onToast) onToast.success('已删除「' + (server.name || server.host) + '」')
        if (onReload) onReload()
      } catch (error) {
        const message = errorText(error)
        report('servers', '删除服务器失败', { serverId: server.id, message, code: error && error.code })
        if (onToast) onToast.error('删除失败：' + message)
      }
    },
    [confirm, onReload, onToast]
  )

  const body = loading && !sorted.length
    ? e('div', { style: { display: 'flex', justifyContent: 'center', padding: '24px 0' } }, e(Spinner, { size: 16 }))
    : sorted.length === 0
      ? e(
          'div',
          { className: 'lssh-side-empty' },
          e(Empty, {
            icon: 'server',
            title: '还没有服务器',
            hint: '添加第一台服务器后即可连接并打开 SSH 终端。'
          })
        )
      : sorted.map((server) =>
          e(ServerCard, {
            key: server.id,
            server,
            state: states ? states[server.id] : null,
            selected: server.id === selectedId,
            onSelect,
            onAction: callAction,
            onEdit: (target) => setDialog({ mode: 'edit', server: target }),
            onRemove: removeServer,
            onCopyAddress: copyAddress
          })
        )

  return e(
    'div',
    { className: 'lssh-side-inner' },
    headless
      ? null
      : e(
          'div',
          { className: 'lssh-side-head' },
          e(Icon, { name: 'server', size: 14 }),
          e('span', { className: 'lssh-side-title' }, '服务器' + (sorted.length ? ' · ' + sorted.length : '')),
          e(IconBtn, { icon: 'refresh', title: '刷新列表', onClick: () => onReload && onReload() })
        ),
    error
      ? e(
          'div',
          { className: 'lssh-banner is-error', style: { margin: '6px' } },
          e(Icon, { name: 'alert', size: 14 }),
          e('span', { style: { flex: 1 } }, '读取服务器列表失败：' + error),
          e(Btn, { size: 'sm', variant: 'ghost', icon: 'retry', onClick: () => onReload && onReload() }, '重试')
        )
      : null,
    e('div', { className: 'lssh-side-body lssh-scroll' }, body, pendingServerId ? null : null),
    e(
      'div',
      { className: 'lssh-side-foot' },
      e(
        Btn,
        { variant: 'soft', icon: 'plus', onClick: () => setDialog({ mode: 'create', server: null }) },
        '添加服务器'
      )
    ),
    dialog
      ? e(ServerDialog, {
          key: (dialog.mode || 'create') + ':' + ((dialog.server && dialog.server.id) || 'new'),
          mode: dialog.mode,
          server: dialog.server,
          onClose: () => setDialog(null),
          onSaved: (saved, mode) => {
            setDialog(null)
            if (onReload) onReload()
            if (mode === 'create' && saved && onSelect) onSelect(saved)
          },
          onToast
        })
      : null,
    confirmNode
  )
}

// ── 新增 / 编辑服务器 ───────────────────────────────────────────────────────
const AUTH_OPTIONS = [
  { value: 'password', label: '密码认证' },
  { value: 'key', label: '私钥文件' },
  { value: 'keytext', label: '粘贴私钥' }
]

// 组装 servers.save / servers.test 共用的 payload。
// 约定：编辑已有服务器时 password / passphrase / privateKeyText 留空 = 不修改，
// 因此只在非空时才带上对应字段（servers.test 侧会复用已存凭据）。
function buildSavePayload(form, isEdit, server) {
  const serverPayload = {
    name: String(form.name).trim(),
    host: String(form.host).trim(),
    port: Number(form.port),
    username: String(form.username).trim(),
    auth: form.auth === 'password' ? 'password' : 'key'
  }
  if (isEdit && server && server.id) serverPayload.id = server.id
  if (form.auth === 'key' && String(form.keyPath).trim()) serverPayload.keyPath = String(form.keyPath).trim()

  const payload = { server: serverPayload }
  if (form.auth === 'password') {
    if (form.password) payload.password = form.password
  } else {
    if (form.passphrase) payload.passphrase = form.passphrase
    if (form.auth === 'keytext' && String(form.privateKeyText).trim()) payload.privateKeyText = form.privateKeyText
  }
  if (form.clearStored) {
    payload.clearPassword = true
    payload.clearPassphrase = true
  }
  return { payload, serverPayload }
}

/** props: { mode:'create'|'edit', server, onClose, onSaved(server, mode), onToast } */
export function ServerDialog(props) {
  const { mode, server, onClose, onSaved, onToast } = props
  const isEdit = mode === 'edit' && !!server

  const [form, setForm] = useState(() => {
    const auth = server && server.auth === 'key' ? (server.keyPath ? 'key' : 'keytext') : 'password'
    return {
      name: (server && server.name) || '',
      host: (server && server.host) || '',
      port: String((server && server.port) || 22),
      username: (server && server.username) || 'root',
      auth,
      keyPath: (server && server.keyPath) || '',
      password: '',
      passphrase: '',
      privateKeyText: '',
      clearStored: false
    }
  })
  const [errors, setErrors] = useState({})
  const [busy, setBusy] = useState(false)
  const [picking, setPicking] = useState(false)
  const [submitError, setSubmitError] = useState(null)
  const [testing, setTesting] = useState(false)
  // null | { ok:true, ms, sha256, hostKeyAlgo, authMethod, trusted } | { ok:false, message }
  const [testResult, setTestResult] = useState(null)

  const patch = useCallback((changes) => {
    setForm((current) => ({ ...current, ...changes }))
  }, [])

  const hasStoredSecrets = !!(isEdit && server && (server.passwordSet || server.passphraseSet || server.hasStoredKey))

  const pickKeyFile = useCallback(async () => {
    setPicking(true)
    try {
      const value = await rpc('dialog.pickFile', { title: '选择 SSH 私钥文件' })
      if (value && value.cancelled) {
        report('servers', '选择私钥文件已取消')
        return
      }
      const path = value && value.path
      if (!path) {
        if (onToast) onToast.warn('没有选择文件')
        return
      }
      patch({ keyPath: path })
      report('servers', '已选择私钥文件', { path })
    } catch (error) {
      const message = errorText(error)
      report('servers', '选择私钥文件失败', { message, code: error && error.code })
      if (onToast) onToast.error('选择私钥文件失败：' + message)
    } finally {
      setPicking(false)
    }
  }, [onToast, patch])

  const validate = useCallback(() => {
    const next = {}
    if (!String(form.name).trim()) next.name = '请输入名称'
    if (!String(form.host).trim()) next.host = '请输入主机地址'
    const port = Number(form.port)
    if (!Number.isInteger(port) || port < 1 || port > 65535) next.port = '端口需为 1-65535 的整数'
    if (!String(form.username).trim()) next.username = '请输入用户名'
    if (form.auth === 'key' && !String(form.keyPath).trim() && !(isEdit && server && server.hasStoredKey)) {
      next.keyPath = '请选择私钥文件'
    }
    if (form.auth === 'keytext' && !String(form.privateKeyText).trim() && !(isEdit && server && server.hasStoredKey)) {
      next.privateKeyText = '请粘贴私钥内容'
    }
    return next
  }, [form, isEdit, server])

  const submit = useCallback(async () => {
    if (busy || testing) return
    const nextErrors = validate()
    setErrors(nextErrors)
    if (Object.keys(nextErrors).length) {
      if (onToast) onToast.warn('请先修正表单中的错误')
      return
    }
    setBusy(true)
    setSubmitError(null)
    try {
      const { payload, serverPayload } = buildSavePayload(form, isEdit, server)

      const value = await rpc('servers.save', payload)
      const saved = (value && value.server) || null
      report('servers', isEdit ? '已保存服务器修改' : '已新增服务器', {
        serverId: saved && saved.id,
        name: serverPayload.name,
        host: serverPayload.host,
        port: serverPayload.port,
        auth: serverPayload.auth,
        passwordChanged: !!payload.password,
        passphraseChanged: !!payload.passphrase,
        privateKeyChanged: !!payload.privateKeyText,
        cleared: !!form.clearStored
      })
      if (onToast) onToast.success(isEdit ? '已保存「' + serverPayload.name + '」' : '已添加「' + serverPayload.name + '」')
      if (onSaved) onSaved(saved, mode)
    } catch (error) {
      const message = errorText(error)
      setSubmitError(message)
      report('servers', '保存服务器失败', { message, code: error && error.code })
      if (onToast) onToast.error('保存失败：' + message)
    } finally {
      setBusy(false)
    }
  }, [busy, form, isEdit, mode, onSaved, onToast, server, testing, validate])

  // 测试连接：复用保存时的 payload 组装，但发 servers.test，不写盘。
  // 编辑态下密码/口令/私钥留空 → payload 不带该字段 → 宿主复用已存凭据。
  const testConnection = useCallback(async () => {
    if (testing || busy) return
    const nextErrors = validate()
    setErrors(nextErrors)
    if (Object.keys(nextErrors).length) {
      if (onToast) onToast.warn('请先修正表单中的错误')
      return
    }
    setTesting(true)
    setTestResult(null)
    const startedAt = Date.now()
    try {
      const { payload } = buildSavePayload(form, isEdit, server)
      const value = (await rpc('servers.test', payload)) || {}
      const ms = typeof value.ms === 'number' ? value.ms : Date.now() - startedAt
      setTestResult({
        ok: true,
        ms,
        sha256: value.sha256 || '',
        hostKeyAlgo: value.hostKeyAlgo || '',
        authMethod: value.authMethod || (form.auth === 'password' ? 'password' : 'key'),
        trusted: value.trusted !== false
      })
      report('servers', '测试连接成功', {
        host: payload.server.host,
        port: payload.server.port,
        username: payload.server.username,
        auth: payload.server.auth,
        ms,
        authMethod: value.authMethod,
        hostKeyAlgo: value.hostKeyAlgo,
        trusted: value.trusted
      })
      if (onToast) onToast.success('连接成功（' + ms + 'ms）')
    } catch (error) {
      const message = errorText(error)
      setTestResult({ ok: false, message })
      report('servers', '测试连接失败', { message, code: error && error.code })
      if (onToast) onToast.error('测试失败：' + message)
    } finally {
      setTesting(false)
    }
  }, [busy, form, isEdit, onToast, server, testing, validate])

  const footer = e(
    'div',
    { className: 'lssh-dialog-foot' },
    e(
      'div',
      { className: 'lssh-dialog-foot-left' },
      e(
        Btn,
        {
          variant: 'ghost',
          icon: testing ? undefined : 'plug',
          onClick: testing || busy ? undefined : testConnection,
          disabled: testing || busy,
          title: '用当前表单内容测试 SSH 连接（不会保存）'
        },
        testing ? e(Spinner, { size: 13 }) : null,
        testing ? '测试中…' : '测试连接'
      )
    ),
    e(
      'div',
      { className: 'lssh-dialog-foot-right' },
      e(Btn, { variant: 'ghost', onClick: busy ? undefined : onClose, disabled: busy }, '取消'),
      e(
        Btn,
        { variant: 'primary', icon: 'save', onClick: submit, disabled: busy || testing },
        busy ? '保存中…' : '保存'
      )
    )
  )

  return e(
    Modal,
    {
      title: isEdit ? '编辑服务器' : '添加服务器',
      subtitle: isEdit ? '保存时密码 / 口令 / 私钥留空表示不修改' : '填写连接信息，密码等凭据会加密保存在本地',
      onClose: busy ? () => {} : onClose,
      footer,
      width: 560
    },
    e(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
      testResult
        ? testResult.ok
          ? e(
              'div',
              { className: 'lssh-alert is-success' },
              e('span', { className: 'lssh-alert-ico' }, e(Icon, { name: 'check', size: 14 })),
              e(
                'div',
                { className: 'lssh-alert-body' },
                e(
                  'div',
                  { className: 'lssh-alert-title' },
                  '连接成功 · ' +
                    String(testResult.ms) +
                    'ms · 认证 ' +
                    (testResult.authMethod || '—') +
                    (testResult.hostKeyAlgo ? ' · ' + testResult.hostKeyAlgo : '')
                ),
                testResult.sha256
                  ? e('div', { className: 'lssh-alert-sub' }, 'SHA256:' + testResult.sha256)
                  : null,
                testResult.trusted
                  ? null
                  : e(
                      'div',
                      { className: 'lssh-alert-note' },
                      '首次连接，保存后将在首次连接时确认并锁定指纹'
                    )
              )
            )
          : e(
              'div',
              { className: 'lssh-alert is-danger' },
              e('span', { className: 'lssh-alert-ico' }, e(Icon, { name: 'alert', size: 14 })),
              e(
                'div',
                { className: 'lssh-alert-body' },
                e('div', { className: 'lssh-alert-title' }, testResult.message),
                e('div', { className: 'lssh-alert-note' }, '测试不会保存任何更改，可修正后重试')
              )
            )
        : null,
      submitError
        ? e(
            'div',
            { className: 'lssh-alert is-danger' },
            e('span', { className: 'lssh-alert-ico' }, e(Icon, { name: 'alert', size: 14 })),
            e('span', null, submitError)
          )
        : null,
      e(
        'div',
        { className: 'lssh-form-grid' },
        e(Field, { label: '名称', error: errors.name }, e(Input, {
          value: form.name,
          autoFocus: true,
          PasswordInput: '例如：生产数据库',
          onInput: (value) => patch({ name: value })
        })),
        e(Field, { label: '用户名', error: errors.username }, e(Input, {
          value: form.username,
          PasswordInput: 'root',
          onInput: (value) => patch({ username: value })
        })),
        e(Field, { label: '主机地址', error: errors.host }, e(Input, {
          value: form.host,
          PasswordInput: 'example.com 或 192.168.1.10',
          onInput: (value) => patch({ host: value })
        })),
        e(Field, { label: '端口', error: errors.port }, e(Input, {
          value: form.port,
          type: 'number',
          PasswordInput: '22',
          onInput: (value) => patch({ port: value })
        })),
        e(
          Field,
          { label: '认证方式', className: 'is-full' },
          e(Select, {
            value: form.auth,
            options: AUTH_OPTIONS,
            onChange: (value) => patch({ auth: value })
          })
        ),
        form.auth === 'password'
          ? e(
              Field,
              {
                label: '密码',
                className: 'is-full',
                hint: isEdit && server && server.passwordSet ? '已保存密码；留空表示不修改' : undefined
              },
              e(PasswordInput, {
                value: form.password,
                autoComplete: 'new-password',
                PasswordInput: isEdit && server && server.passwordSet ? '已保存，留空不修改' : '登录密码',
                onChange: (value) => patch({ password: value })
              })
            )
          : null,
        form.auth === 'key'
          ? e(
              Field,
              { label: '私钥文件', error: errors.keyPath, className: 'is-full' },
              e(
                'div',
                { className: 'lssh-key-row' },
                e(Input, {
                  value: form.keyPath,
                  PasswordInput: '~/.ssh/id_ed25519',
                  onInput: (value) => patch({ keyPath: value })
                }),
                e(
                  Btn,
                  { variant: 'outline', icon: 'folderOpen', onClick: pickKeyFile, disabled: picking },
                  picking ? '选择中…' : '浏览…'
                )
              )
            )
          : null,
        form.auth === 'keytext'
          ? e(
              Field,
              {
                label: '私钥内容',
                error: errors.privateKeyText,
                className: 'is-full',
                hint: isEdit && server && server.hasStoredKey ? '已保存私钥；留空表示不修改' : '粘贴 PEM / OpenSSH 格式的私钥全文'
              },
              e(Textarea, {
                value: form.privateKeyText,
                rows: 5,
                PasswordInput: '-----BEGIN OPENSSH PRIVATE KEY-----',
                onChange: (value) => patch({ privateKeyText: value })
              })
            )
          : null,
        form.auth !== 'password'
          ? e(
              Field,
              {
                label: '私钥口令',
                className: 'is-full',
                hint: isEdit && server && server.passphraseSet ? '已保存口令；留空表示不修改' : '私钥没有口令可留空'
              },
              e(PasswordInput, {
                value: form.passphrase,
                autoComplete: 'new-password',
                PasswordInput: isEdit && server && server.passphraseSet ? '已保存，留空不修改' : '私钥口令（可选）',
                onChange: (value) => patch({ passphrase: value })
              })
            )
          : null,
        hasStoredSecrets
          ? e(
              'div',
              { className: 'is-full' },
              e(Checkbox, {
                checked: form.clearStored,
                label: '清除已保存的凭据（保存后需要重新填写）',
                onChange: (checked) => patch({ clearStored: checked })
              })
            )
          : null,
        e(
          'div',
          { className: 'lssh-form-note is-full' },
          '首次连接时会显示主机指纹确认；确认后指纹会锁定，若服务器指纹变化会高亮告警。'
        )
      )
    )
  )
}

// ── 主机指纹确认 ────────────────────────────────────────────────────────────
/** props: { request: { serverId, pending }, serverName, onDone, onToast } */
export function HostKeyDialog(props) {
  const { request, serverName, onDone, onToast } = props
  const [remember, setRemember] = useState(true)
  const [riskAccepted, setRiskAccepted] = useState(false)
  const [busy, setBusy] = useState(false)
  const [errorMessage, setErrorMessage] = useState(null)

  const pending = (request && request.pending) || {}
  const changed = pending.kind === 'changed'
  const previous = pending.previous || null

  useEffect(() => {
    report('hostkey', changed ? '需要确认主机密钥变更（高危）' : '需要确认首次连接的主机指纹', {
      serverId: request && request.serverId,
      host: pending.host,
      port: pending.port,
      algo: pending.algo,
      sha256: pending.sha256,
      kind: pending.kind,
      previous: previous ? previous.sha256 : null
    })
  }, [request && request.serverId, pending.sha256])

  const answer = useCallback(
    async (accept) => {
      setBusy(true)
      setErrorMessage(null)
      try {
        await rpc('hostkey.answer', {
          serverId: request.serverId,
          accept: !!accept,
          remember: !!accept && (changed ? true : remember)
        })
        report('hostkey', accept ? (changed ? '已接受变更后的主机密钥' : '已接受主机指纹') : '已拒绝主机指纹', {
          serverId: request.serverId,
          remember: !!accept && (changed ? true : remember)
        })
        if (onDone) onDone()
      } catch (error) {
        const message = errorText(error)
        setErrorMessage(message)
        report('hostkey', '提交指纹确认失败', { message, code: error && error.code })
        if (onToast) onToast.error('提交失败：' + message)
      } finally {
        setBusy(false)
      }
    },
    [changed, onDone, onToast, remember, request]
  )

  const hostLine = (pending.host || '?') + (pending.port ? ':' + pending.port : '')
  const fingerprintRows = [
    e('span', { key: 'host-label', className: 'lssh-kv-key' }, '主机'),
    e('span', { key: 'host-value', className: 'lssh-kv-val' }, hostLine + (serverName ? '（' + serverName + '）' : '')),
    e('span', { key: 'algo-label', className: 'lssh-kv-key' }, '算法'),
    e('span', { key: 'algo-value', className: 'lssh-kv-val' }, pending.algo || '未知'),
    e('span', { key: 'sha-label', className: 'lssh-kv-key' }, changed ? '新指纹' : 'SHA256'),
    e(
      'span',
      { key: 'sha-value', className: 'lssh-kv-val' + (changed ? ' is-new' : '') },
      pending.sha256 || '未知'
    )
  ]
  if (changed && previous) {
    fingerprintRows.push(
      e('span', { key: 'prev-label', className: 'lssh-kv-key' }, '已保存指纹'),
      e(
        'span',
        { key: 'prev-value', className: 'lssh-kv-val is-old' },
        (previous.algo ? previous.algo + ' ' : '') + (previous.sha256 || '')
      )
    )
  }

  const footer = e(
    'div',
    { style: { display: 'flex', gap: 8, justifyContent: 'flex-end', width: '100%' } },
    e(
      Btn,
      { variant: changed ? 'primary' : 'ghost', onClick: () => answer(false), disabled: busy },
      '取消'
    ),
    changed
      ? e(
          Btn,
          { variant: 'danger', icon: 'shield', onClick: () => answer(true), disabled: busy || !riskAccepted },
          busy ? '提交中…' : '接受并覆盖'
        )
      : e(
          Btn,
          { variant: 'primary', icon: 'lock', onClick: () => answer(true), disabled: busy },
          busy ? '提交中…' : remember ? '记住并继续' : '仅本次继续'
        )
  )

  return e(
    Modal,
    {
      title: changed ? '⚠ 主机密钥已变更' : '首次连接：确认主机指纹',
      subtitle: 'SSH 会校验主机身份，防止中间人攻击',
      onClose: busy ? () => {} : () => answer(false),
      footer,
      width: 620
    },
    e(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
      changed
        ? e(
            'div',
            { className: 'lssh-alert is-danger' },
            e('span', { className: 'lssh-alert-ico' }, e(Icon, { name: 'alert', size: 16 })),
            e(
              'span',
              null,
              e('b', null, '危险：服务器返回的主机密钥与此前信任的指纹不一致。'),
              ' 可能原因：中间人攻击、DNS 劫持，或服务器重装 / 更换了密钥。请通过可信渠道核实下面的新指纹后再决定。默认建议取消。'
            )
          )
        : e(
            'div',
            { className: 'lssh-alert is-warn' },
            e('span', { className: 'lssh-alert-ico' }, e(Icon, { name: 'shield', size: 16 })),
            e(
              'span',
              null,
              '这是第一次连接该主机，无法自动验证其身份。请核对下面的指纹与服务器实际指纹一致（可在服务器上运行 ',
              e('b', null, 'ssh-keygen -lf /etc/ssh/ssh_host_' + (pending.algo === 'ssh-ed25519' ? 'ed25519' : 'rsa') + '_key.pub'),
              '）。'
            )
          ),
      e('div', { className: 'lssh-kv' }, fingerprintRows),
      changed
        ? e(Checkbox, {
            checked: riskAccepted,
            label: '我已核实变更来源可信，愿意承担风险并覆盖已保存的指纹',
            onChange: setRiskAccepted
          })
        : e(Checkbox, {
            checked: remember,
            label: '记住并信任此主机（之后自动连接，不再询问）',
            onChange: setRemember
          }),
      errorMessage
        ? e(
            'div',
            { className: 'lssh-alert is-danger' },
            e('span', { className: 'lssh-alert-ico' }, e(Icon, { name: 'alert', size: 14 })),
            e('span', null, errorMessage)
          )
        : null
    )
  )
}

// ── keyboard-interactive 认证 ───────────────────────────────────────────────
/** props: { request: { serverId, requestId, name, instructions, prompts }, serverName, onDone, onToast } */
export function AuthDialog(props) {
  const { request, serverName, onDone, onToast } = props
  const prompts = (request && request.prompts) || []
  const [values, setValues] = useState(() => prompts.map(() => ''))
  const [busy, setBusy] = useState(false)
  const [errorMessage, setErrorMessage] = useState(null)

  useEffect(() => {
    setValues(prompts.map(() => ''))
    report('auth', '服务器要求交互式认证', {
      serverId: request && request.serverId,
      requestId: request && request.requestId,
      name: request && request.name,
      promptCount: prompts.length
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request && request.requestId])

  const setValue = useCallback((index, value) => {
    setValues((current) => {
      const next = current.slice()
      next[index] = value
      return next
    })
  }, [])

  const submit = useCallback(async () => {
    setBusy(true)
    setErrorMessage(null)
    try {
      await rpc('auth.answer', {
        serverId: request.serverId,
        requestId: request.requestId,
        responses: prompts.map((prompt, index) => String(values[index] || ''))
      })
      report('auth', '已提交交互式认证应答', {
        serverId: request.serverId,
        requestId: request.requestId,
        responses: prompts.length
      })
      if (onDone) onDone()
    } catch (error) {
      const message = errorText(error)
      setErrorMessage(message)
      report('auth', '提交认证应答失败', { message, code: error && error.code })
      if (onToast) onToast.error('提交认证失败：' + message)
    } finally {
      setBusy(false)
    }
  }, [onDone, onToast, prompts, request, values])

  const footer = e(
    'div',
    { style: { display: 'flex', gap: 8, justifyContent: 'flex-end', width: '100%' } },
    e(Btn, { variant: 'ghost', onClick: busy ? undefined : onDone, disabled: busy }, '取消'),
    e(Btn, { variant: 'primary', icon: 'check', onClick: submit, disabled: busy }, busy ? '提交中…' : '提交')
  )

  return e(
    Modal,
    {
      title: request && request.name ? '认证：' + request.name : '交互式认证',
      subtitle: '服务器要求额外验证' + (serverName ? '（' + serverName + '）' : ''),
      onClose: busy ? () => {} : onDone,
      footer,
      width: 520
    },
    e(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: 12 } },
      request && request.instructions
        ? e('div', { className: 'lssh-auth-instructions' }, request.instructions)
        : null,
      errorMessage
        ? e(
            'div',
            { className: 'lssh-alert is-danger' },
            e('span', { className: 'lssh-alert-ico' }, e(Icon, { name: 'alert', size: 14 })),
            e('span', null, errorMessage)
          )
        : null,
      prompts.length === 0
        ? e('div', { className: 'lssh-form-note' }, '服务器没有给出提示，直接提交即可。')
        : e(
            'div',
            { className: 'lssh-auth-prompts' },
            prompts.map((prompt, index) =>
              e(
                Field,
                { key: index, label: (prompt && prompt.prompt) || '输入 ' + (index + 1) },
                prompt && prompt.echo
                  ? e(Input, {
                      value: values[index] || '',
                      autoFocus: index === 0,
                      onInput: (value) => setValue(index, value),
                      onKeyDown: (event) => {
                        if (event.key === 'Enter') submit()
                      }
                    })
                  : e(PasswordInput, {
                      value: values[index] || '',
                      autoFocus: index === 0,
                      onChange: (value) => setValue(index, value),
                      onKeyDown: (event) => {
                        if (event.key === 'Enter') submit()
                      }
                    })
              )
            )
          )
    )
  )
}
