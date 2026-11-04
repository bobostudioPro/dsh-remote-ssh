// dsh-remote-ssh — 远程磁盘 / 系统信息面板（Lead）
//
// 数据源：宿主 RPC `system.stats`（lib/system.js：一次 ssh.exec 抓 df -Pk + /proc）。
// 刷新策略：面板打开时每 5s 轮询、状态条上的胶囊每 15s 轮询；两者共用同一 hook，
// 卸载或服务器切换时立刻停表，避免后台空转。

import { e, Fragment, Icon, IconBtn, Btn, Spinner, Empty, Checkbox, injectCss } from './ui.js'
import { rpc, errorText, fmtBytes, report, fmtDuration } from './api.js'
import { useState, useEffect, useCallback, useRef, useMemo } from './react.js'

const STYLE_ID = 'dsh-remote-ssh-disks'
const PANEL_INTERVAL_MS = 5000
const CHIP_INTERVAL_MS = 15000

injectCss(
  STYLE_ID,
  [
    '.lssh-disks{display:flex;flex-direction:column;flex:none;min-height:0;max-height:46%;border-top:1px solid var(--lssh-line);background:var(--lssh-layer2);}',
    '.lssh-disks-head{display:flex;align-items:center;gap:8px;flex:none;height:30px;padding:0 8px 0 10px;border-bottom:1px solid var(--lssh-line);color:var(--lssh-text);font-size:12px;}',
    '.lssh-disks-head .lssh-disks-title{font-weight:600;}',
    '.lssh-disks-head .lssh-disks-os{color:var(--lssh-text-2);font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;flex:1;}',
    '.lssh-disks-head .lssh-disks-live{display:inline-flex;align-items:center;gap:4px;color:var(--lssh-text-2);font-size:10px;}',
    '.lssh-disks-head .lssh-disks-dot{width:6px;height:6px;border-radius:50%;background:var(--lssh-success);}',
    '.lssh-disks-body{flex:1;min-height:0;overflow:auto;padding:8px 10px 10px;display:flex;flex-direction:column;gap:8px;}',
    '.lssh-disks-sum{display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:11px;color:var(--lssh-text-2);}',
    '.lssh-disks-sum .lssh-disks-sum-item{display:inline-flex;align-items:center;gap:5px;padding:2px 7px;border:1px solid var(--lssh-line);border-radius:999px;background:var(--lssh-layer1);}',
    '.lssh-disks-sum .lssh-disks-sum-item strong{color:var(--lssh-text);font-weight:600;}',
    '.lssh-disks-mem{display:flex;flex-direction:column;gap:4px;padding:7px 9px;border:1px solid var(--lssh-line);border-radius:8px;background:var(--lssh-layer1);}',
    '.lssh-disks-mem-top{display:flex;align-items:center;gap:8px;font-size:11px;color:var(--lssh-text-2);}',
    '.lssh-disks-mem-top .lssh-disks-mem-name{color:var(--lssh-text);font-weight:600;font-size:11.5px;}',
    '.lssh-disks-mem-top .lssh-disks-mem-num{margin-left:auto;font-variant-numeric:tabular-nums;}',
    '.lssh-disks-list{display:flex;flex-direction:column;gap:6px;}',
    '.lssh-disks-row{display:grid;grid-template-columns:minmax(90px,150px) minmax(0,1fr) auto;gap:4px 10px;align-items:center;padding:6px 9px;border:1px solid var(--lssh-line);border-radius:8px;background:var(--lssh-layer1);}',
    '.lssh-disks-row:hover{border-color:var(--lssh-line-strong);}',
    '.lssh-disks-name{display:flex;align-items:center;gap:6px;min-width:0;font-size:12px;color:var(--lssh-text);}',
    '.lssh-disks-name .lssh-disks-mount{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;}',
    '.lssh-disks-name .lssh-disks-fs{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:10.5px;color:var(--lssh-text-2);}',
    '.lssh-disks-bar{position:relative;height:8px;border-radius:999px;background:var(--lssh-layer2);border:1px solid var(--lssh-line);overflow:hidden;}',
    '.lssh-disks-bar-fill{position:absolute;left:0;top:0;bottom:0;border-radius:999px;background:var(--lssh-brand);transition:width .3s ease;}',
    '.lssh-disks-bar-fill.is-warn{background:var(--lssh-warn);}',
    '.lssh-disks-bar-fill.is-danger{background:var(--lssh-error);}',
    '.lssh-disks-nums{display:flex;align-items:center;gap:8px;font-size:11px;color:var(--lssh-text-2);white-space:nowrap;font-variant-numeric:tabular-nums;}',
    '.lssh-disks-nums strong{color:var(--lssh-text);font-weight:600;}',
    '.lssh-disks-nums .lssh-disks-free{color:var(--lssh-success);}',
    '.lssh-disks-nums .lssh-disks-pct{min-width:44px;text-align:right;color:var(--lssh-text);font-weight:600;}',
    '.lssh-disks-nums .lssh-disks-pct.is-warn{color:var(--lssh-warn);}',
    '.lssh-disks-nums .lssh-disks-pct.is-danger{color:var(--lssh-error);}',
    '.lssh-disks-tools{display:flex;align-items:center;gap:10px;flex:none;font-size:11px;color:var(--lssh-text-2);}',
    '.lssh-disks-err{display:flex;align-items:center;gap:6px;padding:7px 9px;border-radius:8px;border:1px solid var(--lssh-error);color:var(--lssh-error);background:var(--lssh-layer1);font-size:11.5px;}',
    '.lssh-chip{display:inline-flex;align-items:center;gap:5px;height:18px;padding:0 7px;border:1px solid var(--lssh-line);border-radius:999px;background:var(--lssh-layer1);color:var(--lssh-text-2);font-size:10.5px;cursor:pointer;white-space:nowrap;}',
    '.lssh-chip:hover{border-color:var(--lssh-line-strong);color:var(--lssh-text);}',
    '.lssh-chip.is-active{border-color:var(--lssh-brand);color:var(--lssh-text);}',
    '.lssh-chip .lssh-chip-bar{position:relative;width:34px;height:5px;border-radius:999px;background:var(--lssh-layer2);overflow:hidden;}',
    '.lssh-chip .lssh-chip-fill{position:absolute;left:0;top:0;bottom:0;background:var(--lssh-brand);}',
    '.lssh-chip .lssh-chip-fill.is-warn{background:var(--lssh-warn);}',
    '.lssh-chip .lssh-chip-fill.is-danger{background:var(--lssh-error);}'
  ].join('\n')
)

