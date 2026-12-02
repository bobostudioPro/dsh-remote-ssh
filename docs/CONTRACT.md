# dsh-remote-ssh 冻结契约 (v1)

> 这份文件是并行开发时**唯一的事实来源**。任何人改动契约必须先通知 Lead。
> 包名 / 客户端模块 id 必须都是 `dsh-remote-ssh`（DSH 按包名请求 `/plugins/?<包名>/client.js`，id 不一致会被静默丢弃）。

## 1. 文件归属（写作用域，互不重叠）

| 路径 | 归属 | 说明 |
| --- | --- | --- |
| `package.json` `cordis.patch.yml` `icon.svg` `locale/*.json` `README.md` `docs/*` `scripts/build.mjs` | **Lead** | 打包 / 构建 / 文档 |
| `index.js`(根) `lib/util.js` `lib/hub.js` `src/client/entry.js` `src/client/styles.css` | **Lead** | 入口装配 / RPC + SSE + 样式底座 |
| `lib/store.js` `lib/secrets.js` `lib/ssh.js` `lib/servers.js` `lib/quick.js` | **host-core** | 服务器 CRUD / 凭据 / 连接管理 / 快捷命令 |
| `lib/sftp.js` `lib/files.js` `lib/transfers.js` `lib/media.js` `lib/dialog.js` | **host-files** | 文件操作 / 上传下载 / 媒体流 / 系统对话框 |
| `src/client/app.js` `src/client/terminal.js` `src/client/workspace.js` `src/client/servers-page.js` | **client-shell** | 主面板 / 终端 / 工作区 |
| `src/client/files.js` `src/client/file-ops.js` `src/client/editor.js` `src/client/transfers-ui.js` `src/client/styles-files.css` `src/client/styles-editor.css` | **client-files** | 远程文件面板 / 文件操作 UI / 编辑器 / 上传下载 UI |
| `src/client/ui.js` `src/client/api.js` | **Lead** | 共享 UI 原语 + 传输层（只读使用，改动须通知） |
| `client/client.js` | 构建产物 | `npm run build` 生成，**禁止手改** |

## 2. 宿主侧模块装配

根目录 `index.js`（Lead 维护）在 `webServer` 就绪后**按固定顺序** `await import('./lib/<name>.js')`，每个模块必须导出 `install(hub, services)`：

```js
// lib/servers.js
export function install(hub, services) { /* services.store / services.secrets / services.ssh */ }
```

装配顺序（`index.js` 里的 `MODULES`，改顺序必须找 Lead）：

```
store → secrets → servers → quick → ssh → sftp → files → dialog → transfers → media
```

`services` 由各模块在 `install` 里自己挂（按上面的顺序，后面的模块能用前面的字段）：

```js
services.store     = createStore(hub)          // store.js
services.secrets   = createSecrets(hub)        // secrets.js
services.ssh       = createSshManager(hub, services)   // ssh.js（依赖 store + secrets）
// servers.js / quick.js / files.js / transfers.js / media.js 内按需补 services 字段
```

- 模块缺失或 `install` 抛错 → `index.js` 只记日志、降级对应功能，**不会**让整个插件失败。
- `install` 里的长生命周期资源（定时器、连接、文件句柄）必须挂 `hub.onDispose(fn)`。
- 单次 `install` 内不要阻塞太久（`await` 只用于轻量初始化，重活放到首次使用时）。

## 3. hub API（lib/hub.js，Lead 维护，**已实现**）

```js
import { ROUTE_PREFIX, API_PATH, EVENTS_PATH } from './hub.js'   // '/dsh-remote-ssh' / '/dsh-remote-ssh/api' / '/dsh-remote-ssh/events'

const hub = createHub({ ctx, config, dataDir })
hub.rpc(endpoint, handler)      // handler(payload, req) → value | Promise<value>；返回 unregister()
hub.route(kind, path, handler)  // kind:'exact'|'prefix'；handler(req: IncomingMessage, res: ServerResponse)
hub.emit({ type:'…', … })       // 广播给所有 SSE 客户端（纯 JSON，必须带 type）
hub.fail(code, message, details) // 返回 HubError，throw 它即可
hub.dataDir  hub.cacheDir  hub.logsDir
hub.log(level, message, extra)  // level:'info'|'warn'|'error' → <dataDir>/logs/dsh-remote-ssh.log（JSONL）
hub.onDispose(fn)               // 卸载清理（逆序执行）
hub.now()  hub.newId(prefix)  hub.streamCount()  hub.services
```

