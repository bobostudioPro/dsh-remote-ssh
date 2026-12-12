// dsh-remote-ssh — 远程文件操作 RPC（归属：host-files）
//
// 端点（docs/CONTRACT.md §6.3）：
//   files.home / list / stat / mkdir / rename / move / remove / chmod
//   files.search / readText / writeText
//
// 所有远程路径都是 POSIX 字符串；SFTP 通过 services.ssh.withSftp() 取得，
// 并且在调用时才读取 services.ssh（装配顺序上 sftp/files 在 ssh 之后，但这里仍容错）。
import { fail } from './util.js'
import {
  baseNameRemote,
  joinRemote,
  mapFsError,
  normalizeRemote,
  parentRemote,
  wrapSftp
} from './sftp.js'

const MAX_TEXT_BYTES = 5 * 1024 * 1024
const SEARCH_MAX_RESULTS = 500
const SEARCH_MAX_SCAN = 30000
const SEARCH_MAX_DEPTH = 12
const SEARCH_CONCURRENCY = 4
const REMOVE_MAX_DEPTH = 64
/**
 * 删除时的并发度。SFTP 的请求按 reqid 多路复用，同一个会话里可以同时挂多个
 * UNLINK/RMDIR；串行删 200 个文件 = 200 次 RTT（100ms 链路就是 20 秒），
 * 并发 8 之后同样的目录只需 ~25 批。
 */
const REMOVE_CONCURRENCY = 8

// ── 参数 / 服务访问 ────────────────────────────────────────────────────────

function sshService(services) {
  const ssh = services && services.ssh
  if (!ssh || typeof ssh.withSftp !== 'function') {
    throw fail('ssh/not-connected', 'SSH 服务尚未就绪（ssh 模块可能装配失败）')
  }
  return ssh
}

function requireServerId(payload) {
  const serverId = payload && payload.serverId
  if (typeof serverId !== 'string' || !serverId.trim()) {
    throw fail('input/invalid', '缺少 serverId')
  }
  return serverId
}

function requireString(payload, field) {
  const value = payload && payload[field]
  if (typeof value !== 'string' || !value.trim()) {
    throw fail('input/invalid', '缺少 ' + field)
  }
  return value
}

function requireStringArray(payload, field) {
  const value = payload && payload[field]
  if (!Array.isArray(value) || value.length === 0) {
    throw fail('input/invalid', '缺少 ' + field + '（非空数组）')
  }
  const out = []
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim()) {
      throw fail('input/invalid', field + ' 内含非法项')
    }
    out.push(item)
  }
  return out
}

/** 新建/重命名用：名字只能是单个路径段。 */
function validateName(name) {
  const raw = String(name === undefined || name === null ? '' : name)
  const trimmed = raw.trim()
  if (!trimmed) throw fail('input/invalid', '名称不能为空')
  if (/[\\/]/.test(trimmed)) throw fail('input/invalid', '名称不能包含路径分隔符', { name: raw })
  if (/[\u0000-\u001f]/.test(trimmed)) throw fail('input/invalid', '名称包含非法控制字符', { name: raw })
  if (trimmed === '.' || trimmed === '..') throw fail('input/invalid', '名称不能是 . 或 ..', { name: raw })
  if (trimmed.length > 255) throw fail('input/invalid', '名称过长（上限 255 字符）', { name: raw })
  return trimmed
}

function requireMode(payload) {
  const raw = payload && payload.mode
  const mode = Number(raw)
  if (!Number.isInteger(mode) || mode < 0 || mode > 0o7777) {
    throw fail('input/invalid', 'mode 必须是 0..0o7777 的整数', { mode: raw })
  }
  return mode
}

/**
 * 在 SFTP 会话内执行 fn。host-core 的 withSftp 负责建立/复用/关闭 SFTP 通道，
 * 这里只负责把异常收敛成契约错误码（pathHint 用于错误信息）。
 *
 * `marks` 可选：用来记录「排队等会话」的耗时（sessionAt - startAt），
 * 便于区分「协议往返慢」和「被同 serverId 的队列拖住」。
 */
