// dsh-remote-ssh — 共享 UI 原语（Lead 维护，团队只读使用；改签名先同步）
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState
} from './react.js'

export const e = React.createElement
export const Fragment = React.Fragment

/** 追加一段样式表（幂等）。子模块 CSS 用它注入，不用改 entry.js。 */
const injectedCss = new Set()
export function injectCss(id, css) {
  try {
    const key = 'lssh-css-' + id
    if (injectedCss.has(key) || document.getElementById(key)) return
    const style = document.createElement('style')
    style.id = key
    style.textContent = String(css || '')
    document.head.appendChild(style)
    injectedCss.add(key)
  } catch (error) {
    console.error('[dsh-remote-ssh] 样式注入失败', id, error)
  }
}

// ── 图标（24×24 线性图标，stroke=currentColor）─────────────────────────────
const P = {
  prompt: 'M4 6l6 6-6 6M13 18h7',
  sun: 'M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.4 1.4M17.6 17.6 19 19M5 19l1.4-1.4M17.6 6.4 19 5M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0',
  moon: 'M21 14A9.2 9.2 0 0 1 10 3a9.2 9.2 0 1 0 11 11Z',
  desktop: 'M3 4h18v13H3ZM12 17v3M8 20h8',
  server: 'M3 5.5A2.5 2.5 0 0 1 5.5 3h13A2.5 2.5 0 0 1 21 5.5v2A2.5 2.5 0 0 1 18.5 10h-13A2.5 2.5 0 0 1 3 7.5v-2Zm0 11A2.5 2.5 0 0 1 5.5 14h13a2.5 2.5 0 0 1 2.5 2.5v2a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 18.5v-2Z M7 6.5h.01M7 17.5h.01',
  terminal: 'M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Z M7 9l3 3-3 3M13 15h4',
  folder: 'M3 7a2 2 0 0 1 2-2h3.6a2 2 0 0 1 1.6.8L11.5 7H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z',
  folderOpen: 'M3 7a2 2 0 0 1 2-2h3.6a2 2 0 0 1 1.6.8L11.5 7H19a2 2 0 0 1 2 2v1H8l-2.4 7H5a2 2 0 0 1-2-2V7Z M6.5 19l2.6-7H22l-2.6 7H6.5Z',
  file: 'M14 3v5h5 M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Z',
  image: 'M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5Z M8.5 10.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z m-5.5 8 5-5 3.5 3.5L15 13l6 6',
  video: 'M3 6a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6Z m13 4.5 5-3v9l-5-3',
  audio: 'M9 18V6l10-2v12 M9 18a3 3 0 1 0-6 0 3 3 0 0 0 6 0Zm10-2a3 3 0 1 0-6 0 3 3 0 0 0 6 0Z',
  zip: 'M6 3h8l4 4v14H6V3Z m4 0v4h4',
  up: 'M12 19V5m0 0-6 6m6-6 6 6',
  down: 'M12 5v14m0 0 6-6m-6 6-6-6',
  home: 'M4 11 12 4l8 7v8a1 1 0 0 1-1 1h-4v-6H9v6H5a1 1 0 0 1-1-1v-8Z',
  refresh: 'M20 12a8 8 0 1 1-2.4-5.7M20 4v4h-4',
  search: 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16Zm6.5-1.5L22 22',
  close: 'M6 6l12 12M18 6 6 18',
  plus: 'M12 5v14M5 12h14',
  minus: 'M5 12h14',
  edit: 'M4 20h4l10-10-4-4L4 16v4Zm11-15 4 4',
  trash: 'M4 7h16M9 7V4h6v3m-8 0 1 13h8l1-13',
  download: 'M12 4v11m0 0 4-4m-4 4-4-4M4 20h16',
  upload: 'M12 20V9m0 0 4 4m-4-4-4 4M4 4h16',
  key: 'M15 7a4 4 0 1 1-4.6 4L4 17v3h3v-2h2v-2h2l1.4-1.4A4 4 0 0 0 15 7Z',
  lock: 'M6 11h12v9H6v-9Zm3 0V8a3 3 0 1 1 6 0v3',
  unlock: 'M6 11h12v9H6v-9Zm3 0V8a3 3 0 0 1 5.6-1.5',
  link: 'M10 13a4 4 0 0 0 6 .5l2-2a4 4 0 0 0-5.6-5.6l-1 1M14 11a4 4 0 0 0-6-.5l-2 2A4 4 0 0 0 11.6 18l1-1',
  chevronRight: 'm9 6 6 6-6 6',
  chevronDown: 'm6 9 6 6 6-6',
  chevronUp: 'm6 15 6-6 6 6',
  dots: 'M4 12h.65M11.7 12h.65M19.35 12H20',
  splitH: 'M4 5h16v14H4V5Zm8 0v14',
  splitV: 'M4 5h16v14H4V5Zm0 7h16',
  arrowLeft: 'M19 12H5m0 0 6-6m-6 6 6 6',
  sort: 'M4 7h10M4 12h7M4 17h4M17 5v14m0 0 3-3m-3 3-3-3',
  check: 'm5 13 4 4L19 7',
  alert: 'M12 3 2 21h20L12 3Zm0 6v6m0 3h.01',
  plug: 'M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-12 0V8Zm6 9v4',
  plugOff: 'M9 3v5M15 3v5M6 8h12v3a6 6 0 0 1-9 5M12 19v2M4 4l16 16',
  retry: 'M4 12a8 8 0 1 0 2.4-5.7M4 20v-4h4',
  stop: 'M6 6h12v12H6z',
  copy: 'M9 9h10v10H9V9Z M5 15V5h10',
  paste: 'M9 4h6v3H9V4Zm-3 3h12v13H6V7Z',
  gear: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm8-3a8 8 0 0 0-.2-1.7l2-1.5-2-3.4-2.3 1a8 8 0 0 0-3-1.7L14 2h-4l-.5 2.7a8 8 0 0 0-3 1.7l-2.3-1-2 3.4 2 1.5A8 8 0 0 0 4 12c0 .6.1 1.2.2 1.7l-2 1.5 2 3.4 2.3-1a8 8 0 0 0 3 1.7L10 22h4l.5-2.7a8 8 0 0 0 3-1.7l2.3 1 2-3.4-2-1.5c.1-.5.2-1.1.2-1.7Z',
  shield: 'M12 3 4 6v6c0 5 3.5 8 8 9 4.5-1 8-4 8-9V6l-8-3Z',
  clock: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0-13v5l4 2',
  user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm-8 9a8 8 0 0 1 16 0',
  cols: 'M4 5h16v14H4V5Zm5.3 0v14M14.7 5v14',
  popout: 'M14 4h6v6M20 4l-8.5 8.5M18.5 14.5V19a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h4.5',
  conversation: 'M4 5h16v11H9.5L4 19.5V5Z',
  panelLeft: 'M4 5h16v14H4V5Zm5 0v14',
  hist: 'M12 8v5l3 2M3 12a9 9 0 1 0 2.6-6.4M3 4v4h4',
  eye: 'M2 12s3.6-6 10-6 10 6 10 6-3.6 6-10 6S2 12 2 12Zm10 2.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5Z',
  save: 'M5 4h11l3 3v13H5V4Zm3 0v5h7V4M8 20v-6h8v6',
  disk: 'M4 6h16v5H4V6Zm0 7h16v5H4v-5ZM7 8.5h.01M7 15.5h.01',
  cpu: 'M8 8h8v8H8V8Zm-4 3h4m8 0h4M8 4v4m8 0V4M8 20v-4m8 0v4M4 8h.01M20 8h.01M4 16h.01M20 16h.01',
  mem: 'M4 8h16v8H4V8Zm2 2v4m4-4v4m4-4v4m4-4v4'
}

