// dsh-remote-ssh — 终端面板（client-shell）
//
// 设计要点（UI 无法肉眼验证，关键路径全部 report 到宿主 client.log）：
//  · 每个标签页用 paneKey 标识；PTY 会话与滚动历史保存在模块级 registry 里，
//    组件卸载（切面板 / 换标签）后重新挂载可以复用会话并回放历史（不清屏）。
//  · 输出：app.js 把 SSE 的 term / term-exit 交给 emitTermEvent()，这里按 terminalId 路由；
//    即使面板当前未挂载，字节也会写入 transcript，重新挂载后回放。
//  · 输入：term.onData 立即发 ssh.input（不再攒 12ms 窗口）；同一时刻只允许一个请求在飞，
//    飞行期间到达的按键继续累积、落地后立刻合并发出，所以快速连打/粘贴不会堆积请求。
//  · 打字延迟采样：onData 打时间戳 → 同一字符从 SSE 回显写进 xterm 时算差值，
//    每 20 个样本 report 一次 p50/p95（scope=term-latency）。
//  · 断线重连（status 回到 connected）后重开 PTY 并保留历史。

import { createElement as e, useCallback, useEffect, useRef, useState } from './react.js'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { SearchAddon } from '@xterm/addon-search'
import { WebglAddon } from '@xterm/addon-webgl'
import { Btn, Checkbox, Icon, IconBtn, Input, Spinner, injectCss, useMenu, useToast } from './ui.js'
import { errorText, report, rpc } from './api.js'
import { isDark, terminalTheme, useAppearance } from './appearance.js'

// ── 常量 ────────────────────────────────────────────────────────────────────
// xterm 无法解析 CSS var，必须用真实字体栈（与 styles.css 的 --lssh-mono 同族但更完整）。
const TERM_FONT_FAMILY =
  "JetBrains Mono, Fira Code, Cascadia Code, SFMono-Regular, Menlo, Consolas, 'Microsoft YaHei Mono', monospace"
const FONT_KEY = 'dsh-remote-ssh.terminal.fontSize'
const DEFAULT_FONT_SIZE = 13
const MIN_FONT_SIZE = 10
const MAX_FONT_SIZE = 24
const SCROLLBACK = 8000
const TRANSCRIPT_LIMIT_BYTES = 1600000
const INPUT_RPC_TIMEOUT_MS = 15000
const LATENCY_SAMPLE_CAP = 600
const LATENCY_REPORT_EVERY = 20
const RESIZE_DEBOUNCE_MS = 120
const B64_CHUNK = 0x8000

injectCss(
  'shell-term',
  [
    '.lssh-term-wrap{position:relative;display:flex;flex-direction:column;flex:1;min-height:0;min-width:0;}',
    '.lssh-term-host{flex:1;min-height:0;}',
    '.lssh-term-search{position:absolute;top:8px;right:18px;z-index:8;display:flex;align-items:center;gap:6px;padding:5px 7px;border:1px solid var(--lssh-line-strong);border-radius:10px;background:var(--lssh-overlay);box-shadow:var(--lssh-shadow);}',
    '.lssh-term-search .lssh-input{height:26px;width:170px;font-family:var(--lssh-mono);font-size:12px;}',
    '.lssh-term-search-count{min-width:52px;text-align:center;font-family:var(--lssh-mono);font-size:11px;color:var(--lssh-text-2);}',
    // overlay 盖在「终端自己的底色」上：文字一律从 --lssh-term-fg 派生，不能用应用的 --lssh-text
    '.lssh-term-overlay .lssh-term-overlay-title{font-size:13px;font-weight:600;color:var(--lssh-term-fg,var(--lssh-text));}',
    '.lssh-term-overlay .lssh-term-overlay-msg{font-size:12px;color:color-mix(in srgb, var(--lssh-term-fg, var(--lssh-text)) 70%, transparent);max-width:440px;word-break:break-word;}',
    '.lssh-term-overlay .lssh-term-overlay-code{font-family:var(--lssh-mono);font-size:11px;color:color-mix(in srgb, var(--lssh-term-fg, var(--lssh-text)) 76%, var(--lssh-error));max-width:520px;word-break:break-all;}',
    '.lssh-term-overlay .lssh-term-overlay-actions{display:flex;gap:8px;flex-wrap:wrap;justify-content:center;margin-top:2px;}',
    '.lssh-term-overlay .lssh-term-overlay-ico{color:color-mix(in srgb, var(--lssh-term-fg, var(--lssh-text)) 58%, transparent);}',
    '.lssh-term-overlay.is-warn .lssh-term-overlay-ico{color:var(--lssh-warn);}',
    '.lssh-term-overlay.is-error .lssh-term-overlay-ico{color:var(--lssh-error);}'
  ].join('\n')
)

// ── 小工具 ──────────────────────────────────────────────────────────────────
function clampFont(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return DEFAULT_FONT_SIZE
  return Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, Math.round(n)))
}

function readStoredFontSize() {
  try {
    const raw = window.localStorage.getItem(FONT_KEY)
    if (raw) return clampFont(raw)
  } catch (error) {
    /* localStorage 不可用（隐私模式）时忽略 */
  }
  return DEFAULT_FONT_SIZE
}

export function encodeB64(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || [])
  let binary = ''
  for (let index = 0; index < view.length; index += B64_CHUNK) {
    binary += String.fromCharCode.apply(null, view.subarray(index, index + B64_CHUNK))
  }
  return btoa(binary)
}

export function decodeB64(text) {
  const binary = atob(String(text || ''))
  const out = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) out[index] = binary.charCodeAt(index)
  return out
}