`lib/util.js` 导出：`HubError` `fail` `toFailure` `id` `b64` `fromB64` `readJsonBody(req, limit?)` `sendJson` `sendRpcValue` `sendRpcFailure` `isSameOrigin` `parseUrl` `clamp` `sleep` `safeBaseName` `createThrottle`。

**客户端信标**：`endpoint: 'debug.report'`（payload `{scope,message,detail}`）由 hub 内置处理，直接追加到 `<dataDir>/logs/client.log`，**不需要**任何模块注册。

**RPC 协议**（浏览器 → 宿主）
- 请求：`POST /dsh-remote-ssh/api`，`Content-Type: application/json`，body `{ "endpoint": "files.list", "payload": { ... } }`
- 成功：`200 { "ok": true, "value": <任意 JSON> }`
- 失败：`200 { "ok": false, "error": { "code": "ssh/not-connected", "message": "…", "details": {…} } }`（HTTP 状态恒为 200，除非 body 不合法 → 400）
- 错误码约定：`input/invalid` `ssh/not-connected` `ssh/auth-failed` `ssh/hostkey-untrusted` `ssh/hostkey-mismatch` `ssh/timeout` `ssh/connect-failed` `fs/not-found` `fs/exists` `fs/forbidden` `fs/too-large` `fs/conflict` `transfer/limit` `transfer/unknown` `dialog/failed` `internal`

**事件流**（宿主 → 浏览器）
- `GET /dsh-remote-ssh/events` → `text/event-stream`，每条 `data: <json>\n\n`，25s 心跳注释行 `: ping`
- 客户端连接后宿主先发 `{ "type": "hello", "at": <ms> }`

## 4. 事件负载（host → client）

```ts
// 连接状态（任何变化都发）
{ type:'ssh', serverId, state: SshState }
// SshState: { status:'disconnected'|'connecting'|'authenticating'|'connected'|'retrying'|'error',
//             since:number, error?:{code,message}, attempt?:number, maxAttempts?:number,
//             nextRetryAt?:number, lastConnectedAt?:number,
//             fingerprint?:{algo,sha256}, hostKeyPending?:boolean, authPending?:boolean }
{ type:'term', terminalId, serverId, data:<base64 原始字节> }
{ type:'term-exit', terminalId, serverId, code }
{ type:'hostkey', serverId, pending:{ host, port, algo, sha256, kind:'new'|'changed', previous?:string } | null }
{ type:'auth', serverId, requestId, name, instructions, prompts:[{prompt,echo}] }   // keyboard-interactive
{ type:'auth-done', serverId, requestId, ok }
{ type:'transfer', transfer:TransferSnapshot }       // 每次进度变化节流 150ms 全量快照
{ type:'toast', level:'info'|'warn'|'error', message }
```

## 5. 服务器记录（存储 & 视图）

```js
// 存储于 <DSH_HOME>/dsh-remote-ssh/ssh-servers.json
{
  id:'srv_xxxxxxxx', name:'生产机', host:'1.2.3.4', port:22, username:'root',
  auth:'password'|'key',
  keyPath:'C:\\Users\\me\\.ssh\\id_ed25519',    // 私钥文件路径（本机）
  hostFingerprint:{ algo:'ssh-ed25519', sha256:'SHA256:…', acceptedAt:1712000000000 } | null,
  lastConnectedAt: 1712000000000,
  createdAt, updatedAt,
  secret:{ password?: EncBlob, passphrase?: EncBlob, privateKey?: EncBlob }   // 密文，永不出宿主
}
// 渲染层视图（永不含 secret 明文/密文）
{ id,name,host,port,username,auth,keyPath,
  passwordSet:boolean, passphraseSet:boolean, hasStoredKey:boolean,
  hostFingerprint:{algo,sha256,acceptedAt}|null, lastConnectedAt, createdAt, updatedAt }
```

