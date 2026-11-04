// dsh-remote-ssh — 快捷命令（host-core）
//
// 存储：<dataDir>/quick-commands.json = { commands: [{ id, text, label?, scope, createdAt }] }
// scope 为 'global'（全局）或服务器 id（只在该服务器的终端里显示）。

const MAX_TEXT = 4000
const MAX_LABEL = 80

function readCommands(store) {
  const doc = store.read('quick', { commands: [] })
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.commands)) return []
  return doc.commands.filter((item) => item && typeof item.id === 'string' && typeof item.text === 'string')
}

function writeCommands(store, commands) {
  store.write('quick', { commands })
}

function normalizeScope(raw) {
  if (raw === undefined || raw === null || raw === '') return 'global'
  const value = String(raw).trim()
  if (!value || value === 'global' || value === '*') return 'global'
  if (value.startsWith('server:')) {
    const rest = value.slice(7).trim()
    return rest ? rest : null
  }
  if (value.startsWith('srv_')) return value
  return null
}

export function createQuick(hub, services) {
  const store = () => {
    const value = hub.services.store
    if (!value) throw hub.fail('internal', '存储模块未就绪，无法读写快捷命令')
    return value
  }

  const list = (payload) => {
    const commands = readCommands(store())
    const filter = payload && payload.scope !== undefined ? normalizeScope(payload.scope) : null
    const visible = filter ? commands.filter((item) => item.scope === filter) : commands
    return { commands: visible.map((item) => ({ ...item })) }
  }

  const save = (payload) => {
    const input = payload && payload.command
    if (!input || typeof input !== 'object') {
      throw hub.fail('input/invalid', '缺少 command 参数')
    }
    const text = typeof input.text === 'string' ? input.text : ''
    if (!text.trim()) throw hub.fail('input/invalid', '快捷命令内容不能为空')
    if (text.length > MAX_TEXT) {
      throw hub.fail('input/invalid', '快捷命令过长（上限 ' + MAX_TEXT + ' 字符）')
    }
    const scope = normalizeScope(input.scope)
    if (!scope) throw hub.fail('input/invalid', 'scope 必须是 global 或服务器 id', { scope: input.scope })

    let label = null
    if (input.label !== undefined && input.label !== null && String(input.label).trim()) {
      label = String(input.label).trim().slice(0, MAX_LABEL)
    }

    const commands = readCommands(store())
    const id = typeof input.id === 'string' && input.id.trim() ? input.id.trim() : null
    const now = Date.now()
    let command

    if (id) {
      const index = commands.findIndex((item) => item.id === id)
      if (index < 0) throw hub.fail('input/invalid', '快捷命令不存在：' + id, { id })
      command = { ...commands[index], text, scope, updatedAt: now }
      if (label) command.label = label
      else delete command.label
      commands[index] = command
    } else {
      command = { id: hub.newId('cmd'), text, scope, createdAt: now }
      if (label) command.label = label
      commands.push(command)
    }

    writeCommands(store(), commands)
    return { command: publicCommand(command) }
  }

  const remove = (payload) => {
    const id = payload && typeof payload.id === 'string' ? payload.id.trim() : ''
    if (!id) throw hub.fail('input/invalid', '缺少快捷命令 id')
    const commands = readCommands(store())
    const next = commands.filter((item) => item.id !== id)
    if (next.length !== commands.length) writeCommands(store(), next)
    return { ok: true }
  }

  const removeScope = (scope) => {
    const normalized = normalizeScope(scope)
    if (!normalized) return 0
    const commands = readCommands(store())
    const next = commands.filter((item) => item.scope !== normalized)
    const removed = commands.length - next.length
    if (removed > 0) writeCommands(store(), next)
    return removed
  }

  return { list, save, remove, removeScope }
}

function publicCommand(command) {
  const out = {
    id: command.id,
    text: command.text,
    scope: command.scope,
    createdAt: command.createdAt || Date.now()
  }
  if (command.label) out.label = command.label
  return out
}

export function install(hub, services) {
  const quick = createQuick(hub, services)
  services.quick = quick

  hub.rpc('quick.list', (payload) => quick.list(payload || {}))
  hub.rpc('quick.save', (payload) => quick.save(payload || {}))
  hub.rpc('quick.delete', (payload) => quick.remove(payload || {}))
}
