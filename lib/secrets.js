// dsh-remote-ssh — 凭据加密（host-core）
//
// 优先级：
//   1) Electron safeStorage（Windows 上底层即 DPAPI，密文绑定当前用户账户）。
//      只有在 `safeStorage.isEncryptionAvailable() === true` 时才启用；任何一步不可用
//      都静默回落到方案 2，绝不因为加密后端缺失而导致服务器无法保存。
//   2) AES-256-GCM + 本机绑定密钥：密钥 = scrypt(机器标识, 随机盐)，盐存在
//      `<dataDir>\.key`（权限尽力收紧到 0600）。机器标识取自 hostname / 用户名 /
//      CPU 型号 / Windows 环境变量，不引入任何第三方依赖也不用原生模块。
//
// 密文统一形态：{ v: 1, alg: 'dpapi' | 'aesgcm', data: <base64> }
// 解密失败（换机器、换用户、文件被改、safeStorage 不可用）一律返回 null，不抛异常——
// 上层据此提示"请重新输入密码"，而不是让整个 RPC 崩掉。
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { arch, cpus, hostname, platform, userInfo } from 'node:os'
import { join } from 'node:path'

const KEY_FILE = '.key'
const ALG_DPAPI = 'dpapi'
const ALG_AESGCM = 'aesgcm'
const IV_BYTES = 12
const TAG_BYTES = 16

function safeCall(fn, fallback) {
  try {
    return fn()
  } catch {
    return fallback
  }
}

/** Electron safeStorage（仅在真实 Electron 主进程里可用），否则 null。 */
function loadSafeStorage() {
  let electron = null
  try {
    const require = createRequire(import.meta.url)
    electron = require('electron')
  } catch {
    return null
  }
  if (!electron || typeof electron !== 'object') return null
  const safeStorage = electron.safeStorage || (electron.remote && electron.remote.safeStorage) || null
  if (!safeStorage) return null
  if (typeof safeStorage.encryptString !== 'function' || typeof safeStorage.decryptString !== 'function') {
    return null
  }
  const available = safeCall(() => safeStorage.isEncryptionAvailable(), false)
  return available ? safeStorage : null
}

/** 机器标识（稳定、跨重启一致、不落盘）。 */
function machineMaterial() {
  const parts = [platform(), arch(), safeCall(() => hostname(), ''), safeCall(() => userInfo().username, '')]
  const cpu = safeCall(() => cpus(), [])
  if (Array.isArray(cpu) && cpu[0] && cpu[0].model) parts.push(String(cpu[0].model))
  for (const key of [
    'COMPUTERNAME',
    'PROCESSOR_IDENTIFIER',
    'PROCESSOR_ARCHITECTURE',
    'USERPROFILE',
    'USERNAME',
    'HOMEDRIVE',
    'HOMEPATH'
  ]) {
    const value = process.env[key]
    if (value) parts.push(key + '=' + value)
  }
  return createHash('sha256').update(parts.join('|'), 'utf8').digest()
}

