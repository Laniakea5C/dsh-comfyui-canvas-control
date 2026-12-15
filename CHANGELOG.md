# Changelog

本包变更记录。版本号与 `package.json` / `comfyui-bridge/ComfyUI-DSH-Canvas/version.json` /
桥接节点 `__version__` 三处保持一致。

上游 `dsh-comfyui-canvas` 到 0.1.14 的历史见
源码仓库的 `docs/history/PLAN-v0.1.6.md` 与上游仓库；本文件从
独立发行版 1.0.0 起算。

## 2.0.0 — 2026-12-15 · 双端独立安装

两端分开分发，各装各的：DSH 侧 npm 包保留原生工具、单实例画布、CLI、stdio MCP 与随包技能；
ComfyUI 侧独立节点 ZIP 提供前端脚本与原生 HTTP MCP；技能另出独立 ZIP。详见[安装、迁移与回退](docs/INSTALL.zh.md)。

### 变更

- **节点侧原生 HTTP MCP**：`POST /dsh-bridge/mcp` 暴露 34 个画布工具（由 stdio 工具表生成），
  另提供 `GET /dsh-bridge/info` 报告版本、协议 2 与在线页面。不另起端口、不需要 Node。
  当前仅接受本机回环来源；配置令牌后校验 Bearer 令牌。
- **页面定点**：单页面在线时自动选中；多页面在线时写操作必须显式传 `targetClientId`，不再广播。
- **宿主侧诊断收窄**：`comfyui_config` / `comfyui_setup_bridge` 区分 2.0 信息、旧桥、缺桥、
  鉴权失败与无前端。`comfyui_setup_bridge` 保留兼容名但只读，不再复制节点或重启 ComfyUI。
- **CLI `install` 退役**：只输出迁移到独立节点包的说明，不写文件、不复制节点。
- **技能注册方式**：插件加载时以内存技能注册，不再自动写用户技能目录；CLI `skill` 是显式导出路径。
- **stdio MCP 版本兼容**：保留旧 `initialize`，同时支持 `server/discover` 与每请求 `_meta` 声明版本；
  工具数 36，与 HTTP 通道的差异在技能矩阵中标注。

### 验证

- `npm test`：Node 侧机制、DOM、技能同步/覆盖、CLI、前端、宿主与 `tools.json` 一致性断言全绿。
- `npm run test:http`：节点侧 HTTP 协议测试通过（含单页面自动选中、多页面必须定点、
  错误来源与令牌拒绝、无前端报错）。
- ComfyUI 0.49.0 与前端 1.61.21、1.62.2 在隔离目录完成画布编辑、保存重开和 CPU 测试图输出；MCP Python SDK 2.3.0 识别两种服务。未安装到用户 DSH，未跑大模型或逐个验证第三方客户端。

开发者文档入口为源码仓库的 `docs/README.md`。

## 1.2.1 — 2026-12-11

这一版修两个「设置了却不生效」的启动副作用。两个都查到了源码级的真因 —— 上一版
的做法（删 `--auto-launch`）方向是错的，改对了才发现原先压根没碰到问题的根。

### 修复：内嵌模式下 ComfyUI 仍然自己拉开外部浏览器

**现象**：`canvasMode: embedded`、`browserOpenOnRestart: false`，点启动照样弹出一个
浏览器窗口（本机是 360，因为它是 http 协议的默认关联程序）。

**为什么上一版的做法无效**：1.2.0 的策略是「内嵌模式把命令行里的 `--auto-launch` 删掉」。
但本机 `launchCommand` 带着 `--windows-standalone-build`，而 ComfyUI 的这个开关会**强制**
打开自动拉起 —— 命令行里根本没有 `--auto-launch` 可删：

```python
# comfy/cli_args.py
L298:  if args.windows_standalone_build:
L299:      args.auto_launch = True      # 强制打开，与命令行是否给了 --auto-launch 无关
L312:  if args.disable_auto_launch:
L313:      args.auto_launch = False     # 执行顺序在后，可以压住上面那条
```

消费点在 `main.py` L640-647：`if args.auto_launch:` → `startup_server()` → `webbrowser.open()`。

**改法**：内嵌模式**追加 `--disable-auto-launch`**（而不是删 `--auto-launch`）；外部模式
追加 `--auto-launch`。两个互斥开关每次都先清干净再按模式挂，避免出现
`--auto-launch ... --disable-auto-launch` 这种自相矛盾的组合，重复执行结果不变。

