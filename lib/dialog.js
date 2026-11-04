// dsh-remote-ssh — Windows 系统对话框（归属：host-files）
//
// DSH 宿主是 Node 进程，没有 Electron 的 dialog；这里用「PowerShell + WinForms」
// 起一个 -STA 子进程弹原生对话框：
//   · 脚本写到临时 .ps1（UTF-8 BOM，中文不乱码）
//   · 选中结果写进临时 UTF-8 文件（不依赖控制台编码），Node 再读回来
//   · 用户取消 → 结果文件为空 → { path:null, cancelled:true }
//   · 15s~600s 超时，超时/卸载时 taskkill /T /F 清理进程树
//   · 任何失败 → throw hub.fail('dialog/failed', …)
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fail } from './util.js'

const MIN_TIMEOUT_MS = 15_000
const MAX_TIMEOUT_MS = 600_000
const DEFAULT_TIMEOUT_MS = 600_000
const MAX_WRITE_LOCAL_BYTES = 1024 * 1024 * 1024 // 1GiB，防止 base64 撑爆内存

/** 运行中的 PowerShell 子进程 + 临时目录，dispose 时统一清理。 */
const children = new Set()
let workDir = null
let disposed = false

function ensureWindows() {
  if (process.platform !== 'win32') {
    throw fail('dialog/failed', '系统对话框仅在 Windows 宿主可用（当前平台：' + process.platform + '）')
  }
}

function resolvePowerShell() {
  const candidates = []
  const root = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows'
  candidates.push(join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'))
  candidates.push('powershell.exe')
  candidates.push('pwsh.exe')
  for (const candidate of candidates) {
    if (candidate.includes('\\') && !existsSync(candidate)) continue
    return candidate
  }
  return 'powershell.exe'
}

async function getWorkDir() {
  if (disposed) throw fail('dialog/failed', '插件已卸载')
  if (!workDir) {
    workDir = await mkdtemp(join(tmpdir(), 'dsh-remote-ssh-dialog-'))
  }
  return workDir
}

/** PowerShell 单引号字符串转义。 */
function psQuote(text) {
  return "'" + String(text === undefined || text === null ? '' : text).replace(/'/g, "''") + "'"
}

/** 把 [{name, extensions}] 转成 WinForms 的 Filter 字符串。 */
export function buildFilter(filters) {
  const parts = []
  if (Array.isArray(filters)) {
    for (const item of filters) {
      if (!item || typeof item !== 'object') continue
      const label = String(item.name || '文件').replace(/\|/g, '/')
      const extensions = Array.isArray(item.extensions) ? item.extensions : []
      const patterns = []
      for (const extension of extensions) {
        const cleaned = String(extension || '')
          .replace(/[^0-9a-zA-Z.*]/g, '')
          .trim()
        if (!cleaned) continue
        patterns.push(cleaned.includes('*') ? cleaned : '*.' + cleaned)
      }
      if (patterns.length === 0) continue
      parts.push(label + ' (' + patterns.join('; ') + ')|' + patterns.join(';'))
    }
  }
  parts.push('所有文件 (*.*)|*.*')
  return parts.join('|')
}

function clampTimeout(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TIMEOUT_MS
  return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(n)))
}

function killTree(child) {
  try {
    if (process.platform === 'win32' && child.pid) {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true
      })
      killer.on('error', () => {})
      killer.unref()
    }
  } catch {
    /* 忽略 */
  }
  try {
    child.kill()
  } catch {
    /* 忽略 */
  }
}

/**
 * 跑一段 PowerShell 脚本，等它退出。
 * 超时 → 杀进程树并抛 dialog/failed（错误码区分超时/退出码）。
 */
