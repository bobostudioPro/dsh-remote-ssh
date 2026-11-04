// dsh-remote-ssh — JSON 持久化（host-core）
//
// 设计要点：
//   1) 原子写：先写 `<file>.<pid>.<seq>.tmp`，成功后 rename 覆盖，避免半截文件。
//   2) 同步落盘：数据量都很小（servers/quick/transfers），同步写天然串行，不会出现
//      两个模块交错写同一份 JSON 的竞态；写失败只记日志、内存态保留，不抛异常。
//   3) 读缓存：按 mtime + size 校验，外部（测试脚本 / 手工编辑）改过文件会自动重读。
//   4) watch：写入后同步通知订阅者（客户端刷新走 SSE，宿主内部解耦用这个）。
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const SPECS = {
  servers: { file: 'ssh-servers.json', fallback: () => ({ servers: [] }) },
  quick: { file: 'quick-commands.json', fallback: () => ({ commands: [] }) },
  transfers: { file: 'transfers.json', fallback: () => ({ transfers: [] }) }
}

const ALIASES = {
  server: 'servers',
  'ssh-servers': 'servers',
  sshservers: 'servers',
  'ssh-server': 'servers',
  quick: 'quick',
  'quick-command': 'quick',
  'quick-commands': 'quick',
  quickcommands: 'quick',
  transfer: 'transfers',
  'transfer-history': 'transfers'
}

function normalizeName(name) {
  const raw = String(name === undefined || name === null ? '' : name)
    .trim()
    .toLowerCase()
  if (!raw) throw new Error('store: name 不能为空')
  const noExt = raw.endsWith('.json') ? raw.slice(0, -5) : raw
  return ALIASES[noExt] || noExt
}

function specFor(name) {
  const key = normalizeName(name)
  const spec = SPECS[key]
  if (spec) return { key, file: spec.file, fallback: spec.fallback }
  return { key, file: key.replace(/[^a-z0-9._-]+/g, '_') + '.json', fallback: () => ({}) }
}

function cloneFallback(fallback) {
  try {
    return JSON.parse(JSON.stringify(fallback))
  } catch {
    return fallback
  }
}

export function createStore(hub) {
  const dir = hub.dataDir
  const cache = new Map()
  const watchers = new Map()
  let tmpSeq = 0

  try {
    mkdirSync(dir, { recursive: true })
  } catch (error) {
    hub.log('error', 'store 数据目录创建失败：' + dir + ' — ' + String((error && error.message) || error))
  }

  const fileOf = (spec) => join(dir, spec.file)

  const notify = (key, value) => {
    const set = watchers.get(key)
    if (!set || set.size === 0) return
    for (const cb of set) {
      try {
        cb(value, key)
      } catch (error) {
        hub.log('warn', 'store.watch 回调抛错（' + key + '）：' + String((error && error.message) || error))
      }
    }
  }

  const statOf = (file) => {
    try {
      return statSync(file)
    } catch {
      return null
    }
  }

  const fallbackOf = (spec, fallback) => {
    const base = fallback !== undefined ? fallback : spec.fallback()
    return base === undefined ? {} : base
  }

  /**
   * 读取并解析。命中内存缓存时直接返回同一对象（宿主内部模块共享可变视图，
   * 修改后必须 write 才会落盘）。
   */
  const read = (name, fallback) => {
    const spec = specFor(name)
    const file = fileOf(spec)
    const stat = statOf(file)
    const cached = cache.get(spec.key)

    if (cached) {
      // 从未落盘过（文件还不存在）→ 内存态就是唯一事实
      if (!stat && !cached.persisted) return cached.value
      if (stat && cached.persisted && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        return cached.value
      }
    }

    if (!stat) {
      const value = fallbackOf(spec, fallback)
      cache.set(spec.key, { value, mtimeMs: 0, size: 0, persisted: false })
      return value
    }

    let text
    try {
      text = readFileSync(file, 'utf8')
    } catch (error) {
      hub.log('error', 'store 读取失败：' + file + ' — ' + String((error && error.message) || error))
      const value = fallbackOf(spec, fallback)
      cache.set(spec.key, { value, mtimeMs: 0, size: 0, persisted: false })
      return value
    }

    let parsed
    try {
      parsed = text.trim() ? JSON.parse(text) : fallbackOf(spec, fallback)
    } catch (error) {
      hub.log('error', 'store JSON 解析失败，已备份并重置：' + file + ' — ' + String((error && error.message) || error))
      try {
        renameSync(file, file + '.corrupt-' + Date.now())
      } catch {
        /* 备份失败无所谓，下面照样返回 fallback */
      }
      const value = fallbackOf(spec, fallback)
      cache.set(spec.key, { value, mtimeMs: 0, size: 0, persisted: false })
      notify(spec.key, value)
      return value
    }

    cache.set(spec.key, { value: parsed, mtimeMs: stat.mtimeMs, size: stat.size, persisted: true })
    return parsed
  }

  /** 原子写；返回是否真正落盘（失败不抛，调用方逻辑不受影响）。 */
  const write = (name, value) => {
    const spec = specFor(name)
    const file = fileOf(spec)
    const snapshot = value === undefined ? null : value
    let ok = true
    let tmp = null

    try {
      mkdirSync(dir, { recursive: true })
      tmp = file + '.' + process.pid + '.' + ++tmpSeq + '.tmp'
      writeFileSync(tmp, JSON.stringify(snapshot, null, 2), 'utf8')
      renameSync(tmp, file)
      const stat = statOf(file)
      cache.set(spec.key, {
        value: snapshot,
        mtimeMs: stat ? stat.mtimeMs : 0,
        size: stat ? stat.size : 0,
        persisted: true
      })
    } catch (error) {
      ok = false
      if (tmp) {
        try {
          unlinkSync(tmp)
        } catch {
          /* 忽略 */
        }
      }
      cache.set(spec.key, { value: snapshot, mtimeMs: 0, size: 0, persisted: false })
      hub.log('error', 'store 写入失败：' + file + ' — ' + String((error && error.message) || error))
    }

    notify(spec.key, snapshot)
    return ok
  }

  /** update(name, fn, fallback)：fn 收到当前值；返回 undefined 视为原地修改。 */
  const update = (name, fn, fallback) => {
    if (typeof fn !== 'function') throw new Error('store.update: fn 必须是函数')
    const current = read(name, fallback)
    const next = fn(current)
    const value = next === undefined ? current : next
    write(name, value)
    return value
  }

  const watch = (name, cb) => {
    if (typeof cb !== 'function') return () => {}
    const key = specFor(name).key
    let set = watchers.get(key)
    if (!set) {
      set = new Set()
      watchers.set(key, set)
    }
    set.add(cb)
    return () => {
      const target = watchers.get(key)
      if (!target) return
      target.delete(cb)
      if (target.size === 0) watchers.delete(key)
    }
  }

  const remove = (name) => {
    const spec = specFor(name)
    cache.delete(spec.key)
    try {
      unlinkSync(fileOf(spec))
    } catch {
      /* 不存在即成功 */
    }
    return true
  }

  return {
    dir,
    path: (name) => fileOf(specFor(name)),
    read,
    write,
    update,
    watch,
    remove,
    /** 已知集合名，便于别的模块做遍历/枚举。 */
    names: () => Object.keys(SPECS),
    defaultFor: (name) => cloneFallback(specFor(name).fallback())
  }
}

export function install(hub, services) {
  services.store = createStore(hub)
  hub.log('info', 'store 就绪：' + hub.dataDir)
}
