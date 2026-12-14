# dsh-remote-ssh 设计文档

> DSH（DeepSeek Harness）插件 · 远程 SSH 工作台
> 版本 0.1.0 · 契约见 [CONTRACT.md](./CONTRACT.md) · 交付形态：`dsh-remote-ssh` 插件包（宿主半 + 客户端半）

---

## 1. 目标与边界

用户要的是一个「像桌面客户端一样的远程 SSH 工作台」，作为 DSH 左侧栏的一个入口。原始规格来自一份 Electron 视觉小说工程的 SSH 模块（服务器管理、连接与认证、工作区终端、远程文件、文件操作、上传、下载、查看与编辑八块）。

搬到 DSH 插件里有三处能力差异，本设计用等价方案落地：

| 原始实现依赖 | DSH 插件里的做法 | 理由 |
| --- | --- | --- |
| Electron `safeStorage` 加密凭据 | **探测式**：宿主侧 `require('electron')` 可用且 `isEncryptionAvailable()` 为真时用 safeStorage；否则 AES-256-GCM + 本机绑定密钥（密钥文件权限收紧） | DSH 宿主是 Electron 主进程，但插件不保证拿到 electron 模块；必须双路兜底 |
| Electron 原生「选择文件/目录」对话框 | PowerShell + `System.Windows.Forms`（`-STA`）拉起原生对话框，stdout 只回路径 | 宿主没有暴露 dialog 服务；PowerShell 在 Windows 上零依赖可用 |
| 自定义 `dsh-remote-ssh://` 协议 | **同源认证 HTTP 路由** `GET /dsh-remote-ssh/media`，支持 `Range` + 磁盘 LRU 缓存 | 插件无法注册 Electron protocol；HTTP + Range 行为等价，且比 `file://` 安全得多 |
| 本机 `~/.ssh` 私钥读取 | 用户显式选文件（PowerShell 对话框）→ 读文本传给连接器；也支持直接粘贴私钥 | 与「不把文件系统随便暴露给插件」的边界一致 |

**明确不做**：真正的 OS 级自定义协议、SOCKS 代理链、端口转发、SFTP 之外的文件传输协议、多用户权限体系。

---

## 2. 总体架构

```
┌─────────────────────────── DSH Web GUI（浏览器）───────────────────────────┐
│  React 客户端半 (client/client.js，由 __ModuleLoader__ 加载)                │
│  ┌────────────┐ ┌───────────────────────────────────────────────────────┐  │
│  │ 服务器列表  │ │ 工作台：标签栏 / 分屏(≤4)                              │  │
│  │ (状态/指纹) │ │  ├ terminal.js   xterm.js（fit/search/webgl）          │  │
│  │            │ │  ├ files.js      虚拟滚动文件面板                      │  │
│  │            │ │  └ editor.js     CodeMirror6 + 媒体预览                │  │
│  └────────────┘ └───────────────────────────────────────────────────────┘  │
│  api.js: rpc() / subscribe(SSE) / report(信标)                             │
└───────────────┬──────────────────────────────────────┬────────────────────┘
   POST /dsh-remote-ssh/api                         GET /dsh-remote-ssh/events (SSE)
   POST /dsh-remote-ssh/upload   GET /dsh-remote-ssh/download   GET /dsh-remote-ssh/media
┌───────────────┴──────────────────────────────────────┴────────────────────┐
│ 宿主半（DSH 插件 index.js → lib/*）                                       │
│  hub.js  端点表 + SSE 广播 + 路由注册 + 日志/信标                          │
│  store / secrets / servers / quick   ·   ssh(SshManager)                  │
│  sftp / files / transfers / media / dialog                                │
│                              │ ssh2 Client（keepalive 15s，超时 20s）      │
└──────────────────────────────┼───────────────────────────────────────────┘
                               ▼
                      远程主机 sshd（PTY / exec / SFTP）
```

设计取舍：