## 6. RPC 端点表

### 6.1 servers / 连接（host-core）
| endpoint | payload | 返回 |
| --- | --- | --- |
| `servers.list` | — | `{ servers: ServerView[], now }` |
| `servers.save` | `{ server:{id?,name,host,port,username,auth,keyPath?}, password?:string\|null, passphrase?:string\|null, privateKeyText?:string\|null, clearPassword?:boolean, clearPassphrase?:boolean }` | `{ server: ServerView }` |
| `servers.delete` | `{ id }` | `{ ok:true }` |
| `servers.test` | `{ server:{id?,name,host,port,username,auth,keyPath?}, password?, passphrase?, privateKeyText? }`（传 `id` 时可全复用已存凭据） | `{ ok:true, host, port, username, authMethod:'password'\|'publickey', hostKeyAlgo, sha256:'SHA256:…', ms, trusted }`；失败 code ∈ `ssh/connect-failed` / `ssh/auth-failed` / `ssh/timeout` / `ssh/hostkey-mismatch`（details.saved/actual，认证前中止）/ `input/invalid`。**不建会话、不发 ssh 事件、不落盘、不动 lastConnectedAt**（临时 ssh2.Client 探测，15s 超时） |
| `servers.connect` | `{ id }` | `{ state: SshState }`（异步继续，进度走事件） |
| `servers.disconnect` | `{ id }` | `{ state }` |
| `servers.reconnect` | `{ id }` | `{ state }` |
| `servers.stopRetry` | `{ id }` | `{ state }` |
| `ssh.states` | — | `{ states: Record<serverId,SshState>, pendings:{hostkeys:[],auths:[]} }` |
| `hostkey.answer` | `{ serverId, accept:boolean, remember:boolean }` | `{ state }` |
| `auth.answer` | `{ serverId, requestId, responses:string[] }` | `{ ok:true }` |
| `ssh.openTerminal` | `{ serverId, cols, rows, cwd? }` | `{ terminalId, cwd, home }` |
| `ssh.input` | `{ terminalId, data:<base64> }` | `{ ok:true }` |
| `ssh.resize` | `{ terminalId, cols, rows }` | `{ ok:true }` |
| `ssh.closeTerminal` | `{ terminalId }` | `{ ok:true }` |
| `ssh.exec` | `{ serverId, command }` | `{ code, stdout, stderr }` |
| `ssh.home` | `{ serverId }` | `{ home }` |
| `system.stats` | `{ serverId, fresh? }` | `{ serverId, sampledAt, os:{system,release,hostname}, uptimeSec, load:{one,five,fifteen}, mem:{totalKb,usedKb,availableKb,usedPercent,swapTotalKb,swapUsedKb,swapPercent}\|null, disks:[{filesystem,mount,sizeKb,usedKb,availKb,usedPercent,kind}] }` |
| `system.drop` | `{ serverId? }` | `{ ok }` |

### 6.2 快捷命令（host-core, quick.js）
| `quick.list` | — | `{ commands: [{ id, text, label?, scope:'global'\|serverId, createdAt }] }` |
| `quick.save` | `{ command:{id?,text,label?,scope} }` | `{ command }` |
| `quick.delete` | `{ id }` | `{ ok:true }` |

