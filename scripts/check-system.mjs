// dsh-remote-ssh — lib/system.js 解析器自检（无网络、无 SSH）
//
// 覆盖真实远端输出形态：
//  - Linux（journal 上的 Ubuntu 22.04）：df -Pk 多挂载点 + tmpfs/overlay + /proc/meminfo/loadavg/uptime
//  - macOS / BSD：没有 /proc，只有 uname + df，mem/load/uptime 必须为 null 且不抛错
//  - 异常输入：空输出、只有表头、df 行带空格挂载名、容量为 0 的容器挂载点

import assert from 'node:assert/strict'
import { parseDf, parseLoadavg, parseMeminfo, parseStats, parseUptime } from '../lib/system.js'
import { completionTarget, fileKind, matchDirSuggestions, resolveRemoteInput } from '../src/client/api.js'
import { languageExtensionOrEmpty } from '../src/client/lang-extension.js'

let passed = 0
const failures = []

test('无扩展名的文本配置文件', () => {
  assert.equal(fileKind({ name: 'Caddyfile', type: 'file' }), 'text')
})

test('识别不出语法时 Compartment 收到空扩展而不是 null', () => {
  // 无扩展名文本（Caddyfile）没有语法映射：null 直接进 Compartment 会让 CodeMirror
  // 在 flatten 时读 null.extension，整个远程服务器面板渲染失败。
  assert.deepEqual(languageExtensionOrEmpty(null), [])
  assert.deepEqual(languageExtensionOrEmpty(undefined), [])
  const extension = { fake: 'extension' }
  assert.equal(languageExtensionOrEmpty(extension), extension)
})

test('共享目录路径解析与补全', () => {
  assert.equal(resolveRemoteInput('../logs//today', '/home/tester/work', '/home/tester'), '/home/tester/logs/today')
  assert.equal(resolveRemoteInput('~/src', '/tmp', '/home/tester'), '/home/tester/src')
  assert.equal(resolveRemoteInput('', '/home/tester/work', '/home/tester'), '/home/tester/work')
  assert.deepEqual(completionTarget('/', '/tmp', '/home/tester'), { listingPath: '/', prefix: '' })
  assert.deepEqual(completionTarget('~', '/tmp', '/home/tester'), { listingPath: '/home/tester', prefix: '' })
  assert.deepEqual(completionTarget('/home/te', '/tmp', '/home/tester'), { listingPath: '/home', prefix: 'te' })
  assert.deepEqual(completionTarget('child/', '/home/tester', '/home/tester'), { listingPath: '/home/tester/child', prefix: '' })
  const entries = [
    { name: 'zeta', path: '/zeta', type: 'dir' },
    { name: 'alpha', path: '/alpha', type: 'dir' },
    { name: 'alpha.txt', path: '/alpha.txt', type: 'file' },
    { name: 'alink', path: '/alink', type: 'link' }
  ]
  assert.deepEqual(matchDirSuggestions(entries, 'AL').map((item) => item.name), ['alpha'])
  const many = Array.from({ length: 12 }, (_, index) => ({ name: 'dir' + index, path: '/dir' + index, type: 'dir' }))
  assert.equal(matchDirSuggestions(many, 'dir').length, 8)
  assert.deepEqual(matchDirSuggestions(entries, '').map((item) => item.name), ['alpha', 'zeta'])
})

function test(name, fn) {
  try {
    fn()
    passed += 1
    console.log('  ✓ ' + name)
  } catch (error) {
    failures.push(name + ' → ' + ((error && error.message) || error))
    console.log('  ✗ ' + name)
  }
}

const DF_LINUX = [
  'Filesystem     1024-blocks      Used Available Capacity Mounted on',
  'tmpfs               168496      1512    166984       1% /run',
  '/dev/vda3         39957252  13688012  24244216      36% /',
  'tmpfs               842480         0    842480       0% /dev/shm',
  'tmpfs                 5120         0      5120       0% /run/lock',
  '/dev/vda2           196944      6280    190664       4% /boot/efi',
  'overlay           39957252  13688012  24244216      36% /var/lib/docker/overlay2/1a/merged',
  'tmpfs               168496         4    168492       1% /run/user/0'
].join('\n')

const MEMINFO = [
  'MemTotal:        1677721 kB',
  'MemFree:          134516 kB',
  'MemAvailable:     736592 kB',
  'Buffers:           41268 kB',
  'Cached:           532108 kB',
  'SwapTotal:             0 kB',
  'SwapFree:              0 kB',
  'Dirty:               512 kB',
  'Writeback:             0 kB'
].join('\n')

const LOADAVG = '0.26 0.12 0.04 1/123 4567'
const UPTIME = '10652160.42 42608642.11'
const UNAME = 'Linux\n5.15.0-71-generic\nbobostudio'

function probe({ uname = UNAME, df = DF_LINUX, meminfo = MEMINFO, loadavg = LOADAVG, uptime = UPTIME }) {
  return [
    '@@uname',
    uname,
    '@@df',
    df,
    '@@meminfo',
    meminfo,
    '@@loadavg',
    loadavg,
    '@@uptime',
    uptime,
    '@@end',
    ''
  ].join('\n')
}