1. **连接不借道 DSH 自带的 `ssh` 服务**。那个服务是「单会话、断线即作废」的一次性执行通道，无法满足 keyboard-interactive、逐字节 PTY 流、TOFU 指纹回调与重连保活；因此用 `ssh2` 自建 `SshManager`，一个服务器一个 Client，重连后恢复 PTY。
2. **浏览器 ↔ 宿主用 HTTP 而不是 WebSocket**。`webServer` 暴露的是裸 `req/res`，做 SSE 比 upgrade 协商 + 心跳 + 分帧简单得多；终端字节走 SSE（宿→浏览器）、按键走 RPC（浏览器→宿），两条路径各自天然背压。
3. **大字节流不上 RPC**。上传/下载/媒体各走独立 HTTP 路由，RPC 只传控制和进度，避免 16MB JSON body 上限与 base64 放大。

---

## 3. 宿主侧设计

### 3.1 装配

`index.js` 等 `webServer` 就绪 → `createHub()`（立刻注册 `/api` 与 `/events`）→ 按固定顺序 `import('./lib/<m>.js')` 并 `await install(hub, services)`：

`store → secrets → servers → quick → ssh → sftp → files → dialog → transfers → media`

- 每个模块独立 `install`，**任何一个模块抛错只降级对应功能**，不会拖垮插件（日志留痕）。
- `services` 是模块间唯一的横向依赖：`store` 提供持久化，`ssh` 提供 `withSftp/requireReady/openShell/exec`，文件与传输模块只依赖 `services.ssh`。
- 长生命周期资源（定时器、SSH Client、文件句柄、PowerShell 子进程）统一 `hub.onDispose()`，插件卸载时逆序清理。

### 3.2 SSH 会话模型（`lib/ssh.js`）

```
disconnected ──connect()──▶ connecting ──▶ authenticating ──▶ connected
      ▲                        │                 │                │
      │                        │ 20s 超时        │ keyboard-      │ 断线
      │                        ▼                 │ interactive?   ▼
      └──── stopRetry() ── retrying ◀────────────┴──────────  error/retrying
                                                  重连 ≤6 次，退避 1s→2s→4s→…→30s 上限
```

- **TOFU 指纹**：`hostVerifier` 在握手期同步回调，无法 `await`。做法是：未登记指纹 → 立即记下 `pendingHostKey`、状态切 `connecting`、`emit({type:'hostkey', pending:{kind:'new'}})`，同时**先回 false 拒绝本次握手**；用户点「记住并继续」→ `hostkey.answer` 落盘指纹 → 自动重连建立正式连接。指纹与已登记值不一致 → 直接拒绝、状态 `error`、`emit({type:'hostkey', pending:{kind:'changed', previous}})`，永不自动接受。
- **认证**：优先 `password`（用加密存储的明文，只在主进程内存里解密）或 `privateKey`；`tryKeyboard: true`，`keyboard-interactive` 事件挂起为 `auth.answer` 交互（多 prompt 表单）。
- **重连**：非用户主动断开（`intentional=false`）时进入 `retrying`，指数退避最多 6 次；`stopRetry` 中止并落 `error`；重连成功后对已存在的终端 `terminalId` 重新 `openShell` 并重发 `term` 流（前端保留滚动历史，只追加一条「已重连」提示）。
- **home 推导**：连接成功后 `sftp.realpath('.')` 或 `exec('pwd')`，结果缓存进会话对象，供文件面板跳转。
- **SFTP 串行化**：同一 serverId 的 `withSftp(fn)` 用 promise 队列串行执行，避免 ssh2 在同一通道上并发请求导致的 `Channel open failure`。

### 3.3 数据落盘

```
<DSH_HOME>/dsh-remote-ssh/
├── ssh-servers.json     服务器记录（含密文凭据，绝不同步、绝不出本机）
├── quick-commands.json  快捷命令（scope: global | <serverId>）
├── transfers.json       传输历史（最近 200 条）
├── media-cache/         媒体磁盘缓存（LRU ≤ 512MB）
└── logs/{dsh-remote-ssh,client}.log
```