/** 占用率 → 颜色档位（和条、胶囊、数字共用一套阈值） */
export function levelOf(percent) {
  if (!Number.isFinite(percent)) return 'ok'
  if (percent >= 95) return 'danger'
  if (percent >= 85) return 'warn'
  return 'ok'
}

function pctText(percent) {
  if (!Number.isFinite(percent)) return '—'
  return (percent < 10 ? percent.toFixed(1) : Math.round(percent)) + '%'
}

function fmtKb(kb) {
  if (!Number.isFinite(kb)) return '—'
  return fmtBytes(kb * 1024)
}

/**
 * 轮询远端系统信息。
 * @param {string|null} serverId
 * @param {boolean} active 为 false 时不发请求（面板收起 / 未连接）
 */
export function useSystemStats(serverId, active, intervalMs = PANEL_INTERVAL_MS) {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [loading, setLoading] = useState(false)
  const [updatedAt, setUpdatedAt] = useState(0)
  const inFlight = useRef(false)
  const alive = useRef(true)

  const refresh = useCallback(
    async (options) => {
      const id = serverId
      if (!id || inFlight.current) return
      inFlight.current = true
      setLoading(true)
      try {
        const value = await rpc('system.stats', { serverId: id, fresh: !!(options && options.fresh) })
        if (!alive.current) return
        setData(value || null)
        setError(null)
        setUpdatedAt(Date.now())
      } catch (failure) {
        if (!alive.current) return
        // 断线/未连接属于常态（重连中），不弹 toast，面板内联展示
        setError(failure)
        report('disks', '读取系统信息失败', { serverId: id, code: failure && failure.code, message: errorText(failure) })
      } finally {
        inFlight.current = false
        if (alive.current) setLoading(false)
      }
    },
    [serverId]
  )

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  useEffect(() => {
    if (!active || !serverId) {
      setData(null)
      setError(null)
      return undefined
    }
    void refresh({ fresh: true })
    const timer = window.setInterval(() => {
      void refresh({})
    }, Math.max(1000, intervalMs))
    return () => window.clearInterval(timer)
  }, [active, serverId, intervalMs, refresh])

  return { data, error, loading, refresh, updatedAt }
}

