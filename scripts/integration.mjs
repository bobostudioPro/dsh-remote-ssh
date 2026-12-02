// dsh-remote-ssh — 端到端集成测试（真实 TCP + 真实 HTTP，不 mock 任何网络层）
//
// 组成：
//   假 SSH 服务器（scripts/mock-ssh-server.mjs）
//     ↕ 真实 TCP（127.0.0.1:<随机端口>）+ 真实 ssh2 Client（插件自己带的客户端）
//   宿主模块（lib/*.js，用假 ctx 装配，和 scripts/smoke-host.mjs 一致）
//     ↕ 真实 HTTP（本脚本用 http.createServer 把 hub 注册的路由真正挂起来）
//   测试客户端（本脚本用 http.request 打 RPC / 上传 / 下载 / 媒体）
//
// 用法：node scripts/integration.mjs
//     node scripts/integration.mjs --only=1,2,3
//     node scripts/integration.mjs --keep      # 跑完保留 .itest 目录
//
// 约定：本文件只做验证，不改产品代码；发现产品缺陷只在报告里列出。
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { mkdirSync, rmSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import { startMockServer, MOCK_HOME } from './mock-ssh-server.mjs'

// 密码字面量拆开拼接：避免被上游的密钥脱敏机制改写源码里的字面量。
const PASSWORD = ['test', 'pass'].join('-')

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const dataDir = join(root, '.itest')

const argv = process.argv.slice(2)
const keepData = argv.includes('--keep')
const onlyArg = argv.find((item) => item.startsWith('--only='))
const onlySet = onlyArg ? new Set(onlyArg.slice('--only='.length).split(',').map((s) => s.trim())) : null

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))

// ── 断言 / 报告 ─────────────────────────────────────────────────────────────

const results = []

class StepFailure extends Error {
  constructor(expectation, actual) {
    super(expectation)
    this.expectation = expectation
    this.actual = actual
  }
}

function expect(condition, expectation, actual) {
  if (!condition) throw new StepFailure(expectation, actual)
}

function show(value, limit = 220) {
  let text
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value)
  } catch {
    text = String(value)
  }
  if (text === undefined) text = String(value)
  return text.length > limit ? text.slice(0, limit) + '…' : text
}

let currentStep = ''

async function step(id, endpoint, fn) {
  if (onlySet && !onlySet.has(id) && !onlySet.has(id.split('.')[0])) return
  currentStep = id
  const label = id + '  ' + endpoint
  try {
    const detail = await fn()
    results.push({ id, label, ok: true, detail })
    console.log('  ok   ' + label + (detail ? '   ' + show(detail) : ''))
  } catch (error) {
    const expectation = error instanceof StepFailure ? error.expectation : '无异常抛出'
    const actual =
      error instanceof StepFailure
        ? error.actual
        : (error && (error.code ? error.code + '：' : '') + (error.message || String(error))) || String(error)
    results.push({ id, label, ok: false, expectation, actual })
    console.log('  FAIL ' + label)
    console.log('       endpoint : ' + endpoint)
    console.log('       期望     : ' + show(expectation, 400))
    console.log('       实际     : ' + show(actual, 400))
  }
}

// ── 装配宿主模块（与 scripts/smoke-host.mjs 相同的假 ctx）────────────────────

rmSync(dataDir, { recursive: true, force: true })
mkdirSync(dataDir, { recursive: true })

const routes = []
const events = []
const fakeCtx = {
  webServer: {
    register(route) {
      routes.push(route)
      return () => {
        const index = routes.indexOf(route)
        if (index >= 0) routes.splice(index, 1)
      }
    }
  }
}

const { createHub } = await import('../lib/hub.js')
const hub = createHub({ ctx: fakeCtx, config: {}, dataDir })
const origEmit = hub.emit.bind(hub)
hub.emit = (event) => {
  events.push({ ...event, __at: Date.now() })
  origEmit(event) // 同时保留真实 SSE 广播路径（无连接时是空操作）
}

const MODULES = ['store', 'secrets', 'servers', 'quick', 'ssh', 'sftp', 'files', 'dialog', 'transfers', 'media', 'popout']
const services = hub.services
for (const name of MODULES) {
  const mod = await import('../lib/' + name + '.js')
  if (typeof mod.install !== 'function') throw new Error(name + ' 未导出 install')
  await mod.install(hub, services)
}

// ── 真实 HTTP 服务器：把 hub 注册的路由挂起来 ────────────────────────────────

const httpServer = createHttpServer((req, res) => {
  let pathname = '/'
  try {
    pathname = new URL(req.url, 'http://127.0.0.1').pathname
  } catch {
    pathname = (req.url || '/').split('?')[0]
  }
  const route = routes.find((item) => item.kind === 'exact' && item.path === pathname)
  if (!route) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('no route: ' + pathname)
    return
  }
  Promise.resolve()
    .then(() => route.handler(req, res))
    .catch((error) => {
      if (res.headersSent) {
        try {
          res.end()
        } catch {
          /* 忽略 */
        }
        return
      }
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: { code: 'internal', message: String((error && error.message) || error) } }))
    })
})