### 修复：每次启动都弹一个黑色终端命令行窗口

**为什么 `windowsHide: true` 没用**：它只影响 Node 自己创建窗口的行为，管不住
**控制台子系统程序** —— Windows 启动 PE `Subsystem = 3 (CUI)` 的程序时，一定会给它分配
一个控制台。实测两个解释器的 PE 头：

| 可执行文件 | Subsystem | 是否创建 conhost |
|---|---:|---|
| `python.exe` | 3（Console） | **会** |
| `pythonw.exe` | 2（GUI） | 不会 |

两者都在 `.venv\Scripts\` 下，文件名只差一个 `w`。用真实 Node spawn 复刻
`launchDetached` 的参数（`detached: true` + `windowsHide: true` + stdio 重定向）对照：

```
python.exe   ->  conhost +1
pythonw.exe  ->  conhost +0
```

**改法**：`launchDetached` 在 Windows 上检测到 `argv[0]` 是 `python.exe` 且同目录存在
`pythonw.exe` 时自动换用后者。参数原样透传，输出依旧重定向进 `launch.log`，不丢日志。
不满足条件（非 Windows / 不是 python.exe / pythonw 不存在）就按原命令跑，与改动前一致。

### 修复：桥接的两个版本号对不上

`version.json` 在 1.2.0 时改成了 `1.1.0`，但 `__init__.py` 里的 `__version__` 漏改，还停在
`1.0.0`。插件靠比对这两个值决定要不要更新桥接，不一致会让判断失真。现已对齐为 `1.1.0`。

### 验证方式

不是「改了文件就说修好」，而是用最终命令真实拉起一次 ComfyUI：

| 检查项 | 结果 |
|---|---|
| 启动期间新增 conhost | **0** |
| 启动期间新增浏览器进程 | **0** |
| ComfyUI 是否正常起来 | 是（日志 15300 字符，AICG3D 53 个节点加载成功） |
| 最终 argv 是 `pythonw.exe` | 是 |
| 含 `--disable-auto-launch` | 是 |
| 不含裸 `--auto-launch` | 是 |
| 保留 `--windows-standalone-build` / `--port 8188` | 是 |

### 已知边界

- 自动换 `pythonw.exe` 只在 Windows 上做。其他系统没有「控制台子系统」这个概念，无需处理。
- 换用 `pythonw.exe` 后，进程不再有控制台，`Ctrl+C` 之类的终端交互也没了 —— 这是长驻服务的
  预期行为，停止服务请用插件顶栏的「关闭」按钮（走 `netstat` + `Stop-Process` 定位端口）。

## 1.2.0 — 2026-12-09

### 功能：四个开关收敛成「内嵌 / 外部启动」两个模式

原先 `controlEmbedded` / `controlBrowser` / `allowPluginLaunch` / `allowLauncherLaunch` 四个
独立开关，组合起来有 16 种状态，其中大部分没有实际意义，用户也难以判断该开哪几个。
现在收敛成两个互斥模式：

| 模式 | 含义 |
|---|---|
| `embedded`（内嵌模式） | 画布在 DSH 里显示，控制目标默认指向内嵌前端；不允许外部浏览器被自动拉起 |
| `external`（外部启动模式） | 画布不加载 iframe，控制目标指向浏览器里的 ComfyUI 前端 |

- 新增配置：`canvasMode`、`browserOpenOnRestart`、`browserTarget`（`system` / `custom` / `none`）、
  `browserCommand`（支持 `{url}` 占位符）。
- 旧四个键标 `@deprecated` 保留，由 `resolveCanvasMode()` 一次性折算，老 profile 不用手改。

### 功能：控制目标按前端类型收窄

桥接之前是**广播**语义（每个在线前端都执行命令）。现在前端会上报 `framed`（是否跑在
iframe 里），宿主据此把命令只投给对应那一类。新增轻量端点 `GET /dsh-bridge/clients`
只回在线前端清单 —— 每次发命令前用它决定投给谁，而不是拿携带整份 workflow 的
`/dsh-bridge/workflow`（本机实测 269KB）当探针。

### 修复：外部启动模式下不再加载内嵌画布

外部模式下 iframe 不导航、不加载，避免「明明选了外部模式，DSH 里还挂着一个连不上的白框」。

### 版本口径

本次动了桥接（新增 `/dsh-bridge/clients` 端点 + `framed` 上报），桥接版本随之升到 **1.1.0**。

## 1.1.1 — 2026-12-05

### 修复：macOS / Linux 上的配置路径会写到没人读的地方

`bin/cli.mjs` 里每条「应用配置」路径都写成
`process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming')`。Windows 上没问题；
macOS 上 `APPDATA` 为空，于是回落到 `~/AppData/Roaming` —— 一个不存在、且**没有任何客户端会读**的目录，
而 `--write` 照样打印「已写入」。失败是静默的，用户只会奇怪「配了怎么不生效」。