### 6.3 文件（host-files）
| `files.home` | `{ serverId }` | `{ home }` |
| `files.list` | `{ serverId, path }` | `{ path, parent, home, entries: Entry[] }` |
| `files.stat` | `{ serverId, path }` | `{ entry: Entry }` |
| `files.mkdir` | `{ serverId, dir, name }` | `{ path }` |
| `files.rename` | `{ serverId, from, name }` | `{ path }`（同名目标存在 → `fs/exists`，不覆盖） |
| `files.move` | `{ serverId, paths:string[], toDir }` | `{ moved:[{from,to}], failed:[{path,code,message}] }` |
| `files.remove` | `{ serverId, paths:string[] }` | `{ removed:string[], failed:[…] }`（拒绝 `/`、`~`、主目录本身 → `fs/forbidden`） |
| `files.chmod` | `{ serverId, paths:string[], mode:number }` | `{ changed:string[], failed:[…] }` |
| `files.search` | `{ serverId, dir, query }` | `{ results:Entry[], truncated:boolean, scanned:number, maxDepthHit:boolean, elapsed }` |
| `files.readText` | `{ serverId, path, maxBytes?=5242880 }` | `{ content, revision, size, mtime, encoding:'utf8', truncated }`（>5MB → `fs/too-large`） |
| `files.writeText` | `{ serverId, path, content, revision, force? }` | `{ revision, size, mtime }`（`revision` 不匹配且非 force → `fs/conflict` 带 `details.current`） |

```ts
// Entry
{ name, path, type:'dir'|'file'|'link', size, mtime, mode:number /*0o755*/, modeString:'-rwxr-xr-x',
  uid, gid, isSymlink:boolean, linkTarget?:string }
// revision = `${size}:${Math.round(mtimeMs)}`（客户端只比较不解析）
```

### 6.4 上传 / 下载 / 传输（host-files）
| `transfer.beginUpload` | `{ serverId, destDir, entries:[{relPath, size}], presetRename?:true, checkConflicts?:true }` | `{ transferId, items:[{index,relPath,name,remotePath,renamed:boolean}], maxFiles }`; with `checkConflicts:true` and collisions, returns `{ conflicts:[{relPath,name,remotePath}], destDir }` without creating a transfer |
| `transfer.cancel` | `{ transferId, index? }` | `{ ok:true }` |
| `transfer.beginDownload` | `{ serverId, paths:string[], kind:'files'\|'folder' }` | `{ transferId, items:[{index,name,relPath,size}], total, totalBytes }` |
| `transfer.list` | — | `{ transfers: TransferSnapshot[] }` |
| `transfer.retry` | `{ transferId }` | `{ transfer: TransferSnapshot }` |
| `transfer.clear` | — | `{ ok:true }`（清空已结束记录） |
| `transfer.pause` | `{ transferId }` | `{ ok:true }` |

HTTP（非 RPC，流式）：
- `POST /dsh-remote-ssh/upload?t=<transferId>&i=<index>` — body 为文件原始字节（可 `Transfer-Encoding: chunked`）；响应同 RPC 封装
- `GET /dsh-remote-ssh/download?t=<transferId>&i=<index>` — 流式下发，`Content-Disposition: attachment; filename*=UTF-8''<name>`，`X-Remote-Path: <base64url>`
- `GET /dsh-remote-ssh/media?server=<id>&path=<urlencoded>` — `Content-Type` 自动、支持 `Range: bytes=`（206 + `Content-Range` + `Accept-Ranges: bytes`）
- `POST /dsh-remote-ssh/log` — `{ scope, message, detail? }` 客户端自检信标，写入 `logs/client.log`

```ts
// TransferSnapshot
{ id, kind:'upload'|'download', serverId, status:'running'|'done'|'failed'|'cancelled',
  total, completed, failed, bytes:number, totalBytes:number, speedBps:number,
  current:[{index,name}], items:[{index,name,relPath,remotePath,size,status:'pending'|'active'|'done'|'failed'|'cancelled', error?, bytes}],
  startedAt, endedAt?, renammed:number }
```

### 6.5 系统对话框（host-files, dialog.js）
| `dialog.saveFile` | `{ defaultName, filters?:[{name,extensions:[]}] }` | `{ path:string\|null, cancelled:boolean }` |
| `dialog.pickDirectory` | `{ title? }` | `{ path:string\|null, cancelled:boolean }` |
| `dialog.pickFile` | `{ title?, filters? }` | `{ path:string\|null, cancelled:boolean }` |
| `dialog.reveal` | `{ path }` | `{ ok:true }` |
| `dialog.writeLocal` | `{ path, contentBase64 }` | `{ ok:true, path }`（下载"另存为"写入目标文件） |