async function runPowerShell(script, timeoutMs) {
  let scriptPath = ''
  try {
    const base = await getWorkDir()
    scriptPath = join(base, 'dialog-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.ps1')
    // UTF-8 BOM：Windows PowerShell 5.1 才能正确识别脚本里的中文
    const body = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(script, 'utf8')])
    await writeFile(scriptPath, body)
  } catch (error) {
    throw fail('dialog/failed', '无法准备对话框脚本：' + String((error && error.message) || error))
  }

  const exe = resolvePowerShell()
  return new Promise((resolvePromise, reject) => {
    let child
    try {
      child = spawn(
        exe,
        ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
      )
    } catch (error) {
      unlink(scriptPath).catch(() => {})
      reject(fail('dialog/failed', '无法启动 PowerShell：' + String((error && error.message) || error)))
      return
    }

    children.add(child)
    let timer = null
    const stderrChunks = []
    let settled = false
    const cleanup = () => {
      children.delete(child)
      if (child.stdout) child.stdout.destroy()
      if (child.stderr) child.stderr.destroy()
      unlink(scriptPath).catch(() => {})
    }
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      cleanup()
      fn(value)
    }

    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        if (stderrChunks.length < 64) stderrChunks.push(Buffer.from(chunk))
      })
    }
    if (child.stdout) child.stdout.on('data', () => {}) // 结果走文件，stdout 只丢弃
    child.on('error', (error) => {
      finish(reject, fail('dialog/failed', 'PowerShell 启动失败：' + String((error && error.message) || error)))
    })
    child.on('exit', (code, signal) => {
      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim()
      if (code === 0) {
        finish(resolvePromise, { code, stderr })
        return
      }
      const detail = stderr ? stderr.split(/\r?\n/).slice(0, 6).join(' | ') : ''
      finish(
        reject,
        fail(
          'dialog/failed',
          '对话框进程退出（code=' + code + (signal ? ', signal=' + signal : '') + '）' + (detail ? '：' + detail : ''),
          { code, signal, stderr: detail }
        )
      )
    })

    timer = setTimeout(() => {
      killTree(child)
      finish(
        reject,
        fail('dialog/failed', '对话框超时（' + Math.round(timeoutMs / 1000) + 's 未操作）', { timeoutMs })
      )
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
  })
}

/** 读取对话框结果文件；空 → 用户取消。 */
async function readDialogResult(outPath) {
  try {
    const text = await readFile(outPath, 'utf8')
    const trimmed = text.replace(/\u0000/g, '').trim()
    if (!trimmed) return { path: null, cancelled: true }
    return { path: trimmed, cancelled: false }
  } catch {
    return { path: null, cancelled: true }
  }
}

const PS_PROLOGUE = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Windows.Forms',
  '[System.Windows.Forms.Application]::EnableVisualStyles()',
  // 0×0 透明 owner 窗口：保证对话框弹到前台而不是躲在主窗口后面
  '$owner = New-Object System.Windows.Forms.Form',
  "$owner.Text = 'dsh-remote-ssh'",
  '$owner.ShowInTaskbar = $false',
  '$owner.Opacity = 0',
  '$owner.Width = 1',
  '$owner.Height = 1',
  "$owner.StartPosition = 'CenterScreen'",
  '$owner.TopMost = $true',
  '$owner.Show()'
].join('\r\n')

const PS_EPILOGUE = [
  'try { $owner.Close() } catch { }',
  '$owner.Dispose()'
].join('\r\n')

/** 拼出最终 .ps1 文本（prologue + body + epilogue，OUT_PATH 占位符替换成真实结果路径）。 */
function buildDialogScript(scriptBody, outPath) {
  const script = [PS_PROLOGUE, scriptBody, PS_EPILOGUE].join('\r\n')
  return script.replace(/\{OUT_PATH\}/g, psQuote(outPath))
}

async function showDialog(scriptBody, timeoutMs) {
  const base = await getWorkDir()
  const outPath = join(base, 'result-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.txt')
  const finalScript = buildDialogScript(scriptBody, outPath)
  try {
    await runPowerShell(finalScript, timeoutMs)
    return await readDialogResult(outPath)
  } finally {
    unlink(outPath).catch(() => {})
  }
}

// ── 三个对话框 ─────────────────────────────────────────────────────────────