async function runSftp(services, serverId, pathHint, fn, marks) {
  const ssh = sshService(services)
  try {
    return await ssh.withSftp(serverId, (raw) => {
      if (marks) marks.sessionAt = Date.now()
      return fn(wrapSftp(raw))
    })
  } catch (error) {
    throw mapFsError(error, pathHint)
  }
}

/** 统一的耗时日志：`files.mkdir 用时 12ms { path, ms, queueMs }`。 */
function logTiming(hub, label, started, extra) {
  const ms = Date.now() - started
  hub.log('info', label + ' 用时 ' + ms + 'ms', { ...(extra || {}), ms })
  return ms
}

/** 小并发池：同一个 SFTP 会话内最多同时跑 max 个请求。 */
function createLimiter(max) {
  let active = 0
  const waiting = []
  const pump = () => {
    if (active >= max || waiting.length === 0) return
    active += 1
    const task = waiting.shift()
    Promise.resolve()
      .then(task.fn)
      .then(
        (value) => {
          active -= 1
          task.resolve(value)
          pump()
        },
        (error) => {
          active -= 1
          task.reject(error)
          pump()
        }
      )
  }
  return (fn) =>
    new Promise((resolve, reject) => {
      waiting.push({ fn, resolve, reject })
      pump()
    })
}

async function resolveHome(services, serverId) {
  const ssh = sshService(services)
  // 优先用 host-core 的 getHome（内部 exec pwd，按连接缓存，未推导时会等它算完）。
  try {
    if (typeof ssh.getHome === 'function') {
      const home = await ssh.getHome(serverId)
      if (home) return normalizeRemote(String(home)) || '/'
    }
  } catch (error) {
    const mapped = mapFsError(error)
    // 未连接要如实抛给前端；其它（如 pwd 失败）继续走兜底。
    if (mapped.code.startsWith('ssh/')) throw mapped
  }
  try {
    const ready = await ssh.requireReady(serverId)
    const home = ready && ready.home ? String(ready.home) : ''
    if (home) return normalizeRemote(home) || '/'
  } catch (error) {
    const mapped = mapFsError(error)
    if (mapped.code.startsWith('ssh/')) throw mapped
  }
  // 兜底：部分实现可能没带 home，用 SFTP realpath('.') 反查。
  return runSftp(services, serverId, '.', async (sftp) => {
    const resolved = await sftp.realpath('.')
    return normalizeRemote(String(resolved || '/')) || '/'
  })
}

// ── Entry / modeString / revision ──────────────────────────────────────────

function statsIsDir(stats) {
  return !!(stats && typeof stats.isDirectory === 'function' && stats.isDirectory())
}

function statsIsLink(stats) {
  return !!(stats && typeof stats.isSymbolicLink === 'function' && stats.isSymbolicLink())
}

/** mode → '-rwxr-xr-x'；setuid/setgid/sticky 用 s/S、s/S、t/T 表示。 */
export function modeString(mode, type) {
  const value = Number(mode) || 0
  const head = type === 'dir' ? 'd' : type === 'link' ? 'l' : '-'
  const triplet = (shift, specialBit, specialOn, specialOff) => {
    const read = value & (0o4 << shift) ? 'r' : '-'
    const write = value & (0o2 << shift) ? 'w' : '-'
    let exec = value & (0o1 << shift) ? 'x' : '-'
    if (value & specialBit) exec = exec === 'x' ? specialOn : specialOff
    return read + write + exec
  }
  return (
    head +
    triplet(6, 0o4000, 's', 'S') +
    triplet(3, 0o2000, 's', 'S') +
    triplet(0, 0o1000, 't', 'T')
  )
}

export function revisionOf(size, mtimeMs) {
  const bytes = Number(size) || 0
  const ms = Math.round(Number(mtimeMs) || 0)
  return bytes + ':' + ms
}

