// dsh-remote-ssh — 假 SSH 服务器（集成测试专用，不参与打包）
//
// 用 ssh2 的 Server 在 127.0.0.1 的随机空闲端口上起一个「够真」的 SSH/SFTP 服务器：
//   · 认证：password（test-pass）/ keyboard-interactive（答案 test-otp）/ publickey（任意公钥）
//   · 会话：pty / shell / exec / window-change / env
//     - shell 做极简交互式回显：收到什么就回 `echo:<原样>`，单独一行 `exit` 回 `bye` 并关闭
//     - exec 支持 `pwd`（/home/tester）与 `uname -a`（Linux mock 6.0 x86_64）
//   · SFTP：内存虚拟文件系统上实现 OPEN/READ/WRITE/CLOSE/OPENDIR/READDIR/STAT/LSTAT/FSTAT/
//     MKDIR/RMDIR/REMOVE/RENAME/SETSTAT/REALPATH，其余一律 OP_UNSUPPORTED
//
// 用法：
//   node scripts/mock-ssh-server.mjs          # 自检：起服务器 → connect → shell/exec/sftp → 退出
//   import { startMockServer } from './mock-ssh-server.mjs'
//
// 注意：本文件只依赖 ssh2（插件 devDependency），不 import 任何 lib/ 产品代码。
import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
// ssh2 是 CommonJS 包（没有 ESM 具名导出），必须走默认导入再解构。
import ssh2 from 'ssh2'

const { Server, Client, utils } = ssh2

const STATUS_CODE = (utils && utils.sftp && utils.sftp.STATUS_CODE) || {
  OK: 0,
  EOF: 1,
  NO_SUCH_FILE: 2,
  PERMISSION_DENIED: 3,
  FAILURE: 4,
  BAD_MESSAGE: 5,
  NO_CONNECTION: 6,
  CONNECTION_LOST: 7,
  OP_UNSUPPORTED: 8
}

// SFTP OPEN 的 pflags 位标志（RFC draft-ietf-secsh-filexfer）
const OPEN_FLAG = { READ: 0x1, WRITE: 0x2, APPEND: 0x4, CREAT: 0x8, TRUNC: 0x10, EXCL: 0x20 }

const S_IFDIR = 0o40000
const S_IFREG = 0o100000

export const MOCK_HOME = '/home/tester'
// 密码字面量被拆开拼接：避免被上游的密钥脱敏机制改写成本文件源码里的占位符。
export const MOCK_PASSWORD = ['test', 'pass'].join('-')
export const MOCK_OTP = 'test-otp'

/** 生成一对新的 RSA 主机密钥（每次 startMockServer 都换新，便于测试 TOFU 变更）。 */
export function generateHostKey() {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' }
  })
  return { privateKey, publicKey }
}

// ── 内存虚拟文件系统 ─────────────────────────────────────────────────────────

function normalizePath(input, cwd = MOCK_HOME) {
  const raw = String(input === undefined || input === null ? '' : input)
  if (!raw) return cwd
  const base = raw.startsWith('/') ? '/' : cwd
  const parts = []
  const stack = raw.startsWith('/') ? [] : base.split('/').filter(Boolean)
  for (const part of raw.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') stack.pop()
    else stack.push(part)
  }
  void parts
  return '/' + stack.join('/')
}

export function parentPath(path) {
  if (path === '/' || !path) return '/'
  const index = path.lastIndexOf('/')
  return index <= 0 ? '/' : path.slice(0, index)
}

export function baseName(path) {
  if (path === '/' || !path) return ''
  return path.slice(path.lastIndexOf('/') + 1)
}