function parseColor(input) {
  const value = String(input || '').trim().toLowerCase()
  if (!value) return null
  let match = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/.exec(value)
  if (match) return [Math.round(Number(match[1])), Math.round(Number(match[2])), Math.round(Number(match[3]))]
  match = /^#([0-9a-f]{6})$/.exec(value)
  if (match) {
    const n = parseInt(match[1], 16)
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
  }
  match = /^#([0-9a-f]{3})$/.exec(value)
  if (match) {
    const n = parseInt(match[1], 16)
    return [((n >> 8) & 15) * 17, ((n >> 4) & 15) * 17, (n & 15) * 17]
  }
  match = /^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/.exec(value)
  if (match) {
    return [1, 2, 3].map((index) => Math.round(Number(match[index]) * 255))
  }
  return null
}

function hexStr(rgb) {
  const part = (n) => {
    const text = Math.max(0, Math.min(255, Math.round(n))).toString(16)
    return text.length < 2 ? '0' + text : text
  }
  return '#' + part(rgb[0]) + part(rgb[1]) + part(rgb[2])
}

function mixRgb(a, b, ratio) {
  const t = Math.max(0, Math.min(1, ratio))
  return [Math.round(a[0] + (b[0] - a[0]) * t), Math.round(a[1] + (b[1] - a[1]) * t), Math.round(a[2] + (b[2] - a[2]) * t)]
}

// ── 终端主题 ────────────────────────────────────────────────────────────────
// 配色由 appearance.js 统一提供（dark 默认 / light / follow 跟随应用），这里只负责：
//  · 把 xterm theme 应用上去（term.options.theme）；
//  · 从当前调色板派生搜索高亮所需的 #rrggbb（addon-search 只接受 hex）。

/** 从当前 xterm 调色板派生搜索高亮装饰色。 */
function searchDecorations(theme, dark) {
  const bg = parseColor(theme && theme.background) || [23, 25, 31]
  const brand = parseColor(theme && theme.cursor) || [122, 162, 247]
  const brandHex = hexStr(brand)
  return {
    matchBackground: hexStr(mixRgb(bg, brand, dark ? 0.34 : 0.24)),
    matchBorder: brandHex,
    matchOverviewRuler: brandHex,
    activeMatchBackground: brandHex,
    activeMatchBorder: brandHex,
    activeMatchColorOverviewRuler: brandHex
  }
}


// ── 会话 / 历史缓冲 / 事件总线（模块级，跨组件挂载存活）──────────────────────
const sessions = new Map() // paneKey -> { terminalId, serverId, alive, cols, rows, home, cwd }
const paneByTerminalId = new Map() // terminalId -> paneKey
const transcripts = new Map() // paneKey -> { chunks: Uint8Array[], bytes }
const termHandlers = new Set()

// ── 打字延迟采样（onData 时间戳 → 同一字符回显写入 xterm 的时间戳）──────────
const latency = { echo: [], rtt: [] }
let echoSinceReport = 0

function nowMs() {
  try {
    if (typeof performance !== 'undefined' && performance && typeof performance.now === 'function') return performance.now()
  } catch (error) {
    /* ignore */
  }
  return Date.now()
}

function pushSample(list, value) {
  if (!Number.isFinite(value) || value < 0) return
  list.push(value)
  if (list.length > LATENCY_SAMPLE_CAP) list.splice(0, list.length - LATENCY_SAMPLE_CAP)
}

function percentileOf(list, ratio) {
  if (!list || !list.length) return null
  const sorted = list.slice().sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * ratio)))
  return Math.round(sorted[index] * 10) / 10
}

/** 每 20 个回显样本报一次；p50/p95 分别是「按键→回显」与「输入 RPC 往返」两段。 */
function reportLatency() {
  if (!latency.echo.length) return
  report('term-latency', '终端打字延迟', {
    p50: percentileOf(latency.echo, 0.5),
    p95: percentileOf(latency.echo, 0.95),
    n: latency.echo.length,
    rttP50: percentileOf(latency.rtt, 0.5),
    rttP95: percentileOf(latency.rtt, 0.95),
    input: 'send-immediately'
  })
}

function transcriptFor(paneKey) {
  let record = transcripts.get(paneKey)
  if (!record) {
    record = { chunks: [], bytes: 0 }
    transcripts.set(paneKey, record)
  }
  return record
}

function recordTranscript(paneKey, bytes) {
  if (!paneKey || !bytes || !bytes.length) return
  const record = transcriptFor(paneKey)
  record.chunks.push(bytes)
  record.bytes += bytes.length
  while (record.bytes > TRANSCRIPT_LIMIT_BYTES && record.chunks.length > 1) {
    const dropped = record.chunks.shift()
    record.bytes -= dropped ? dropped.length : 0
  }
}

/** 订阅 term / term-exit（由 app.js 从 SSE 转发）。返回取消订阅函数。 */
export function onTermEvent(handler) {
  if (typeof handler !== 'function') return () => {}
  termHandlers.add(handler)
  return () => termHandlers.delete(handler)
}

/** app.js 的事件出口：先落到 transcript（面板未挂载也不丢历史），再分发给已挂载的面板。 */
export function emitTermEvent(event) {
  if (!event || !event.type) return
  if (event.type === 'term' && event.terminalId && event.data) {
    let bytes = null
    try {
      bytes = decodeB64(event.data)
    } catch (error) {
      report('term', '解码终端输出失败', { terminalId: event.terminalId, message: String((error && error.message) || error) })
    }
    if (bytes) {
      event.__bytes = bytes
      const paneKey = paneByTerminalId.get(event.terminalId)
      if (paneKey) recordTranscript(paneKey, bytes)
    }
  }
  if (event.type === 'term-exit' && event.terminalId) {
    const paneKey = paneByTerminalId.get(event.terminalId)
    if (paneKey) {
      const session = sessions.get(paneKey)
      if (session) session.alive = false
    }
  }
  termHandlers.forEach((handler) => {
    try {
      handler(event)
    } catch (error) {
      report('term', '终端事件处理异常', { message: String((error && error.message) || error) })
    }
  })
}

