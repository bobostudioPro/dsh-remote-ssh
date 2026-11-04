// dsh-remote-ssh — 远主机系统信息（Lead）
//
// 用途：给工作台的「磁盘」面板提供实时数据（挂载点容量/已用/可用、内存、负载、运行时长）。
//
// 实现要点：
// - 只发一次 `ssh.exec`，用 @@marker 分段，避免多次往返；命令全部使用 POSIX sh，
//   `LC_ALL=C` 保证 df 输出稳定（千位分隔符/本地化单位会让数字解析失败）。
// - Linux 读 /proc；没有 /proc 的系统（macOS/BSD）只拿到 uname + df，mem/load/uptime 返回 null，
//   前端按字段缺失降级显示，不报错。
// - 1 秒内的重复请求复用结果：多个面板/状态条同时轮询时不放大远端命令量。

const CACHE_TTL_MS = 1000

// 单引号内不能出现单引号，这里只用双引号与纯命令
const PROBE = [
  'LC_ALL=C sh -c \'',
  'echo "@@uname"; uname -s 2>/dev/null; uname -r 2>/dev/null; uname -n 2>/dev/null;',
  'echo "@@df"; df -Pk 2>/dev/null;',
  'echo "@@meminfo"; cat /proc/meminfo 2>/dev/null;',
  'echo "@@loadavg"; cat /proc/loadavg 2>/dev/null;',
  'echo "@@uptime"; cat /proc/uptime 2>/dev/null;',
  'echo "@@end"',
  '\''
].join(' ')

const MARKERS = ['@@uname', '@@df', '@@meminfo', '@@loadavg', '@@uptime', '@@end']

function splitSections(text) {
  const sections = {}
  let current = null
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine
    const trimmed = line.trim()
    if (MARKERS.includes(trimmed)) {
      current = trimmed
      sections[current] = []
      continue
    }
    if (current) sections[current].push(line)
  }
  return sections
}

function toInt(value) {
  const n = Number(String(value === undefined || value === null ? '' : value).replace(/[^\d.-]/g, ''))
  return Number.isFinite(n) ? n : null
}

function roundPercent(value) {
  if (value === null || !Number.isFinite(value)) return null
  return Math.max(0, Math.min(100, Math.round(value * 10) / 10))
}

function kindOf(filesystem) {
  const fs = String(filesystem || '')
  if (fs === 'tmpfs' || fs === 'devtmpfs' || fs === 'ramfs') return 'tmpfs'
  if (fs === 'overlay' || fs.startsWith('overlay')) return 'overlay'
  if (fs.startsWith('/dev/')) return 'block'
  if (fs === 'none' || fs === 'udev' || fs === 'efivarfs' || fs === 'shm' || fs === 'proc' || fs === 'sysfs') return 'virtual'
  return 'other'
}

/** 解析 `df -Pk` 输出。列：Filesystem 1024-blocks Used Available Capacity "Mounted on" */
export function parseDf(text) {
  const disks = []
  const lines = String(text || '').split(/\r?\n/)
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (/^Filesystem\s/i.test(trimmed)) continue
    const match = /^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s+(.+)$/.exec(trimmed)
    if (!match) continue
    const filesystem = match[1]
    const sizeKb = Number(match[2])
    const usedKb = Number(match[3])
    const availKb = Number(match[4])
    const capacity = Number(match[5])
    const mount = match[6].trim()
    if (!Number.isFinite(sizeKb) || sizeKb <= 0) continue
    disks.push({
      filesystem,
      mount,
      sizeKb,
      usedKb: Number.isFinite(usedKb) ? usedKb : 0,
      availKb: Number.isFinite(availKb) ? availKb : 0,
      usedPercent: roundPercent(Number.isFinite(capacity) ? capacity : (usedKb / sizeKb) * 100),
      kind: kindOf(filesystem)
    })
  }
  // 同一挂载点重复出现（bind mount / overlay 分层）只保留第一条
  const seen = new Set()
  return disks
    .filter((disk) => {
      const key = disk.mount + '|' + disk.filesystem
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    .sort((a, b) => {
      if (a.mount === '/') return -1
      if (b.mount === '/') return 1
      if (a.kind !== b.kind) return a.kind === 'block' ? -1 : 1
      return a.mount.localeCompare(b.mount)
    })
}

/** 解析 /proc/meminfo；字段单位 kB。 */
export function parseMeminfo(text) {
  const fields = {}
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = /^([A-Za-z_()0-9]+):\s+(\d+)/.exec(line.trim())
    if (!match) continue
    fields[match[1]] = Number(match[2])
  }
  const totalKb = fields.MemTotal
  if (!Number.isFinite(totalKb) || totalKb <= 0) return null
  const freeKb = fields.MemFree
  const availableKb = Number.isFinite(fields.MemAvailable)
    ? fields.MemAvailable
    : Number.isFinite(freeKb)
      ? freeKb + (fields.Buffers || 0) + (fields.Cached || 0)
      : 0
  const swapTotalKb = fields.SwapTotal || 0
  const swapFreeKb = fields.SwapFree || 0
  return {
    totalKb,
    freeKb: Number.isFinite(freeKb) ? freeKb : 0,
    availableKb,
    usedKb: Math.max(0, totalKb - availableKb),
    usedPercent: roundPercent(((totalKb - availableKb) / totalKb) * 100),
    cachedKb: (fields.Cached || 0) + (fields.Buffers || 0),
    swapTotalKb,
    swapFreeKb,
    swapUsedKb: Math.max(0, swapTotalKb - swapFreeKb),
    swapPercent: swapTotalKb > 0 ? roundPercent(((swapTotalKb - swapFreeKb) / swapTotalKb) * 100) : 0
  }
}