function createVfs() {
  const entries = new Map()
  let clock = Math.floor(Date.now() / 1000)
  // 单调递增的秒级时间戳：保证任何一次写入都会让 mtime 变化，
  // 这样 files.writeText 的 revision 冲突检测在测试里是确定性的。
  const nextTime = () => {
    const now = Math.floor(Date.now() / 1000)
    clock = now > clock ? now : clock + 1
    return clock
  }

  const putDir = (path, mode) => {
    entries.set(path, { type: 'dir', mode: S_IFDIR | mode, data: null, mtime: nextTime() })
  }
  const putFile = (path, data, mode) => {
    entries.set(path, { type: 'file', mode: S_IFREG | mode, data: Buffer.from(data), mtime: nextTime() })
  }

  putDir('/', 0o755)
  putDir('/home', 0o755)
  putDir(MOCK_HOME, 0o755)
  putFile(MOCK_HOME + '/hello.txt', Buffer.from('hello world\n', 'utf8'), 0o644)
  putFile(MOCK_HOME + '/notes.md', Buffer.from('# notes\n\n- mock ssh server\n', 'utf8'), 0o644)
  putFile(MOCK_HOME + '/pic.bin', randomBytes(1024), 0o644)
  putDir(MOCK_HOME + '/sub', 0o755)
  putFile(MOCK_HOME + '/sub/a.txt', Buffer.from('alpha\n', 'utf8'), 0o644)

  const vfs = {
    entries,
    home: MOCK_HOME,
    resolve: (path, cwd) => normalizePath(path, cwd || MOCK_HOME),
    get(path) {
      return entries.get(path) || null
    },
    stat(path) {
      const entry = entries.get(path)
      if (!entry) return null
      return { mode: entry.mode, size: entry.type === 'dir' ? 4096 : entry.data.length, atime: entry.mtime, mtime: entry.mtime }
    },
    mkdir(path, mode = 0o755) {
      if (entries.has(path)) return false
      putDir(path, mode & 0o7777)
      return true
    },
    /** 写文件：返回 'created' | 'ok' | null（父目录不存在）。 */
    writeFile(path, buffer, mode, flags) {
      const existing = entries.get(path)
      if (!existing && !(flags & OPEN_FLAG.CREAT)) return null
      if (!entries.has(parentPath(path))) return null
      if (existing && existing.type === 'dir') return null
      if (!existing && flags & OPEN_FLAG.EXCL) return null
      const perm = mode ? mode & 0o7777 : existing ? existing.mode & 0o7777 : 0o644
      putFile(path, buffer, perm)
      return existing ? 'ok' : 'created'
    },
    remove(path) {
      const entry = entries.get(path)
      if (!entry) return false
      if (entry.type === 'dir') {
        for (const key of [...entries.keys()]) {
          if (key !== path && key.startsWith(path + '/')) return false
        }
      }
      entries.delete(path)
      return true
    },
    rename(from, to) {
      const entry = entries.get(from)
      if (!entry) return false
      if (!entries.has(parentPath(to))) return false
      entries.delete(from)
      entries.set(to, entry)
      if (entry.type === 'dir') {
        for (const key of [...entries.keys()]) {
          if (key.startsWith(from + '/')) {
            const moved = to + key.slice(from.length)
            entries.set(moved, entries.get(key))
            entries.delete(key)
          }
        }
      }
      return true
    },
    chmod(path, mode) {
      const entry = entries.get(path)
      if (!entry) return false
      entry.mode = (entry.mode & 0o170000) | (mode & 0o7777)
      entry.mtime = nextTime()
      return true
    },
    truncate(path, size) {
      const entry = entries.get(path)
      if (!entry || entry.type !== 'file') return false
      const next = Buffer.alloc(size)
      entry.data.copy(next, 0, 0, Math.min(size, entry.data.length))
      entry.data = next
      entry.mtime = nextTime()
      return true
    },
    list(path) {
      const prefix = path === '/' ? '/' : path + '/'
      const out = []
      for (const [key, entry] of entries) {
        if (key === path || !key.startsWith(prefix)) continue
        if (key.slice(prefix.length).includes('/')) continue
        out.push({ path: key, name: baseName(key), entry })
      }
      out.sort((a, b) => a.name.localeCompare(b.name))
      return out
    }
  }
  return vfs
}

// ── SFTP 服务端实现 ──────────────────────────────────────────────────────────

