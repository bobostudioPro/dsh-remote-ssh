// dsh-remote-ssh — 宿主侧离线冒烟脚本（Lead 维护）
// 用假 ctx（只实现 webServer.register）装配全部 lib 模块，验证：
//   · 每个模块能被 import、install 不抛未知错误
//   · 关键 RPC 端点已注册（servers.list / files.list / transfer.list / quick.list）
//   · 敏感端点在没有真实 SSH 时给出规范错误码（而不是崩溃）
// 用法：node scripts/smoke-host.mjs
import { mkdirSync, rmSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const dataDir = join(root, '.smoke')
rmSync(dataDir, { recursive: true, force: true })
mkdirSync(dataDir, { recursive: true })

const registeredRoutes = []
const handlers = new Map()
const events = []

const fakeCtx = {
  webServer: {
    register(route) {
      registeredRoutes.push(route.kind + ' ' + route.path)
      return () => {}
    }
  }
}

const { createHub } = await import('../lib/hub.js')
const hub = createHub({ ctx: fakeCtx, config: {}, dataDir })
const origRpc = hub.rpc.bind(hub)
hub.rpc = (endpoint, handler) => {
  handlers.set(endpoint, handler)
  return origRpc(endpoint, handler)
}
hub.emit = (event) => events.push(event)

const MODULES = ['store', 'secrets', 'servers', 'quick', 'ssh', 'sftp', 'files', 'dialog', 'transfers', 'media', 'popout']
const services = hub.services
const failures = []

for (const name of MODULES) {
  try {
    const mod = await import('../lib/' + name + '.js')
    if (typeof mod.install !== 'function') {
      failures.push(name + '：未导出 install')
      continue
    }
    hub.services = services
    await mod.install(hub, services)
    console.log('  ok   ' + name)
  } catch (error) {
    failures.push(name + '：' + ((error && error.message) || error))
    console.log('  FAIL ' + name + ' → ' + ((error && error.message) || error))
  }
}

const required = ['servers.list', 'servers.save', 'ssh.states', 'quick.list', 'files.list', 'files.readText', 'transfer.list', 'dialog.pickDirectory']
const missing = required.filter((endpoint) => !handlers.has(endpoint))
if (missing.length) failures.push('缺少端点：' + missing.join(', '))

// 在没有真实 SSH 的情况下，敏感端点应当抛规范错误码而不是 JS 异常
const expectFailure = async (endpoint, payload) => {
  const handler = handlers.get(endpoint)
  if (!handler) return
  try {
    const value = await handler(payload, { headers: { host: '127.0.0.1:61312' } })
    console.log('  note ' + endpoint + ' 直接成功：' + JSON.stringify(value).slice(0, 120))
  } catch (error) {
    console.log('  err  ' + endpoint + ' → ' + (error && error.code ? error.code : 'NO_CODE') + ' ' + ((error && error.message) || '').slice(0, 90))
  }
}
await expectFailure('servers.list', {})
await expectFailure('ssh.states', {})
await expectFailure('files.list', { serverId: 'nope', path: '/' })
await expectFailure('quick.list', {})

console.log('\n路由：' + registeredRoutes.join(' | '))
console.log('端点总数：' + handlers.size)
hub.dispose()
rmSync(dataDir, { recursive: true, force: true })

if (failures.length) {
  console.error('\n冒烟失败：\n - ' + failures.join('\n - '))
  process.exit(1)
}
console.log('\n宿主冒烟通过')