function scriptSaveFile({ title, defaultName, filter }) {
  const safeName = String(defaultName || '').replace(/["\\\r\n]/g, '').slice(0, 200)
  return [
    '$dialog = New-Object System.Windows.Forms.SaveFileDialog',
    '$dialog.Title = ' + psQuote(title || '另存为'),
    safeName ? '$dialog.FileName = ' + psQuote(safeName) : '',
    '$dialog.Filter = ' + psQuote(filter),
    '$dialog.FilterIndex = 1',
    '$dialog.InitialDirectory = ' + psQuote(process.env.USERPROFILE || ''),
    '$dialog.OverwritePrompt = $true',
    '$dialog.AddExtension = $true',
    '$dialog.ValidateNames = $true',
    '$dialog.RestoreDirectory = $true',
    '$result = $dialog.ShowDialog($owner)',
    'if ($result -eq [System.Windows.Forms.DialogResult]::OK) {',
    '  [System.IO.File]::WriteAllText({OUT_PATH}, $dialog.FileName, (New-Object System.Text.UTF8Encoding($false)))',
    '}',
    '$dialog.Dispose()'
  ]
    .filter(Boolean)
    .join('\r\n')
}

function scriptPickFile({ title, filter }) {
  return [
    '$dialog = New-Object System.Windows.Forms.OpenFileDialog',
    '$dialog.Title = ' + psQuote(title || '选择文件'),
    '$dialog.Filter = ' + psQuote(filter),
    '$dialog.FilterIndex = 1',
    '$dialog.InitialDirectory = ' + psQuote(process.env.USERPROFILE || ''),
    '$dialog.Multiselect = $false',
    '$dialog.CheckFileExists = $true',
    '$dialog.CheckPathExists = $true',
    '$dialog.RestoreDirectory = $true',
    '$result = $dialog.ShowDialog($owner)',
    'if ($result -eq [System.Windows.Forms.DialogResult]::OK) {',
    '  [System.IO.File]::WriteAllText({OUT_PATH}, $dialog.FileName, (New-Object System.Text.UTF8Encoding($false)))',
    '}',
    '$dialog.Dispose()'
  ].join('\r\n')
}

function scriptPickDirectory({ title }) {
  return [
    '$dialog = New-Object System.Windows.Forms.FolderBrowserDialog',
    '$dialog.Description = ' + psQuote(title || '选择目录'),
    '$dialog.ShowNewFolderButton = $true',
    '$dialog.SelectedPath = ' + psQuote(process.env.USERPROFILE || ''),
    '$result = $dialog.ShowDialog($owner)',
    'if ($result -eq [System.Windows.Forms.DialogResult]::OK) {',
    '  [System.IO.File]::WriteAllText({OUT_PATH}, $dialog.SelectedPath, (New-Object System.Text.UTF8Encoding($false)))',
    '}',
    '$dialog.Dispose()'
  ].join('\r\n')
}

// ── 模块装配 ───────────────────────────────────────────────────────────────

export function install(hub, services) {
  void services

  hub.rpc('dialog.saveFile', async (payload = {}) => {
    ensureWindows()
    const result = await showDialog(
      scriptSaveFile({
        title: typeof payload.title === 'string' ? payload.title : '另存为',
        defaultName: typeof payload.defaultName === 'string' ? payload.defaultName : 'untitled.txt',
        filter: buildFilter(payload.filters)
      }),
      clampTimeout(payload.timeoutMs)
    )
    if (result.cancelled) return { path: null, cancelled: true }
    return { path: result.path, cancelled: false }
  })

  hub.rpc('dialog.pickFile', async (payload = {}) => {
    ensureWindows()
    const result = await showDialog(
      scriptPickFile({
        title: typeof payload.title === 'string' ? payload.title : '选择文件',
        filter: buildFilter(payload.filters)
      }),
      clampTimeout(payload.timeoutMs)
    )
    if (result.cancelled) return { path: null, cancelled: true }
    return { path: result.path, cancelled: false }
  })

  hub.rpc('dialog.pickDirectory', async (payload = {}) => {
    ensureWindows()
    const result = await showDialog(
      scriptPickDirectory({ title: typeof payload.title === 'string' ? payload.title : '选择目录' }),
      clampTimeout(payload.timeoutMs)
    )
    if (result.cancelled) return { path: null, cancelled: true }
    return { path: result.path, cancelled: false }
  })

  hub.rpc('dialog.reveal', async (payload = {}) => {
    ensureWindows()
    const raw = typeof payload.path === 'string' ? payload.path.trim() : ''
    if (!raw) throw fail('input/invalid', '缺少 path')
    const target = resolve(raw)
    let exists = false
    try {
      await stat(target)
      exists = true
    } catch (error) {
      if (error && error.code !== 'ENOENT') exists = true // 权限等其它错误：交给 explorer 自己报
    }
    if (!exists) throw fail('dialog/failed', '本地路径不存在：' + target, { path: target })
    // explorer.exe 的 /select 需要「参数粘在一起」的写法：/select,"C:\path"
    const args = ['/select,' + '"' + target + '"']
    await new Promise((resolvePromise, reject) => {
      let child
      try {
        child = spawn('explorer.exe', args, {
          windowsVerbatimArguments: true,
          detached: true,
          stdio: 'ignore'
        })
      } catch (error) {
        reject(fail('dialog/failed', '无法启动资源管理器：' + String((error && error.message) || error)))
        return
      }
      child.once('error', (error) => {
        reject(fail('dialog/failed', '无法启动资源管理器：' + String((error && error.message) || error)))
      })
      child.once('spawn', () => {
        child.unref()
        resolvePromise()
      })
    })
    return { ok: true }
  })

  hub.rpc('dialog.writeLocal', async (payload = {}) => {
    const rawPath = typeof payload.path === 'string' ? payload.path.trim() : ''
    if (!rawPath) throw fail('input/invalid', '缺少 path')
    const target = resolve(rawPath)
    const base64 = typeof payload.contentBase64 === 'string' ? payload.contentBase64 : ''
    const estimated = Math.floor((base64.length * 3) / 4)
    if (estimated > MAX_WRITE_LOCAL_BYTES) {
      throw fail('dialog/failed', '文件过大（' + estimated + ' 字节），无法写入本地', {
        path: target,
        size: estimated,
        maxBytes: MAX_WRITE_LOCAL_BYTES
      })
    }
    let buffer
    try {
      buffer = Buffer.from(base64, 'base64')
    } catch (error) {
      throw fail('dialog/failed', 'contentBase64 不是合法 base64：' + String((error && error.message) || error))
    }
    try {
      await mkdir(dirname(target), { recursive: true })
      await writeFile(target, buffer)
    } catch (error) {
      throw fail('dialog/failed', '写入本地文件失败：' + String((error && error.message) || error), {
        path: target,
        native: error && error.code
      })
    }
    hub.log('info', 'dialog.writeLocal ' + target + '（' + buffer.length + ' 字节）')
    return { ok: true, path: target }
  })

  hub.onDispose(() => {
    disposed = true
    for (const child of children) killTree(child)
    children.clear()
    if (workDir) {
      const dir = workDir
      workDir = null
      rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  })

  hub.log('info', 'dialog 模块就绪（saveFile / pickFile / pickDirectory / reveal / writeLocal）')
}

/**
 * 非交互自检钩子（dialog-check.mjs 用，也可给集成测试复用，避免真的弹窗）：
 *  · buildDialogScript 生成与 showDialog 完全一致的 .ps1 文本（不执行）
 *  · runPowerShell 走真实的「BOM 写脚本 → spawn → 超时 kill」链路
 *  · cleanup 清理临时目录，避免自检留下垃圾
 */
export const dialogInternals = {
  buildDialogScript,
  runPowerShell,
  scriptSaveFile,
  scriptPickFile,
  scriptPickDirectory,
  resolvePowerShell,
  clampTimeout,
  psQuote,
  buildFilter,
  async cleanup() {
    disposed = true
    for (const child of children) killTree(child)
    children.clear()
    if (workDir) {
      const dir = workDir
      workDir = null
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }
}