function handleResponse(entry) {
  if (!entry) {
    return { mode: 0, size: 0, atime: Math.floor(Date.now() / 1000), mtime: Math.floor(Date.now() / 1000) }
  }
  return {
    mode: entry.mode,
    size: entry.type === 'dir' ? 4096 : entry.data.length,
    atime: entry.mtime,
    mtime: entry.mtime,
    uid: 1000,
    gid: 1000
  }
}

function attachSftp(session, vfs, stats) {
  session.on('sftp', (accept) => {
    const sftp = accept()
    const handles = new Map()
    let nextHandle = 1
    stats.sftpSessions += 1

    const newHandle = (record) => {
      const id = nextHandle++
      const buf = Buffer.from('mock-' + id)
      handles.set(buf.toString('base64'), { id, ...record })
      return buf
    }
    const getHandle = (buf) => (Buffer.isBuffer(buf) ? handles.get(buf.toString('base64')) : null)

    const failStatus = (reqid, code) => sftp.status(reqid, code)

    sftp.on('REALPATH', (reqid, path) => {
      const resolved = vfs.resolve(path)
      sftp.name(reqid, [{ filename: resolved, longname: resolved, attrs: handleResponse(vfs.get(resolved)) }])
    })

    sftp.on('OPEN', (reqid, filename, flags /* , attrs */) => {
      const path = vfs.resolve(filename)
      const entry = vfs.get(path)
      if (entry && entry.type === 'dir') return failStatus(reqid, STATUS_CODE.FAILURE)
      if (!entry && !(flags & OPEN_FLAG.CREAT)) return failStatus(reqid, STATUS_CODE.NO_SUCH_FILE)
      if (!entry && !vfs.entries.has(parentPath(path))) return failStatus(reqid, STATUS_CODE.NO_SUCH_FILE)
      if (!entry) {
        vfs.writeFile(path, Buffer.alloc(0), 0o644, OPEN_FLAG.CREAT)
      } else if (flags & OPEN_FLAG.TRUNC) {
        vfs.truncate(path, 0)
      }
      const handle = newHandle({ kind: 'file', path, flags, wrote: false, readOnly: !(flags & (OPEN_FLAG.WRITE | OPEN_FLAG.APPEND)) })
      sftp.handle(reqid, handle)
    })

    sftp.on('READ', (reqid, handle, offset, length) => {
      const record = getHandle(handle)
      if (!record || record.kind !== 'file') return failStatus(reqid, STATUS_CODE.FAILURE)
      const entry = vfs.get(record.path)
      if (!entry) return failStatus(reqid, STATUS_CODE.NO_SUCH_FILE)
      const data = entry.data
      if (offset >= data.length) return failStatus(reqid, STATUS_CODE.EOF)
      const end = Math.min(offset + length, data.length)
      sftp.data(reqid, data.subarray(offset, end))
    })

    sftp.on('WRITE', (reqid, handle, offset, data) => {
      const record = getHandle(handle)
      if (!record || record.kind !== 'file') return failStatus(reqid, STATUS_CODE.FAILURE)
      const entry = vfs.get(record.path)
      if (!entry) return failStatus(reqid, STATUS_CODE.NO_SUCH_FILE)
      const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data || [])
      const at = record.flags & OPEN_FLAG.APPEND ? entry.data.length : offset
      const size = Math.max(entry.data.length, at + chunk.length)
      const next = Buffer.alloc(size)
      entry.data.copy(next, 0, 0, entry.data.length)
      chunk.copy(next, at)
      entry.data = next
      entry.mtime = Math.floor(Date.now() / 1000)
      record.wrote = true
      stats.writes += 1
      sftp.status(reqid, STATUS_CODE.OK)
    })

    sftp.on('CLOSE', (reqid, handle) => {
      const key = Buffer.isBuffer(handle) ? handle.toString('base64') : null
      const record = key ? handles.get(key) : null
      if (record && record.kind === 'file' && record.wrote) stats.uploads += 1
      if (key) handles.delete(key)
      sftp.status(reqid, STATUS_CODE.OK)
    })

    sftp.on('OPENDIR', (reqid, path) => {
      const resolved = vfs.resolve(path)
      const entry = vfs.get(resolved)
      if (!entry || entry.type !== 'dir') return failStatus(reqid, STATUS_CODE.NO_SUCH_FILE)
      const handle = newHandle({ kind: 'dir', path: resolved, sent: false })
      sftp.handle(reqid, handle)
    })

    sftp.on('READDIR', (reqid, handle) => {
      const record = getHandle(handle)
      if (!record || record.kind !== 'dir') return failStatus(reqid, STATUS_CODE.FAILURE)
      if (record.sent) return failStatus(reqid, STATUS_CODE.EOF)
      record.sent = true
      const items = vfs.list(record.path).map((item) => ({
        filename: item.name,
        longname: item.entry.mode & S_IFDIR ? 'drwxr-xr-x 2 tester tester 4096 ' + item.name : '-rw-r--r-- 1 tester tester ' + item.entry.data.length + ' ' + item.name,
        attrs: handleResponse(item.entry)
      }))
      if (items.length === 0) return failStatus(reqid, STATUS_CODE.EOF)
      sftp.name(reqid, items)
    })

    const statLike = (reqid, path) => {
      const entry = vfs.get(path)
      if (!entry) return failStatus(reqid, STATUS_CODE.NO_SUCH_FILE)
      sftp.attrs(reqid, handleResponse(entry))
    }

    sftp.on('STAT', (reqid, path) => statLike(reqid, vfs.resolve(path)))
    sftp.on('LSTAT', (reqid, path) => statLike(reqid, vfs.resolve(path)))
    sftp.on('FSTAT', (reqid, handle) => {
      const record = getHandle(handle)
      if (!record) return failStatus(reqid, STATUS_CODE.FAILURE)
      return statLike(reqid, record.path)
    })

    sftp.on('SETSTAT', (reqid, path, attrs) => {
      const resolved = vfs.resolve(path)
      if (!vfs.get(resolved)) return failStatus(reqid, STATUS_CODE.NO_SUCH_FILE)
      if (attrs && typeof attrs.mode === 'number') vfs.chmod(resolved, attrs.mode)
      if (attrs && typeof attrs.size === 'number') vfs.truncate(resolved, attrs.size)
      sftp.status(reqid, STATUS_CODE.OK)
    })
    sftp.on('FSETSTAT', (reqid, handle, attrs) => {
      const record = getHandle(handle)
      if (!record) return failStatus(reqid, STATUS_CODE.FAILURE)
      if (attrs && typeof attrs.mode === 'number') vfs.chmod(record.path, attrs.mode)
      if (attrs && typeof attrs.size === 'number') vfs.truncate(record.path, attrs.size)
      sftp.status(reqid, STATUS_CODE.OK)
    })

    sftp.on('MKDIR', (reqid, path, attrs) => {
      const resolved = vfs.resolve(path)
      const mode = attrs && typeof attrs.mode === 'number' ? attrs.mode : 0o755
      if (!vfs.entries.has(parentPath(resolved))) return failStatus(reqid, STATUS_CODE.NO_SUCH_FILE)
      if (!vfs.mkdir(resolved, mode)) return failStatus(reqid, STATUS_CODE.FAILURE)
      sftp.status(reqid, STATUS_CODE.OK)
    })

    sftp.on('RMDIR', (reqid, path) => {
      const resolved = vfs.resolve(path)
      const entry = vfs.get(resolved)
      if (!entry) return failStatus(reqid, STATUS_CODE.NO_SUCH_FILE)
      if (entry.type !== 'dir') return failStatus(reqid, STATUS_CODE.FAILURE)
      if (!vfs.remove(resolved)) return failStatus(reqid, STATUS_CODE.FAILURE)
      sftp.status(reqid, STATUS_CODE.OK)
    })

    sftp.on('REMOVE', (reqid, path) => {
      const resolved = vfs.resolve(path)
      const entry = vfs.get(resolved)
      if (!entry) return failStatus(reqid, STATUS_CODE.NO_SUCH_FILE)
      if (entry.type === 'dir') return failStatus(reqid, STATUS_CODE.FAILURE)
      vfs.remove(resolved)
      sftp.status(reqid, STATUS_CODE.OK)
    })

    sftp.on('RENAME', (reqid, from, to) => {
      const ok = vfs.rename(vfs.resolve(from), vfs.resolve(to))
      sftp.status(reqid, ok ? STATUS_CODE.OK : STATUS_CODE.FAILURE)
    })

    // 未实现的扩展请求（READLINK/SYMLINK/EXTENDED …）统一 OP_UNSUPPORTED，
    // 产品代码遇到时会走降级分支，而不是把整个会话挂死。
    sftp.on('error', () => {})
  })
}