await new Promise((done) => httpServer.listen(0, '127.0.0.1', done))
const httpPort = httpServer.address().port
const ORIGIN = 'http://127.0.0.1:' + httpPort
const API = '/dsh-remote-ssh/api'

console.log('宿主 HTTP 已监听 ' + ORIGIN)
console.log('注册路由：' + routes.map((item) => item.kind + ' ' + item.path).join(' | '))

function httpCall(options = {}) {
  const { method = 'GET', path, headers = {}, body = null } = options
  return new Promise((done, fail) => {
    const payload = body === null ? null : Buffer.isBuffer(body) ? body : Buffer.from(String(body))
    const finalHeaders = { ...headers }
    if (payload) finalHeaders['Content-Length'] = String(payload.length)
    const req = httpRequest(
      { host: '127.0.0.1', port: httpPort, method, path, headers: finalHeaders },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          const buffer = Buffer.concat(chunks)
          let json = null
          try {
            json = JSON.parse(buffer.toString('utf8'))
          } catch {
            json = null
          }
          done({ status: res.statusCode, headers: res.headers, body: buffer, text: buffer.toString('utf8'), json })
        })
      }
    )
    req.on('error', fail)
    if (payload) req.write(payload)
    req.end()
  })
}

/** 走真实 HTTP 的 RPC 调用（与前端 client.js 完全同一条路径）。 */
function rpc(endpoint, payload = {}, options = {}) {
  const body = JSON.stringify({ endpoint, payload })
  return httpCall({
    method: 'POST',
    path: API,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      Origin: options.origin || ORIGIN,
      ...(options.headers || {})
    },
    body
  })
}

/** RPC 且要求 ok:true，返回 value。 */
async function rpcOk(endpoint, payload, options) {
  const res = await rpc(endpoint, payload, options)
  expect(res.status === 200, 'HTTP 200', 'HTTP ' + res.status + ' body=' + show(res.text))
  expect(res.json && res.json.ok === true, 'RPC 返回 {ok:true}', show(res.json || res.text))
  return { value: res.json.value, res }
}

/** RPC 且要求 ok:false，返回 error。 */
async function rpcFail(endpoint, payload, options) {
  const res = await rpc(endpoint, payload, options)
  expect(res.status === 200, 'HTTP 200（RPC 失败也是 200 + ok:false）', 'HTTP ' + res.status + ' body=' + show(res.text))
  expect(res.json && res.json.ok === false, 'RPC 返回 {ok:false, error}', show(res.json || res.text))
  return { error: res.json.error, res }
}

// ── 事件与状态等待 ──────────────────────────────────────────────────────────

function findEvent(predicate, from = 0) {
  for (let index = from; index < events.length; index += 1) {
    if (predicate(events[index])) return { event: events[index], index }
  }
  return null
}

async function waitEvent(predicate, label, options = {}) {
  const timeout = options.timeout || 15000
  const from = options.from || 0
  const started = Date.now()
  while (Date.now() - started < timeout) {
    const hit = findEvent(predicate, from)
    if (hit) return hit.event
    await sleep(20)
  }
  const seen = events.slice(-8).map((item) => (item.type || '?') + (item.pending ? '(pending)' : ''))
  throw new StepFailure(label + '（' + timeout + 'ms 内出现）', '超时未出现；最近事件：' + seen.join(', '))
}

async function waitUntil(fn, label, timeout = 15000) {
  const started = Date.now()
  let last
  while (Date.now() - started < timeout) {
    last = await fn()
    if (last) return last
    await sleep(50)
  }
  throw new StepFailure(label + '（' + timeout + 'ms 内成立）', '超时；最后一次结果：' + show(last))
}

async function serverState(serverId) {
  const { value } = await rpcOk('ssh.states', {})
  return value.states ? value.states[serverId] : undefined
}

// ── 主流程 ─────────────────────────────────────────────────────────────────

const created = { mock1: null, mock2: null, serverId: null, terminalId: null }