受影响的是三个挂在应用配置根下的客户端：Claude Desktop、Trae、Trae CN。其余 9 个客户端
直接挂在 `$HOME` 下，三个系统同一形状，本来就没问题。

- 新增 **`bin/paths.mjs`**：把「配置根」按平台选出来 —— Windows `%APPDATA%`、
  macOS `~/Library/Application Support`、Linux `$XDG_CONFIG_HOME || ~/.config`。
  当前系统没有某客户端的构建时返回 `null`，而不是编一个像样的路径。
- 新增 **`test/verify-platform-paths.mjs`（24 项断言）**：锁三系统 × 12 客户端。
  做过破坏实验 —— 把 `darwin` 分支改回旧写法，4 条断言立刻变红。
- `comfyui-canvas list` 与 `mcp` 现在会说明「本系统无」，`doctor` 表头标出当前平台。
- ComfyUI 发现候选按平台分开：在 macOS 上不再去探 `C:/` 与 `H:/`，排错时那串
  「试过这些位置」不会再把人引到不存在的路径。
- `docs/client-matrix.md` 新增 §0.6 平台差异表；两份 README 新增「平台支持」节。

### 已知边界（写进文档，不靠用户自己发现）

- `comfyui_reload` 是唯一的 Windows 专属工具（靠 `netstat` + `taskkill` 定位进程）。
  其他系统上它**直接抛一句说明白的话**，不会做一半才失败。
- 各系统的路径差异是逐平台单测的；整条链路仍然只在 Windows 上端到端跑过。
  macOS 的支持是「按构造正确」，不是「跑过 soak test」。

### 版本口径

桥接节点（`version.json` / `__version__`）保持 **1.0.0** 不变：本次一个字节都没改桥接。
上面「三处保持一致」说的是动到桥接的版本。

## 1.1.0 — 2026-12-05

### 跨客户端：MCP + CLI（v1.1.0 主线）

- 新增 **零依赖 MCP server**（`mcp/server.mjs`）：把画布操控能力暴露给任何支持 MCP 的
  agent 客户端 —— Claude Desktop / Claude Code / ChatGPT / Kimi / Trae / WorkBuddy /
  ZCode / 千问 / Antigravity / MiniMax。36 个工具，其中 34 个沿用 DSH 侧的 `comfyui_*`
  原名，同一份技能两边都能用。仅用 Node 内置模块，不引任何第三方包。
- 新增 **CLI**（`comfyui-canvas`）：`install` 装桥接、`skill` 写技能、`mcp` 生成/写入各
  客户端配置、`doctor` 一次体检六项。`package.json` 增加 `bin`：
  `comfyui-canvas` 与 `comfyui-canvas-mcp`。
- 新增 `docs/client-matrix.md`：9 个客户端的配置矩阵。7 个已核实，2 个（千问-通义灵码侧、
  WorkBuddy 桌面端）官方未公布落盘路径，**明确标注未核实**而非编造。
- 新增 `mcp/selftest.mjs`（30 项）：假 ComfyUI + 真 stdio JSON-RPC，覆盖版本协商、
  `not_found` 轮询、超时、无前端上报等失败路径。

### 发布准备（面向公开分发）

- **打包体积 4.96 MB → 157 KB**（gzip 后 tarball），文件数 32 → 26。
  6 张预览图（合计 4.95 MB）从 npm 包里移出，改放仓库 `assets/screenshots/` 供 GitHub 展示 ——
  预览图对 `npx` 用户没有价值，却让每次安装多下 5 MB。
- **删除 `screenshots.json`**：核实过它没有任何消费方（市场插件不读、本包代码不读、
  其他已装插件也都没有这个文件），是从上游带过来的孤儿文件。清掉以免误导后来者。
