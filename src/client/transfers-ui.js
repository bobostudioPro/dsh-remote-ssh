// dsh-remote-ssh — 传输面板（工作台底部）
//
// props: { onToast }
// 订阅 SSE transfer 事件增量更新（120ms 合并节流），历史页读 transfer.list，
// 支持 transfer.cancel / transfer.retry / transfer.clear。
import { useCallback, useEffect, useMemo, useRef, useState } from './react.js'
import { e, Fragment, Badge, Btn, Empty, Icon, IconBtn, Spinner, injectCss } from './ui.js'
import {
  rpc,
  errorText,
  report,
  subscribe,
  fmtBytes,
  fmtRate,
  fmtDuration,
  fmtTime
} from './api.js'
import { emitToast } from './file-ops.js'
import filesCss from './styles-files.css'

injectCss('files', filesCss)

const MERGE_DELAY = 120
const RECENT_WINDOW = 5 * 60 * 1000

const STATUS_META = {
  running: { label: '进行中', tone: 'brand' },
  done: { label: '已完成', tone: 'success' },
  failed: { label: '失败', tone: 'error' },
  cancelled: { label: '已取消', tone: 'neutral' }
}

function toMap(list) {
  const map = {}
  for (const transfer of list || []) {
    if (transfer && transfer.id) map[transfer.id] = transfer
  }
  return map
}

function progressOf(transfer) {
  const total = Number(transfer.total) || 0
  const completed = Number(transfer.completed) || 0
  const failed = Number(transfer.failed) || 0
  if (!total) return 0
  return Math.max(0, Math.min(100, ((completed + failed) / total) * 100))
}

function remainingMs(transfer) {
  const totalBytes = Number(transfer.totalBytes) || 0
  const bytes = Number(transfer.bytes) || 0
  const speed = Number(transfer.speedBps) || 0
  if (!totalBytes || !speed) return null
  return Math.max(0, ((totalBytes - bytes) / speed) * 1000)
}

function sortTransfers(list, mode) {
  const items = list.slice()
  items.sort((left, right) => {
    const leftRunning = left.status === 'running'
    const rightRunning = right.status === 'running'
    if (leftRunning !== rightRunning) return leftRunning ? -1 : 1
    const leftAt = Number(left.endedAt || left.startedAt || 0)
    const rightAt = Number(right.endedAt || right.startedAt || 0)
    return rightAt - leftAt
  })
  return mode === 'history' ? items.filter((item) => item.status !== 'running') : items
}