## 7. SshManager 接口（host-core 提供，host-files 依赖）

```js
services.ssh.getState(serverId) -> SshState
services.ssh.listStates() -> Record<serverId,SshState>
services.ssh.connect(serverId), .disconnect(serverId), .reconnect(serverId), .stopRetry(serverId)
services.ssh.requireReady(serverId) -> { client, home }        // 未连接抛 hub.fail('ssh/not-connected')
services.ssh.withSftp(serverId, fn) -> Promise<T>              // fn(rawSftp) —— ssh2 原生 SFTP 对象
services.ssh.exec(serverId, command) -> Promise<{code,stdout,stderr}>
services.ssh.openShell(serverId, {cols,rows,cwd}) -> { id, write(buf), resize(c,r), close() }
services.ssh.onStateChange(cb) -> off                          // cb(serverId, state)
```
- `lib/sftp.js` 导出 `wrapSftp(rawSftp)`：把 ssh2 回调式 SFTP 包成 Promise 版本
  `{ list(path), stat(path), lstat(path), mkdir(path,mode), rename(from,to), unlink(path), rmdir(path), chmod(path,mode), realpath(path), readFile(path,max), writeFile(path,data,mode?), createReadStream(path,opts), createWriteStream(path,opts), end() }`
- 所有远程路径用 POSIX 拼接（`lib/sftp.js` 内置 `posix` 帮助函数），不要用 `node:path`。

## 8. 客户端模块契约（client-shell）

`src/client/entry.js` 由 esbuild 打成 `client/client.js`，外层 `window.__ModuleLoader__.load({ id:'dsh-remote-ssh', factory })` 壳由 `scripts/build.mjs` 的 banner/footer 提供（entry 里**不要**再写这层壳）。

**entry.js 已经由 Lead 写好**（样式注入、错误钩子上报、两个槽位注册、`inject:['slots','layout']`）；client-shell **只需维护 `app.js` 及其子组件**，不要改 entry.js，除非先通知 Lead。

已注册的槽位（不要重复注册）：

```js
{ name:'sidebar.panellist', id:'dsh-remote-ssh', order:20, label:'远程服务器' }   // 渲染 icon，收到 props { size:number, active:boolean }
{ name:'main', key:'dsh-remote-ssh' }                                             // 渲染整块工作台
```

`App`（`src/client/app.js`）导出一个无 props 组件，内部自己：
- 用 `subscribe({ onEvent, onStatus })` 订阅宿主事件（SSE），把 `ssh` / `hostkey` / `auth` / `transfer` / `term` 事件分发给子组件；
- 用 `rpc('servers.list')` 拉初始状态；
- 布局：左侧服务器列表（选中后进入工作台）；工作台 = 面板头 + 标签栏 + 分栏区域；
- 切回对话：`ctx.layout.selectPanel('conversation')`（`ctx` 可从 `entry.js` 传入或用 props 透传，由 client-shell 决定，但不要在 app.js 里重新 import entry.js）。

约定：
- 主面板容器必须 `height:100%; min-height:100%`，滚动自己管。
- 类名一律 `lssh-` 前缀；颜色只用 `--dsw-alias-*` token。
- 组件用 `e(...)`（`ui.js` 导出），**不写 JSX**（构建无 JSX 配置）。
- 重要节点（挂载、连接状态切换、错误）调 `report(scope, message, detail)` 写宿主日志，便于无 devtools 排障。
- 每个组件文件都要能被 `client.js` 打进同一个 bundle（无动态 import，避免运行时路径问题）。

## 9. 客户端共享模块（Lead 提供，**已实现**，直接用）