export function Icon({ name, size = 16, style, className }) {
  const path = P[name] || P.file
  const segments = String(path).split(' M').map((part, index) => (index === 0 ? part : 'M' + part))
  return e(
    'svg',
    {
      className: 'lssh-ico ' + (className || ''),
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.7,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      style,
      'aria-hidden': 'true'
    },
    segments.map((d, index) => e('path', { key: index, d }))
  )
}

export const ICON_NAMES = Object.keys(P)

// ── 基础控件 ────────────────────────────────────────────────────────────────
export function Btn({ variant = 'ghost', size = 'md', icon, iconRight, children, className, ...rest }) {
  const cls = ['lssh-btn', 'lssh-btn-' + variant, 'lssh-btn-' + size, className || ''].join(' ')
  return e(
    'button',
    { type: 'button', className: cls, ...rest },
    icon ? e(Icon, { name: icon, size: size === 'sm' ? 13 : 15 }) : null,
    children ? e('span', { className: 'lssh-btn-label' }, children) : null,
    iconRight ? e(Icon, { name: iconRight, size: size === 'sm' ? 13 : 15 }) : null
  )
}

export function IconBtn({ icon, title, active, tone, className, size = 15, ...rest }) {
  const cls = [
    'lssh-icon-btn',
    active ? 'is-active' : '',
    tone ? 'is-' + tone : '',
    className || ''
  ].join(' ')
  return e('button', { type: 'button', className: cls, title, 'aria-label': title, ...rest }, e(Icon, { name: icon, size }))
}