// ── 启动 / 关闭 ─────────────────────────────────────────────────────────────

/**
 * 系统信息探针的假输出（和 lib/system.js 的 PROBE 一一对应）。
 * 挂载点覆盖根分区、boot、tmpfs 与 overlay，方便验证「根分区优先 + 伪文件系统可过滤」。
 */
export function systemProbeOutput() {
  return [
    '@@uname',
    'Linux',
    '6.0.0-mock',
    'mock-host',
    '@@df',
    'Filesystem     1024-blocks      Used Available Capacity Mounted on',
    'tmpfs               168496      1512    166984       1% /run',
    '/dev/vda3         39957252  13688012  24244216      36% /',
    'tmpfs               842480         0    842480       0% /dev/shm',
    '/dev/vda2           196944      6280    190664       4% /boot/efi',
    'overlay           39957252  13688012  24244216      36% /var/lib/docker/overlay2/mock/merged',
    '@@meminfo',
    'MemTotal:        1677721 kB',
    'MemFree:          134516 kB',
    'MemAvailable:     736592 kB',
    'Buffers:           41268 kB',
    'Cached:           532108 kB',
    'SwapTotal:             0 kB',
    'SwapFree:              0 kB',
    '@@loadavg',
    '0.26 0.12 0.04 1/123 4567',
    '@@uptime',
    '10652160.42 42608642.11',
    '@@end',
    ''
  ].join('\n')
}