/** ssh2 的 mtime/atime 是「秒」，契约里 Entry.mtime 用毫秒。 */
function toMs(seconds) {
  const value = Number(seconds)
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.round(value * 1000)
}

// ── 文件种类（与 client 的 fileKind 同一套语义，供列表图标 / 预览分流） ────

const IMAGE_EXT = new Set('png jpg jpeg gif webp bmp svg ico avif'.split(' '))
const VIDEO_EXT = new Set('mp4 webm mov mkv m4v ogv avi'.split(' '))
const AUDIO_EXT = new Set('mp3 wav ogg flac m4a aac opus'.split(' '))
const ARCHIVE_EXT = new Set('zip tar gz tgz bz2 xz 7z rar zst'.split(' '))
const TEXT_EXT = new Set(
  (
    'txt md markdown json jsonc yaml yml toml ini conf cfg env properties js mjs cjs jsx ts tsx ' +
    'vue svelte css scss sass less html htm xml svg sql sh bash zsh fish py rb php go rs java kt kts ' +
    'c h cc cpp hpp cs m mm swift lua pl r dart ex exs erl hs clj scala vim gitignore dockerfile ' +
    'makefile gradle lock csv tsv log diff patch tex proto graphql gql nginx service desktop ' +
    'editorconfig prettierrc eslintrc babelrc'
  ).split(' ')
)

/** 取小写扩展名；点开头或无扩展名时返回 ''。 */
export function fileExtOf(name) {
  const value = String(name || '')
  const index = value.lastIndexOf('.')
  if (index <= 0 || index === value.length - 1) return ''
  return value.slice(index + 1).toLowerCase()
}

/** 'dir' | 'image' | 'video' | 'audio' | 'archive' | 'text' | 'binary' */
export function fileKindOf(name, type) {
  if (type === 'dir') return 'dir'
  const ext = fileExtOf(name)
  if (IMAGE_EXT.has(ext)) return 'image'
  if (VIDEO_EXT.has(ext)) return 'video'
  if (AUDIO_EXT.has(ext)) return 'audio'
  if (ARCHIVE_EXT.has(ext)) return 'archive'
  if (TEXT_EXT.has(ext)) return 'text'
  return 'binary'
}

function buildEntry(name, path, stats) {
  const mode = Number(stats && stats.mode) || 0
  const type = statsIsDir(stats) ? 'dir' : statsIsLink(stats) ? 'link' : 'file'
  const size = Number(stats && stats.size) || 0
  const mtime = toMs(stats && stats.mtime)
  const kind = fileKindOf(name, type)
  return {
    name,
    path,
    type,
    size,
    mtime,
    mode: mode & 0o7777,
    modeString: modeString(mode, type),
    uid: Number(stats && stats.uid) || 0,
    gid: Number(stats && stats.gid) || 0,
    isSymlink: type === 'link',
    // revision 让客户端在 list/stat 阶段就能拼带 rev 的媒体 URL，命中缓存而不必先 readText。
    revision: revisionOf(size, mtime),
    kind,
    isText: kind === 'text'
  }
}

/** 给符号链接补 linkTarget（读不到就留空，不影响列表）。 */
async function fillLinkTargets(sftp, entries) {
  const links = entries.filter((entry) => entry.type === 'link')
  if (links.length === 0) return
  await Promise.all(
    links.map(async (entry) => {
      try {
        const target = await sftp.readlink(entry.path)
        if (target) entry.linkTarget = String(target)
      } catch {
        /* 无权限或有竞态时忽略 */
      }
    })
  )
}

function sortEntries(entries) {
  return entries.sort((a, b) => {
    const aDir = a.type === 'dir' ? 0 : 1
    const bDir = b.type === 'dir' ? 0 : 1
    if (aDir !== bDir) return aDir - bDir
    return a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' })
  })
}