/** 解析 /proc/loadavg：`0.26 0.12 0.04 1/123 4567` */
export function parseLoadavg(text) {
  const parts = String(text || '').trim().split(/\s+/)
  if (parts.length < 3) return null
  const one = Number(parts[0])
  const five = Number(parts[1])
  const fifteen = Number(parts[2])
  if (![one, five, fifteen].every((value) => Number.isFinite(value))) return null
  return { one, five, fifteen }
}

/** 解析 /proc/uptime 第一列（秒，带小数）。 */
export function parseUptime(text) {
  const raw = String(text || '').trim()
  if (!raw) return null
  const seconds = Number(raw.split(/\s+/)[0])
  return Number.isFinite(seconds) ? Math.round(seconds) : null
}

/** 把整段探测输出解析成前端直接可用的结构。 */
export function parseStats(stdout, serverId) {
  const sections = splitSections(stdout)
  const unameLines = (sections['@@uname'] || []).map((line) => line.trim()).filter(Boolean)
  const os = {
    system: unameLines[0] || null,
    release: unameLines[1] || null,
    hostname: unameLines[2] || null
  }
  return {
    serverId: serverId || null,
    sampledAt: Date.now(),
    os,
    uptimeSec: parseUptime((sections['@@uptime'] || []).join('\n')),
    load: parseLoadavg((sections['@@loadavg'] || []).join('\n')),
    mem: parseMeminfo((sections['@@meminfo'] || []).join('\n')),
    disks: parseDf((sections['@@df'] || []).join('\n'))
  }
}

export function createSystem(hub, services) {
  const cache = new Map()

  const ssh = () => {
    const value = hub.services.ssh
    if (!value) throw hub.fail('internal', 'SSH 模块未就绪，无法读取系统信息')
    return value
  }

  const stats = async (payload) => {
    const serverId = payload && typeof payload.serverId === 'string' ? payload.serverId.trim() : ''
    if (!serverId) throw hub.fail('input/invalid', '缺少 serverId')
    const fresh = payload && payload.fresh === true
    const hit = cache.get(serverId)
    if (!fresh && hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value

    const result = await ssh().exec(serverId, PROBE)
    const stdout = result && typeof result.stdout === 'string' ? result.stdout : ''
    if (!stdout.trim()) {
      throw hub.fail('ssh/exec-failed', '远端没有返回系统信息', {
        code: result ? result.code : null,
        stderr: result && result.stderr ? String(result.stderr).trim().slice(0, 500) : ''
      })
    }
    const value = parseStats(stdout, serverId)
    cache.set(serverId, { at: Date.now(), value })
    return value
  }

  const drop = (payload) => {
    const serverId = payload && typeof payload.serverId === 'string' ? payload.serverId.trim() : ''
    if (serverId) cache.delete(serverId)
    else cache.clear()
    return { ok: true }
  }

  return { stats, drop }
}

export function install(hub, services) {
  const system = createSystem(hub, services)
  services.system = system
  hub.rpc('system.stats', (payload) => system.stats(payload || {}))
  hub.rpc('system.drop', (payload) => system.drop(payload || {}))
}