- 新增 `scripts/check-pack.mjs`：打包体检 24 项 —— 下载体积/解包体积上限、
  12 个必备文件齐全、图片与测试不得进包、无安装期钩子脚本、license 与 keyword 到位。
  把它接进 CI，防止有人再把图加回打包范围。
- 新增 CI（`.github/workflows/ci.yml`）：Ubuntu + Windows 双平台跑 `npm run check`
  + 四套断言（49 + 53 + 49 + 38 = 189 项）+ 打包体检。
- 新增 `SECURITY.md`（数据流向表：唯二网络目标是本机 ComfyUI 与「点检查更新」时的
  一次 npm 版本查询；无静默自动更新；无安装脚本；不读密钥）与 `CONTRIBUTING.md`。
- 新增 issue 模板（bug / feature）与 PR 模板，把四条踩坑换来的硬规矩写进模板：
  工具与技能必须同步改、改名后必须用快照保存、图片不进包、断言别写死易漂移的绝对值。

## [1.0.0] - 2026-12-05

首个独立发行版。基于上游 `dsh-comfyui-canvas@0.1.14` 派生，重命名为
`dsh-comfyui-canvas-control`，作为带配套技能的独立插件打包。

### Added

- **随包技能 `skill/comfyui-canvas-control/`**：SKILL.md（决策层，含 8 条铁律）+
  `references/tool-matrix.md`（41 个工具的参数矩阵）+ `references/layout-recipes.md` +
  `references/workflow-file-quirks.md` + `scripts/pick-node.mjs`。
- **技能加载时自动同步**：插件启动时把随包技能写进 `~/.dsh/skills/comfyui-canvas-control/`，
  装完插件无需手工复制。覆盖策略是「目标不存在 / 包内版本更高才写」，覆盖前备份旧
  `SKILL.md` 为 `.bak-<时间戳>` —— 技能是用户资产，可能被手改过。附属
  `references/`、`scripts/` 随 SKILL.md 一起同步，避免半新半旧。开关：
  设置项 `syncSkillOnLoad`（默认 `true`）。
- **`comfyui_save_workflow_snapshot`**：节点标题可持久化的保存通道。走
  `graph.serialize()` 完整快照 + 后端 `/dsh-bridge/save-workflow` 直写磁盘，
  绕开前端 `changeTracker` 的标题回退。真机判据：改名后保存，磁盘 JSON 的
  `nodes[N].title` 是新值，返回 `titlesSaved >= 1`。
- **`comfyui_create_workflow` / `comfyui_rename_node` / `comfyui_save_workflow_as`
  三处工具文档**：上游技能矩阵漏列，本包补齐，矩阵覆盖 41/41。
- **`lib/skill-sync.js` 独立模块**：技能同步逻辑从 `lib/index.js` 抽出。抽出的理由是它
  直接往用户目录写文件，必须有可跑的单元断言 —— 留在 `index.js` 里会被宿主包依赖挡住，
  测试根本 import 不进来。
- `icon.svg`、`locale/en.json`、`locale/zh.json`、`NOTICE`（上游署名与派生说明）、
  `.gitattributes`（统一 LF）、`test/` 三套可重跑的验证脚本。

### Changed

- **画布 iframe 改为全插件单实例。** 上游的两个画布入口
  （`CanvasTab` 标签视图 / `buildCanvas` 侧边分屏）各自创建 iframe，同时打开会得到
  两个 ComfyUI 前端、两套 WebSocket、两个 bridge `client_id` 互相抢
  `/dsh-bridge/command` 的目标。现在全插件只有一个 iframe（挂 `body`、`fixed` 定位），
  两个入口通过 `placeComfyFrame(owner, rect, barH)` 只交视口矩形，
  `releaseComfyFrame(owner)` 交还；切换入口只改位置与显隐，**不重设 `src`**，
  浏览上下文保活。
- **可达性探测收敛为单一真源。** `publishComfyOnline` 统一广播，带「连续 3 次失败才
  改判离线」的去抖与「同值不重复广播」的去重；`subscribeComfyOnline` 订阅时立即回放
  当前结论，避免新挂载的状态层停在「检测中」。