function DiskBar({ percent }) {
  const level = levelOf(percent)
  const width = Number.isFinite(percent) ? Math.max(0, Math.min(100, percent)) : 0
  return e(
    'div',
    { className: 'lssh-disks-bar' },
    e('div', { className: 'lssh-disks-bar-fill' + (level === 'ok' ? '' : ' is-' + level), style: { width: width + '%' } })
  )
}

function MemRow({ mem }) {
  if (!mem) return null
  return e(
    'div',
    { className: 'lssh-disks-mem' },
    e(
      'div',
      { className: 'lssh-disks-mem-top' },
      e(Icon, { name: 'mem', size: 12 }),
      e('span', { className: 'lssh-disks-mem-name' }, '内存'),
      e('span', { className: 'lssh-disks-mem-num' }, fmtKb(mem.usedKb) + ' / ' + fmtKb(mem.totalKb) + ' · 可用 ' + fmtKb(mem.availableKb)),
      e('span', { className: 'lssh-disks-pct' }, pctText(mem.usedPercent))
    ),
    e(DiskBar, { percent: mem.usedPercent }),
    mem.swapTotalKb > 0
      ? e(
          'div',
          { className: 'lssh-disks-mem-top' },
          e(Icon, { name: 'mem', size: 12 }),
          e('span', { className: 'lssh-disks-mem-name' }, '交换'),
          e('span', { className: 'lssh-disks-mem-num' }, fmtKb(mem.swapUsedKb) + ' / ' + fmtKb(mem.swapTotalKb)),
          e('span', { className: 'lssh-disks-pct' }, pctText(mem.swapPercent))
        )
      : null
  )
}

function DiskRow({ disk }) {
  const level = levelOf(disk.usedPercent)
  return e(
    'div',
    { className: 'lssh-disks-row' },
    e(
      'div',
      { className: 'lssh-disks-name', title: disk.mount + '（' + disk.filesystem + '）' },
      e(Icon, { name: disk.mount === '/' ? 'disk' : 'folder', size: 12 }),
      e(
        'div',
        { style: { minWidth: 0, display: 'flex', flexDirection: 'column' } },
        e('span', { className: 'lssh-disks-mount' }, disk.mount),
        e('span', { className: 'lssh-disks-fs' }, disk.filesystem)
      )
    ),
    e(DiskBar, { percent: disk.usedPercent }),
    e(
      'div',
      { className: 'lssh-disks-nums' },
      e('span', null, '已用 ', e('strong', null, fmtKb(disk.usedKb))),
      e('span', { className: 'lssh-disks-free' }, '可用 ' + fmtKb(disk.availKb)),
      e('span', null, '共 ' + fmtKb(disk.sizeKb)),
      e('span', { className: 'lssh-disks-pct' + (level === 'ok' ? '' : ' is-' + level) }, pctText(disk.usedPercent))
    )
  )
}

/** 状态条上的磁盘胶囊：显示根挂载点占用率，点击展开/收起面板 */
export function DiskChip({ serverId, active, open, onClick }) {
  const { data } = useSystemStats(serverId, active, CHIP_INTERVAL_MS)
  const root = useMemo(() => {
    if (!data || !Array.isArray(data.disks) || data.disks.length === 0) return null
    return data.disks.find((disk) => disk.mount === '/') || data.disks[0]
  }, [data])
  const level = levelOf(root && root.usedPercent)
  return e(
    'span',
    {
      className: 'lssh-chip' + (open ? ' is-active' : ''),
      role: 'button',
      tabIndex: 0,
      title: root
        ? '根目录 ' + root.mount + ' 已用 ' + fmtKb(root.usedKb) + ' / ' + fmtKb(root.sizeKb) + '（点击' + (open ? '收起' : '展开') + '磁盘面板）'
        : '远程磁盘（点击展开磁盘面板）',
      onClick,
      onKeyDown: (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onClick()
        }
      }
    },
    e(Icon, { name: 'disk', size: 11 }),
    e('span', null, root ? pctText(root.usedPercent) : '磁盘'),
    root
      ? e(
          'span',
          { className: 'lssh-chip-bar' },
          e('span', {
            className: 'lssh-chip-fill' + (level === 'ok' ? '' : ' is-' + level),
            style: { width: Math.max(0, Math.min(100, root.usedPercent || 0)) + '%' }
          })
        )
      : null
  )
}