- 原子写：`.tmp` → `rename`，避免半截 JSON。
- 凭据字段形如 `{ v:1, alg:'dpapi'|'aesgcm', data }`；解密失败返回 `null` 而非抛错（提示重填）。
- **ServerView 永不含明文**：只暴露 `hasPassword / hasPassphrase / keyPath` 布尔与展示字段。

---

## 4. 协议设计

### 4.1 RPC

`POST /dsh-remote-ssh/api`，body `{ endpoint, payload }`，HTTP 恒 200：

```json
{ "ok": true,  "value": … }
{ "ok": false, "error": { "code": "ssh/hostkey-untrusted", "message": "…", "details": {…} } }
```

错误码族：`input/invalid`、`ssh/*`、`fs/*`、`transfer/*`、`dialog/*`、`internal`。前端用 `errorText()` 统一展示，`details` 用于结构化恢复（如 `fs/conflict` 带 `current` 供「强制覆盖」比较）。

### 4.1.1 系统信息采集（`system.stats`）

磁盘/内存/负载由**一次** `ssh.exec` 完成，命令用 `@@marker` 分段，避免多次往返：

```
LC_ALL=C sh -c 'echo "@@uname"; uname -s; uname -r; uname -n;
                echo "@@df"; df -Pk;
                echo "@@meminfo"; cat /proc/meminfo;
                echo "@@loadavg"; cat /proc/loadavg;
                echo "@@uptime"; cat /proc/uptime; echo "@@end"'
```

- `df -Pk` 固定 1024 字节块与 POSIX 列，挂载名带空格也能解析（最后一段整段取用）；容量 0 的行丢弃，同 `挂载点+文件系统` 去重，`/` 固定排第一。
- `/proc` 缺失（macOS/BSD）时 `mem/load/uptime` 返回 `null`，前端只显示磁盘，不报错。
- 1s 内重复请求复用上次结果（`fresh:true` 绕过），多个面板/胶囊同时轮询不会放大远端命令量。
- 占用率阈值统一在客户端：≥85% 黄、≥95% 红。

### 4.2 事件（SSE，宿 → 浏览器）

| type | 语义 |
| --- | --- |
| `hello` | 连接建立（前端据此判定通道可用） |
| `ssh` | 连接状态变化（含 attempt/maxAttempts/nextRetryAt/fingerprint） |
| `hostkey` | 待确认指纹（新主机 / 指纹变化） |
| `auth` | keyboard-interactive 请求（prompts 数组） |
| `term` / `term-exit` | 终端字节（base64）/ 会话退出 |
| `transfer` | 传输进度快照（节流 ~200ms） |
| `toast` | 宿主侧提示（对话框失败等） |

慢客户端保护：单连接写缓冲 > 4MB 丢帧（终端会被后续帧追平），25s 心跳注释行防中间层断流。

### 4.3 流式路由

- `POST /dsh-remote-ssh/upload?t=<transferId>&i=<index>`：请求体即文件字节，边读边写远端 SFTP（64KB 分块），节流进度。
- `GET /dsh-remote-ssh/download?t=<transferId>&i=<index>`：SFTP 读流管道到响应，`Content-Disposition` 带 UTF-8 文件名。
- `GET /dsh-remote-ssh/media?server=<id>&path=…`：`Accept-Ranges: bytes`，支持 `206 + Content-Range`、非法 Range → `416`，缓存未命中才回源。
- 安全：全部走同源校验（`isSameOrigin`），媒体与文件路径规范化后必须是绝对路径，拒绝穿越。

---

## 5. 文件与编辑

