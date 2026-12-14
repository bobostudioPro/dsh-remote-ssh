// 外观（终端 + 编辑器共用）。
//
// 之前终端颜色是「跟宿主背景走」的：应用是浅色主题时终端就是白底，看起来像打印稿，
// 也没法在浅色应用里得到一个像样的深色终端。现在改成显式的三档：
//
//   dark   深色（默认，Terminal Night —— 近黑底 + One Dark 调色板）
//   light  浅色
//   follow 跟随应用（旧行为：探测宿主 --dsw-alias-bg-base 的亮度）
//
// 选择存在 localStorage；同一标签页内通过 subscribe() 广播，终端与编辑器会同步换色。

import { useEffect, useState } from './react.js'

const MODE_KEY = 'dsh-remote-ssh.appearance'

export const MODES = ['dark', 'light', 'follow']

export const MODE_LABELS = {
  dark: '深色',
  light: '浅色',
  follow: '跟随应用'
}

/** 深色调色板：近黑底（不用纯黑，避免和明亮文字形成硬边），ANSI 16 色取 One Dark 血统。 */
export const DARK_PALETTE = {
  background: '#10121d',
  foreground: '#d8ddef',
  cursor: '#ffac79',
  cursorAccent: '#10121d',
  selectionBackground: 'rgba(122, 162, 247, 0.28)',
  selectionForeground: undefined,
  black: '#22242b',
  red: '#f7768e',
  green: '#9ece6a',
  yellow: '#e0af68',
  blue: '#7aa2f7',
  magenta: '#bb9af7',
  cyan: '#7dcfff',
  white: '#c0caf5',
  brightBlack: '#565f89',
  brightRed: '#ff9eae',
  brightGreen: '#b9f27c',
  brightYellow: '#ffd591',
  brightBlue: '#9ab8ff',
  brightMagenta: '#d5b3ff',
  brightCyan: '#a4e6ff',
  brightWhite: '#ffffff'
}

/** 浅色调色板：白底 + 高对比度前景色（深色模式下也不会被误用）。 */
export const LIGHT_PALETTE = {
  background: '#ffffff',
  foreground: '#24262b',
  cursor: '#2b6cf6',
  cursorAccent: '#ffffff',
  selectionBackground: 'rgba(43, 108, 246, 0.22)',
  selectionForeground: undefined,
  black: '#26282e',
  red: '#b93a3a',
  green: '#2f7d3a',
  yellow: '#8a6100',
  blue: '#1a5fb4',
  magenta: '#8b2fa8',
  cyan: '#00707c',
  white: '#6b6f76',
  brightBlack: '#5f6470',
  brightRed: '#d64545',
  brightGreen: '#3f9950',
  brightYellow: '#a27000',
  brightBlue: '#2b74c9',
  brightMagenta: '#a53fc4',
  brightCyan: '#00868f',
  brightWhite: '#1a1a1c'
}

// ── 宿主背景探测（只有 follow 模式需要）──────────────────────────────────────

function parseColor(value) {
  if (!value) return null
  const text = String(value).trim()
  let match = /^#([0-9a-f]{3,8})$/i.exec(text)
  if (match) {
    let hex = match[1]
    if (hex.length === 3) hex = hex.split('').map((c) => c + c).join('')
    if (hex.length < 6) return null
    return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)]
  }
  match = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(text)
  if (match) return [Number(match[1]), Number(match[2]), Number(match[3])].map((n) => Math.round(n))
  match = /^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/.exec(text)
  if (match) return [1, 2, 3].map((index) => Math.round(Number(match[index]) * 255))
  return null
}

function luminance(rgb) {
  const channel = (value) => {
    const c = value / 255
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2])
}

/** 读宿主当前的 --dsw-alias-bg-base（探针解析，因为 getComputedStyle 不会保留 var()）。 */
function probeHostBackground() {
  let holder = null
  try {
    holder = document.createElement('div')
    holder.setAttribute('aria-hidden', 'true')
    holder.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;overflow:hidden;opacity:0;pointer-events:none;'
    const probe = document.createElement('span')
    probe.style.cssText = 'background-color:var(--dsw-alias-bg-base, #ffffff)'
    holder.appendChild(probe)
    const root = document.querySelector('.lssh-root') || document.body
    root.appendChild(holder)
    return parseColor(window.getComputedStyle(probe).backgroundColor)
  } catch {
    return null
  } finally {
    if (holder && holder.parentNode) holder.parentNode.removeChild(holder)
  }
}

/** follow 模式下宿主是不是深色。 */
export function hostIsDark() {
  const rgb = probeHostBackground()
  if (!rgb) return false
  return luminance(rgb) < 0.45
}

// ── 模式存取 + 订阅 ─────────────────────────────────────────────────────────

function normalizeMode(value) {
  return MODES.indexOf(value) >= 0 ? value : 'dark'
}

export function readMode() {
  try {
    return normalizeMode(window.localStorage.getItem(MODE_KEY))
  } catch {
    return 'dark'
  }
}

const listeners = new Set()
let cachedMode = null

export function currentMode() {
  if (cachedMode === null) cachedMode = readMode()
  return cachedMode
}

/** 改模式并广播（终端 / 编辑器都会跟着换）。 */
export function setMode(mode) {
  const next = normalizeMode(mode)
  cachedMode = next
  try {
    window.localStorage.setItem(MODE_KEY, next)
  } catch {
    /* 隐私模式忽略 */
  }
  listeners.forEach((listener) => {
    try {
      listener(next)
    } catch {
      /* 单个订阅者出错不影响其它 */
    }
  })
  return next
}

export function subscribe(listener) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** React hook：返回 [mode, setMode]。 */
export function useAppearance() {
  const [mode, setLocal] = useState(currentMode)
  useEffect(() => subscribe((next) => setLocal(next)), [])
  return [mode, setMode]
}

// ── 派生结果 ───────────────────────────────────────────────────────────────

/** 该模式最终是不是深色（follow 时看宿主）。 */
export function isDark(mode) {
  const value = normalizeMode(mode === undefined ? currentMode() : mode)
  if (value === 'dark') return true
  if (value === 'light') return false
  return hostIsDark()
}

/**
 * xterm 的 theme 对象。
 * 每次调用都重新算（follow 模式下宿主可能刚切换主题，调用方负责在合适的时机重取）。
 */
export function terminalTheme(mode) {
  const dark = isDark(mode)
  return dark ? { ...DARK_PALETTE } : { ...LIGHT_PALETTE }
}

/** 编辑器用：'dark' | 'light'。 */
export function editorThemeName(mode) {
  return isDark(mode) ? 'dark' : 'light'
}