/** 读当前内容用于 fs/conflict 的 details.current（过大则不读，只回体积信息）。 */
async function readCurrentText(sftp, path, existing, maxBytes) {
  const size = Number(existing && existing.size) || 0
  const revision = revisionOf(size, toMs(existing && existing.mtime))
  const current = {
    path,
    content: null,
    revision,
    size,
    mtime: toMs(existing && existing.mtime),
    encoding: 'utf8',
    truncated: false,
    tooLarge: size > maxBytes
  }
  if (size > maxBytes) return current
  try {
    const buffer = await sftp.readFile(path, maxBytes)
    current.content = stripBom(decodeUtf8(buffer))
    current.size = buffer.length
    current.truncated = false
  } catch (error) {
    current.readError = mapFsError(error, path).message
  }
  return current
}

function decodeUtf8(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer ?? ''))
  return buf.toString('utf8')
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

// ── 递归删除（remove 的目录分支） ─────────────────────────────────────────

/**
 * 删除一棵子树：目录先 readdir 一次拿到全部子项（attrs 已含 type/size，
 * 不再逐项 lstat），叶子 unlink、子目录递归，所有操作经 `run` 并发池
 * 限制在 REMOVE_CONCURRENCY 个在途请求，最后自底向上 rmdir。
 *
 * 单项失败不中断整体：记进 errors 继续删兄弟项，返回时由调用方决定
 * 该 path 算成功还是失败（部分失败也如实上报，不会中途整批抛错）。
 */
async function removeTree(sftp, path, depth, run, stats, errors) {
  if (depth > REMOVE_MAX_DEPTH) {
    errors.push({ path, error: fail('fs/forbidden', '目录层级过深，拒绝递归删除', { path }) })
    return
  }
  let entryStats
  try {
    entryStats = await run(() => sftp.lstat(path))
  } catch (error) {
    // 顶层不存在 → 直接当失败抛出去；深层（并发竞争）也记错误。
    if (depth === 0) throw error
    errors.push({ path, error })
    return
  }
  if (!statsIsDir(entryStats)) {
    try {
      await run(() => sftp.unlink(path))
      stats.entries += 1
    } catch (error) {
      errors.push({ path, error })
    }
    return
  }
  let items
  try {
    items = await run(() => sftp.list(path))
  } catch (error) {
    errors.push({ path, error })
    return
  }
  const errorsBefore = errors.length
  const children = (items || []).filter((item) => {
    const name = item && item.filename
    return name && name !== '.' && name !== '..'
  })
  await Promise.all(
    children.map(async (item) => {
      const childPath = joinRemote(path, item.filename)
      let childStats = item.attrs || item
      if (!childStats || !Number(childStats.mode) || !(Number(childStats.mode) & 0o170000)) {
        try {
          childStats = await run(() => sftp.lstat(childPath))
        } catch (error) {
          errors.push({ path: childPath, error })
          return
        }
      }
      // 符号链接不跟随：直接 unlink 链接本身，避免删到链接指向的目录。
      if (statsIsDir(childStats) && !statsIsLink(childStats)) {
        const childErrors = []
        await removeTree(sftp, childPath, depth + 1, run, stats, childErrors)
        errors.push(...childErrors)
        return
      }
      try {
        await run(() => sftp.unlink(childPath))
        stats.entries += 1
      } catch (error) {
        errors.push({ path: childPath, error })
      }
    })
  )
  // 子树里还有删不掉的东西时，rmdir 注定 ENOTEMPTY，直接跳过少一次往返。
  if (errors.length === errorsBefore) {
    try {
      await run(() => sftp.rmdir(path))
      stats.entries += 1
    } catch (error) {
      errors.push({ path, error })
    }
  }
}

function protectedReason(path, home) {
  const normalized = normalizeRemote(path)
  if (normalized === '/') return '拒绝删除根目录'
  if (normalized === '~' || normalized === normalizeRemote(home || '')) return '拒绝删除主目录'
  return ''
}

// ── 模块装配 ───────────────────────────────────────────────────────────────