- `Entry`：`{ name, path, type, size, mtime, mode, modeString, uid, gid, isSymlink, linkTarget? }`；`modeString` 完整支持 `s/S/t/T`（setuid/setgid/sticky）。
- `revision = ${size}:${round(mtimeMs)}`：客户端只做相等比较，保存时提交旧 revision；不等则 `fs/conflict` 返回 `details.current`，前端给「重新载入 / 强制覆盖 / 取消」三选一。
- 文本 > 5MB → `fs/too-large`，UI 提示下载后本地编辑（防止把浏览器和 RPC 一起拖死）。
- 递归搜索：BFS + 上限 500 结果 / 30000 扫描项 / 12 层，返回 `truncated/scanned/maxDepthHit`，UI 明示截断。

## 6. 传输

- **上传**：前端把文件/目录展开成 `{relPath,size}` 列表 → `transfer.beginUpload` 由宿主预分配远端路径并做**同名自动编号**（`name (1).ext`，绝不覆盖）→ 前端 8 并发 `POST upload`，每完成一项合并进度。
- **下载**：单文件走「另存为」（`dialog.saveFile`）后流式取回写盘；目录/多选走 `transfer.beginDownload` + `pickDirectory` + 3 并发。
- **状态机**：`running → done|failed|cancelled`，记录 `total/completed/failed/bytes/totalBytes/speedBps/current`；历史持久化，`retry` 只重排失败项，`clear` 只清已结束记录。

## 7. 客户端 UI

首页显示首次连接表单或可搜索的服务器卡片。山景用本地 Canvas 在挂载时绘制一次。进入会话后，服务器列表收进左侧抽屉，文件面板与终端并排。面板宽度小于 560px 时文件栏按需覆盖显示。

```
┌ 状态条：[服务器▾] [文件▸]  名称  user@host:port  ●已连接   [外观] [断开连接] ┐
├───────────────────┬──────────────────────────────────────────────────────┤
│ 远程文件（280px）  │ 标签栏： [终端 #1] [终端 #2] [notes.md]  + ⊞ ⧉ ⟳      │
│ · 面包屑（左折叠） ├──────────────────────────────────────────────────────┤
│ · 工具栏 + … 菜单  │ 分屏区（左右/上下，拖动 gutter）                      │
│ · 列表 名称/大小   │  终端（xterm，深色默认） | 编辑器（CodeMirror 语法高亮）│
│ · 26px 行高 紧凑   ├──────────────────────────────────────────────────────┤
│ · 共 N 项          │ 传输 Dock：当前进度 / 历史 / 取消 / 重试              │
└───────────────────┴──────────────────────────────────────────────────────┘
   ↑ 服务器列表 = 左侧 330px 抽屉（topbar 按钮 / ESC / 点外部关闭，选中后自动关）
```

- 界面颜色由 `--lssh-*` 变量控制，跟随应用模式读取宿主的 `--dsw-alias-*`。类名统一使用 `lssh-` 前缀。
- 服务器卡片（指纹锁、最近连接、状态点）仍在抽屉里；状态 chip 常驻 topbar，所以不看列表也知道连着谁。
- 文件面板宽度 220–560（默认 280，双击分割条复位，`localStorage: dsh-remote-ssh.filesWidth`）；窄栏下 `compact` 模式只留名称/大小两列、行高 26px、次要操作收进 `…` 菜单。
- 工作台、终端和编辑器共用 `appearance.js`：深色（默认，午夜蓝 `#10121d` 和杏橙色光标）/ 浅色 / 跟随应用，三档全局同步。
- 终端：scrollback 8000、WebGL（失败回退 canvas）、`Ctrl+Shift+±` 字号、`Ctrl+Shift+F` 搜索（区分大小写/上下一个）、右键菜单、输入按 8~16ms 合并后再发 RPC。
- 文件面板：虚拟滚动（只渲染窗口内行）、Ctrl/Shift 多选、表头排序、即时过滤 + 回车递归搜索、拖放到目录行/面包屑移动；compact 下单击文件即开编辑器 tab（Ctrl/Shift 单击只多选）。
- 编辑器：CodeMirror6 + 按文件名识别约 30 类语言 + 快捷键 + 冲突三选一（>1MB 关闭语法高亮，>5MB 不自动载入）；媒体用 `<img>/<video>/<audio>` 直连 `media` 路由。
- 因为无法在开发机上看渲染结果，**所有关键路径写 `report()` 信标** → `<dataDir>/logs/client.log`，配合 `Boundary` 错误边界与可见横幅，避免静默白屏。