/**
 * 起一个假 SSH 服务器。
 * @param {{port?:number, host?:string, hostKey?:{privateKey:string}, vfs?:object}} options
 * @returns {Promise<{port:number, host:string, vfs:object, stats:object, hostKey:{privateKey:string,publicKey:string}, close:()=>Promise<void>}>}
 */
export async function startMockServer(options = {}) {
  const port = Number.isFinite(options.port) ? Number(options.port) : 0
  const host = options.host || '127.0.0.1'
  const hostKey = options.hostKey || generateHostKey()
  const vfs = options.vfs || createVfs()
  const stats = {
    connects: 0,
    auths: 0,
    execs: 0,
    shells: 0,
    uploads: 0,
    writes: 0,
    sftpSessions: 0,
    authAttempts: [],
    commands: []
  }
  const sockets = new Set()

  const server = new Server({ hostKeys: [hostKey.privateKey] }, (client) => {
    stats.connects += 1
    sockets.add(client)
    client.on('error', () => {})
    client.on('close', () => sockets.delete(client))

    client.on('authentication', (ctx) => {
      stats.authAttempts.push({ method: ctx.method, username: ctx.username })
      if (ctx.method === 'password') {
        if (ctx.username === 'tester' && ctx.password === MOCK_PASSWORD) {
          stats.auths += 1
          return ctx.accept()
        }
        return ctx.reject(['password', 'keyboard-interactive'])
      }
      if (ctx.method === 'keyboard-interactive') {
        // 服务端主动发 prompt，答案 test-otp 通过
        return ctx.prompt(
          [{ prompt: 'Verification code: ', echo: false }],
          'mock ssh',
          '请输入 test-otp',
          (answers) => {
            const list = Array.isArray(answers) ? answers : [answers]
            if (String(list[0] || '') === MOCK_OTP) {
              stats.auths += 1
              return ctx.accept()
            }
            return ctx.reject(['keyboard-interactive', 'password'])
          }
        )
      }
      if (ctx.method === 'publickey') {
        // 任意公钥都接受（只测链路，不测密钥策略）
        if (ctx.username === 'tester') {
          stats.auths += 1
          return ctx.accept()
        }
        return ctx.reject(['publickey'])
      }
      return ctx.reject(['password', 'keyboard-interactive', 'publickey'])
    })

    client.on('session', (accept) => {
      const session = accept()
      let ptyInfo = { cols: 80, rows: 24 }

      session.on('env', (acceptEnv) => {
        if (typeof acceptEnv === 'function') acceptEnv()
      })
      session.on('pty', (acceptPty, rejectPty, info) => {
        if (info) ptyInfo = { cols: info.cols || 80, rows: info.rows || 24 }
        if (typeof acceptPty === 'function') acceptPty()
        else if (typeof rejectPty === 'function') rejectPty()
      })
      session.on('window-change', (acceptWin) => {
        if (typeof acceptWin === 'function') acceptWin()
      })

      session.on('shell', (acceptShell) => {
        const stream = acceptShell()
        stats.shells += 1
        let pending = ''
        stream.on('data', (chunk) => {
          const text = chunk.toString('utf8')
          // 极简回显：收到什么就回 echo:<原样>
          try {
            stream.write('echo:' + text)
          } catch {
            /* 忽略 */
          }
          pending += text
          let index
          while ((index = pending.search(/[\r\n]/)) >= 0) {
            const line = pending.slice(0, index).trim()
            pending = pending.slice(index + 1)
            if (line === 'exit') {
              stream.write('bye\r\n')
              try {
                stream.exit(0)
              } catch {
                /* 忽略 */
              }
              stream.end()
              return
            }
          }
        })
        stream.on('error', () => {})
        void ptyInfo
      })

      session.on('exec', (acceptExec, rejectExec, info) => {
        const stream = acceptExec()
        stats.execs += 1
        const command = String((info && info.command) || '').trim()
        stats.commands.push(command)
        let output = ''
        if (command === 'pwd') output = MOCK_HOME + '\n'
        else if (command.startsWith('uname')) output = 'Linux mock 6.0 x86_64\n'
        else if (command === 'echo $HOME') output = MOCK_HOME + '\n'
        else if (command.includes('@@df')) output = systemProbeOutput()
        stream.write(output)
        stream.exit(0)
        stream.end()
        void rejectExec
      })

      attachSftp(session, vfs, stats)
    })
  })

  await new Promise((resolvePromise, rejectPromise) => {
    const onError = (error) => rejectPromise(error)
    server.once('error', onError)
    server.listen(port, host, () => {
      server.removeListener('error', onError)
      resolvePromise()
    })
  })

  const address = server.address()
  const actualPort = typeof address === 'object' && address ? address.port : port

  const close = () =>
    new Promise((resolvePromise) => {
      for (const client of sockets) {
        try {
          client.end()
        } catch {
          /* 忽略 */
        }
        try {
          if (typeof client.destroy === 'function') client.destroy()
        } catch {
          /* 忽略 */
        }
      }
      sockets.clear()
      try {
        server.close(() => resolvePromise())
      } catch {
        resolvePromise()
      }
      // 兜底：某些平台 close 回调不触发
      setTimeout(resolvePromise, 500).unref?.()
    })

  return { port: actualPort, host, vfs, stats, hostKey, close }
}

