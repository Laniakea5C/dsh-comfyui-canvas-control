# Changelog

本包变更记录。版本号与 `package.json` / `comfyui-bridge/ComfyUI-DSH-Canvas/version.json` /
桥接节点 `__version__` 三处保持一致。

上游 `dsh-comfyui-canvas` 到 0.1.14 的历史见
[`docs/history/PLAN-v0.1.6.md`](docs/history/PLAN-v0.1.6.md) 与上游仓库；本文件从
独立发行版 1.0.0 起算。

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