### 独立窗口（popout）与布局持久化（1.1.0）

```
主窗口  ── window.open('/dsh-remote-ssh/popout?server=<id>', 'lss-pop-<id>') ──▶  独立浏览器窗口
                                                                                 （同一个 Host、同一条 SSE 之上的第二个客户端）
宿主：GET /dsh-remote-ssh/popout      → 内联 HTML 外壳（#root + <link>/<script>）
      GET /dsh-remote-ssh/popout.js   → client/popout.js（IIFE，自带 React 18 + xterm + CodeMirror）
      GET /dsh-remote-ssh/popout.css  → 独立文档的基础样式（html/body/#root 另起一套，不受主应用 CSS 影响）
```

- 独立窗口渲染同一个 `<App standalone popoutServerId>`：不读也不写 `localStorage: …selected`，不渲染服务器抽屉 / 「切回对话」，「断开连接」变成「关闭窗口」。
- 两个窗口对同一 `serverId` 各自持有标签页与 PTY（宿主侧 `openShell` 各开一个），互不影响；`hub.emit` 本来就是向所有 SSE 连接广播，无需改动。
- 布局持久化：`localStorage['dsh-remote-ssh.layout.<serverId>'] = {tabs,panels,ratios,activeKey,direction}`，600ms 节流写入、卸载强制 flush；读取时先结构清洗再交给 `repairLayout()` 做语义校验（空面板收掉、全空补终端），校验失败回落「一个新终端 + 一个面板」。
- 终端标签的 `id` 就是 paneKey，恢复后能接回 `terminal.js` 模块级 `sessions` 里同一个 PTY 并回放 transcript，所以「切走再切回」「弹到独立窗口」都不丢滚动历史。
- 会话恢复：面板挂载后若 `ssh.states` 显示 `connected` 则只切视图、不发 `servers.connect`；否则自动重连一次（`autoConnectRef` 保证每个 `selectedId` 每挂载只试一次，失败不循环）。
- 缓存：host 侧 `lib/popout.js` 用 `stat(mtimeMs+size)` 校验的内存缓存复用 1.8MB 的 popout 包，`ETag` 命中直接 304；资源缺失返回 503 而不是 404。

## 8. 性能与配额

| 项 | 上限 | 原因 |
| --- | --- | --- |
| RPC body | 16MB | 防内存放大 |
| 文本编辑 | 5MB | CodeMirror 与 JSON 往返成本 |
| 上传并发 / 下载并发 | 8 / 3 | 单 SSH 通道 SFTP 吞吐与稳定性 |
| 传输批量 | 10000 文件 | 用户规格上限 |
| 媒体缓存 | 512MB LRU | 磁盘可控 |
| 传输历史 | 200 条 | 落盘体积 |
| SSE 单连接缓冲 | 4MB 软限 | 慢客户端保护 |
| 终端回滚 / 面板数 | 8000 行 / 4 | 用户规格 |

## 9. 风险与已知限制

1. **无真实 SSH 主机联调**：连接/认证/PTY/SFTP 的端到端验证需要一台可达的 sshd；代码按 ssh2 官方语义实现，但首次真机连接需用户配合验证。
2. **PowerShell 对话框**在受限策略环境可能被拦（返回 `dialog/failed`）；中文路径依赖 `-EncodedCommand` 传参。
3. **Electron safeStorage 探测**：若宿主不注入 electron 模块则退回 AES-GCM（安全性略降但仍是本机绑定 + 加密存储）。
4. **自定义协议**：`dsh-remote-ssh://` 由同源 HTTP 路由替代，行为一致但 URL 形态不同。
5. **大文件下载**：浏览器侧只能拿 Blob 再经 RPC 写盘，>50MB 会走「直接 `a[download]`」降级。

