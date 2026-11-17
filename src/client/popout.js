// dsh-remote-ssh — 独立窗口（popout）入口（Lead 维护）
//
// 与 entry.js 的区别：
//  · 这个文件由宿主路由 /dsh-remote-ssh/popout 以普通 <script> 加载，没有 window.__ModuleLoader__，
//    所以打包成 IIFE，并且把 react / react-dom 一起打进去（独立窗口是另一个文档，拿不到宿主的 React）。
//  · 只渲染工作台本身：standalone = true，ctx = null（没有槽位系统，也不显示「切回对话」）。

import { createElement as e } from './react.js'
import { createRoot } from 'react-dom/client'
import { injectStyles, PanelRoot } from './entry.js'
import { report } from './api.js'

function readServerId() {
  try {
    const params = new URLSearchParams(String((window.location && window.location.search) || ''))
    const value = params.get('server')
    return value ? String(value) : null
  } catch (error) {
    return null
  }
}

function boot() {
  const host = document.getElementById('root')
  if (!host) {
    report('popout', '独立窗口缺少 #root 挂载点')
    return
  }
  const serverId = readServerId()
  injectStyles()
  try {
    document.documentElement.classList.add('lssh-popout-doc')
    document.body.classList.add('lssh-popout-body')
  } catch (error) {
    /* ignore */
  }
  const root = createRoot(host)
  root.render(e(PanelRoot, { ctx: null, standalone: true, popoutServerId: serverId }))
  report('popout', '独立窗口已渲染', { serverId, href: String(window.location.href).slice(0, 200) })
  window.addEventListener('beforeunload', () => {
    report('popout', '独立窗口已关闭', { serverId })
  })
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot, { once: true })
} else {
  boot()
}