/** 底部磁盘面板：挂载点容量、内存、负载、运行时长；默认每 5s 自动刷新 */
export function DiskPanel({ serverId, active, onClose, onToast }) {
  const { data, error, loading, refresh, updatedAt } = useSystemStats(serverId, active, PANEL_INTERVAL_MS)
  const [showPseudo, setShowPseudo] = useState(false)
  const [now, setNow] = useState(() => Date.now())

  // 「3 秒前更新」这类相对时间需要一个慢心跳
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])

  const disks = (data && Array.isArray(data.disks) ? data.disks : []).filter((disk) =>
    showPseudo ? true : disk.kind === 'block' || disk.kind === 'overlay' || disk.kind === 'other'
  )
  const os = data && data.os ? data.os : null
  const load = data && data.load ? data.load : null
  const uptimeSec = data ? data.uptimeSec : null
  const ageSec = updatedAt ? Math.max(0, Math.round((now - updatedAt) / 1000)) : null

  const manualRefresh = useCallback(() => {
    void refresh({ fresh: true })
  }, [refresh])

  return e(
    'div',
    { className: 'lssh-disks' },
    e(
      'div',
      { className: 'lssh-disks-head' },
      e(Icon, { name: 'disk', size: 13 }),
      e('span', { className: 'lssh-disks-title' }, '磁盘'),
      e(
        'span',
        { className: 'lssh-disks-os' },
        os
          ? [os.system, os.release].filter(Boolean).join(' ') + (os.hostname ? ' · ' + os.hostname : '')
          : active
            ? '正在读取远端系统信息…'
            : '连接服务器后可查看'
      ),
      e(
        'span',
        { className: 'lssh-disks-live' },
        e('span', { className: 'lssh-disks-dot' }),
        '每 ' + Math.round(PANEL_INTERVAL_MS / 1000) + 's 刷新' + (ageSec === null ? '' : ' · ' + ageSec + 's 前')
      ),
      loading ? e(Spinner, { size: 12 }) : null,
      e(IconBtn, { icon: 'refresh', title: '立即刷新', onClick: manualRefresh }),
      onClose ? e(IconBtn, { icon: 'close', title: '收起磁盘面板', onClick: onClose }) : null
    ),
    e(
      'div',
      { className: 'lssh-disks-body' },
      error
        ? e(
            'div',
            { className: 'lssh-disks-err' },
            e(Icon, { name: 'alert', size: 12 }),
            e('span', null, '读取失败：' + errorText(error))
          )
        : null,
      !data && !error
        ? e('div', { className: 'lssh-disks-tools' }, loading ? '正在读取…' : '暂无数据')
        : null,
      data
        ? e(
            Fragment,
            null,
            e(
              'div',
              { className: 'lssh-disks-sum' },
              uptimeSec !== null && uptimeSec !== undefined
                ? e(
                    'span',
                    { className: 'lssh-disks-sum-item' },
                    e(Icon, { name: 'clock', size: 11 }),
                    '运行 ',
                    e('strong', null, fmtDuration(uptimeSec * 1000))
                  )
                : null,
              load
                ? e(
                    'span',
                    { className: 'lssh-disks-sum-item' },
                    e(Icon, { name: 'cpu', size: 11 }),
                    '负载 ',
                    e('strong', null, load.one.toFixed(2)),
                    ' / ' + load.five.toFixed(2) + ' / ' + load.fifteen.toFixed(2)
                  )
                : null,
              e(
                'span',
                { className: 'lssh-disks-sum-item' },
                e(Icon, { name: 'disk', size: 11 }),
                '挂载点 ',
                e('strong', null, String(data.disks.length))
              )
            ),
            e(MemRow, { mem: data.mem }),
            e(
              'div',
              { className: 'lssh-disks-tools' },
              e(Checkbox, { checked: showPseudo, onChange: setShowPseudo, label: '显示 tmpfs / 虚拟文件系统' })
            ),
            disks.length === 0
              ? e(Empty, { icon: 'disk', title: '没有可显示的挂载点', hint: '这台主机可能只暴露了虚拟文件系统，勾选上方选项后可见。' })
              : e('div', { className: 'lssh-disks-list' }, disks.map((disk) => e(DiskRow, { key: disk.mount + '|' + disk.filesystem, disk })))
          )
        : null
    )
  )
}
