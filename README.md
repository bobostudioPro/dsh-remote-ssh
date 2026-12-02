# dsh-remote-ssh

**DeepSeek Harness 里的远程 SSH 工作台** —— 左侧栏一个入口，进去就是完整的 SSH 客户端：
多服务器管理、多标签终端（可分屏）、左侧远程文件浏览器、上传下载、在线编辑与图片/视频/音频预览。

> 会话、文件、传输全部走本机 `ssh2`，密码与私钥加密后只存在本机，不经过任何第三方服务器。
> 界面用 DSH 自己的主题 token 绘制，亮暗跟随宿主。

[![dsh-plugin](https://img.shields.io/badge/dsh--plugin-✅-green)](#安装)
[![node](https://img.shields.io/badge/node-%3E%3D22-brightgreen)](#环境要求)

---

## 安装

在 DeepSeek Harness 里，任选一种：

```bash
# ① 设置 → 插件市场 / 添加插件，输入包名
dsh-remote-ssh

# ② 或命令行加到某个 profile
dsh plugin --profile desktop add dsh-remote-ssh
```

装好后**重启 DSH**（新增 bundle 不能热加载；升级同版本之前的改动刷新页面即可）。
左侧栏会出现「远程服务器」图标，点开就是工作台。

### 1.2.0 版本说明

当前版本为 `1.2.0`，重点更新如下：

- **可编辑远程路径**：点击面包屑右侧编辑按钮、点击完整路径，或按 `Ctrl/Cmd+L` 输入路径；支持绝对路径、相对路径、`~` / `~/子目录` 与 POSIX 归一化。
- **目录智能提示**：只提示目录，支持大小写不敏感匹配；按 `↑/↓` 选择、`Tab` 补全并继续深入、`Enter` 跳转、`Esc` 取消。跨目录提示带防抖、缓存和过期请求取消。
- **上传同名文件确认**：上传前选择「覆盖」替换远端文件，或选择「不覆盖（自动命名）」保留原文件并生成 `name (1).ext`；取消不会创建上传任务。
- **无扩展名文本文件支持**：`Caddyfile` 等配置文件现在会以纯文本编辑器打开。
- **编辑器稳定性修复**：识别不出语法高亮时使用空扩展，避免 CodeMirror 抛出 `Cannot read properties of null (reading 'extension')` 导致面板渲染失败。

完整变更记录见 [CHANGELOG.md](./CHANGELOG.md)，在线版本说明见 [GitHub Release v1.2.0](https://github.com/bobostudioPro/dsh-remote-ssh/releases/tag/v1.2.0)。

---

## 功能

| 模块 | 内容 |
| --- | --- |
| 服务器 | 增删改查、**测试连接**（不保存，直接给认证方式 / 主机指纹 / 耗时）、密码 / 私钥文件+口令 / 粘贴私钥三种认证、本机加密存储、TOFU 指纹锁定、最近连接排序 |
| 连接 | 连接 / 断开 / 重连、`keyboard-interactive` 回退、15s keepalive、20s 超时、断线自动重连 ≤6 次（指数退避 ≤30s，可中断），重连成功后终端自动恢复、滚动历史保留 |
| 终端 | 多标签、左右/上下分屏 ≤4 面板、字号调整、输出搜索、复制粘贴、右键菜单、8000 行回滚、WebGL 渲染（失败回退 canvas）、深色/浅色/跟随应用三档配色 |
| 文件 | 左侧常驻面板（宽度可拖拽并记忆）、可编辑路径栏与目录智能提示、面包屑、虚拟滚动列表、多选、排序、即时过滤 + 回车递归搜索、拖放到目录/面包屑移动、新建文件夹 / 重命名 / 删除 / 权限网格（rwx + setuid/setgid/sticky + 八进制 + 644/755/600/700 预设，支持批量） |
| 传输 | 上传文件 / 文件夹（拖拽外部文件也行）、单批 ≤10000 文件、8 路并发、上传同名文件前可选择覆盖或自动命名不覆盖；下载单文件走「另存为」，文件夹/多选 3 路并发；进度卡片、取消、历史、失败重试 |
| 编辑 | CodeMirror6 在线编辑（约 30 类语言的语法高亮）、`Ctrl+S` 保存、revision 冲突检测（别人改过会拦下并要求重新载入或确认覆盖）；图片/视频/音频内联预览（HTTP Range + 磁盘缓存） |
| 窗口 | 顶栏可把工作台**弹到独立浏览器窗口**（一边看 DSH 回答一边操作远程）；主窗口切走再切回不重连，工作区布局（标签、分屏、比例）按服务器自动恢复 |
| 磁盘 | 底部「磁盘」面板实时显示每个挂载点的已用/可用/总量与占用条（≥85% 黄、≥95% 红）、内存与交换、负载、运行时长、系统与主机名；状态条胶囊显示根分区占用率，默认 5s 自动刷新 |

### 界面

```
┌ [服务器▾] [文件▸]  名称  user@host:port  ●已连接            [断开并返回列表] ┐
├──────────────────┬───────────────────────────────────────────────────────┤
│ 远程文件 280px   │ [终端 1] [终端 2] [notes.md]       +  ⊞  ⧉  ⟳           │
│ 面包屑 / 工具条  ├───────────────────────────────────────────────────────┤
│ 名称        大小 │ 终端（xterm）或编辑器                                  │
├──────────────────┴───────────────────────────────────────────────────────┤
│ 共 9 项              Ctrl+Shift+F 搜索 · 字号 13px · 磁盘 36% · 主题：深色 │
└──────────────────────────────────────────────────────────────────────────┘
```

- 服务器列表是**抽屉**：点状态条左侧按钮打开，`ESC` / 点外面 / 选中一台自动收起；未选服务器时默认打开。
- 文件面板只在已连接（或重连中）时出现；窄栏下只保留「名称 / 大小」两列，其余操作收进 `…` 菜单；**单击文件**在右侧开编辑器标签页（`Ctrl/Shift` 单击只多选）。
- 顶栏「在独立窗口打开」把工作台弹到独立窗口（内嵌浏览器拦截弹窗时会自动改用系统默认浏览器打开）；独立窗口可拖到另一块屏幕，关掉后主窗口的工作区仍在。

### 快捷键

| 快捷键 | 作用 |
| --- | --- |
| `Ctrl+Shift+ +` / `-` | 终端字号 |
| `Ctrl+Shift+F` | 终端输出搜索（区分大小写、上一个/下一个） |
| `Ctrl+Shift+C` / `V` | 终端复制 / 粘贴（跟随终端选择） |
| `F2` / `Delete` | 文件重命名 / 删除 |
| `F5` | 刷新文件列表 |
| `Ctrl+S` | 编辑器保存 |

---

## 安全与隐私

- 密码、私钥口令、粘贴的私钥：优先用 Electron `safeStorage`（Windows DPAPI）加密；不可用时回退 **AES-256-GCM + scrypt**，密钥由本机信息派生并存放于数据目录下的 `.key`（`0600`）。**任何凭据都不会返回给浏览器渲染层**，界面只能看到「是否已保存」。
- 主机指纹按 TOFU 处理：首次连接弹窗确认并锁定；指纹变化会阻断连接（可在确认风险后重新锁定）。
- 所有 RPC 走宿主已认证的同源路由（`/dsh-remote-ssh/*`），带 Origin 同源校验；媒体预览也走同源 HTTP + Range，不使用 `file://`。
- 除你主动连接的 SSH 服务器外，插件不与任何外部服务通信。

## 数据位置

`%USERPROFILE%\.dsh\dsh-remote-ssh\`（macOS / Linux 为 `~/.dsh/dsh-remote-ssh/`）：

| 路径 | 内容 |
| --- | --- |
| `ssh-servers.json` | 服务器清单与加密后的凭据 |
| `quick-commands.json` | 快捷命令 |
| `transfers.json` | 传输历史 |
| `media-cache/` | 媒体预览缓存（上限 512MB，LRU） |
| `logs/dsh-remote-ssh.log`、`logs/client.log` | 宿主 / 客户端日志 |

数据只在本机，不进工作区、不随知识库同步。旧预览版（`lumina-ssh` 目录）首次启动会自动迁移配置。

---

## 环境要求

- DeepSeek Harness（宿主插件 + Web 界面）
- Node.js ≥ 22
- 目标服务器开放 SSH（默认 22 端口）；支持密码与公钥认证，交互式（OTP）认证为回退支持

## 从源码构建

发布包里只有构建产物（`host/index.js` + `client/client.js`），**运行期不装任何 npm 依赖**：`ssh2` 已被打进 `host/index.js`，其 `cpu-features` / `sshcrypto.node` 两个原生加速项在运行时解析失败会被 ssh2 自身吞掉并回退纯 JS，所以用户不需要（也不会被要求）批准任何 install 脚本。

构建依赖装在插件目录之外，避免污染运行时依赖：

```bash
mkdir dsh-remote-ssh-build && cd dsh-remote-ssh-build
pnpm init && pnpm add -D esbuild @xterm/xterm @xterm/addon-fit @xterm/addon-search @xterm/addon-webgl \
  @codemirror/state @codemirror/view @codemirror/commands @codemirror/language @codemirror/theme-one-dark \
  @codemirror/legacy-modes @codemirror/lang-{javascript,python,html,css,json,markdown,xml,sql,cpp,java,rust,go,php}

cd ..            # 回到插件目录
npm run build    # 宿主 → host/index.js（含 ssh2），客户端 → client/client.js
npm run smoke    # 宿主离线冒烟：装配 10 个模块、检查 43 个端点
npm run check    # 发布包自检：真 http + 假 SSH 服务器，11 项全链路
```

`host/index.js` 与 `client/client.js` 都是**提交进仓库的构建产物**（用户装包时不需要构建）。


## 已知限制

- 未实现 SSH agent 转发、X11 转发、端口转发。
- TOFU 指纹按「服务器条目」记录，不按 `host:port` 共享。
- 终端分屏最多 4 面板，方向只支持整体切换（不混排）。
- 编辑器超过 1MB 关闭语法高亮，超过 5MB 不再自动载入（可下载后本地编辑）。
- 媒体预览需要宿主在线（走插件自己的同源 HTTP 路由），不是系统级 `dsh-remote-ssh://` 自定义协议。
- 独立窗口由 `window.open` 打开，需要浏览器允许弹窗；两个窗口对同一服务器各有独立标签页与 PTY（这是有意的隔离）。
- 布局恢复只针对标签/分屏结构，编辑器未保存的草稿不跨窗口恢复。

## 许可

专有软件许可，详见 [LICENSE](./LICENSE)。商业使用 / 二次分发请先联系作者。

设计文档：[docs/DESIGN.md](./docs/DESIGN.md)
