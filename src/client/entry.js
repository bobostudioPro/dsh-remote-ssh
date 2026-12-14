// dsh-remote-ssh — 客户端入口（Lead 维护：只负责槽位注册与全局装配）
//
// 约束（见 CONTRACT.md）：
//  · 模块 id 必须等于包名 `dsh-remote-ssh`，否则宿主会静默丢弃整个客户端模块。
//  · inject 必须声明 slots / layout，否则访问 ctx.layout 会抛错。
//  · 槽位注册全部收在 ctx.slots.inject(name, () => ctx.slots.register(...)) 里，
//    返回的清理函数由宿主负责回收。

import React, { createElement as e, useEffect, useState } from './react.js'
import { Boundary, Icon, ToastProvider } from './ui.js'
import { useAppearance } from './appearance.js'
import appCss from './styles.css'
import panelCss from './styles-panel.css'
import xtermCss from '@xterm/xterm/css/xterm.css'
import { App } from './app.js'
import { report } from './api.js'

const STYLE_ID = 'dsh-remote-ssh-style'
const CSS = String(xtermCss || '') + '\n' + String(appCss || '') + '\n' + panelCss

export function injectStyles() {
  try {
    const existing = document.getElementById(STYLE_ID)
    if (existing && existing.textContent === CSS) return
    const style = existing || document.createElement('style')
    style.id = STYLE_ID
    style.textContent = CSS
    if (!existing) document.head.appendChild(style)
  } catch (error) {
    console.error('[dsh-remote-ssh] 样式注入失败', error)
  }
}

function PanelIcon(props) {
  const size = (props && props.size) || 18
  const active = !!(props && props.active)
  return e(
    'span',
    { className: 'lssh-panel-icon' + (active ? ' is-active' : ''), style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center' } },
    e(Icon, { name: 'server', size })
  )
}

export function PanelRoot({ ctx, standalone, popoutServerId }) {
  const [mode] = useAppearance()
  const root = React.useRef(null)
  const [narrow, setNarrow] = useState(false)
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      const width = entry.contentRect.width
      entry.target.classList.toggle('is-compact-panel', width < 760)
      entry.target.classList.toggle('is-narrow-panel', width < 560)
      setNarrow(width < 560)
    })
    observer.observe(root.current)
    return () => observer.disconnect()
  }, [])
  React.useEffect(() => {
    report('panel', standalone ? '独立窗口面板已渲染' : '主面板已渲染')
    return () => report('panel', standalone ? '独立窗口面板已卸载' : '主面板已卸载')
  }, [standalone])
  return e(
    'div',
    { ref: root, className: 'lssh-root', 'data-mode': mode },
    e(Boundary, null, e(ToastProvider, null, e(App, { narrow, ctx: ctx || null, standalone: !!standalone, popoutServerId: popoutServerId || null })))
  )
}

export const name = 'dsh-remote-ssh'
export const inject = ['slots', 'layout']

function installErrorHooks() {
  const onError = (event) => {
    report('window-error', String((event && event.message) || 'error'), {
      source: event && event.filename,
      line: event && event.lineno,
      column: event && event.colno,
      stack: event && event.error && String(event.error.stack || '').slice(0, 2000)
    })
  }
  const onRejection = (event) => {
    const reason = event && event.reason
    report('unhandled-rejection', String((reason && reason.message) || reason || 'rejection'), {
      stack: reason && reason.stack ? String(reason.stack).slice(0, 2000) : undefined
    })
  }
  window.addEventListener('error', onError)
  window.addEventListener('unhandledrejection', onRejection)
  return () => {
    window.removeEventListener('error', onError)
    window.removeEventListener('unhandledrejection', onRejection)
  }
}

export function apply(ctx) {
  injectStyles()
  const removeErrorHooks = installErrorHooks()
  report('boot', '客户端模块已加载', { href: String(location && location.href || '').slice(0, 200) })

  const disposers = []
  const register = (slot, render) => {
    try {
      const dispose = ctx.slots.inject(slot.name, () => ctx.slots.register(slot, render))
      if (typeof dispose === 'function') disposers.push(dispose)
      report('boot', '槽位已注册 ' + slot.name + (slot.id || slot.key ? ':' + (slot.id || slot.key) : ''))
    } catch (error) {
      console.error('[dsh-remote-ssh] 槽位注册失败', slot && slot.name, error)
      report('boot-error', '槽位注册失败 ' + (slot && slot.name), { message: String((error && error.message) || error) })
    }
  }

  register({ name: 'sidebar.panellist', id: 'dsh-remote-ssh', order: 20, label: '远程服务器' }, (props) => e(PanelIcon, props))
  register({ name: 'main', key: 'dsh-remote-ssh' }, () => e(PanelRoot, { ctx }))

  console.info('[dsh-remote-ssh] 客户端已挂载（侧栏入口 order=20）')

  return () => {
    removeErrorHooks()
    disposers.forEach((dispose) => {
      try {
        dispose()
      } catch (error) {
        /* ignore */
      }
    })
  }
}
