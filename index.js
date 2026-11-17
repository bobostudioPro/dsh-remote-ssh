// dsh-remote-ssh — 宿主入口
// 职责：解析数据目录、创建 hub（注册 /dsh-remote-ssh/api 与 /dsh-remote-ssh/events）、
// 按固定顺序装配各宿主模块。单个模块失败只降级对应功能，不影响插件整体加载。
//
// 注意：模块必须是静态 import（不能 `await import('./lib/' + name)`），
// 否则 scripts/build-host.mjs 打出的单文件宿主 bundle 会保留运行时动态 import 而失效。
// 发布到 npm 的包只有 `host/index.js`（含 ssh2 等依赖，零运行期 npm 依赖），
// 源码版则直接跑这份 index.js + lib/*.js，两条路径行为一致。

import { copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createHub } from './lib/hub.js'
import * as modStore from './lib/store.js'
import * as modSecrets from './lib/secrets.js'
import * as modServers from './lib/servers.js'
import * as modQuick from './lib/quick.js'
import * as modSsh from './lib/ssh.js'
import * as modSftp from './lib/sftp.js'
import * as modFiles from './lib/files.js'
import * as modDialog from './lib/dialog.js'
import * as modTransfers from './lib/transfers.js'
import * as modMedia from './lib/media.js'
import * as modPopout from './lib/popout.js'
import * as modSystem from './lib/system.js'

export const name = 'dsh-remote-ssh'
export const inject = ['webServer']

// 装配顺序即模块注册端点的顺序（store/secrets 必须先于 servers/ssh 提供 services）。
const MODULES = [
  ['store', modStore],
  ['secrets', modSecrets],
  ['servers', modServers],
  ['quick', modQuick],
  ['ssh', modSsh],
  ['sftp', modSftp],
  ['files', modFiles],
  ['dialog', modDialog],
  ['transfers', modTransfers],
  ['media', modMedia],
  ['popout', modPopout],
  ['system', modSystem],
]

// 早期预览版用过的目录名，升级后把配置搬过来（只搬凭据/配置，不搬缓存与日志）。
const LEGACY_DIR_NAME = 'lumina-ssh'

function dshHomeDir() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

function resolveDataDir(config) {
  const configured = config && config.dataDir
  if (configured) return resolve(String(configured))
  return join(dshHomeDir(), 'dsh-remote-ssh')
}

/** 旧目录（lumina-ssh）→ 新目录的一次性迁移：已有新数据就不覆盖。 */
function migrateLegacyData(dataDir) {
  try {
    const legacy = join(dshHomeDir(), LEGACY_DIR_NAME)
    if (resolve(legacy) === resolve(dataDir)) return
    if (!existsSync(legacy)) return
    if (existsSync(join(dataDir, 'ssh-servers.json'))) return
    let copied = 0
    for (const entry of readdirSync(legacy, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      const name = entry.name
      if (!/\.(json|key)$/i.test(name) && name !== '.key') continue
      copyFileSync(join(legacy, name), join(dataDir, name))
      copied += 1
    }
    if (copied > 0) console.log('[dsh-remote-ssh] 已从旧数据目录迁移 ' + copied + ' 个文件：' + legacy)
  } catch (error) {
    console.error('[dsh-remote-ssh] 旧数据迁移失败（可忽略）', error)
  }
}


export function apply(ctx, config) {
  const settings = config || {}
  const dataDir = resolveDataDir(settings)
  try {
    mkdirSync(dataDir, { recursive: true })
    migrateLegacyData(dataDir)
  } catch (error) {
    console.error('[dsh-remote-ssh] 无法创建数据目录 ' + dataDir, error)
  }

  ctx.inject(['webServer'], (host) => {
    host.effect(() => {
      const hub = createHub({ ctx: host, config: settings, dataDir })
      const services = {}
      let disposed = false

      const boot = async () => {
        for (const [moduleName, mod] of MODULES) {
          if (disposed) return
          try {
            if (!mod || typeof mod.install !== 'function') {
              hub.log('模块 ' + moduleName + ' 未导出 install，跳过')
              continue
            }
            hub.services = services
            await mod.install(hub, services)
            hub.log('已装配模块 ' + moduleName)
          } catch (error) {
            hub.log('模块 ' + moduleName + ' 装配失败：' + ((error && error.stack) || error))
          }
        }
        if (!disposed) hub.log('启动完成，数据目录 ' + hub.dataDir)
      }

      void boot()

      return () => {
        disposed = true
        try {
          hub.dispose()
        } catch (error) {
          console.error('[dsh-remote-ssh] 卸载失败', error)
        }
      }
    }, 'dsh-remote-ssh: host')
  })
}