console.log('parseDf')
test('解析 7 行挂载点，跳过表头', () => {
  const disks = parseDf(DF_LINUX)
  assert.equal(disks.length, 7)
  assert.equal(disks[0].mount, '/')
})
test('根挂载点排第一，其后按类型聚合', () => {
  const disks = parseDf(DF_LINUX)
  assert.equal(disks[0].filesystem, '/dev/vda3')
  assert.equal(disks[1].kind, 'block')
  const kinds = disks.map((disk) => disk.kind)
  assert.ok(kinds.includes('tmpfs') && kinds.includes('overlay'))
  assert.ok(kinds.indexOf('block') < kinds.indexOf('tmpfs') || kinds.indexOf('block') === 1)
})
test('容量换算与百分比', () => {
  const root = parseDf(DF_LINUX)[0]
  assert.equal(root.sizeKb, 39957252)
  assert.equal(root.usedKb, 13688012)
  assert.equal(root.availKb, 24244216)
  assert.equal(root.usedPercent, 36)
})
test('容量为 0 的行被丢弃', () => {
  const text = ['Filesystem 1024-blocks Used Available Capacity Mounted on', 'proc 0 0 0 0% /proc'].join('\n')
  assert.equal(parseDf(text).length, 0)
})
test('挂载名带空格（df -P 最后一段）', () => {
  const text = [
    'Filesystem 1024-blocks Used Available Capacity Mounted on',
    '/dev/sdb1 1000 200 800 20% /mnt/my disk'
  ].join('\n')
  const disks = parseDf(text)
  assert.equal(disks.length, 1)
  assert.equal(disks[0].mount, '/mnt/my disk')
})
test('重复的挂载点+文件系统只保留一条', () => {
  const line = '/dev/vda3 100 20 80 20% /'
  const header = 'Filesystem 1024-blocks Used Available Capacity Mounted on'
  assert.equal(parseDf([header, line, line].join('\n')).length, 1)
})

console.log('parseMeminfo')
test('MemAvailable 存在时用它算已用', () => {
  const mem = parseMeminfo(MEMINFO)
  assert.equal(mem.totalKb, 1677721)
  assert.equal(mem.availableKb, 736592)
  assert.equal(mem.usedKb, 941129)
  assert.equal(mem.usedPercent, 56.1)
})
test('没有 MemAvailable 时回退 Free+Buffers+Cached', () => {
  const mem = parseMeminfo(['MemTotal: 1000 kB', 'MemFree: 200 kB', 'Buffers: 100 kB', 'Cached: 300 kB'].join('\n'))
  assert.equal(mem.availableKb, 600)
  assert.equal(mem.usedKb, 400)
})
test('交换分区统计', () => {
  const mem = parseMeminfo(['MemTotal: 1000 kB', 'MemAvailable: 500 kB', 'SwapTotal: 2048 kB', 'SwapFree: 1024 kB'].join('\n'))
  assert.equal(mem.swapTotalKb, 2048)
  assert.equal(mem.swapUsedKb, 1024)
  assert.equal(mem.swapPercent, 50)
})
test('无 /proc 时返回 null', () => {
  assert.equal(parseMeminfo(''), null)
})

console.log('parseLoadavg / parseUptime')
test('三值负载', () => {
  assert.deepEqual(parseLoadavg(LOADAVG), { one: 0.26, five: 0.12, fifteen: 0.04 })
})
test('畸形负载返回 null', () => {
  assert.equal(parseLoadavg('nonsense'), null)
  assert.equal(parseLoadavg(''), null)
})
test('运行时长取第一列并取整', () => {
  assert.equal(parseUptime(UPTIME), 10652160)
  assert.equal(parseUptime(''), null)
})

console.log('parseStats（整段输出）')
test('Linux 完整探针', () => {
  const stats = parseStats(probe({}), 'srv_test')
  assert.equal(stats.serverId, 'srv_test')
  assert.equal(stats.os.system, 'Linux')
  assert.equal(stats.os.release, '5.15.0-71-generic')
  assert.equal(stats.os.hostname, 'bobostudio')
  assert.equal(stats.uptimeSec, 10652160)
  assert.deepEqual(stats.load, { one: 0.26, five: 0.12, fifteen: 0.04 })
  assert.equal(stats.mem.totalKb, 1677721)
  assert.equal(stats.disks.length, 7)
  assert.equal(stats.disks[0].mount, '/')
  assert.ok(stats.sampledAt > 0)
})
test('macOS/BSD（无 /proc）只降级到 uname + df', () => {
  const stats = parseStats(
    probe({
      uname: 'Darwin\n23.4.0\nstudio',
      df: ['Filesystem 1024-blocks Used Available Capacity Mounted on', '/dev/disk3s1 971350180 12000000 800000000 12% /'].join('\n'),
      meminfo: '',
      loadavg: '',
      uptime: ''
    })
  )
  assert.equal(stats.os.system, 'Darwin')
  assert.equal(stats.mem, null)
  assert.equal(stats.load, null)
  assert.equal(stats.uptimeSec, null)
  assert.equal(stats.disks.length, 1)
})
test('完全没有输出时不抛错', () => {
  const stats = parseStats('')
  assert.deepEqual(stats.disks, [])
  assert.equal(stats.mem, null)
  assert.equal(stats.os.system, null)
})
test('共享目录中的 df 行不会污染其它区块', () => {
  const stats = parseStats(
    probe({ df: ['Filesystem 1024-blocks Used Available Capacity Mounted on', '/dev/sda1 100 50 50 50% /data'].join('\n') })
  )
  assert.equal(stats.disks.length, 1)
  assert.equal(stats.mem.totalKb, 1677721)
})

if (failures.length > 0) {
  console.error('\n失败 ' + failures.length + ' 项：')
  for (const failure of failures) console.error('  - ' + failure)
  process.exit(1)
}
console.log('\n通过 ' + passed + '/' + passed + ' 项')