```js
// src/client/api.js
export const RPC_PATH, EVENTS_PATH, MEDIA_PATH, UPLOAD_PATH, DOWNLOAD_PATH
export class ApiError extends Error { code, details }
export function rpc(endpoint, payload, options?) -> Promise<value>       // options: {signal, timeoutMs}
export function subscribe({ onEvent, onStatus }) -> unsubscribe          // EventSource，自动重连
export function report(scope, message, detail?)                          // 写宿主 logs/client.log
export function mediaUrl({ serverId, path, revision?, inline? })
export function downloadUrl({ transferId, index })
export function uploadUrl({ transferId, index })
export function fmtBytes(n), fmtRate(n), fmtDuration(ms), fmtTime(ts), fmtAbsTime(ts), fmtMtime(ts)
export function joinRemote(dir, name), parentRemote(path), baseNameRemote(path), splitRemote(path), normalizeRemote(path)
export function expandRemoteHome(value, home), resolveRemoteInput(value, base, home), completionTarget(value, base, home), matchDirSuggestions(entries, prefix, limit?)
export function fileKind(entry) -> 'dir'|'image'|'video'|'audio'|'archive'|'text'|'binary'
export function fileIconName(kind), fileExt(name), errorText(err)

// src/client/react.js
export default React   // 具名导出 createElement/Fragment/useState/useEffect/useLayoutEffect/useRef/useMemo/useCallback/useContext/createContext/memo

// src/client/ui.js
export const e, Fragment
export Icon({ name, size })        // 可用图标见 ICON_NAMES
export const ICON_NAMES
export Btn({ variant:'primary'|'ghost'|'outline'|'danger'|'soft', size:'md'|'sm', icon, iconRight, children, ... })
export IconBtn({ icon, title, active, tone, size, ... })
export Field({ label, hint, error, children })
export Input, PasswordInput, Textarea, Select({ value, onChange, options }), Checkbox({ checked, onChange, label })
export Spinner({ size }), Badge({ tone:'neutral'|'brand'|'success'|'warn'|'error', icon, children })
export Empty({ icon, title, hint, children })
export Modal({ title, subtitle, children, footer, onClose, width, bodyClassName, footerClassName })
export Menu({ items:[{id,label,icon,hint,danger,disabled,separator,onClick}], x, y, onClose })
export useMenu() -> [state, open(event, items|fn), close(), menuNode]
export ToastProvider, useToast() -> { info, warn, error, success }
export useConfirm() -> [confirm(options)->Promise<boolean>, confirmNode]
export Boundary   // 错误边界（已包在主面板外层）
```
`ui.js` / `api.js` 的签名若要调整，先通知 Lead 并同步所有调用点。

## 10. 设计 token

只用这些（都带暗色/亮色自动切换）：
`--dsw-alias-bg-base` `--dsw-alias-bg-layer-1` `--dsw-alias-bg-layer-2` `--dsw-alias-bg-overlay`
`--dsw-alias-border-l1` `--dsw-alias-border-l2` `--dsw-alias-brand-primary`
`--dsw-alias-label-primary` `--dsw-alias-label-secondary`
`--dsw-alias-state-error-primary` `--dsw-alias-state-success-primary` `--dsw-alias-state-warn-primary` `--dsw-alias-state-idle-primary`
`--dsw-specific-sidebar-fill`

字体：`font-family: var(--dsw-font-mono, ui-monospace, "SF Mono", Menlo, Consolas, monospace)` 用于终端/路径/代码。

## 11. 构建 & 安装

```powershell
# 构建客户端（在 dsh-remote-ssh 目录）
node scripts/build.mjs            # → client/client.js（42KB 起步；esbuild 从 ../dsh-remote-ssh-build/node_modules 解析）
```
用 `plugin_manager action=install_bundle target=<绝对包目录>` 安装（不要手改 profile 的 package.json / cordis.patch.yml）。

## 12. 数据落盘

```
<DSH_HOME>/dsh-remote-ssh/
├── ssh-servers.json     服务器 + 密文凭据（safeStorage 加密，绝不离开本机）
├── quick-commands.json  快捷命令
├── transfers.json       传输历史（保留最近 200 条）
├── media-cache/         媒体磁盘缓存（LRU，上限 512MB）
├── logs/dsh-remote-ssh.log  宿主日志
└── logs/client.log      客户端信标
```