## 10. 验证方案

1. 宿主：`node --check` 全量文件 + fake-hub 冒烟（store 原子写、secrets 往返、files 保护逻辑、media Range 头）。
2. 集成：`node scripts/build.mjs` 产物非空且 `require("react")` 保持 external；`plugin_manager install_bundle` 安装成功。
3. 运行时：`POST /dsh-remote-ssh/api {endpoint:'servers.list'}` 返回 200 + `{ok:true}`；`GET /dsh-remote-ssh/events` 首帧 `hello`；`<dataDir>/logs/client.log` 出现 `boot` / `panel` 信标 → 说明客户端模块已加载并渲染。
4. 界面：用户刷新 GUI 后从左侧栏进入「远程服务器」，按八条规格逐项走查（连接状态、指纹、终端分屏、文件列表、权限、上传下载、编辑保存）。

## 10. 实现与设计文档的偏差（已验证，均为更简的等价实现）

1. **目录下载不是 zip 流**：`lib/transfers.js` 的 `walkRemoteDir` 把目录递归展平成逐文件 item（`beginDownload` 返回 `items:[{index,name,relPath,size}]`），浏览器按 `item.relPath` 逐项取回再落盘。优点：单文件失败不影响其余项、可续传；代价：无单一「下载包」。已在 `dsh-remote-ssh-scratch\host-core\e2e-fs.mjs` 用真 SSH 栈验证（含目录内不可读文件只失败该项）。
2. **下载并发由客户端控制**：服务端 `transfer.beginDownload` 只做规划不排队（items 无 status 字段），浏览器串行/限并发自己决定；上传才是宿主侧 8 路并发（`lib/transfers.js` 流式路由 + 客户端并发池）。
3. **媒体缓存阈值 `CACHE_FULL_MAX = 32MB`**（`lib/media.js`）：≤32MB 首次整文件落 `media-cache/`、后续 Range 由磁盘服务；>32MB 走远端直读 + Range 透传（33MB 路径已测）。
4. **媒体 503** 仅对应 `ssh/not-connected`，响应体是 `{ok:false,error:{code,message,details}}` 可读 JSON；浏览器端按 `error.code` 区分，不当成"服务端故障"。
5. 目录下载的失败形态：响应先 `writeHead(200, Content-Length)` 再流式读，远端 READ 失败时流被中止（客户端看到 aborted），不是 4xx JSON —— 客户端 `fetchBlob` 早已按 reject 计入 failed 并继续下一项。

## 11. 打包形态（发布可控）

- **运行期零 npm 依赖**：`scripts/build-host.mjs` 用 esbuild 把 `index.js` + `lib/*` + `ssh2` 打成单文件 `host/index.js`（ESM，banner 里用 `createRequire` / `fileURLToPath` 垫出 `require`、`__filename`、`__dirname`），`cpu-features` 与 `*.node` 外置——两者都在 ssh2 的 try/catch 内，解析失败自动回退纯 JS，不影响功能。
- 原因：`ssh2` 带 install 脚本与 native 可选依赖，任何用户 `dsh plugin add dsh-remote-ssh` 都会撞上 pnpm 的 `ERR_PNPM_IGNORED_BUILDS`，必须手动批准构建才能激活；打包后安装不再触发任何 install 脚本。
- `package.json` 只发布 `host/`、`client/`、`locale/`、`icon.svg`、`cordis.patch.yml` 与文档（源码 `index.js` / `lib/` 不发布）；`exports["."]` 指向 `./host/index.js`。
- `scripts/check-bundle.mjs` 是发布包自检：加载 `host/index.js` 的 `apply`，起真 http server + 假 SSH 服务器，跑「测试连接 → 保存 → 连接 → 接受指纹 → 列目录 → 读文件」11 项。
