// dsh-remote-ssh — 发布包宿主 bundle 自检（Lead 维护）
// 目的：验证 **host/index.js（打包后的单文件宿主）** 能在真实 HTTP + 真实 SSH 下工作，
// 也就是确认 ssh2 已被正确内联、require 垫片有效、所有模块在 bundle 里都能装配。
//
// 做法：假 ctx 只实现 inject/effect/webServer.register + 真 http server 转发，
// 用 scripts/mock-ssh-server.mjs 起一个假 SSH 服务器，跑：
//   servers.test → servers.save → servers.connect → 确认指纹 → ssh.states
//   → ssh.home → files.list → files.readText
//
// 用法：node scripts/check-bundle.mjs

import { createServer as createHttpServer } from 'node:http'
import { mkdirSync, rmSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startMockServer, MOCK_PASSWORD, MOCK_HOME } from './mock-ssh-server.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const dataDir = join(root, '.bundle-check')
rmSync(dataDir, { recursive: true, force: true })
mkdirSync(dataDir, { recursive: true })

const PORT = 23811
const MOCK_PORT = Number(process.env.MOCK_PORT || 23423)
const ORIGIN = 'http://127.0.0.1:' + PORT
const results = []
let failed = 0

const check = (label, ok, detail) => {
  results.push({ label, ok })
  if (!ok) failed += 1
  console.log((ok ? '  ok   ' : '  FAIL ') + label + (detail ? ' — ' + detail : ''))
}

// ── 假 ctx：cordis 的最小可满足面 ───────────────────────────────
const routes = []
const cleanups = []
const fakeCtx = {
  webServer: {
    register(route) {
      routes.push(route)
      return () => {}
    },
  },
  effect(fn, label) {
    void label
    const cleanup = fn()
    if (typeof cleanup === 'function') cleanups.push(cleanup)
  },
  inject(_names, callback) {
    callback(fakeCtx)
  },
}

console.log('[check-bundle] 加载 host/index.js …')
const entry = await import('../host/index.js')
check('bundle 导出 name/inject/apply', entry.name === 'dsh-remote-ssh' && typeof entry.apply === 'function', entry.name)

entry.apply(fakeCtx, { dataDir })

// ── 真 http server 转发到插件路由 ──────────────────────────────
const server = createHttpServer((req, res) => {
  const path = (req.url || '').split('?')[0]
  const route = routes.find((item) => (item.kind === 'prefix' ? path.startsWith(item.path) : path === item.path))
  if (!route) {
    res.writeHead(404).end('not found')
    return
  }
  req.headers.origin = ORIGIN
  void route.handler(req, res)
})
await new Promise((done) => server.listen(PORT, '127.0.0.1', done))

const rpc = async (endpoint, payload = {}) => {
  const response = await fetch(ORIGIN + '/dsh-remote-ssh/api', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN },
    body: JSON.stringify({ endpoint, payload }),
    signal: AbortSignal.timeout(40000),
  })
  const body = await response.json()
  if (!body.ok) {
    const error = new Error(body.error.message)
    error.code = body.error.code
    error.details = body.error.details
    throw error
  }
  return body.value
}

// 等 hub 装配完成（apply 里是异步 boot）
let ready = false
for (let i = 0; i < 100; i += 1) {
  try {
    await rpc('servers.list')
    ready = true
    break
  } catch {
    await new Promise((done) => setTimeout(done, 100))
  }
}
check('宿主模块装配完成（servers.list 可用）', ready)
check('注册 5 条 HTTP 路由', routes.length === 5, routes.map((item) => item.path).join(' '))

// MOCK_EXTERNAL=1 表示连外部已启动的假服务器（scripts/serve-mock.mjs），
// 避免 bundled ssh2 与源码 ssh2 同时存在于一个进程里互相干扰。
const externalMock = process.env.MOCK_EXTERNAL === '1'
const mock = externalMock ? { port: MOCK_PORT, close: async () => {} } : await startMockServer({ port: MOCK_PORT })
check('假 SSH 服务器可用', mock.port === MOCK_PORT, '127.0.0.1:' + MOCK_PORT + (externalMock ? '（外部进程）' : ''))