export function TransfersDock(props) {
  const settings = props || {}
  const toastRef = useRef(settings.onToast)
  toastRef.current = settings.onToast
  const notify = useCallback((level, message) => emitToast(toastRef.current, level, message), [])

  const [map, setMap] = useState({})
  const [expanded, setExpanded] = useState(false)
  const [tab, setTab] = useState('active')
  const [openItems, setOpenItems] = useState({})
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState({})
  const [streamStatus, setStreamStatus] = useState('connecting')

  const pendingRef = useRef(new Map())
  const timerRef = useRef(null)
  const notifyRef = useRef(notify)
  notifyRef.current = notify
  const mapRef = useRef(map)
  mapRef.current = map

  const flush = useCallback(() => {
    timerRef.current = null
    const pending = pendingRef.current
    if (!pending.size) return
    pendingRef.current = new Map()
    setMap((prev) => {
      const next = { ...prev }
      pending.forEach((transfer, id) => {
        next[id] = transfer
      })
      return next
    })
  }, [])

  const schedule = useCallback(() => {
    if (timerRef.current) return
    timerRef.current = setTimeout(flush, MERGE_DELAY)
  }, [flush])

  const loadList = useCallback(
    async (options) => {
      const opts = options || {}
      if (!opts.silent) setLoading(true)
      try {
        const res = await rpc('transfer.list')
        const list = Array.isArray(res.transfers) ? res.transfers : []
        setMap(toMap(list))
        setError(null)
        report('transfers', 'list ok', { count: list.length })
      } catch (err) {
        setError(errorText(err))
        report('transfers', 'list failed', { code: err && err.code, message: errorText(err) })
        if (!opts.silent) notifyRef.current('error', '读取传输列表失败：' + errorText(err))
      } finally {
        if (!opts.silent) setLoading(false)
      }
    },
    []
  )

  useEffect(() => {
    loadList({ silent: false })
    const unsubscribe = subscribe({
      onEvent: (event) => {
        if (!event) return
        if (event.type === 'transfer' && event.transfer && event.transfer.id) {
          pendingRef.current.set(event.transfer.id, event.transfer)
          schedule()
          return
        }
        if (event.type === 'hello') loadList({ silent: true })
      },
      onStatus: (status) => {
        setStreamStatus(status)
        if (status === 'open') loadList({ silent: true })
      }
    })
    report('transfers', 'dock mounted', {})
    return () => {
      unsubscribe()
      if (timerRef.current) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }
  }, [loadList, schedule])

  const all = useMemo(() => Object.keys(map).map((id) => map[id]).filter(Boolean), [map])
  const running = useMemo(() => all.filter((transfer) => transfer.status === 'running'), [all])
  const recent = useMemo(() => {
    const now = Date.now()
    return all.filter(
      (transfer) => transfer.status !== 'running' && Number(transfer.endedAt || 0) > now - RECENT_WINDOW
    )
  }, [all])
  const history = useMemo(() => sortTransfers(all, 'history'), [all])
  const activeList = useMemo(() => sortTransfers(running.concat(recent), 'active'), [running, recent])

  const aggregate = useMemo(() => {
    let bytes = 0
    let totalBytes = 0
    let speed = 0
    let completed = 0
    let total = 0
    for (const transfer of running) {
      bytes += Number(transfer.bytes) || 0
      totalBytes += Number(transfer.totalBytes) || 0
      speed += Number(transfer.speedBps) || 0
      completed += Number(transfer.completed) || 0
      total += Number(transfer.total) || 0
    }
    return {
      bytes,
      totalBytes,
      speed,
      completed,
      total,
      percent: total ? Math.min(100, ((completed / total) * 100)) : 0
    }
  }, [running])

  const setTransferBusy = (id, value) => setBusy((prev) => ({ ...prev, [id]: value }))

  const cancelTransfer = async (transfer) => {
    if (!transfer || busy[transfer.id]) return
    setTransferBusy(transfer.id, true)
    try {
      await rpc('transfer.cancel', { transferId: transfer.id })
      notify('info', '已取消「' + (transferLabel(transfer)) + '」')
      report('transfers', 'cancel ok', { transferId: transfer.id, kind: transfer.kind })
      loadList({ silent: true })
    } catch (err) {
      notify('error', '取消失败：' + errorText(err))
      report('transfers', 'cancel failed', { transferId: transfer.id, code: err && err.code, message: errorText(err) })
    } finally {
      setTransferBusy(transfer.id, false)
    }
  }

  const retryTransfer = async (transfer) => {
    if (!transfer || busy[transfer.id]) return
    setTransferBusy(transfer.id, true)
    try {
      const res = await rpc('transfer.retry', { transferId: transfer.id })
      const next = res && res.transfer
      if (next && next.id) setMap((prev) => ({ ...prev, [next.id]: next }))
      else loadList({ silent: true })
      notify('info', '已重试「' + transferLabel(transfer) + '」')
      report('transfers', 'retry ok', { transferId: transfer.id })
    } catch (err) {
      notify('error', '重试失败：' + errorText(err))
      report('transfers', 'retry failed', { transferId: transfer.id, code: err && err.code, message: errorText(err) })
    } finally {
      setTransferBusy(transfer.id, false)
    }
  }

  const clearHistory = async () => {
    try {
      await rpc('transfer.clear', {})
      setMap({})
      pendingRef.current = new Map()
      notify('success', '已清空传输记录')
      report('transfers', 'clear ok', {})
      loadList({ silent: true })
    } catch (err) {
      notify('error', '清空失败：' + errorText(err))
      report('transfers', 'clear failed', { code: err && err.code, message: errorText(err) })
    }
  }

  const toggleItems = (id) => setOpenItems((prev) => ({ ...prev, [id]: !prev[id] }))

  const list = tab === 'history' ? history : activeList

  const renderRow = (transfer) => {
    const meta = STATUS_META[transfer.status] || STATUS_META.running
    const percent = progressOf(transfer)
    const isRunning = transfer.status === 'running'
    const remaining = remainingMs(transfer)
    const items = Array.isArray(transfer.items) ? transfer.items : []
    const failedItems = items.filter((item) => item.status === 'failed')
    const opened = !!openItems[transfer.id]
    const isBusy = !!busy[transfer.id]
    return e(
      'div',
      { className: 'lssh-transfer-card is-' + (transfer.status || 'running'), key: transfer.id },
      e(
        'div',
        { className: 'lssh-transfer-row' },
        e(
          'div',
          { className: 'lssh-transfer-name' },
          e(Icon, { name: transfer.kind === 'upload' ? 'upload' : 'download', size: 13 }),
          e('span', { className: 'lssh-transfer-title', title: transferLabel(transfer) }, transferLabel(transfer)),
          transfer.renamed ? e(Badge, { tone: 'warn' }, '已重命名') : null,
          transfer.status !== 'running' ? e(Badge, { tone: meta.tone }, meta.label) : null
        ),
        e(
          'div',
          { className: 'lssh-transfer-progress' },
          e('div', { className: 'lssh-transfer-bar' }, e('i', { style: { width: percent.toFixed(1) + '%' } })),
          e(
            'div',
            { className: 'lssh-transfer-meta' },
            e('span', null, (transfer.completed || 0) + '/' + (transfer.total || 0) + ' 项'),
            e('span', null, fmtBytes(transfer.bytes || 0) + (transfer.totalBytes ? ' / ' + fmtBytes(transfer.totalBytes) : '')),
            isRunning && transfer.speedBps ? e('span', null, fmtRate(transfer.speedBps)) : null,
            isRunning && remaining !== null ? e('span', null, '剩余 ' + fmtDuration(remaining)) : null,
            !isRunning && transfer.endedAt ? e('span', null, fmtTime(transfer.endedAt)) : null,
            transfer.failed ? e('span', { className: 'lssh-transfer-failed' }, '失败 ' + transfer.failed) : null
          )
        ),
        e(
          'div',
          { className: 'lssh-transfer-actions' },
          e(IconBtn, {
            icon: opened ? 'chevronUp' : 'chevronDown',
            title: opened ? '收起明细' : '展开明细（' + items.length + ' 个条目）',
            onClick: () => toggleItems(transfer.id)
          }),
          isRunning
            ? e(IconBtn, { icon: 'stop', title: '取消传输', tone: 'danger', disabled: isBusy, onClick: () => cancelTransfer(transfer) })
            : e(IconBtn, {
                icon: 'retry',
                title: transfer.failed ? '重试失败项' : '重新传输',
                disabled: isBusy,
                onClick: () => retryTransfer(transfer)
              }),
          isBusy ? e(Spinner, { size: 12 }) : null
        )
      ),
      opened
        ? e(
            'div',
            { className: 'lssh-transfer-items' },
            items.length
              ? items.map((item) =>
                  e(
                    'div',
                    { className: 'lssh-transfer-item is-' + (item.status || 'pending'), key: String(item.index) },
                    e(Icon, {
                      name:
                        item.status === 'done'
                          ? 'check'
                          : item.status === 'failed'
                            ? 'alert'
                            : item.status === 'active'
                              ? 'clock'
                              : item.status === 'cancelled'
                                ? 'close'
                                : 'file',
                      size: 11
                    }),
                    e('span', { className: 'lssh-transfer-item-name', title: item.relPath || item.remotePath || item.name }, item.relPath || item.name),
                    e('span', { className: 'lssh-transfer-item-size' }, fmtBytes(item.size || item.bytes || 0)),
                    item.error ? e('span', { className: 'lssh-transfer-item-error', title: item.error }, item.error) : null
                  )
                )
              : e('div', { className: 'lssh-transfer-item is-pending' }, '宿主还没有返回条目明细'),
            failedItems.length
              ? e(
                  'div',
                  { className: 'lssh-transfer-items-foot' },
                  e('span', null, failedItems.length + ' 项失败'),
                  e(Btn, { size: 'sm', variant: 'ghost', icon: 'retry', onClick: () => retryTransfer(transfer) }, '重试')
                )
              : null
          )
        : null
    )
  }

  const headText = running.length
    ? running.length + ' 个传输进行中' + (aggregate.speed ? ' · ' + fmtRate(aggregate.speed) : '')
    : history.length
      ? '没有进行中的传输 · 历史 ' + history.length + ' 条'
      : '暂无传输记录'

  return e(
    'div',
    { className: 'lssh-transfers' },
    e(
      'div',
      { className: 'lssh-transfers-head' },
      e(Icon, { name: running.length ? 'upload' : 'clock', size: 13 }),
      e('span', { className: 'lssh-transfers-title' }, '传输'),
      running.length ? e(Badge, { tone: 'brand' }, String(running.length)) : null,
      e('span', { className: 'lssh-transfers-summary', title: headText }, headText),
      running.length
        ? e(
            'span',
            { className: 'lssh-transfers-totalbar', title: aggregate.percent.toFixed(0) + '%' },
            e('i', { style: { width: aggregate.percent.toFixed(1) + '%' } })
          )
        : null,
      streamStatus === 'reconnecting' || streamStatus === 'closed'
        ? e(Icon, { name: 'plugOff', size: 12, style: { color: 'var(--lssh-warn)' } })
        : null,
      e(IconBtn, {
        icon: expanded ? 'chevronDown' : 'chevronUp',
        title: expanded ? '收起传输面板' : '展开传输面板',
        onClick: () => setExpanded((value) => !value)
      })
    ),
    expanded
      ? e(
          'div',
          { className: 'lssh-transfers-body' },
          e(
            'div',
            { className: 'lssh-transfers-tabs' },
            e(
              'button',
              {
                type: 'button',
                className: 'lssh-transfers-tab' + (tab === 'active' ? ' is-active' : ''),
                onClick: () => setTab('active')
              },
              '进行中',
              e('span', { className: 'lssh-transfers-count' }, String(activeList.length))
            ),
            e(
              'button',
              {
                type: 'button',
                className: 'lssh-transfers-tab' + (tab === 'history' ? ' is-active' : ''),
                onClick: () => setTab('history')
              },
              '历史',
              e('span', { className: 'lssh-transfers-count' }, String(history.length))
            ),
            e('span', { className: 'lssh-transfers-spacer' }),
            loading ? e(Spinner, { size: 12 }) : null,
            e(IconBtn, { icon: 'refresh', title: '刷新传输列表', onClick: () => loadList({ silent: false }) }),
            e(IconBtn, {
              icon: 'trash',
              title: '清空传输记录',
              tone: 'danger',
              disabled: !history.length,
              onClick: clearHistory
            })
          ),
          error
            ? e(
                'div',
                { className: 'lssh-transfers-error' },
                e(Icon, { name: 'alert', size: 13 }),
                e('span', null, error),
                e(Btn, { size: 'sm', variant: 'ghost', onClick: () => loadList({ silent: false }) }, '重试')
              )
            : null,
          list.length
            ? e('div', { className: 'lssh-transfers-list' }, list.map(renderRow))
            : e(
                'div',
                { className: 'lssh-transfers-empty' },
                e(
                  Empty,
                  {
                    icon: tab === 'history' ? 'clock' : 'upload',
                    title: tab === 'history' ? '没有传输历史' : '没有进行中的传输',
                    hint: tab === 'history' ? '下载/上传完成后会记录在这里' : '在文件面板里上传或下载文件即可开始'
                  }
                )
              )
        )
      : null
  )
}

function transferLabel(transfer) {
  if (!transfer) return '传输'
  const first = Array.isArray(transfer.items) && transfer.items.length ? transfer.items[0] : null
  const total = Number(transfer.total) || (Array.isArray(transfer.items) ? transfer.items.length : 0)
  const name = first ? first.relPath || first.name || first.remotePath || '' : ''
  const prefix = transfer.kind === 'upload' ? '上传' : '下载'
  if (total > 1) return prefix + ' ' + total + ' 项' + (name ? '（' + name + ' 等）' : '')
  return prefix + (name ? ' ' + name : '')
}

export default TransfersDock