export function createSecrets(hub) {
  const dir = hub.dataDir
  const keyFile = join(dir, KEY_FILE)
  const safeStorage = loadSafeStorage()
  let cachedKey = null

  const backend = safeStorage ? ALG_DPAPI : ALG_AESGCM
  hub.log(
    'info',
    '凭据加密后端：' + (safeStorage ? 'Electron safeStorage (DPAPI)' : 'AES-256-GCM（本机绑定密钥）')
  )

  const readKeyFile = () => {
    let text
    try {
      text = readFileSync(keyFile, 'utf8')
    } catch {
      return null
    }
    try {
      const parsed = JSON.parse(text)
      if (!parsed || typeof parsed.salt !== 'string' || !parsed.salt) return null
      const salt = Buffer.from(parsed.salt, 'base64')
      if (salt.length < 8) return null
      return { salt, raw: parsed }
    } catch {
      return null
    }
  }

  const writeKeyFile = (salt) => {
    try {
      mkdirSync(dir, { recursive: true })
    } catch {
      /* 下面 write 会再报一次 */
    }
    const body = JSON.stringify({
      v: 1,
      alg: ALG_AESGCM,
      salt: salt.toString('base64'),
      createdAt: Date.now()
    })
    const tmp = keyFile + '.' + process.pid + '.tmp'
    writeFileSync(tmp, body, 'utf8')
    renameSync(tmp, keyFile)
    // Windows 上 chmod 只影响只读位，但仍尽力收紧；失败不影响功能。
    safeCall(() => chmodSync(keyFile, 0o600), null)
  }

  const ensureKey = () => {
    if (cachedKey) return cachedKey
    let record = readKeyFile()
    if (!record) {
      // 没有密钥文件（首次使用）或文件损坏：损坏时先备份，避免静默覆盖用户数据。
      if (safeCall(() => statSync(keyFile), null)) {
        safeCall(() => renameSync(keyFile, keyFile + '.corrupt-' + Date.now()), null)
        hub.log('error', '凭据密钥文件损坏，已备份并重新生成（旧的已保存密码需要重新输入）')
      }
      const salt = randomBytes(16)
      writeKeyFile(salt)
      record = { salt, raw: { v: 1, alg: ALG_AESGCM, salt: salt.toString('base64') } }
    }
    const material = machineMaterial()
    cachedKey = scryptSync(material, record.salt, 32, { N: 16384, r: 8, p: 1 })
    return cachedKey
  }

  const encryptWithAes = (text) => {
    const key = ensureKey()
    const iv = randomBytes(IV_BYTES)
    const cipher = createCipheriv('aes-256-gcm', key, iv)
    const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    return {
      v: 1,
      alg: ALG_AESGCM,
      data: Buffer.concat([iv, tag, body]).toString('base64')
    }
  }

  const decryptWithAes = (blob) => {
    const raw = Buffer.from(String(blob.data || ''), 'base64')
    if (raw.length <= IV_BYTES + TAG_BYTES) return null
    const iv = raw.subarray(0, IV_BYTES)
    const tag = raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES)
    const body = raw.subarray(IV_BYTES + TAG_BYTES)
    const key = ensureKey()
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(tag)
    const out = Buffer.concat([decipher.update(body), decipher.final()])
    return out.toString('utf8')
  }

  /** 加密字符串 → 密文对象；空值返回 null（表示"未设置"）。 */
  const encrypt = (text) => {
    if (text === undefined || text === null) return null
    const value = String(text)
    if (!value) return null
    if (safeStorage) {
      try {
        const sealed = safeStorage.encryptString(value)
        return { v: 1, alg: ALG_DPAPI, data: Buffer.from(sealed).toString('base64') }
      } catch (error) {
        hub.log('warn', 'safeStorage 加密失败，回落 AES-GCM：' + String((error && error.message) || error))
      }
    }
    try {
      return encryptWithAes(value)
    } catch (error) {
      hub.log('error', '凭据加密失败：' + String((error && error.message) || error))
      return null
    }
  }

  /** 解密 → 明文；任何失败返回 null（不抛）。 */
  const decrypt = (blob) => {
    if (blob === undefined || blob === null) return null
    let target = blob
    if (typeof target === 'string') target = { v: 1, alg: ALG_DPAPI, data: target }
    if (typeof target !== 'object' || !target.data) return null
    const alg = target.alg === ALG_AESGCM ? ALG_AESGCM : ALG_DPAPI
    try {
      if (alg === ALG_DPAPI) {
        if (!safeStorage) {
          hub.log('warn', '密文由 safeStorage 生成，但当前进程不可用，无法解密（需要重新输入凭据）')
          return null
        }
        const plain = safeStorage.decryptString(Buffer.from(String(target.data), 'base64'))
        return typeof plain === 'string' ? plain : null
      }
      return decryptWithAes(target)
    } catch (error) {
      hub.log('warn', '凭据解密失败（已保存的凭据可能属于其它机器/用户）：' + String((error && error.message) || error))
      return null
    }
  }

  const secrets = {
    backend,
    isDpapi: !!safeStorage,
    encrypt,
    decrypt,
    /** 供调试/自检：只暴露后端与密钥文件路径，不暴露密钥。 */
    describe: () => ({ backend, keyFile })
  }

  // 卸载时丢掉内存里的派生密钥。
  hub.onDispose(() => {
    cachedKey = null
    safeCall(() => {
      if (!safeStorage) {
        /* 不删密钥文件：重装插件后旧凭据仍可解；只清内存 */
      }
    }, null)
  })

  return secrets
}

export function install(hub, services) {
  services.secrets = createSecrets(hub)
}