- **离线不导航 / 已装载不黑屏。** iframe 只在确认在线时才导航，所以永远不停在浏览器
  连接失败页；装载过之后一次 `/system_stats` 超时只影响状态圆点颜色，不会把用户正在
  看的画布黑掉再亮起来（生成期 GPU 满载时最容易发生）。
- **桥接节点替换为实际可用版本。** 上游包内 `comfyui-bridge/` 是 26 命令的旧副本，
  本包内置 39 命令版本（补上工作流增删改、布局整理、快照保存等 13 个命令），
  桥接版本与插件版本一并对齐到 1.0.0。
- 包名 / 命名空间 / 日志前缀 / 模块 id / profile 条目 id 全部改为
  `dsh-comfyui-canvas-control`（条目 id 为 `comfyui-canvas-control`）。
  **工具名保持 `comfyui_*` 不变** —— 改 41 个工具名会同时打断技能与用户的肌肉记忆。

### Fixed

- 从 ComfyUI 标签页切回「对话」时，已开启的侧边画布不显示、必须手动关开一次开关。
  根因两条：看门狗 `enforceSplitMarker` 用组件发布的 `rt.chatTabActive` 判定，而该值
  随标签挂载/卸载发布，切回瞬间读到的是过期值；且 `!shouldSplit` 分支只隐藏、没有
  恢复分支，组件 effect 依赖不含标签状态时画布就停在 `display:none`。修法：标签判定
  改用 DOM 实时选中项，并补 `shouldSplit` 的恢复分支（重打标记 + 按会话恢复
  rail-closed + `positionSplit` 重新定位）。

### Verification

本版发布前在本机跑过的判据（可重跑）：

- `npm run check` —— 5 个 JS 文件 `node --check` 全通过；桥接 `__init__.py` 过 `ast.parse`。
- `npm test` —— `test/verify-single-frame.mjs` **49/49 PASS**（机制层：单实例、
  切换不导航、交还语义、离线不导航、去抖不黑屏、地址变更才重导）。
- `npm test` —— `test/verify-module-dom.mjs` **53/53 PASS**（把真实 `lib/client.js`
  装进假 DOM 跑 `apply()` 并真实挂载三个入口组件，直接数 `document.body` 里 iframe
  节点数恒为 1）。
- `npm test` —— `test/verify-skill-sync.mjs` **49/49 PASS**（技能同步六种分支全部用真实
  文件系统跑：安装 / 同版本保持 / 本地更新不回退 / 包内更新并备份 / 缺 SKILL.md 报错且
  不落盘 / 目标无 version 视为更旧；外加真实包端到端同步与幂等复跑）。全部操作在系统
  临时目录内，不碰真实的 `~/.dsh/skills`。
- 静态不变量：源码中 `createElement("iframe")` 出现 **1 次**；`_dsh_reload` /
  `TAB_FRAME_NAV` / `syncTabFrameOnline` / `markCanvasFrameStale` /
  `querySelector("iframe")` 残留均为 **0**。
- `npm test` —— `test/verify-skill-coverage.mjs` **38/38 PASS**（工具 ↔ 技能对账：
  41 个注册工具在 `references/tool-matrix.md` 全覆盖、7 个本包增量能力在 SKILL.md 都有
  记载；技能内部无「改名后仍用普通保存」的矛盾表述；安装位技能与包内母版逐字节一致；
  frontmatter 的 name/description/version 齐全且 description 带本包名与工具数）。

### Known issues

- **未在真机装进 profile 验证。** 本包是「打包 + 版本管理」产物，尚未接入 profile。
  真实生效需要重启 DSH（`client.js` 属客户端层，刷新页面与插件热重载都不够）。
- **更新检查指向 npm。** 设置页的「检查更新」查的是
  `registry.npmjs.org/dsh-comfyui-canvas-control/latest`；本包未发布到 npm 之前，
  该检查会返回错误而非「已是最新」。功能本身可用，只是尚无可比较的远端版本。
- **与上游同名插件不能同时装。** 两者 `cordis.patch.yml` 的条目 id 不同
  （`comfyui-canvas-control` vs `comfyui-canvas`），因此不会互相覆盖配置；但两个插件
  会各自注册一套 `comfyui_*` 工具与画布入口，同时启用会重复。
- **桥接节点目录名未改。** 仍为 `custom_nodes/ComfyUI-DSH-Canvas`，以便复用一个已装
  的桥接同时服务两个插件。