// 等会话进入 connected；期间自动接受首次出现的 TOFU 指纹（TOFU_ACCEPTED 记录是否触发过）。
let tofu = false
const waitConnected = async (serverId, timeoutMs = 20000) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await rpc('ssh.states')
    const state = (value.states || {})[serverId]
    if (state && state.status === 'connected') return state
    if (state && state.status === 'error') throw new Error('连接失败：' + JSON.stringify(state.error || state))
    const pendingHostKey = (value.pendings && value.pendings.hostkeys || []).some((item) => item.serverId === serverId)
    if (pendingHostKey) {
      tofu = true
      await rpc('hostkey.answer', { serverId, accept: true, remember: true })
    }
    await new Promise((done) => setTimeout(done, 120))
  }
  throw new Error('等待状态 connected 超时')
}

try {
  const draft = { name: 'bundle', host: '127.0.0.1', port: MOCK_PORT, username: 'tester', auth: 'password' }

  // 1) 测试连接：握手 + 认证，证明内联 ssh2 可用
  const tested = await rpc('servers.test', { server: draft, password: MOCK_PASSWORD })
  check('servers.test 握手成功', tested.ok === true && tested.authMethod === 'password', tested.hostKeyAlgo + ' ' + tested.sha256)

  // 2) 保存 + 连接（首次连接走 TOFU 确认）
  const saved = await rpc('servers.save', { server: draft, password: MOCK_PASSWORD })
  const serverId = (saved.server && saved.server.id) || saved.id
  check('servers.save 落盘', typeof serverId === 'string' && serverId.length > 0, serverId)

  await rpc('servers.connect', { id: serverId })
  const connected = await waitConnected(serverId)
  check('首次连接要求确认主机指纹（TOFU）', tofu)
  check('servers.connect 建立会话', connected.status === 'connected', 'attempt=' + (connected.attempt || 0))

  // 3) SFTP 能力（走内联 ssh2 的 SFTP 客户端）
  const home = await rpc('ssh.home', { serverId })
  check('ssh.home 返回家目录', home.home === MOCK_HOME, String(home.home))

  const listing = await rpc('files.list', { serverId, path: home.home })
  const names = (listing.entries || []).map((item) => item.name)
  check('files.list 列出目录', names.includes('hello.txt'), names.join(','))

  const text = await rpc('files.readText', { serverId, path: home.home + '/hello.txt' })
  check('files.readText 读回内容', text.content === 'hello world\n', JSON.stringify(text.content))

  // 4) 系统信息（磁盘 / 内存 / 负载）：同一次 ssh.exec 的分段探针
  const system = await rpc('system.stats', { serverId, fresh: true })
  const diskCount = Array.isArray(system.disks) ? system.disks.length : 0
  check('system.stats 解析挂载点', diskCount >= 4, 'disks=' + diskCount)
  const rootDisk = (system.disks || [])[0] || {}
  check('system.stats 根分区排第一', rootDisk.mount === '/', String(rootDisk.mount))
  check(
    'system.stats 解析内存与负载',
    !!(system.mem && system.mem.totalKb > 0 && system.load && system.load.one >= 0 && system.uptimeSec > 0),
    'mem=' + (system.mem && system.mem.totalKb) + ' load=' + (system.load && system.load.one) + ' uptime=' + system.uptimeSec
  )

  await rpc('servers.disconnect', { id: serverId }).catch(() => {})
} catch (error) {
  check('端到端流程未抛异常', false, (error && error.message) || String(error))
} finally {
  await mock.close()
  for (const cleanup of cleanups) {
    try {
      cleanup()
    } catch {
      /* ignore */
    }
  }
  await new Promise((done) => server.close(done))
  rmSync(dataDir, { recursive: true, force: true })
}

console.log('\n[check-bundle] ' + (results.length - failed) + '/' + results.length + ' 通过')
if (failed > 0) process.exit(1)