/** 关闭某个标签页的 PTY 并丢弃其历史（关标签时调用）。 */
export function closeTerminalSession(paneKey) {
  const session = sessions.get(paneKey)
  sessions.delete(paneKey)
  transcripts.delete(paneKey)
  if (!session) return
  if (session.terminalId) {
    paneByTerminalId.delete(session.terminalId)
    rpc('ssh.closeTerminal', { terminalId: session.terminalId }).catch((error) => {
      report('term', '关闭终端失败（可忽略）', { terminalId: session.terminalId, message: errorText(error) })
    })
  }
}

/** 断开某个服务器的所有终端会话（断开连接时调用，避免复用失效 PTY）。 */
export function markServerTerminalsDead(serverId) {
  sessions.forEach((session) => {
    if (session.serverId === serverId) session.alive = false
  })
}

// ── 终端面板 ────────────────────────────────────────────────────────────────
/**
 * 受控终端组件。
 * props:
 *   serverId       服务器 id
 *   paneKey        标签页键（会话/历史在此键下复用）；缺省用 terminalId
 *   terminalId?    直接挂到宿主已存在的 PTY（可选，标签页一般不需要）
 *   cwd?           打开 PTY 的起始目录
 *   active         是否是当前可见面板（用于聚焦与 fit）
 *   state?         SshState（连接状态，用于覆盖层与重连）
 *   onStatus?      ({ phase, terminalId?, message?, code? }) => void
 *   onToast?       { info, warn, error, success }
 *   onFontSize?    (size:number) => void，字号变化时通知（工作台状态条显示当前字号）
 *   registerApi?   (api) => void，api = { insert(text), focus(), clear(), search(), fontSize(), isReady() }
 */