export function Field({ label, hint, error, children, className }) {
  return e(
    'label',
    { className: 'lssh-field ' + (className || '') },
    label ? e('span', { className: 'lssh-field-label' }, label) : null,
    children,
    error ? e('span', { className: 'lssh-field-error' }, error) : hint ? e('span', { className: 'lssh-field-hint' }, hint) : null
  )
}

// 统一语义：onInput/onChange 都收到「值」，而不是 DOM 事件。
// （onKeyDown / onSelect / onBlur 之类仍是原生事件，原样透传。）
// 曾经这里把 onChange 原样挂到 DOM 上，调用方拿到的是 SyntheticEvent，
// 于是表单里存进 state 的是事件对象，保存时 JSON.stringify 撞上 React fiber 的循环引用。
const inputProps = ({ value, onChange, onInput, className, ...rest }) => {
  const handler = onChange || onInput
  return {
    value: value === undefined || value === null ? '' : value,
    onChange: handler ? (event) => handler(event.target.value) : undefined,
    ...rest
  }
}

export function Input(props) {
  return e('input', { type: 'text', className: 'lssh-input ' + (props.className || ''), ...inputProps(props) })
}

export function PasswordInput(props) {
  const [shown, setShown] = useState(false)
  return e(
    'div',
    { className: 'lssh-input-wrap' },
    e('input', { type: shown ? 'text' : 'password', className: 'lssh-input ' + (props.className || ''), ...inputProps(props) }),
    e(IconBtn, {
      icon: 'eye',
      title: shown ? '隐藏' : '显示',
      className: 'lssh-input-eye',
      onClick: (event) => {
        event.preventDefault()
        event.stopPropagation()
        setShown((v) => !v)
      }
    })
  )
}

export function Textarea(props) {
  return e('textarea', { className: 'lssh-input lssh-textarea ' + (props.className || ''), ...inputProps(props), rows: props.rows || 4 })
}

export function Select({ value, onChange, options, className, ...rest }) {
  return e(
    'select',
    {
      className: 'lssh-input lssh-select ' + (className || ''),
      value: value ?? '',
      onChange: onChange ? (event) => onChange(event.target.value) : undefined,
      ...rest
    },
    (options || []).map((option) =>
      typeof option === 'string'
        ? e('option', { key: option, value: option }, option)
        : e('option', { key: option.value, value: option.value, disabled: option.disabled }, option.label)
    )
  )
}

export function Checkbox({ checked, onChange, label, disabled }) {
  return e(
    'label',
    { className: 'lssh-check' + (disabled ? ' is-disabled' : '') },
    e('input', { type: 'checkbox', checked: !!checked, disabled, onChange: (event) => onChange && onChange(event.target.checked) }),
    e('span', { className: 'lssh-check-box' }, checked ? e(Icon, { name: 'check', size: 11 }) : null),
    label ? e('span', { className: 'lssh-check-label' }, label) : null
  )
}