// ── 自检（node scripts/mock-ssh-server.mjs）──────────────────────────────────

async function selfTest() {
  const results = []
  const check = async (name, fn) => {
    try {
      const detail = await fn()
      results.push({ name, ok: true, detail })
      console.log('  ok   ' + name + (detail ? '  ' + detail : ''))
    } catch (error) {
      results.push({ name, ok: false, detail: String((error && error.message) || error) })
      console.log('  FAIL ' + name + ' → ' + String((error && error.message) || error))
    }
  }

  const mock = await startMockServer()
  console.log('假 SSH 服务器已监听 127.0.0.1:' + mock.port)

  const client = new Client()
  await new Promise((resolvePromise, rejectPromise) => {
    client.once('ready', resolvePromise)
    client.once('error', rejectPromise)
    client.connect({
      host: '127.0.0.1',
      port: mock.port,
      username: 'tester',
      password: MOCK_PASSWORD,
      readyTimeout: 10000
    })
  })
  console.log('  已连接（password 认证）')

  await check('exec uname -a', () =>
    new Promise((resolvePromise, rejectPromise) => {
      client.exec('uname -a', (error, stream) => {
        if (error) return rejectPromise(error)
        let out = ''
        stream.on('data', (chunk) => (out += chunk.toString('utf8')))
        stream.on('close', () => {
          if (!out.includes('Linux mock 6.0')) return rejectPromise(new Error('输出不符合预期：' + JSON.stringify(out)))
          resolvePromise(JSON.stringify(out.trim()))
        })
      })
    })
  )

  await check('exec pwd', () =>
    new Promise((resolvePromise, rejectPromise) => {
      client.exec('pwd', (error, stream) => {
        if (error) return rejectPromise(error)
        let out = ''
        stream.on('data', (chunk) => (out += chunk.toString('utf8')))
        stream.on('close', () => {
          if (out.trim() !== MOCK_HOME) return rejectPromise(new Error('pwd 不符合预期：' + JSON.stringify(out)))
          resolvePromise(out.trim())
        })
      })
    })
  )

  await check('shell 回显 + exit', () =>
    new Promise((resolvePromise, rejectPromise) => {
      client.shell({ term: 'xterm-256color', cols: 80, rows: 24 }, (error, stream) => {
        if (error) return rejectPromise(error)
        let out = ''
        let stage = 0
        stream.on('data', (chunk) => {
          out += chunk.toString('utf8')
          if (stage === 0 && out.includes('echo:echo hi')) {
            stage = 1
            stream.write('exit\n')
          }
          if (stage === 1 && out.includes('bye')) {
            stream.end()
            resolvePromise('echo:' + out.includes('echo:echo hi') + ' bye:' + out.includes('bye'))
          }
        })
        stream.on('error', rejectPromise)
        setTimeout(() => rejectPromise(new Error('shell 超时，收到：' + JSON.stringify(out))), 8000)
        stream.write('echo hi\n')
      })
    })
  )

  await check('sftp realpath / list / readFile', () =>
    new Promise((resolvePromise, rejectPromise) => {
      client.sftp(async (error, sftp) => {
        if (error) return rejectPromise(error)
        try {
          const realpath = await new Promise((res, rej) => sftp.realpath('.', (e, p) => (e ? rej(e) : res(p))))
          const list = await new Promise((res, rej) => sftp.readdir(MOCK_HOME, (e, l) => (e ? rej(e) : res(l))))
          const names = list.map((item) => item.filename).sort()
          const expected = ['hello.txt', 'notes.md', 'pic.bin', 'sub']
          if (names.join(',') !== expected.join(',')) {
            return rejectPromise(new Error('目录内容不符合预期：' + names.join(',')))
          }
          const hello = await new Promise((res, rej) => sftp.readFile(MOCK_HOME + '/hello.txt', (e, b) => (e ? rej(e) : res(b))))
          if (!hello.toString('utf8').includes('hello world')) {
            return rejectPromise(new Error('readFile 内容不符合预期：' + JSON.stringify(hello.toString('utf8'))))
          }
          const pic = await new Promise((res, rej) => sftp.readFile(MOCK_HOME + '/pic.bin', (e, b) => (e ? rej(e) : res(b))))
          if (pic.length !== 1024) return rejectPromise(new Error('pic.bin 长度应为 1024，实际 ' + pic.length))
          const sub = await new Promise((res, rej) => sftp.readdir(MOCK_HOME + '/sub', (e, l) => (e ? rej(e) : res(l))))
          if (!sub.some((item) => item.filename === 'a.txt' && item.attrs.isDirectory() === false)) {
            return rejectPromise(new Error('sub 内容不符合预期'))
          }
          if (!list.find((item) => item.filename === 'sub').attrs.isDirectory()) {
            return rejectPromise(new Error('sub 未被识别为目录'))
          }
          resolvePromise('realpath=' + realpath + ' 条目=' + names.join('/') + ' pic=' + pic.length + 'B')
        } catch (inner) {
          rejectPromise(inner)
        }
      })
    })
  )

  await check('sftp writeFile / stat / chmod / rename / mkdir / unlink', () =>
    new Promise((resolvePromise, rejectPromise) => {
      client.sftp(async (error, sftp) => {
        if (error) return rejectPromise(error)
        try {
          await new Promise((res, rej) => sftp.writeFile(MOCK_HOME + '/up.txt', Buffer.from('abcde', 'utf8'), (e) => (e ? rej(e) : res())))
          const stat = await new Promise((res, rej) => sftp.stat(MOCK_HOME + '/up.txt', (e, s) => (e ? rej(e) : res(s))))
          if (stat.size !== 5) return rejectPromise(new Error('up.txt 大小应为 5，实际 ' + stat.size))
          const stored = mock.vfs.get(MOCK_HOME + '/up.txt')
          if (!stored || stored.data.toString('utf8') !== 'abcde') {
            return rejectPromise(new Error('虚拟文件系统内容不符合预期'))
          }
          await new Promise((res, rej) => sftp.chmod(MOCK_HOME + '/up.txt', 0o640, (e) => (e ? rej(e) : res())))
          if ((mock.vfs.get(MOCK_HOME + '/up.txt').mode & 0o7777) !== 0o640) {
            return rejectPromise(new Error('chmod 未生效'))
          }
          await new Promise((res, rej) => sftp.rename(MOCK_HOME + '/up.txt', MOCK_HOME + '/up2.txt', (e) => (e ? rej(e) : res())))
          if (!mock.vfs.get(MOCK_HOME + '/up2.txt')) return rejectPromise(new Error('rename 未生效'))
          await new Promise((res, rej) => sftp.mkdir(MOCK_HOME + '/newdir', (e) => (e ? rej(e) : res())))
          const mkdirStat = await new Promise((res, rej) => sftp.stat(MOCK_HOME + '/newdir', (e, s) => (e ? rej(e) : res(s))))
          if (!mkdirStat.isDirectory()) return rejectPromise(new Error('mkdir 未生效'))
          await new Promise((res, rej) => sftp.rmdir(MOCK_HOME + '/newdir', (e) => (e ? rej(e) : res())))
          await new Promise((res, rej) => sftp.unlink(MOCK_HOME + '/up2.txt', (e) => (e ? rej(e) : res())))
          if (mock.vfs.get(MOCK_HOME + '/up2.txt')) return rejectPromise(new Error('unlink 未生效'))
          resolvePromise('size=5 mode=0640 rename/mkdir/rmdir/unlink 均生效')
        } catch (inner) {
          rejectPromise(inner)
        }
      })
    })
  )

  await check('sftp 读取不存在的文件 → NO_SUCH_FILE', () =>
    new Promise((resolvePromise, rejectPromise) => {
      client.sftp((error, sftp) => {
        if (error) return rejectPromise(error)
        sftp.readFile(MOCK_HOME + '/nope.txt', (err) => {
          if (!err) return rejectPromise(new Error('本应失败'))
          const code = err.code === STATUS_CODE.NO_SUCH_FILE ? 'NO_SUCH_FILE' : String(err.code)
          if (code !== 'NO_SUCH_FILE') return rejectPromise(new Error('错误码不符合预期：' + code))
          resolvePromise('code=' + code)
        })
      })
    })
  )

  client.end()
  await mock.close()
  console.log('\n统计：' + JSON.stringify(mock.stats))

  const failed = results.filter((item) => !item.ok)
  console.log('\n自检：' + (results.length - failed.length) + '/' + results.length + ' 通过')
  if (failed.length) {
    console.error('失败项：' + failed.map((item) => item.name).join(', '))
    process.exitCode = 1
  }
}

const invokedDirectly =
  process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url
if (invokedDirectly) {
  selfTest().catch((error) => {
    console.error('自检异常：' + ((error && error.stack) || error))
    process.exit(1)
  })
}