export function TerminalPane(props) {
  const { serverId, terminalId: attachedTerminalId, cwd, active, state, onStatus, onToast, onFontSize, registerApi } = props
  const paneKey = props.paneKey || attachedTerminalId || 'pane'
  const isActive = active !== false

  // 外观：dark / light / follow（默认 dark，绝不跟着浅色应用变白）；切换控件在工作台状态条
  const [appearanceMode] = useAppearance()
  const appearanceRef = useRef(appearanceMode)
  appearanceRef.current = appearanceMode

  const paneKeyRef = useRef(paneKey)
  paneKeyRef.current = paneKey
  const cwdRef = useRef(cwd)
  cwdRef.current = cwd
  const stateRef = useRef(state)
  stateRef.current = state
  const activeRef = useRef(isActive)
  activeRef.current = isActive
  const onStatusRef = useRef(onStatus)
  onStatusRef.current = onStatus
  const onToastRef = useRef(onToast)
  onToastRef.current = onToast
  const onFontSizeRef = useRef(onFontSize)
  onFontSizeRef.current = onFontSize
  const ctxToast = useToast()
  const ctxToastRef = useRef(ctxToast)
  ctxToastRef.current = ctxToast

  const hostRef = useRef(null)
  const termRef = useRef(null)
  const fitRef = useRef(null)
  const searchRef = useRef(null)
  const backendRef = useRef(null)
  const themeRef = useRef(null)
  const openingRef = useRef(false)
  const exitedRef = useRef(false)
  const disposedRef = useRef(false)
  const pendingInputRef = useRef('')
  const inputFlightRef = useRef(false)
  const echoStampsRef = useRef([])
  const resizeTimerRef = useRef(null)
  const fitFrameRef = useRef(0)
  const apiRef = useRef(null)
  const openPtyRef = useRef(null)

  const [phase, setPhase] = useState('idle')
  const [errorMessage, setErrorMessage] = useState(null)
  const [fontSize, setFontSize] = useState(readStoredFontSize)
  // 容器底色/前景色：xterm 的 theme 只画自己的 canvas，四周留白与覆盖层由宿主元素兜住
  const [termBackground, setTermBackground] = useState(() => terminalTheme(appearanceRef.current).background)
  const [termForeground, setTermForeground] = useState(() => terminalTheme(appearanceRef.current).foreground)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchTerm, setSearchTerm] = useState('')
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [searchResult, setSearchResult] = useState(null)
  const [menuState, openMenu, closeMenu, menuNode] = useMenu()

  const pushToast = useCallback((level, message) => {
    const target = onToastRef.current || ctxToastRef.current
    try {
      if (target && typeof target[level] === 'function') target[level](message)
      else if (target && typeof target.push === 'function') target.push(level, message)
    } catch (error) {
      /* toast 失败不影响终端 */
    }
  }, [])

  const notify = useCallback((payload) => {
    const handler = onStatusRef.current
    if (typeof handler !== 'function') return
    try {
      handler(payload)
    } catch (error) {
      report('term', 'onStatus 回调异常', { message: String((error && error.message) || error) })
    }
  }, [])

  // ── 基础动作 ─────────────────────────────────────────────────────────────
  // 输入不再攒窗口：onData 立刻发；同一时刻只有一个 ssh.input 在飞，
  // 飞行期间到达的按键继续留在 pending，落地后马上合并发出（连打/粘贴自动降级为批处理）。
  const flushInput = useCallback(() => {
    if (inputFlightRef.current) return
    const text = pendingInputRef.current
    if (!text) return
    const session = sessions.get(paneKeyRef.current)
    if (!session || !session.alive || !session.terminalId) {
      pendingInputRef.current = ''
      return
    }
    pendingInputRef.current = ''
    let bytes = null
    try {
      bytes = new TextEncoder().encode(text)
    } catch (error) {
      return
    }
    const terminalId = session.terminalId
    const startedAt = nowMs()
    const settle = () => {
      inputFlightRef.current = false
      if (pendingInputRef.current) flushInput()
    }
    inputFlightRef.current = true
    rpc('ssh.input', { terminalId, data: encodeB64(bytes) }, { timeoutMs: INPUT_RPC_TIMEOUT_MS }).then(
      () => {
        pushSample(latency.rtt, nowMs() - startedAt)
        settle()
      },
      (error) => {
        report('term', '输入发送失败', {
          paneKey: paneKeyRef.current,
          terminalId,
          message: errorText(error),
          code: error && error.code
        })
        settle()
      }
    )
  }, [])

  const queueInput = useCallback(
    (data) => {
      if (!data) return
      pendingInputRef.current += data
      flushInput()
    },
    [flushInput]
  )

  // 只为「单次少量、可打印字符」的打字采样记时间戳；粘贴与控制序列不计入
  const recordTypingStamps = useCallback((data) => {
    if (!data || data.length > 8) return
    const stamps = echoStampsRef.current
    const at = nowMs()
    for (let i = 0; i < data.length; i += 1) {
      const code = data.charCodeAt(i)
      if (code < 32 || code === 127) continue
      stamps.push({ ch: data[i], t: at })
    }
    if (stamps.length > 64) stamps.splice(0, stamps.length - 64)
  }, [])

  // 回显到达时按字符配对时间戳，算出「按键 → 出现在屏幕上」的延迟
  const sampleEchoLatency = useCallback((bytes) => {
    const stamps = echoStampsRef.current
    if (!stamps.length || !bytes || !bytes.length) return
    let text = ''
    try {
      text = new TextDecoder().decode(bytes)
    } catch (error) {
      return
    }
    if (!text) return
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i)
      if (code < 32 || code === 127) continue
      if (!stamps.length) break
      if (stamps[0].ch !== text[i]) continue
      const stamp = stamps.shift()
      pushSample(latency.echo, nowMs() - stamp.t)
      echoSinceReport += 1
      if (echoSinceReport >= LATENCY_REPORT_EVERY) {
        echoSinceReport = 0
        reportLatency()
      }
    }
  }, [])

  const sendResize = useCallback(() => {
    const term = termRef.current
    const session = sessions.get(paneKeyRef.current)
    if (!term || !session || !session.alive || !session.terminalId) return
    if (session.cols === term.cols && session.rows === term.rows) return
    session.cols = term.cols
    session.rows = term.rows
    rpc('ssh.resize', { terminalId: session.terminalId, cols: term.cols, rows: term.rows }).catch((error) => {
      report('term', '调整终端尺寸失败', { paneKey: paneKeyRef.current, message: errorText(error) })
    })
  }, [])

  const doFit = useCallback(() => {
    const host = hostRef.current
    const fit = fitRef.current
    if (!host || !fit) return false
    if (host.clientWidth < 24 || host.clientHeight < 24) return false
    try {
      fit.fit()
      return true
    } catch (error) {
      return false
    }
  }, [])

  const scheduleResize = useCallback(() => {
    if (resizeTimerRef.current) clearTimeout(resizeTimerRef.current)
    resizeTimerRef.current = setTimeout(() => {
      resizeTimerRef.current = null
      sendResize()
    }, RESIZE_DEBOUNCE_MS)
  }, [sendResize])

  // 尺寸变化的唯一入口：rAF 后再 fit；宿主还没量出尺寸时补两帧重试。
  // 分屏、拖 gutter、拖文件栏、窗口缩放都会走到这里（ResizeObserver + window.resize + active/fontSize 变化）。
  const scheduleFit = useCallback(() => {
    if (fitFrameRef.current) window.cancelAnimationFrame(fitFrameRef.current)
    let tries = 0
    const run = () => {
      fitFrameRef.current = 0
      if (doFit()) {
        scheduleResize()
        return
      }
      tries += 1
      if (tries < 3) fitFrameRef.current = window.requestAnimationFrame(run)
    }
    fitFrameRef.current = window.requestAnimationFrame(run)
  }, [doFit, scheduleResize])

  const computeSize = useCallback(() => {
    const term = termRef.current
    return {
      cols: Math.max(2, (term && term.cols) || 80),
      rows: Math.max(2, (term && term.rows) || 24)
    }
  }, [])

  const openPty = useCallback(
    async (options) => {
      const opts = options || {}
      if (disposedRef.current) return
      const term = termRef.current
      if (!term) return
      const key = paneKeyRef.current
      const existing = sessions.get(key)
      if (!opts.force && existing && existing.terminalId && existing.alive) return
      if (openingRef.current) return
      const status = (stateRef.current && stateRef.current.status) || 'disconnected'
      if (status !== 'connected') {
        setPhase('waiting')
        return
      }
      openingRef.current = true
      setPhase('opening')
      try {
        doFit()
        const size = computeSize()
        const value = await rpc('ssh.openTerminal', {
          serverId,
          cols: size.cols,
          rows: size.rows,
          cwd: cwdRef.current || undefined
        })
        const nextTerminalId = value && value.terminalId
        if (!nextTerminalId) throw new Error('宿主未返回 terminalId')
        if (disposedRef.current) {
          rpc('ssh.closeTerminal', { terminalId: nextTerminalId }).catch(() => {})
          return
        }
        const reattached = !!(existing && existing.terminalId)
        sessions.set(key, {
          terminalId: nextTerminalId,
          serverId,
          alive: true,
          cols: size.cols,
          rows: size.rows,
          home: (value && value.home) || (existing && existing.home) || null,
          cwd: (value && value.cwd) || cwdRef.current || null
        })
        paneByTerminalId.set(nextTerminalId, key)
        backendRef.current = nextTerminalId
        exitedRef.current = false
        setPhase('ready')
        setErrorMessage(null)
        if (reattached) {
          term.write('\r\n\x1b[90m──── 已重新连接，新会话 ' + String(nextTerminalId).slice(0, 12) + ' ────\x1b[0m\r\n')
        }
        report('term', reattached ? 'PTY 已重新打开' : 'PTY 已打开', {
          paneKey: key,
          serverId,
          terminalId: nextTerminalId,
          cols: size.cols,
          rows: size.rows,
          cwd: (value && value.cwd) || cwdRef.current || null
        })
        notify({ phase: 'ready', terminalId: nextTerminalId, cols: size.cols, rows: size.rows })
        if (activeRef.current) {
          try {
            term.focus()
          } catch (error) {
            /* ignore */
          }
        }
      } catch (error) {
        exitedRef.current = false
        setPhase('error')
        setErrorMessage(errorText(error))
        notify({ phase: 'error', message: errorText(error) })
        report('term', '打开终端失败', {
          paneKey: key,
          serverId,
          message: errorText(error),
          code: error && error.code
        })
      } finally {
        openingRef.current = false
      }
    },
    [computeSize, doFit, notify, serverId]
  )
  openPtyRef.current = openPty

  const verifyAttached = useCallback(
    (terminalIdToCheck) => {
      const term = termRef.current
      if (!term) return
      rpc('ssh.resize', { terminalId: terminalIdToCheck, cols: term.cols, rows: term.rows }).catch((error) => {
        report('term', '复用 PTY 失败，重开会话', {
          paneKey: paneKeyRef.current,
          terminalId: terminalIdToCheck,
          message: errorText(error),
          code: error && error.code
        })
        const session = sessions.get(paneKeyRef.current)
        if (session && session.terminalId === terminalIdToCheck) session.alive = false
        openPtyRef.current({ force: true })
      })
    },
    []
  )

  const copySelection = useCallback(async () => {
    const term = termRef.current
    const text = term ? term.getSelection() : ''
    if (!text) {
      pushToast('info', '没有选中内容')
      return
    }
    try {
      await navigator.clipboard.writeText(text)
      pushToast('success', '已复制 ' + text.length + ' 个字符')
    } catch (error) {
      pushToast('error', '复制失败：' + errorText(error))
    }
  }, [pushToast])

  const pasteFromClipboard = useCallback(async () => {
    try {
      const text = await navigator.clipboard.readText()
      if (!text) {
        pushToast('info', '剪贴板为空')
        return
      }
      const term = termRef.current
      if (term) term.paste(text)
    } catch (error) {
      pushToast('warn', '无法读取剪贴板，请用 Ctrl+Shift+V 或系统粘贴')
    }
  }, [pushToast])

  const openSearchBar = useCallback(() => {
    setSearchOpen(true)
  }, [])

  const adjustFont = useCallback((delta) => {
    setFontSize((size) => clampFont(size + delta))
  }, [])

  const searchOptions = useCallback(() => {
    const current = themeRef.current
    const mode = appearanceRef.current
    const theme = (current && current.theme) || terminalTheme(mode)
    const dark = current ? !!current.dark : isDark(mode)
    return {
      caseSensitive: !!caseSensitive,
      incremental: true,
      decorations: searchDecorations(theme, dark)
    }
  }, [caseSensitive])

  const runSearch = useCallback(
    (direction) => {
      const search = searchRef.current
      const term = searchTerm
      if (!search) {
        pushToast('warn', '搜索组件不可用')
        return
      }
      if (!term) {
        pushToast('info', '请输入搜索内容')
        return
      }
      const options = searchOptions()
      let found = false
      try {
        found = direction < 0 ? search.findPrevious(term, options) : search.findNext(term, options)
      } catch (error) {
        report('term', '搜索失败', { message: String((error && error.message) || error) })
      }
      if (!found) pushToast('info', '没有匹配项')
    },
    [pushToast, searchOptions, searchTerm]
  )

  const closeSearch = useCallback(() => {
    setSearchOpen(false)
    setSearchResult(null)
    const search = searchRef.current
    if (search) {
      try {
        search.clearDecorations()
      } catch (error) {
        /* ignore */
      }
    }
    const term = termRef.current
    if (term) {
      try {
        term.focus()
      } catch (error) {
        /* ignore */
      }
    }
  }, [])

  const connectServer = useCallback(
    (endpoint, verb) => {
      rpc(endpoint, { id: serverId }).catch((error) => {
        pushToast('error', verb + '失败：' + errorText(error))
        report('term', verb + '失败', { serverId, message: errorText(error), code: error && error.code })
      })
    },
    [pushToast, serverId]
  )

  // 暴露给工作区（快捷命令填入、聚焦等）
  if (!apiRef.current) {
    apiRef.current = {
      insert: (text) => queueInput(String(text || '')),
      focus: () => {
        const term = termRef.current
        if (term) {
          try {
            term.focus()
          } catch (error) {
            /* ignore */
          }
        }
      },
      clear: () => {
        const term = termRef.current
        if (term) term.clear()
      },
      search: () => setSearchOpen(true),
      fontSize: () => fontSize,
      isReady: () => {
        const session = sessions.get(paneKeyRef.current)
        return !!(session && session.alive && session.terminalId)
      }
    }
  }

  // ── 挂载：创建 xterm、回放历史、接事件 ───────────────────────────────────
  useEffect(() => {
    const host = hostRef.current
    if (!host) return undefined
    disposedRef.current = false
    const key = paneKeyRef.current

    if (attachedTerminalId && !sessions.get(key)) {
      sessions.set(key, { terminalId: attachedTerminalId, serverId, alive: true, cols: 0, rows: 0, home: null, cwd: null })
      paneByTerminalId.set(attachedTerminalId, key)
    }

    // 初始配色由用户选择决定（默认 dark），xterm 无法解析 CSS var，必须传真实颜色
    const initialMode = appearanceRef.current
    const initialTheme = terminalTheme(initialMode)
    themeRef.current = { theme: initialTheme, dark: isDark(initialMode) }

    let term = null
    try {
      term = new Terminal({
        cols: 80,
        rows: 24,
        cursorBlink: true,
        cursorStyle: 'block',
        fontFamily: TERM_FONT_FAMILY,
        fontSize: readStoredFontSize(),
        fontWeight: 400,
        fontWeightBold: 600,
        lineHeight: 1.25,
        letterSpacing: 0,
        scrollback: SCROLLBACK,
        allowProposedApi: false,
        macOptionIsMeta: true,
        rightClickSelectsWord: false,
        altClickMovesCursor: false,
        drawBoldTextInBrightColors: true,
        theme: initialTheme
      })
      termRef.current = term
      term.open(host)
    } catch (error) {
      setPhase('error')
      setErrorMessage('终端初始化失败：' + errorText(error))
      report('term', 'xterm 初始化失败', { message: String((error && error.stack) || error) })
      try {
        if (term) term.dispose()
      } catch (disposeError) {
        /* ignore */
      }
      termRef.current = null
      return undefined
    }

    setPhase('booting')

    let fit = null
    try {
      fit = new FitAddon()
      term.loadAddon(fit)
      fitRef.current = fit
    } catch (error) {
      report('term', 'FitAddon 加载失败', { message: String((error && error.message) || error) })
    }

    try {
      const search = new SearchAddon()
      term.loadAddon(search)
      searchRef.current = search
    } catch (error) {
      report('term', 'SearchAddon 加载失败', { message: String((error && error.message) || error) })
    }

    let webgl = null
    try {
      webgl = new WebglAddon()
      if (typeof webgl.onContextLoss === 'function') {
        webgl.onContextLoss(() => {
          report('term', 'WebGL 上下文丢失，回退 canvas 渲染')
          try {
            if (webgl) webgl.dispose()
          } catch (error) {
            /* ignore */
          }
          webgl = null
        })
      }
      term.loadAddon(webgl)
      report('term', 'WebGL 渲染已启用')
    } catch (error) {
      webgl = null
      report('term', 'WebGL 渲染不可用，回退 canvas', { message: String((error && error.message) || error) })
    }

    // 回放历史：切面板/换标签后回来不会丢滚动内容
    const saved = transcripts.get(key)
    if (saved && saved.chunks.length) {
      report('term', '回放终端历史', { paneKey: key, bytes: saved.bytes, chunks: saved.chunks.length })
      saved.chunks.forEach((chunk) => {
        try {
          term.write(chunk)
        } catch (error) {
          /* ignore */
        }
      })
    }

    const dataSub = term.onData((data) => {
      if (exitedRef.current) {
        if (data === '\r' || data === '\n') openPtyRef.current({ force: true })
        return
      }
      recordTypingStamps(data)
      queueInput(data)
    })

    const resizeSub = term.onResize(() => {
      scheduleResize()
    })

    const busOff = onTermEvent((event) => {
      const currentId = backendRef.current
      if (!currentId) return
      if (event.type === 'term' && event.terminalId === currentId) {
        const bytes = event.__bytes || null
        if (!bytes) return
        try {
          term.write(bytes)
        } catch (error) {
          report('term', '写入终端失败', { message: String((error && error.message) || error) })
        }
        sampleEchoLatency(bytes)
        return
      }
      if (event.type === 'term-exit' && event.terminalId === currentId) {
        const session = sessions.get(key)
        if (session && session.terminalId === currentId) session.alive = false
        backendRef.current = null
        exitedRef.current = true
        setPhase('exited')
        notify({ phase: 'exited', code: event.code })
        report('term', '终端会话结束', { paneKey: key, terminalId: currentId, code: event.code })
      }
    })

    let observer = null
    try {
      observer = new ResizeObserver(() => {
        scheduleFit()
      })
      // host 自己被 flex 撑开时也要能触发：祖先分屏/文件栏变化都会改它的尺寸
      observer.observe(host)
      if (host.parentElement) observer.observe(host.parentElement)
    } catch (error) {
      report('term', 'ResizeObserver 不可用', { message: String((error && error.message) || error) })
    }

    // 兜底：窗口缩放、以及布局在挂载后两帧才稳定（分屏/主题切换/字体加载）时再补一次 fit
    const onWindowResize = () => scheduleFit()
    window.addEventListener('resize', onWindowResize)
    const retryTimers = []
    ;[60, 180, 400].forEach((delay) => {
      retryTimers.push(
        setTimeout(() => {
          scheduleFit()
        }, delay)
      )
    })

    term.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown') return true
      const ctrl = event.ctrlKey || event.metaKey
      if (!ctrl || !event.shiftKey) return true
      const key = event.key
      if (key === '+' || key === '=' || key === 'Add') {
        adjustFont(1)
        return false
      }
      if (key === '-' || key === '_' || key === 'Subtract') {
        adjustFont(-1)
        return false
      }
      if (key === 'F' || key === 'f') {
        setSearchOpen(true)
        return false
      }
      if (key === 'C' || key === 'c') {
        void copySelection()
        return false
      }
      if (key === 'V' || key === 'v') {
        void pasteFromClipboard()
        return false
      }
      return true
    })

    let frame = 0
    const start = () => {
      frame = window.requestAnimationFrame(() => {
        doFit()
        scheduleResize()
        const existing = sessions.get(key)
        if (existing && existing.terminalId && existing.alive) {
          backendRef.current = existing.terminalId
          setPhase('ready')
          notify({ phase: 'ready', terminalId: existing.terminalId })
          report('term', '复用已有 PTY 会话', { paneKey: key, terminalId: existing.terminalId })
          verifyAttached(existing.terminalId)
          return
        }
        openPtyRef.current({ force: false })
      })
    }
    start()

    return () => {
      disposedRef.current = true
      window.cancelAnimationFrame(frame)
      if (fitFrameRef.current) {
        window.cancelAnimationFrame(fitFrameRef.current)
        fitFrameRef.current = 0
      }
      retryTimers.forEach((handle) => clearTimeout(handle))
      window.removeEventListener('resize', onWindowResize)
      if (resizeTimerRef.current) {
        clearTimeout(resizeTimerRef.current)
        resizeTimerRef.current = null
      }
      try {
        flushInput()
      } catch (error) {
        /* ignore */
      }
      // 面板卸载时再补一条累计延迟，方便用户关标签后从日志里取数
      try {
        reportLatency()
      } catch (error) {
        /* ignore */
      }
      try {
        dataSub.dispose()
      } catch (error) {
        /* ignore */
      }
      try {
        resizeSub.dispose()
      } catch (error) {
        /* ignore */
      }
      try {
        busOff()
      } catch (error) {
        /* ignore */
      }
      try {
        if (observer) observer.disconnect()
      } catch (error) {
        /* ignore */
      }
      searchRef.current = null
      fitRef.current = null
      // 注意：不关闭 PTY、不清理 transcript —— 由工作区在“关闭标签”时显式调用 closeTerminalSession。
      try {
        term.dispose()
      } catch (error) {
        /* ignore */
      }
      termRef.current = null
      backendRef.current = null
    }
    // 只在挂载时创建一次 xterm；其余动作全部走 ref，避免重建终端。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // ── 字号 ────────────────────────────────────────────────────────────────
  useEffect(() => {
    try {
      window.localStorage.setItem(FONT_KEY, String(fontSize))
    } catch (error) {
      /* ignore */
    }
    // 通知工作台状态条（显示「字号 Npx」）
    const notifySize = onFontSizeRef.current
    if (typeof notifySize === 'function') {
      try {
        notifySize(fontSize)
      } catch (error) {
        /* 通知失败不影响终端 */
      }
    }
    const term = termRef.current
    if (!term) return undefined
    try {
      term.options.fontSize = fontSize
    } catch (error) {
      report('term', '设置字号失败', { message: String((error && error.message) || error) })
    }
    const frame = window.requestAnimationFrame(() => {
      scheduleFit()
    })
    return () => window.cancelAnimationFrame(frame)
  }, [fontSize, scheduleFit])

  // ── 可见性：切换面板后重新 fit 并聚焦 ────────────────────────────────────
  useEffect(() => {
    if (!isActive) return undefined
    const frame = window.requestAnimationFrame(() => {
      scheduleFit()
      const term = termRef.current
      if (term) {
        try {
          term.focus()
        } catch (error) {
          /* ignore */
        }
      }
    })
    return () => window.cancelAnimationFrame(frame)
  }, [isActive, scheduleFit])

  // ── 连接状态变化：重连成功后重开 PTY（保留历史）──────────────────────────
  const status = (state && state.status) || 'disconnected'
  useEffect(() => {
    if (status === 'connected') {
      if (exitedRef.current) return
      openPtyRef.current({ force: false })
      return
    }
    if (status === 'connecting' || status === 'authenticating') {
      setPhase((prev) => (prev === 'error' ? prev : 'waiting'))
      return
    }
    const session = sessions.get(paneKeyRef.current)
    if (session) session.alive = false
    exitedRef.current = false
    setPhase((prev) => (prev === 'error' ? prev : 'waiting'))
  }, [status])

  // ── 主题：用户选择 dark/light 固定；只有 follow 才监听宿主主题变化 ──────────
  useEffect(() => {
    let timer = null
    let observer = null
    let media = null

    const apply = () => {
      const next = terminalTheme(appearanceMode)
      const dark = isDark(appearanceMode)
      const previous = themeRef.current
      themeRef.current = { theme: next, dark }
      setTermBackground(next.background)
      setTermForeground(next.foreground)
      const term = termRef.current
      if (!term) return
      if (previous && JSON.stringify(previous.theme) === JSON.stringify(next)) return
      try {
        term.options.theme = next
        report('term', '应用终端配色', { mode: appearanceMode, dark, background: next.background })
      } catch (error) {
        report('term', '应用终端主题失败', { message: String((error && error.message) || error) })
      }
    }

    apply()

    // dark / light 是固定值，监听宿主主题只会白烧 CPU，只有 follow 才挂观察者
    if (appearanceMode !== 'follow') {
      return () => {
        if (timer) clearTimeout(timer)
      }
    }

    const schedule = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        apply()
      }, 90)
    }

    try {
      observer = new MutationObserver(schedule)
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['class', 'style', 'data-theme', 'data-dsw-theme', 'data-color-scheme']
      })
      if (document.body) {
        observer.observe(document.body, { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] })
      }
    } catch (error) {
      report('term', '主题监听不可用', { message: String((error && error.message) || error) })
    }
    media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null
    if (media) {
      if (media.addEventListener) media.addEventListener('change', schedule)
      else if (media.addListener) media.addListener(schedule)
    }

    return () => {
      if (timer) clearTimeout(timer)
      if (observer) observer.disconnect()
      if (media) {
        if (media.removeEventListener) media.removeEventListener('change', schedule)
        else if (media.removeListener) media.removeListener(schedule)
      }
    }
  }, [appearanceMode])

  // ── 搜索结果计数 ────────────────────────────────────────────────────────
  useEffect(() => {
    if (!searchOpen) return undefined
    const search = searchRef.current
    if (!search || typeof search.onDidChangeResults !== 'function') return undefined
    let sub = null
    try {
      sub = search.onDidChangeResults((payload) => setSearchResult(payload || null))
    } catch (error) {
      return undefined
    }
    return () => {
      try {
        if (sub) sub.dispose()
      } catch (error) {
        /* ignore */
      }
    }
  }, [searchOpen])

  // ── registerApi ────────────────────────────────────────────────────────
  useEffect(() => {
    if (typeof registerApi !== 'function') return undefined
    registerApi(apiRef.current)
    return () => {
      try {
        registerApi(null)
      } catch (error) {
        /* ignore */
      }
    }
  }, [registerApi])

  // ── 右键菜单 ────────────────────────────────────────────────────────────
  const handleContextMenu = (event) => {
    const term = termRef.current
    const hasSelection = !!(term && term.hasSelection && term.hasSelection())
    openMenu(event, () =>
      [
        { id: 'copy', label: '复制', icon: 'copy', disabled: !hasSelection, onClick: () => void copySelection() },
        { id: 'paste', label: '粘贴', icon: 'paste', onClick: () => void pasteFromClipboard() },
        {
          id: 'selectAll',
          label: '全选',
          icon: 'cols',
          onClick: () => {
            try {
              if (term) term.selectAll()
            } catch (error) {
              /* ignore */
            }
          }
        },
        { separator: true },
        { id: 'search', label: '搜索…', icon: 'search', hint: 'Ctrl+Shift+F', onClick: openSearchBar },
        {
          id: 'clear',
          label: '清屏',
          icon: 'trash',
          onClick: () => {
            try {
              if (term) term.clear()
            } catch (error) {
              /* ignore */
            }
          }
        },
        { separator: true },
        { id: 'fontUp', label: '增大字号', icon: 'plus', hint: 'Ctrl+Shift++', onClick: () => adjustFont(1) },
        { id: 'fontDown', label: '减小字号', icon: 'minus', hint: 'Ctrl+Shift+-', onClick: () => adjustFont(-1) }
      ].filter(Boolean)
    )
  }

  // ── 覆盖层 ──────────────────────────────────────────────────────────────
  const retryAttempt = (state && state.attempt) || 1
  const retryMax = (state && state.maxAttempts) || 6
  let overlay = null
  if (phase === 'opening') {
    overlay = { tone: 'info', spinner: true, title: '正在打开终端会话…' }
  } else if (phase === 'error') {
    overlay = {
      tone: 'error',
      icon: 'alert',
      title: '终端打开失败',
      message: errorMessage,
      actions: [{ label: '重试', icon: 'retry', primary: true, onClick: () => openPtyRef.current({ force: true }) }]
    }
  } else if (phase === 'exited') {
    overlay = {
      tone: 'info',
      icon: 'terminal',
      title: '会话已结束',
      message: '按 Enter 重新打开终端',
      actions: [{ label: '重开终端', icon: 'retry', primary: true, onClick: () => openPtyRef.current({ force: true }) }]
    }
  } else if (status === 'retrying') {
    overlay = {
      tone: 'warn',
      icon: 'retry',
      title: '连接已断开，正在重连',
      message: '第 ' + retryAttempt + '/' + retryMax + ' 次尝试' + (state && state.nextRetryAt ? '，下次 ' + new Date(state.nextRetryAt).toLocaleTimeString() : ''),
      actions: [{ label: '停止重试', icon: 'stop', onClick: () => connectServer('servers.stopRetry', '停止重试') }]
    }
  } else if (status === 'error') {
    overlay = {
      tone: 'error',
      icon: 'plugOff',
      title: '连接失败',
      message: (state && state.error && state.error.message) || '未知错误',
      code: state && state.error && state.error.code,
      actions: [{ label: '重试连接', icon: 'retry', primary: true, onClick: () => connectServer('servers.reconnect', '重连') }]
    }
  } else if (status === 'connecting' || status === 'authenticating') {
    overlay = {
      tone: 'info',
      spinner: true,
      title: status === 'authenticating' ? '正在认证…' : '正在连接服务器…',
      message: '连接成功后会自动打开终端'
    }
  } else if (status !== 'connected' && phase !== 'ready') {
    overlay = {
      tone: 'info',
      icon: 'plug',
      title: '尚未连接',
      message: '连接服务器后会自动打开终端',
      actions: [{ label: '连接', icon: 'plug', primary: true, onClick: () => connectServer('servers.connect', '连接') }]
    }
  }

  const overlayNode = overlay
    ? e(
        'div',
        { className: 'lssh-term-overlay is-' + overlay.tone, style: { color: termForeground } },
        overlay.spinner ? e(Spinner, { size: 18 }) : e('span', { className: 'lssh-term-overlay-ico' }, e(Icon, { name: overlay.icon || 'terminal', size: 24 })),
        e('div', { className: 'lssh-term-overlay-title' }, overlay.title),
        overlay.message ? e('div', { className: 'lssh-term-overlay-msg' }, overlay.message) : null,
        overlay.code ? e('div', { className: 'lssh-term-overlay-code' }, overlay.code) : null,
        overlay.actions && overlay.actions.length
          ? e(
              'div',
              { className: 'lssh-term-overlay-actions' },
              overlay.actions.map((action) =>
                e(
                  Btn,
                  {
                    key: action.label,
                    size: 'sm',
                    variant: action.primary ? 'primary' : 'outline',
                    icon: action.icon,
                    onClick: action.onClick
                  },
                  action.label
                )
              )
            )
          : null
      )
    : null

  const resultText = searchResult
    ? searchResult.resultIndex >= 0
      ? searchResult.resultIndex + 1 + '/' + searchResult.resultCount
      : String(searchResult.resultCount || 0)
    : '—'

  const searchBar = searchOpen
    ? e(
        'div',
        { className: 'lssh-term-search', onMouseDown: (event) => event.stopPropagation() },
        e(Input, {
          autoFocus: true,
          value: searchTerm,
          PasswordInput: '搜索终端内容…',
          onInput: (value) => setSearchTerm(value),
          onKeyDown: (event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              runSearch(event.shiftKey ? -1 : 1)
            } else if (event.key === 'Escape') {
              event.preventDefault()
              closeSearch()
            }
          }
        }),
        e(Checkbox, {
          checked: caseSensitive,
          label: '区分大小写',
          onChange: (checked) => {
            setCaseSensitive(checked)
            setSearchResult(null)
          }
        }),
        e('span', { className: 'lssh-term-search-count' }, resultText),
        e(IconBtn, { icon: 'chevronUp', title: '上一个（Shift+Enter）', onClick: () => runSearch(-1) }),
        e(IconBtn, { icon: 'chevronDown', title: '下一个（Enter）', onClick: () => runSearch(1) }),
        e(IconBtn, { icon: 'close', title: '关闭搜索（Esc）', onClick: closeSearch })
      )
    : null

  return e(
    'div',
    {
      className: 'lssh-term-wrap' + (menuState ? ' is-menu-open' : ''),
      // 容器底色/前景色 = 终端自己的配色：xterm 的 theme 只画自己的 canvas，
      // 四周 padding 与覆盖层要靠这两个变量兜住（styles.css 的 .lssh-term-host/-overlay 也消费它们）
      style: {
        background: termBackground,
        color: termForeground,
        '--lssh-term-bg': termBackground,
        '--lssh-term-fg': termForeground
      }
    },
    e('div', {
      className: 'lssh-term-host',
      ref: hostRef,
      onContextMenu: handleContextMenu,
      style: { background: termBackground }
    }),
    searchBar,
    overlayNode,
    menuNode
  )
}
