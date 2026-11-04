# 更新日志

本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## 1.0.1 — 2026-11-04

**新增：实时磁盘与系统信息面板**
- 工作台底部可展开「磁盘」面板：每个挂载点的文件系统、已用 / 可用 / 总量、占用条与百分比，占用 ≥85% 转黄、≥95% 转红
- 同屏显示内存（已用 / 总量 / 可用、交换分区）、1/5/15 分钟负载、运行时长（天数+时分）与系统/内核/主机名
- 状态条新增磁盘胶囊：一眼看到根分区占用率，点击即展开面板；默认每 5s 自动刷新、胶囊每 15s，可手动立即刷新
- 默认只显示块设备与 overlay 挂载点，勾选后可见 `tmpfs` 等虚拟文件系统；根分区固定排第一
- 新端点 `system.stats`：一次 `ssh.exec` 抓 `uname` + `df -Pk` + `/proc/meminfo|loadavg|uptime` 并分段解析，1s 内重复请求复用结果；无 `/proc` 的系统（macOS/BSD）自动降级为只显示磁盘

## 1.0.0 — 2026-11-04

首个公开版本。

**服务器与连接**
- 服务器增删改查；密码 / 私钥文件 + 口令 / 粘贴私钥三种认证方式
- 「测试连接」：不保存任何改动，直接返回认证方式、主机密钥算法、`SHA256` 指纹与耗时
- 凭据加密存储：优先 Electron `safeStorage`，否则 AES-256-GCM + scrypt（机器绑定密钥，`0600`）；凭据从不返回渲染层
- TOFU 主机指纹锁定：首次确认、变更阻断、可确认后重新锁定
- 自动重连 ≤6 次（1→2→4→…→30s 指数退避，上限 30s），可手动停止重试；重连后终端自动恢复并保留滚动历史
- `keyboard-interactive` 回退认证；15s keepalive、20s 连接超时

**终端**
- 多标签 + 左右/上下分屏（≤4 面板）；`Ctrl+Shift+±` 调整字号；`Ctrl+Shift+F` 输出搜索；复制粘贴、右键菜单、8000 行回滚
- xterm.js + WebGL 渲染（失败自动回退 canvas），等宽字体栈优先 JetBrains Mono / Fira Code / Cascadia Code
- 深色（默认，近黑 + One Dark 调色板）/ 浅色 / 跟随应用三档配色，与编辑器共用

**远程文件**
- 左侧常驻面板（220–560px 可拖拽并记忆、双击复位），右侧为终端 / 编辑器
- 面包屑（窄栏自动折叠为 `…/末两段`）、虚拟滚动、多选、排序、即时过滤 + 回车递归搜索（上限 500 条 / 30000 项 / 12 层）
- 新建文件夹、重命名（F2）、删除（Delete）、拖放到目录或面包屑移动、权限网格（rwx + setuid/setgid/sticky + 八进制 + 644/755/600/700 预设 + 批量）
- 窄栏 compact 模式：只显示名称/大小两列、26px 行高、次要操作收进 `…` 菜单，单击文件即在右侧打开

**传输**
- 上传文件 / 文件夹（含外部拖拽）、单批 ≤10000 文件、8 路并发、同名自动编号不覆盖；下载单文件「另存为」、文件夹与多选 3 路并发递归导出
- 进度卡片、取消、历史记录、失败重试；断线时自动中止并标记失败

**编辑与预览**
- CodeMirror6 在线编辑，约 30 类语言语法高亮（JS/TS/TSX、Python、Go、Rust、Java、C/C++、PHP、SQL、HTML/CSS、JSON、Markdown、XML、YAML/TOML/Shell/Dockerfile/PowerShell…）
- `Ctrl+S` 保存，revision 冲突检测（`size:mtime`）：冲突时暂停保存并提示重新载入或确认覆盖
- 图片 / 视频 / 音频内联预览，走同源 HTTP 路由 + Range 请求 + 512MB LRU 磁盘缓存

**工程**
- 宿主 10 个模块（store / secrets / servers / quick / ssh / sftp / files / dialog / transfers / media），单模块失败只降级对应功能
- 自带离线自检：宿主冒烟（43 端点）、真 ssh2 服务端 e2e、假 SFTP 全链路 e2e、集成测试、假服务器随时可跑
- 客户端 bundle 单文件 1.6MB（含 xterm 与 CodeMirror），构建期守门：CSS 只允许 `.lssh-*` / `.xterm*` 选择器，避免污染宿主界面

**打包与安装**
- 运行期零 npm 依赖：宿主侧用 esbuild 打成单文件 `host/index.js`（含 ssh2），客户端 `client/client.js` 自带 xterm 与 CodeMirror —— 用户安装时不会被要求批准任何 install 脚本
- `npm run check`：发布包自检（真 http + 假 SSH 服务器，测试连接到读文件 11 项）