export function install(hub, services) {
  hub.rpc('files.home', async (payload) => {
    const serverId = requireServerId(payload)
    const home = await resolveHome(services, serverId)
    return { home }
  })

  hub.rpc('files.list', async (payload) => {
    const started = Date.now()
    const marks = {}
    const serverId = requireServerId(payload)
    const home = await resolveHome(services, serverId)
    const requested = typeof payload.path === 'string' && payload.path.trim() ? payload.path : home
    const path = normalizeRemote(requested)
    const result = await runSftp(
      services,
      serverId,
      path,
      async (sftp) => {
        // stat 与 readdir 互不依赖，并发发出去只花一次往返；readdir 的 attrs
        // 已经带 mode/size/mtime，所以下面不再逐条 lstat（50 个条目 = 50 次 RTT 的元凶）。
        const [stats, list] = await Promise.all([sftp.stat(path), sftp.list(path)])
        if (!statsIsDir(stats)) {
          throw fail('fs/forbidden', '不是目录：' + path, { path })
        }
        const run = createLimiter(8)
        const entries = await Promise.all((list || []).filter((item) => item && item.filename && item.filename !== '.' && item.filename !== '..').map(async (item) => {
          const entryPath = joinRemote(path, item.filename)
          let attrs = item.attrs || item
          if (!attrs || !(Number(attrs.mode) & 0o170000)) attrs = await run(() => sftp.lstat(entryPath))
          return buildEntry(item.filename, entryPath, attrs)
        }))
        await fillLinkTargets(sftp, entries)
        sortEntries(entries)
        return {
          path,
          parent: path === '/' ? null : parentRemote(path),
          home,
          entries
        }
      },
      marks
    )
    const queueMs = marks.sessionAt ? marks.sessionAt - started : null
    logTiming(hub, 'files.list', started, { path, entries: result.entries.length, queueMs })
    return result
  })

  hub.rpc('files.stat', async (payload) => {
    const serverId = requireServerId(payload)
    const path = normalizeRemote(requireString(payload, 'path'))
    return runSftp(services, serverId, path, async (sftp) => {
      const stats = await sftp.lstat(path)
      const entry = buildEntry(baseNameRemote(path), path, stats)
      if (entry.type === 'link') await fillLinkTargets(sftp, [entry])
      return { entry }
    })
  })

  hub.rpc('files.mkdir', async (payload) => {
    const started = Date.now()
    const marks = {}
    const serverId = requireServerId(payload)
    const dir = normalizeRemote(requireString(payload, 'dir'))
    const name = validateName(requireString(payload, 'name'))
    const path = joinRemote(dir, name)
    await runSftp(
      services,
      serverId,
      path,
      async (sftp) => {
        // 正常路径只发一次 MKDIR（旧版先 stat 再 mkdir = 2 次往返）。
        try {
          await sftp.mkdir(path, 0o755)
          return true
        } catch (error) {
          const mapped = mapFsError(error, path)
          if (mapped.code !== 'fs/exists' && mapped.code !== 'fs/not-found' && Number(error && error.code) !== 4) throw mapped
          // SSH_FX_FAILURE 是通用错误码（多数服务端不区分 EEXIST），
          // 只有失败时才补一次 stat 判断是不是「同名已存在」，慢路径不影响正常创建。
          let existing = null
          try {
            existing = await sftp.stat(path)
          } catch {
            /* 仍然不存在 → 保留原始错误 */
          }
          if (existing) throw fail('fs/exists', '同名文件或目录已存在：' + path, { path })
          throw mapped
        }
      },
      marks
    )
    logTiming(hub, 'files.mkdir', started, { path, queueMs: marks.sessionAt ? marks.sessionAt - started : null })
    return { path }
  })

  hub.rpc('files.rename', async (payload) => {
    const started = Date.now()
    const serverId = requireServerId(payload)
    const from = normalizeRemote(requireString(payload, 'from'))
    const name = validateName(requireString(payload, 'name'))
    const target = joinRemote(parentRemote(from), name)
    if (target === from) return { path: from }
    await runSftp(services, serverId, from, async (sftp) => {
      let existing = null
      try {
        existing = await sftp.stat(target)
      } catch (error) {
        const mapped = mapFsError(error, target)
        if (mapped.code !== 'fs/not-found') throw mapped
      }
      if (existing) throw fail('fs/exists', '目标已存在，重命名不会覆盖：' + target, { path: target })
      await sftp.rename(from, target)
      return true
    })
    logTiming(hub, 'files.rename', started, { from, to: target })
    return { path: target }
  })

  hub.rpc('files.move', async (payload) => {
    const started = Date.now()
    const serverId = requireServerId(payload)
    const paths = requireStringArray(payload, 'paths')
    const toDir = normalizeRemote(requireString(payload, 'toDir'))
    const moved = []
    const failed = []
    await runSftp(services, serverId, toDir, async (sftp) => {
      // 顺序执行以避免不同源路径同名时竞争目标路径。
      const run = createLimiter(1)
      const results = await Promise.all(
        paths.map((rawFrom) =>
          run(async () => {
            const from = normalizeRemote(rawFrom)
            const target = joinRemote(toDir, baseNameRemote(from))
            if (target === from) return { from, to: target }
            try {
              let existing = null
              try {
                existing = await sftp.stat(target)
              } catch (error) {
                const mapped = mapFsError(error, target)
                if (mapped.code !== 'fs/not-found') throw mapped
              }
              if (existing) throw fail('fs/exists', '目标已存在，移动不会覆盖：' + target, { path: target })
              await sftp.rename(from, target)
              return { from, to: target }
            } catch (error) {
              const mapped = mapFsError(error, from)
              return { error: { path: from, code: mapped.code, message: mapped.message } }
            }
          })
        )
      )
      for (const result of results) {
        if (result && result.error) failed.push(result.error)
        else if (result) moved.push({ from: result.from, to: result.to })
      }
      return true
    })
    logTiming(hub, 'files.move', started, { paths: paths.length, moved: moved.length, failed: failed.length })
    return { moved, failed }
  })

  hub.rpc('files.remove', async (payload) => {
    const started = Date.now()
    const marks = {}
    const serverId = requireServerId(payload)
    const paths = requireStringArray(payload, 'paths')
    const home = await resolveHome(services, serverId)
    const removed = []
    const failed = []
    // 先做保护检查：根目录 / 主目录本身一律拒绝（整批里逐项判断）。
    const safe = []
    for (const rawPath of paths) {
      const reason = protectedReason(rawPath, home)
      if (reason) {
        failed.push({ path: rawPath, code: 'fs/forbidden', message: reason })
        continue
      }
      safe.push(normalizeRemote(rawPath))
    }
    let entries = 0
    if (safe.length) {
      await runSftp(
        services,
        serverId,
        safe[0],
        async (sftp) => {
          // 同一个会话内共享一个并发池：删多个顶层 path 时也不会退化成串行。
          const run = createLimiter(REMOVE_CONCURRENCY)
          for (const path of safe) {
            const stats = { entries: 0 }
            const errors = []
            try {
              await removeTree(sftp, path, 0, run, stats, errors)
            } catch (error) {
              errors.push({ path, error })
            }
            entries += stats.entries
            if (errors.length) {
              const first = errors[0]
              const mapped = mapFsError(first.error, first.path)
              failed.push({
                path,
                code: mapped.code,
                message:
                  errors.length > 1
                    ? mapped.message + '（另有 ' + (errors.length - 1) + ' 项失败）'
                    : mapped.message
              })
            } else {
              removed.push(path)
            }
          }
          return true
        },
        marks
      )
    }
    logTiming(hub, 'files.remove', started, {
      paths: paths.length,
      entries,
      removed: removed.length,
      failed: failed.length,
      queueMs: marks.sessionAt ? marks.sessionAt - started : null
    })
    if (failed.length) hub.log('warn', 'files.remove 失败 ' + failed.length + ' 项', failed.slice(0, 5))
    return { removed, failed }
  })

  hub.rpc('files.chmod', async (payload) => {
    const started = Date.now()
    const serverId = requireServerId(payload)
    const paths = requireStringArray(payload, 'paths')
    const mode = requireMode(payload)
    const changed = []
    const failed = []
    await runSftp(services, serverId, paths[0], async (sftp) => {
      const run = createLimiter(REMOVE_CONCURRENCY)
      const results = await Promise.all(
        paths.map((rawPath) =>
          run(async () => {
            const path = normalizeRemote(rawPath)
            try {
              await sftp.chmod(path, mode)
              return { path }
            } catch (error) {
              const mapped = mapFsError(error, path)
              return { error: { path, code: mapped.code, message: mapped.message } }
            }
          })
        )
      )
      for (const result of results) {
        if (result && result.error) failed.push(result.error)
        else if (result) changed.push(result.path)
      }
      return true
    })
    logTiming(hub, 'files.chmod', started, {
      paths: paths.length,
      changed: changed.length,
      failed: failed.length,
      mode: '0o' + mode.toString(8)
    })
    return { changed, failed }
  })

  hub.rpc('files.search', async (payload) => {
    const serverId = requireServerId(payload)
    const query = requireString(payload, 'query').trim()
    const started = Date.now()
    let baseDir
    if (typeof payload.dir === 'string' && payload.dir.trim()) {
      baseDir = normalizeRemote(payload.dir)
    } else {
      baseDir = await resolveHome(services, serverId)
    }
    const needle = query.toLowerCase()
    const results = []
    let scanned = 0
    let truncated = false
    let maxDepthHit = false

    await runSftp(services, serverId, baseDir, async (sftp) => {
      const rootStats = await sftp.stat(baseDir)
      if (!statsIsDir(rootStats)) {
        throw fail('fs/forbidden', '搜索起点不是目录：' + baseDir, { path: baseDir })
      }
      let level = [{ dir: baseDir, depth: 0 }]
      while (level.length && !truncated) {
        const nextLevel = []
        for (let index = 0; index < level.length; index += SEARCH_CONCURRENCY) {
          if (truncated) break
          const chunk = level.slice(index, index + SEARCH_CONCURRENCY)
          const lists = await Promise.all(
            chunk.map(async (node) => {
              try {
                return await sftp.list(node.dir)
              } catch {
                return null // 无权限 / 竞态：跳过该目录，不中断整次搜索
              }
            })
          )
          for (let spot = 0; spot < lists.length; spot += 1) {
            const list = lists[spot]
            if (!list) continue
            const node = chunk[spot]
            for (const item of list) {
              const name = item && item.filename
              if (!name || name === '.' || name === '..') continue
              scanned += 1
              if (scanned > SEARCH_MAX_SCAN) {
                truncated = true
                break
              }
              const itemPath = joinRemote(node.dir, name)
              const stats = item.attrs || item
              if (name.toLowerCase().includes(needle)) {
                results.push(buildEntry(name, itemPath, stats))
                if (results.length >= SEARCH_MAX_RESULTS) {
                  truncated = true
                  break
                }
              }
              if (statsIsDir(stats) && !statsIsLink(stats)) {
                if (node.depth + 1 > SEARCH_MAX_DEPTH) {
                  maxDepthHit = true
                } else {
                  nextLevel.push({ dir: itemPath, depth: node.depth + 1 })
                }
              }
            }
            if (truncated) break
          }
        }
        level = nextLevel
      }
      return true
    })

    sortEntries(results)
    const elapsed = Date.now() - started
    hub.log('info', 'files.search "' + query + '" → ' + results.length + ' 命中 / 扫描 ' + scanned + ' / ' + elapsed + 'ms')
    return { results, truncated, scanned, maxDepthHit, elapsed }
  })

  hub.rpc('files.readText', async (payload) => {
    const serverId = requireServerId(payload)
    const path = normalizeRemote(requireString(payload, 'path'))
    const maxBytes = Number.isFinite(Number(payload.maxBytes)) && Number(payload.maxBytes) > 0
      ? Math.min(Number(payload.maxBytes), MAX_TEXT_BYTES)
      : MAX_TEXT_BYTES
    return runSftp(services, serverId, path, async (sftp) => {
      let stats
      try {
        stats = await sftp.stat(path)
      } catch (error) {
        const mapped = mapFsError(error, path)
        if (mapped.code === 'fs/not-found') {
          throw fail('fs/not-found', '文件不存在：' + path, { path })
        }
        throw mapped
      }
      if (statsIsDir(stats)) {
        throw fail('fs/forbidden', '目标是目录，不能作为文本打开', { path })
      }
      const size = Number(stats.size) || 0
      if (size > maxBytes) {
        throw fail('fs/too-large', '文件超过 ' + Math.round(maxBytes / 1024 / 1024) + 'MB，无法在线编辑', {
          path,
          size,
          maxBytes
        })
      }
      const buffer = await sftp.readFile(path, maxBytes)
      // 二进制 sniff：.hosts/authorized_keys/id_* 等文件常常没有扩展名，不能只看文件名分流。
      // 含 NUL 字节的一律按二进制拒绝；UTF-8 替换字符超过 10% 也视为二进制。
      if (buffer.includes(0)) {
        throw fail('fs/binary', '二进制文件，不支持在线预览，请下载到本地打开', { path, size: buffer.length })
      }
      const decoded = decodeUtf8(buffer)
      if (decoded.length > 0) {
        let replacements = 0
        for (let i = 0; i < decoded.length; i += 1) if (decoded.charCodeAt(i) === 0xfffd) replacements += 1
        if (replacements / decoded.length > 0.1) {
          throw fail('fs/binary', '二进制文件，不支持在线预览，请下载到本地打开', { path, size: buffer.length })
        }
      }
      const content = stripBom(decoded)
      const mtime = toMs(stats.mtime)
      return {
        content,
        revision: revisionOf(buffer.length, mtime),
        size: buffer.length,
        mtime,
        encoding: 'utf8',
        truncated: false
      }
    })
  })

  hub.rpc('files.writeText', async (payload) => {
    const serverId = requireServerId(payload)
    const path = normalizeRemote(requireString(payload, 'path'))
    const content = typeof payload.content === 'string' ? payload.content : null
    if (content === null) throw fail('input/invalid', '缺少 content（字符串）')
    const force = payload.force === true
    const expected = payload.revision === undefined || payload.revision === null
      ? ''
      : String(payload.revision)
    const buffer = Buffer.from(content, 'utf8')
    if (buffer.length > MAX_TEXT_BYTES) {
      throw fail('fs/too-large', '内容超过 5MB，无法在线保存', { path, size: buffer.length, maxBytes: MAX_TEXT_BYTES })
    }
    return runSftp(services, serverId, path, async (sftp) => {
      let existing = null
      try {
        existing = await sftp.lstat(path)
      } catch (error) {
        const mapped = mapFsError(error, path)
        if (mapped.code !== 'fs/not-found') throw mapped
      }
      if (existing && statsIsDir(existing)) {
        throw fail('fs/forbidden', '目标是目录，不能写入', { path })
      }
      if (existing) {
        const currentRevision = revisionOf(existing.size, toMs(existing.mtime))
        if (!force && expected !== currentRevision) {
          const current = await readCurrentText(sftp, path, existing, MAX_TEXT_BYTES)
          throw fail('fs/conflict', '文件已经变化，请先对比再保存', { path, current, expected, actual: currentRevision })
        }
      }
      const mode = existing ? Number(existing.mode) & 0o7777 : 0o644
      await sftp.writeFile(path, buffer, mode)
      const stats = await sftp.stat(path)
      const size = Number(stats && stats.size) || buffer.length
      const mtime = toMs(stats && stats.mtime) || Date.now()
      hub.log('info', 'files.writeText ' + path + '（' + buffer.length + ' 字节）')
      return { revision: revisionOf(size, mtime), size, mtime }
    })
  })

  hub.log('info', 'files 模块就绪（files.* 共 11 个端点）')
}