export function Spinner({ size = 14 }) {
  return e('span', { className: 'lssh-spin', style: { width: size, height: size } })
}

export function Badge({ tone = 'neutral', children, icon }) {
  return e('span', { className: 'lssh-badge lssh-badge-' + tone }, icon ? e(Icon, { name: icon, size: 11 }) : null, children)
}

export function Empty({ icon = 'folder', title, hint, children }) {
  return e(
    'div',
    { className: 'lssh-empty' },
    e('span', { className: 'lssh-empty-ico' }, e(Icon, { name: icon, size: 26 })),
    title ? e('div', { className: 'lssh-empty-title' }, title) : null,
    hint ? e('div', { className: 'lssh-empty-hint' }, hint) : null,
    children || null
  )
}

// ── Modal ───────────────────────────────────────────────────────────────────
export function Modal({ title, subtitle, children, footer, onClose, width = 520, bodyClassName, footerClassName }) {
  useEffect(() => {
    const onKey = (event) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        onClose && onClose()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [onClose])
  return e(
    'div',
    { className: 'lssh-modal-backdrop', onMouseDown: (event) => event.target === event.currentTarget && onClose && onClose() },
    e(
      'div',
      { className: 'lssh-modal', style: { width }, role: 'dialog', 'aria-modal': 'true' },
      e(
        'div',
        { className: 'lssh-modal-head' },
        e('div', { className: 'lssh-modal-titles' }, e('div', { className: 'lssh-modal-title' }, title), subtitle ? e('div', { className: 'lssh-modal-sub' }, subtitle) : null),
        onClose ? IconBtn({ icon: 'close', title: '关闭', onClick: onClose }) : null
      ),
      e('div', { className: 'lssh-modal-body ' + (bodyClassName || '') }, children),
      footer ? e('div', { className: 'lssh-modal-foot ' + (footerClassName || '') }, footer) : null
    )
  )
}

// ── 下拉 / 右键菜单 ─────────────────────────────────────────────────────────
export function Menu({ items, x, y, onClose, minWidth = 168 }) {
  const ref = useRef(null)
  React.useLayoutEffect(() => {
    const menu = ref.current
    const bounds = menu.getBoundingClientRect()
    const dx = Math.max(6 - bounds.left, Math.min(0, window.innerWidth - bounds.right - 6))
    const dy = Math.max(6 - bounds.top, Math.min(0, window.innerHeight - bounds.bottom - 6))
    menu.style.left = Math.round(x + dx) + 'px'
    menu.style.top = Math.round(y + dy) + 'px'
  }, [x, y])
  useEffect(() => {
    const onDown = (event) => {
      if (ref.current && !ref.current.contains(event.target)) onClose && onClose()
    }
    const onKey = (event) => {
      if (event.key === 'Escape') onClose && onClose()
    }
    const timer = setTimeout(() => document.addEventListener('mousedown', onDown, true), 0)
    window.addEventListener('keydown', onKey, true)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [onClose])
  const rows = (items || []).filter(Boolean)
  return e(
    'div',
    {
      ref,
      className: 'lssh-menu',
      onClick: (event) => event.stopPropagation(),
      style: { left: Math.round(x), top: Math.round(y), minWidth },
      onContextMenu: (event) => event.preventDefault()
    },
    rows.map((item, index) =>
      item.separator
        ? e('div', { key: 'sep' + index, className: 'lssh-menu-sep' })
        : e(
            'button',
            {
              key: item.id || item.label || index,
              type: 'button',
              className: 'lssh-menu-item' + (item.danger ? ' is-danger' : '') + (item.disabled ? ' is-disabled' : ''),
              disabled: item.disabled,
              onClick: () => {
                if (item.disabled) return
                onClose && onClose()
                item.onClick && item.onClick()
              }
            },
            item.icon ? e(Icon, { name: item.icon, size: 14 }) : e('span', { className: 'lssh-menu-glyph' }),
            e('span', { className: 'lssh-menu-text' }, item.label),
            item.hint ? e('span', { className: 'lssh-menu-hint' }, item.hint) : null
          )
    )
  )
}

/** 右键菜单 hook：const [menu, openMenu, closeMenu] = useMenu() */
export function useMenu() {
  const [state, setState] = useState(null)
  const open = useCallback((event, builder) => {
    event.preventDefault()
    event.stopPropagation()
    const items = typeof builder === 'function' ? builder() : builder
    const anchor = event.type === 'click' && event.currentTarget?.getBoundingClientRect?.()
    setState({ x: anchor ? anchor.left : event.clientX, y: anchor ? anchor.bottom + 4 : event.clientY, items })
  }, [])
  const close = useCallback(() => setState(null), [])
  const node = state
    ? e(Menu, { items: state.items, x: state.x, y: state.y, onClose: close })
    : null
  return [state, open, close, node]
}

// ── Toast ───────────────────────────────────────────────────────────────────
const ToastContext = createContext({ push: () => {} })

export function ToastProvider({ children }) {
  const [items, setItems] = useState([])
  const push = useCallback((level, message, ttl = 4200) => {
    const toastId = 't' + Date.now() + Math.random().toString(16).slice(2, 6)
    setItems((prev) => prev
      .filter((item) => item.message !== message && (item.level === 'error' || item.level === 'warn' || item.level !== level))
      .concat({ id: toastId, level, message }).slice(-3))
    setTimeout(() => setItems((prev) => prev.filter((item) => item.id !== toastId)), level === 'error' ? ttl : Math.min(ttl, 2800))
  }, [])
  const api = useMemo(
    () => ({ push, info: (m) => push('info', m), warn: (m) => push('warn', m), error: (m) => push('error', m), success: (m) => push('success', m) }),
    [push]
  )
  return e(
    ToastContext.Provider,
    { value: api },
    children,
    e(
      'div',
      { className: 'lssh-toasts', 'aria-live': 'polite' },
      items.map((item) =>
        e(
          'div',
          { key: item.id, className: 'lssh-toast is-' + item.level },
          e(Icon, { name: item.level === 'error' ? 'alert' : item.level === 'success' ? 'check' : 'plug', size: 14 }),
          e('span', null, item.message)
        )
      )
    )
  )
}

export function useToast() {
  return useContext(ToastContext)
}

/** 确认对话框 hook：const [confirm, node] = useConfirm() */
export function useConfirm() {
  const [request, setRequest] = useState(null)
  const confirm = useCallback((options) => {
    return new Promise((resolve) => setRequest({ ...options, resolve }))
  }, [])
  const settle = (value) => {
    if (request) request.resolve(value)
    setRequest(null)
  }
  const node = request
    ? e(
        Modal,
        {
          title: request.title || '确认操作',
          width: request.width || 420,
          onClose: () => settle(false),
          footer: e(
            Fragment,
            null,
            e(Btn, { onClick: () => settle(false) }, request.cancelText || '取消'),
            e(
              Btn,
              { variant: request.danger ? 'danger' : 'primary', onClick: () => settle(true), autoFocus: true },
              request.confirmText || '确定'
            )
          )
        },
        e('div', { className: 'lssh-confirm-body' }, request.message)
      )
    : null
  return [confirm, node]
}

/** 错误边界：把渲染异常变成可读提示，避免整块白屏。 */
export class Boundary extends React.Component {
  constructor(props) {
    super(props)
    this.state = { error: null }
  }

  static getDerivedStateFromError(error) {
    return { error }
  }

  componentDidCatch(error, info) {
    console.error('[dsh-remote-ssh] 面板渲染失败', error, info)
  }

  render() {
    if (this.state.error) {
      return e(
        'div',
        { className: 'lssh-crash' },
        e(Icon, { name: 'alert', size: 22 }),
        e('div', { className: 'lssh-crash-title' }, '远程服务器面板渲染失败'),
        e('pre', { className: 'lssh-crash-detail' }, String((this.state.error && this.state.error.stack) || this.state.error)),
        e(Btn, { onClick: () => this.setState({ error: null }) }, '重试渲染')
      )
    }
    return this.props.children
  }
}