try {
  // ═══ 1. servers.save ═══════════════════════════════════════════════════════
  let hostPending = null
  let hostSha = ''

  await step('1', 'servers.save（新建 password 服务器）', async () => {
    created.mock1 = await startMockServer()
    const saved = await rpcOk('servers.save', {
      server: {
        name: 'Mock',
        host: '127.0.0.1',
        port: created.mock1.port,
        username: 'tester',
        auth: 'password'
      },
      password: PASSWORD
    })
    const view = saved.value.server
    created.serverId = view.id
    expect(!!view.id, 'server.id 非空', show(view))
    expect(view.passwordSet === true, 'passwordSet === true', 'passwordSet=' + show(view.passwordSet))
    expect(view.auth === 'password', "auth === 'password'", 'auth=' + show(view.auth))
    expect(view.host === '127.0.0.1' && Number(view.port) === created.mock1.port, 'host/port 回显正确', show({ host: view.host, port: view.port }))
    // 明文密码绝不能出现在返回体里（既不能是字段，也不能是字段值）
    const raw = saved.res.text
    expect(!raw.includes(PASSWORD), '返回体不含明文密码', '返回体里出现了明文密码：' + show(raw))
    expect(!/"password"\s*:/.test(raw), '返回体不含 password 字段', '返回体里出现了 "password" 字段：' + show(raw))
    expect(!/"privateKey(Text)?"\s*:/.test(raw), '返回体不含私钥字段', show(raw))
    return 'id=' + view.id + ' passwordSet=' + view.passwordSet + ' 端口=' + created.mock1.port
  })

  if (!created.serverId) throw new Error('servers.save 未拿到 serverId，后续步骤无法进行')

  // ═══ 2. servers.connect → hostkey pending ═════════════════════════════════
  await step('2', 'servers.connect → 事件层收到 hostkey pending', async () => {
    const from = events.length
    const res = await rpcOk('servers.connect', { id: created.serverId })
    const state = res.value.state
    expect(state && typeof state.status === 'string', 'connect 返回 {state:{status}}', show(res.value))
    const event = await waitEvent(
      (item) => item.type === 'hostkey' && item.serverId === created.serverId && !!item.pending,
      'hostkey pending 事件',
      { from }
    )
    hostPending = event.pending
    hostSha = hostPending.sha256
    expect(typeof hostSha === 'string' && hostSha.startsWith('SHA256:'), "pending.sha256 形如 'SHA256:…'", show(hostPending))
    expect(hostPending.kind === 'new', "pending.kind === 'new'（首次连接）", 'kind=' + show(hostPending.kind))
    expect(hostPending.port === created.mock1.port, 'pending.port 与服务器端口一致', show(hostPending))
    return 'kind=' + hostPending.kind + ' sha256=' + hostSha.slice(0, 22) + '… state=' + state.status
  })

  // ═══ 3. hostkey.answer → accepted → connected ═════════════════════════════
  await step('3', 'hostkey.answer(accept+remember) → pending:null → connected', async () => {
    const from = events.length
    const res = await rpcOk('hostkey.answer', { serverId: created.serverId, accept: true, remember: true })
    expect(res.value.state && typeof res.value.state.status === 'string', 'answer 返回 {state}', show(res.value))
    const cleared = await waitEvent(
      (item) => item.type === 'hostkey' && item.serverId === created.serverId && item.pending === null,
      'hostkey pending=null 事件',
      { from }
    )
    expect(cleared.pending === null, 'pending 已被清空', show(cleared))
    const state = await waitUntil(
      async () => {
        const current = await serverState(created.serverId)
        return current && current.status === 'connected' ? current : null
      },
      "ssh.states 变为 'connected'"
    )
    expect(created.mock1.stats.auths >= 1, '假服务器至少成功认证一次', 'auths=' + created.mock1.stats.auths)
    return "status=connected auths=" + created.mock1.stats.auths + ' fingerprint=' + String(state.fingerprint && state.fingerprint.sha256).slice(0, 22) + '…'
  })

  // ═══ 4. TOFU 已锁定（servers.list 里有同一个指纹）═════════════════════════
  await step('4', 'servers.list → hostFingerprint 与 pending 一致（TOFU 锁定）', async () => {
    const { value } = await rpcOk('servers.list', {})
    const view = (value.servers || []).find((item) => item.id === created.serverId)
    expect(!!view, 'servers.list 里能找到该服务器', show(value.servers))
    const sha = view.hostFingerprint && view.hostFingerprint.sha256
    expect(!!sha, 'hostFingerprint.sha256 非空', show(view.hostFingerprint))
    expect(sha === hostSha, '已存指纹 === 本次 pending 指纹', '已存=' + show(sha) + ' pending=' + show(hostSha))
    expect(view.hostFingerprint.acceptedAt > 0, 'acceptedAt > 0', show(view.hostFingerprint))
    return 'sha256=' + sha.slice(0, 22) + '… acceptedAt=' + view.hostFingerprint.acceptedAt
  })

  // ═══ 5. 终端：openTerminal / input / closeTerminal ════════════════════════
  await step('5.1', 'ssh.openTerminal（cwd=/home/tester）', async () => {
    const res = await rpcOk('ssh.openTerminal', { serverId: created.serverId, cols: 80, rows: 24, cwd: MOCK_HOME })
    const value = res.value
    expect(typeof value.terminalId === 'string' && value.terminalId.length > 0, 'terminalId 非空字符串', show(value))
    created.terminalId = value.terminalId
    return 'terminalId=' + value.terminalId + ' cwd=' + show(value.cwd) + ' home=' + show(value.home)
  })

  await step('5.2', 'ssh.input → SSE 事件 term 里出现回显', async () => {
    const from = events.length
    const decode = (item) => Buffer.from(String(item.data || ''), 'base64').toString('utf8')
    const data = Buffer.from('echo hi\n', 'utf8').toString('base64')
    await rpcOk('ssh.input', { terminalId: created.terminalId, data })
    // 注意：openTerminal 会先写 `cd '<cwd>'`，那一帧的回显也可能落在本次窗口里，
    // 所以这里必须按「内容」筛选，而不是取第一条 term 事件。
    const event = await waitEvent(
      (item) =>
        item.type === 'term' &&
        item.terminalId === created.terminalId &&
        typeof item.data === 'string' &&
        decode(item).includes('echo hi'),
      "term 事件（terminalId 匹配且解码后含 'echo hi'）",
      { from }
    )
    const decoded = decode(event)
    expect(decoded.includes('echo hi'), "解码后的终端数据含 'echo hi'", show(decoded))
    return 'data=' + show(decoded, 80)
  })

  await step('5.3', 'ssh.resize + ssh.closeTerminal', async () => {
    const resized = await rpcOk('ssh.resize', { terminalId: created.terminalId, cols: 100, rows: 30 })
    expect(resized.value.ok === true, 'resize 返回 {ok:true}', show(resized.value))
    const closed = await rpcOk('ssh.closeTerminal', { terminalId: created.terminalId })
    expect(closed.value.ok === true, 'closeTerminal 返回 {ok:true}', show(closed.value))
    created.terminalId = null
    return 'resize ok + close ok'
  })

  // ═══ 6. 文件面板：home/list/readText/writeText/mkdir/rename/move/chmod/search ═
  const helloPath = MOCK_HOME + '/hello.txt'
  let helloRevision = ''
  const helloV2 = 'hello world v2\n'

  await step('6.1', 'files.home', async () => {
    const { value } = await rpcOk('files.home', { serverId: created.serverId })
    expect(value.home === MOCK_HOME, 'home === ' + MOCK_HOME, 'home=' + show(value.home))
    return 'home=' + value.home
  })

  await step('6.2', 'files.list(/home/tester)', async () => {
    const { value } = await rpcOk('files.list', { serverId: created.serverId, path: MOCK_HOME })
    expect(value.path === MOCK_HOME, 'path 回显 ' + MOCK_HOME, show(value.path))
    const names = (value.entries || []).map((item) => item.name)
    for (const wanted of ['hello.txt', 'notes.md', 'pic.bin', 'sub']) {
      expect(names.includes(wanted), 'entries 含 ' + wanted, '实际 entries=' + show(names))
    }
    const byName = new Map((value.entries || []).map((item) => [item.name, item]))
    expect(byName.get('sub').type === 'dir', "sub.type === 'dir'", show(byName.get('sub')))
    expect(byName.get('hello.txt').type === 'file', "hello.txt.type === 'file'", show(byName.get('hello.txt')))
    expect(byName.get('pic.bin').size === 1024, 'pic.bin.size === 1024', 'size=' + show(byName.get('pic.bin').size))
    for (const entry of value.entries || []) {
      for (const field of ['name', 'size', 'mtime', 'mode', 'type']) {
        expect(entry[field] !== undefined && entry[field] !== null, '每个条目都有 ' + field, '缺失字段的条目：' + show(entry))
      }
      expect(typeof entry.mode === 'number', 'entry.mode 是数字（0o7777 掩码后）', show(entry.mode))
    }
    const items = value.entries || []
    for (let i = 1; i < items.length; i += 1) {
      const prev = items[i - 1]
      const next = items[i]
      if (prev.type === 'dir' && next.type !== 'dir') continue
      if (prev.type !== 'dir' && next.type === 'dir') throw new StepFailure('目录排在文件前面', '顺序=' + show(names))
    }
    return 'entries=' + names.join('/') + ' pic.bin=1024B'
  })

  await step('6.3', 'files.readText(/home/tester/hello.txt)', async () => {
    const { value } = await rpcOk('files.readText', { serverId: created.serverId, path: helloPath })
    expect(value.content.includes('hello world'), "content 含 'hello world'", show(value.content))
    expect(typeof value.revision === 'string' && value.revision.length > 0, 'revision 非空字符串', show(value.revision))
    expect(value.size === 12, 'size === 12', 'size=' + show(value.size))
    helloRevision = value.revision
    return 'content=' + show(value.content) + ' revision=' + value.revision
  })

  await step('6.4', 'files.writeText（带正确 revision）', async () => {
    const { value } = await rpcOk('files.writeText', {
      serverId: created.serverId,
      path: helloPath,
      content: helloV2,
      revision: helloRevision
    })
    expect(typeof value.revision === 'string' && value.revision.length > 0, '返回新 revision', show(value))
    expect(value.revision !== helloRevision, '新 revision 与旧的不同', 'old=' + helloRevision + ' new=' + show(value.revision))
    expect(value.size === Buffer.byteLength(helloV2), 'size === ' + Buffer.byteLength(helloV2), 'size=' + show(value.size))
    return 'newRevision=' + value.revision + ' size=' + value.size
  })

  await step('6.5', 'files.writeText（同一个旧 revision 再写一次）→ fs/conflict', async () => {
    const { error } = await rpcFail('files.writeText', {
      serverId: created.serverId,
      path: helloPath,
      content: 'stale write\n',
      revision: helloRevision
    })
    expect(error && error.code === 'fs/conflict', "error.code === 'fs/conflict'", show(error))
    expect(!!error.details && !!error.details.current, 'error.details.current 带回了当前内容', show(error.details))
    return 'code=' + error.code + ' actual=' + show(error.details && error.details.actual)
  })

  await step('6.6', 'files.mkdir + files.rename', async () => {
    const madeDir = await rpcOk('files.mkdir', { serverId: created.serverId, dir: MOCK_HOME, name: 'box' })
    expect(madeDir.value.path === MOCK_HOME + '/box', 'mkdir 返回 /home/tester/box', show(madeDir.value))
    const renamed = await rpcOk('files.rename', { serverId: created.serverId, from: MOCK_HOME + '/box', name: 'box2' })
    expect(renamed.value.path === MOCK_HOME + '/box2', 'rename 返回 /home/tester/box2', show(renamed.value))
    const stat = await rpcOk('files.stat', { serverId: created.serverId, path: MOCK_HOME + '/box2' })
    expect(stat.value.entry.type === 'dir', '重命名后的目录仍是 dir', show(stat.value.entry))
    return 'mkdir /box → rename /box2 → stat.type=dir'
  })

  await step('6.7', 'files.move(/home/tester/box2 → /home/tester/sub)', async () => {
    const { value } = await rpcOk('files.move', {
      serverId: created.serverId,
      paths: [MOCK_HOME + '/box2'],
      toDir: MOCK_HOME + '/sub'
    })
    expect(Array.isArray(value.moved) && value.moved.length === 1, 'moved.length === 1', show(value))
    expect(Array.isArray(value.failed) && value.failed.length === 0, 'failed.length === 0', show(value.failed))
    const stat = await rpcOk('files.stat', { serverId: created.serverId, path: MOCK_HOME + '/sub/box2' })
    expect(stat.value.entry.type === 'dir', '移动后 /home/tester/sub/box2 存在且是目录', show(stat.value.entry))
    return 'moved=' + show(value.moved[0] && value.moved[0].to)
  })

  await step('6.8', 'files.chmod(0o640) → files.stat 的 mode 变了', async () => {
    const { value } = await rpcOk('files.chmod', { serverId: created.serverId, paths: [helloPath], mode: 0o640 })
    expect(Array.isArray(value.changed) && value.changed.length === 1, 'changed.length === 1', show(value))
    expect(Array.isArray(value.failed) && value.failed.length === 0, 'failed.length === 0', show(value.failed))
    const stat = await rpcOk('files.stat', { serverId: created.serverId, path: helloPath })
    const mode = stat.value.entry.mode
    expect(mode === 0o640, 'stat.entry.mode === 0o640（416）', 'mode=' + show(mode) + ' (0o' + Number(mode).toString(8) + ')')
    expect(stat.value.entry.modeString.startsWith('-rw-r-----'), "modeString 形如 '-rw-r-----'", show(stat.value.entry.modeString))
    return 'mode=0o' + Number(mode).toString(8) + ' modeString=' + stat.value.entry.modeString
  })

  await step('6.9', 'files.search(dir=/home/tester, query=txt)', async () => {
    const { value } = await rpcOk('files.search', { serverId: created.serverId, dir: MOCK_HOME, query: 'txt' })
    const names = (value.results || []).map((item) => item.name)
    expect(names.length >= 2, '至少命中 2 条（hello.txt + sub/a.txt）', '命中 ' + names.length + '：' + show(names))
    expect(names.includes('hello.txt'), '命中含 hello.txt', show(names))
    expect(value.scanned > 0, 'scanned > 0', show(value.scanned))
    return '命中 ' + names.join('/') + '（scanned=' + value.scanned + '）'
  })

  // ═══ 7. 上传（真实 HTTP POST /dsh-remote-ssh/upload）══════════════════════════
  let uploadTransferId = ''
  const uploadBody = 'abcde'
  const upPath = MOCK_HOME + '/up.txt'

  await step('7.1', 'transfer.beginUpload 同名预检不创建任务', async () => {
    const { value } = await rpcOk('transfer.beginUpload', {
      serverId: created.serverId,
      destDir: MOCK_HOME,
      entries: [{ relPath: 'hello.txt', size: Buffer.byteLength(uploadBody) }],
      checkConflicts: true
    })
    expect(Array.isArray(value.conflicts) && value.conflicts.length === 1, '返回 1 个冲突', show(value))
    expect(value.conflicts[0].name === 'hello.txt', '冲突名为 hello.txt', show(value.conflicts))
    expect(!value.transferId, '预检不创建 transfer', show(value))
    return 'conflict=' + value.conflicts[0].name
  })

  await step('7.1b', 'transfer.beginUpload 不覆盖时自动命名', async () => {
    const { value } = await rpcOk('transfer.beginUpload', {
      serverId: created.serverId,
      destDir: MOCK_HOME,
      entries: [{ relPath: 'hello.txt', size: Buffer.byteLength(uploadBody) }],
      presetRename: true
    })
    expect(value.items[0].name === 'hello (1).txt', '自动命名为 hello (1).txt', show(value))
    expect(value.items[0].renamed === true, 'renamed=true', show(value.items[0]))
    const cancelled = await rpcOk('transfer.cancel', { transferId: value.transferId })
    expect(cancelled.res && cancelled.res.json && cancelled.res.json.ok === true, '预检上传任务可取消', show(cancelled.value))
    return 'name=' + value.items[0].name
  })

  await step('7.1c', 'transfer.beginUpload 覆盖时保留原路径', async () => {
    const { value } = await rpcOk('transfer.beginUpload', {
      serverId: created.serverId,
      destDir: MOCK_HOME,
      entries: [{ relPath: 'hello.txt', size: Buffer.byteLength(uploadBody) }],
      presetRename: false
    })
    expect(value.items[0].name === 'hello.txt', '覆盖保留原名', show(value))
    expect(value.items[0].renamed === false, 'renamed=false', show(value.items[0]))
    const cancelled = await rpcOk('transfer.cancel', { transferId: value.transferId })
    expect(cancelled.res && cancelled.res.json && cancelled.res.json.ok === true, '覆盖任务可取消', show(cancelled.value))
    return 'name=' + value.items[0].name
  })

  await step('7.2', 'transfer.beginUpload 无冲突创建任务', async () => {
    const { value } = await rpcOk('transfer.beginUpload', {
      serverId: created.serverId,
      destDir: MOCK_HOME,
      entries: [{ relPath: 'up.txt', size: Buffer.byteLength(uploadBody) }],
      presetRename: true
    })
    expect(typeof value.transferId === 'string' && value.transferId, 'transferId 非空', show(value))
    expect(Array.isArray(value.items) && value.items.length === 1, 'items.length === 1', show(value.items))
    expect(Number(value.items[0].index) === 0, 'items[0].index === 0', show(value.items[0]))
    uploadTransferId = value.transferId
    return 'transferId=' + value.transferId + ' name=' + show(value.items[0].name)
  })

  await step('7.2', 'POST /dsh-remote-ssh/upload?t=…&i=0（真实字节流）', async () => {
    const res = await httpCall({
      method: 'POST',
      path: '/dsh-remote-ssh/upload?t=' + encodeURIComponent(uploadTransferId) + '&i=0',
      headers: { 'Content-Type': 'application/octet-stream', Origin: ORIGIN },
      body: Buffer.from(uploadBody, 'utf8')
    })
    expect(res.status === 200, 'HTTP 200', 'HTTP ' + res.status + ' body=' + show(res.text))
    // CONTRACT 6.4：upload 的「响应同 RPC 封装」→ { ok:true, value:{ ok:true, transferId, index, bytes, remotePath } }
    const payload = res.json && res.json.ok === true && res.json.value ? res.json.value : res.json || {}
    expect(res.json && res.json.ok === true, '返回 {ok:true,value:{…}}', show(res.json || res.text))
    expect(Number(payload.bytes) === Buffer.byteLength(uploadBody), 'bytes === ' + Buffer.byteLength(uploadBody), show(payload))
    expect(payload.remotePath === upPath, 'remotePath === ' + upPath, show(payload))
    return 'bytes=' + payload.bytes + ' remotePath=' + payload.remotePath
  })

  await step('7.3', 'files.stat(/home/tester/up.txt) → 虚拟文件系统内容正确', async () => {
    const { value } = await rpcOk('files.stat', { serverId: created.serverId, path: upPath })
    expect(value.entry.size === Buffer.byteLength(uploadBody), 'size === 5', 'size=' + show(value.entry.size))
    const stored = created.mock1.vfs.get(upPath)
    expect(!!stored, '虚拟文件系统里出现 ' + upPath, 'vfs 里没有该路径')
    expect(stored.data.toString('utf8') === uploadBody, 'vfs 内容 === ' + JSON.stringify(uploadBody), show(stored.data.toString('utf8')))
    return 'size=' + value.entry.size + ' vfs=' + JSON.stringify(stored.data.toString('utf8'))
  })

  await step('7.4', 'transfer.list → 该传输 status=done', async () => {
    const { value } = await rpcOk('transfer.list', {})
    const list = value.transfers || value
    const transfer = (list || []).find((item) => item.id === uploadTransferId)
    expect(!!transfer, 'transfer.list 里能找到该传输', show(list))
    expect(transfer.status === 'done', "status === 'done'", 'status=' + show(transfer.status))
    expect(transfer.kind === 'upload', "kind === 'upload'", 'kind=' + show(transfer.kind))
    expect(transfer.items[0].status === 'done', "items[0].status === 'done'", show(transfer.items[0]))
    return 'kind=' + show(transfer.kind) + ' status=done bytes=' + show(transfer.items[0].bytes)
  })

  // ═══ 8. 下载（真实 HTTP GET /dsh-remote-ssh/download）═════════════════════════
  let downloadTransferId = ''
  await step('8.1', 'transfer.beginDownload(/home/tester/hello.txt)', async () => {
    const { value } = await rpcOk('transfer.beginDownload', {
      serverId: created.serverId,
      paths: [helloPath],
      kind: 'files'
    })
    expect(typeof value.transferId === 'string' && value.transferId, 'transferId 非空', show(value))
    expect(Array.isArray(value.items) && value.items.length === 1, 'items.length === 1', show(value.items))
    expect(Number(value.items[0].size) === Buffer.byteLength(helloV2), 'items[0].size === ' + Buffer.byteLength(helloV2), show(value.items[0]))
    downloadTransferId = value.transferId
    return 'transferId=' + value.transferId + ' size=' + value.items[0].size
  })

  await step('8.2', 'GET /dsh-remote-ssh/download?t=…&i=0 → 200 + 内容正确', async () => {
    const res = await httpCall({
      path: '/dsh-remote-ssh/download?t=' + encodeURIComponent(downloadTransferId) + '&i=0',
      headers: { Origin: ORIGIN }
    })
    expect(res.status === 200, 'HTTP 200', 'HTTP ' + res.status + ' body=' + show(res.text))
    expect(res.body.toString('utf8') === helloV2, '下载字节 === 文件当前内容', show(res.body.toString('utf8')))
    expect(!!res.headers['content-disposition'], '有 Content-Disposition 响应头', show(res.headers))
    expect(/attachment/i.test(res.headers['content-disposition']), 'Content-Disposition 含 attachment', show(res.headers['content-disposition']))
    return 'Content-Disposition=' + show(res.headers['content-disposition'], 120)
  })

  // ═══ 9. 媒体（GET /dsh-remote-ssh/media + Range）═══════════════════════════════
  await step('9.1', 'GET /dsh-remote-ssh/media（pic.bin 全量）→ 200 + 1024 字节', async () => {
    const res = await httpCall({
      path: '/dsh-remote-ssh/media?server=' + encodeURIComponent(created.serverId) + '&path=' + encodeURIComponent(MOCK_HOME + '/pic.bin'),
      headers: { Origin: ORIGIN }
    })
    expect(res.status === 200, 'HTTP 200', 'HTTP ' + res.status + ' body=' + show(res.text))
    expect(res.body.length === 1024, 'body 长度 === 1024', '长度=' + res.body.length)
    const expected = created.mock1.vfs.get(MOCK_HOME + '/pic.bin').data
    expect(res.body.equals(expected), 'body 与虚拟文件系统里的 pic.bin 字节一致', '内容不一致')
    return 'status=200 bytes=' + res.body.length + ' content-type=' + show(res.headers['content-type'])
  })

  await step('9.2', 'GET /dsh-remote-ssh/media（Range: bytes=0-99）→ 206 + Content-Range', async () => {
    const res = await httpCall({
      path: '/dsh-remote-ssh/media?server=' + encodeURIComponent(created.serverId) + '&path=' + encodeURIComponent(MOCK_HOME + '/pic.bin'),
      headers: { Origin: ORIGIN, Range: 'bytes=0-99' }
    })
    expect(res.status === 206, 'HTTP 206', 'HTTP ' + res.status + ' body=' + show(res.text))
    expect(res.body.length === 100, 'body 长度 === 100', '长度=' + res.body.length)
    const range = res.headers['content-range']
    expect(typeof range === 'string' && /^bytes 0-99\/1024$/.test(range), "Content-Range === 'bytes 0-99/1024'", show(range))
    return 'status=206 bytes=' + res.body.length + ' Content-Range=' + show(range)
  })

  await step('9.3', '同源校验：Origin 不同 → 403 fs/forbidden', async () => {
    const res = await rpc('files.list', { serverId: created.serverId, path: MOCK_HOME }, { origin: 'http://evil.example' })
    expect(res.status === 403, 'HTTP 403', 'HTTP ' + res.status + ' body=' + show(res.text))
    expect(res.json && res.json.ok === false && res.json.error.code === 'fs/forbidden', "error.code === 'fs/forbidden'", show(res.json))
    return 'status=403 code=' + res.json.error.code
  })

  // ═══ 10. 错误路径 ═════════════════════════════════════════════════════════
  await step('10.1', 'files.list 不带 serverId → input/invalid', async () => {
    const { error } = await rpcFail('files.list', { path: MOCK_HOME })
    expect(error.code === 'input/invalid', "error.code === 'input/invalid'", show(error))
    return 'code=' + error.code + ' message=' + show(error.message, 80)
  })

  await step('10.2', 'servers.disconnect → 状态 disconnected', async () => {
    const { value } = await rpcOk('servers.disconnect', { id: created.serverId })
    expect(value.state && value.state.status === 'disconnected', "state.status === 'disconnected'", show(value.state))
    const state = await waitUntil(async () => {
      const current = await serverState(created.serverId)
      return current && current.status === 'disconnected' ? current : null
    }, "ssh.states 变为 'disconnected'", 8000)
    return 'status=' + state.status
  })

  await step('10.3', '断开后 ssh.openTerminal → ssh/not-connected', async () => {
    const { error } = await rpcFail('ssh.openTerminal', { serverId: created.serverId, cols: 80, rows: 24 })
    expect(error.code === 'ssh/not-connected', "error.code === 'ssh/not-connected'", show(error))
    return 'code=' + error.code + ' message=' + show(error.message, 80)
  })

  // ═══ 11. TOFU 变更：换主机密钥后重新连接 ════════════════════════════════
  await step('11.1', '换主机密钥 + 同端口重启 → hostkey pending 标记 changed', async () => {
    const port = created.mock1.port
    await created.mock1.close()
    created.mock1 = null
    // 端口刚释放，偶发 EADDRINUSE：重试几次
    let mock2 = null
    let lastError = null
    for (let attempt = 0; attempt < 12 && !mock2; attempt += 1) {
      try {
        mock2 = await startMockServer({ port })
      } catch (error) {
        lastError = error
        await sleep(120)
      }
    }
    expect(!!mock2, '同端口重启假服务器成功', show(lastError))
    created.mock2 = mock2
    mock2.stats.authAttempts.length = 0

    const from = events.length
    await rpcOk('servers.connect', { id: created.serverId })
    const event = await waitEvent(
      (item) => item.type === 'hostkey' && item.serverId === created.serverId && !!item.pending,
      'hostkey pending 事件（换密钥后）',
      { from, timeout: 20000 }
    )
    const pending = event.pending
    expect(pending.kind === 'changed', "pending.kind === 'changed'", show(pending))
    expect(pending.sha256 !== hostSha, '新指纹与旧指纹不同', 'old=' + hostSha + ' new=' + show(pending.sha256))
    expect(pending.previous === hostSha, 'pending.previous === 旧指纹', show(pending.previous))
    return 'kind=changed previous=' + String(pending.previous).slice(0, 22) + '… new=' + String(pending.sha256).slice(0, 22) + '…'
  })

  await step('11.2', 'hostkey.answer(accept:false) → 状态 error，且没有发认证请求', async () => {
    const beforeAuths = created.mock2.stats.auths
    await rpcOk('hostkey.answer', { serverId: created.serverId, accept: false, remember: false })
    const state = await waitUntil(async () => {
      const current = await serverState(created.serverId)
      return current && current.status === 'error' ? current : null
    }, "ssh.states 变为 'error'", 12000)
    expect(created.mock2.stats.auths === beforeAuths, 'stats.auths 没有增加（连接在主机密钥校验阶段就被拒绝）', 'auths ' + beforeAuths + ' → ' + created.mock2.stats.auths)
    expect(created.mock2.stats.auths === 0, 'stats.auths === 0', 'auths=' + created.mock2.stats.auths)
    const attempts = created.mock2.stats.authAttempts.map((item) => item.method)
    expect(attempts.every((method) => method === 'none'), '只收到 none 探测（没有任何认证方法真正开始）', show(attempts))
    const code = (state.error && state.error.code) || (state.hostKeyError && state.hostKeyError.code) || ''
    expect(code === 'ssh/hostkey-mismatch', "state.error.code === 'ssh/hostkey-mismatch'", show(state))
    return 'status=error code=' + code + ' auths=' + created.mock2.stats.auths + ' attempts=' + show(attempts)
  })
} catch (error) {
  console.error('\n致命错误（在步骤 ' + currentStep + ' 附近）：' + ((error && error.stack) || error))
  results.push({ id: currentStep || '?', label: '致命错误', ok: false, expectation: '脚本正常跑完', actual: String((error && error.message) || error) })
} finally {
  // ── 清理 ────────────────────────────────────────────────────────────────
  try {
    if (created.serverId) await rpc('servers.disconnect', { id: created.serverId })
  } catch {
    /* 忽略 */
  }
  try {
    await hub.dispose()
  } catch {
    /* 忽略 */
  }
  for (const key of ['mock1', 'mock2']) {
    try {
      if (created[key]) await created[key].close()
    } catch {
      /* 忽略 */
    }
  }
  await new Promise((done) => httpServer.close(() => done()))
  if (!keepData) {
    try {
      rmSync(dataDir, { recursive: true, force: true })
    } catch {
      /* 忽略 */
    }
  }
}

// ── 汇总 ───────────────────────────────────────────────────────────────────
const failed = results.filter((item) => !item.ok)
console.log('\n' + '─'.repeat(72))
for (const item of results) console.log((item.ok ? '  ok   ' : '  FAIL ') + item.label)
console.log('─'.repeat(72))
console.log('汇总：' + (results.length - failed.length) + ' 通过 / ' + failed.length + ' 失败 / 共 ' + results.length + ' 项')
if (failed.length) {
  console.log('\n失败详情：')
  for (const item of failed) {
    console.log('  · ' + item.label)
    console.log('      期望：' + show(item.expectation, 400))
    console.log('      实际：' + show(item.actual, 400))
  }
  process.exitCode = 1
}
