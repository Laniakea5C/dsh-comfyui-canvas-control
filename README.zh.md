# dsh-comfyui-canvas-control（DSH 画布控制插件）

让 DeepSeek Harness 的 agent 真正操控**用户眼前那张** ComfyUI 画布 —— 不是后台
`/prompt` API，是他屏幕上正在编辑的节点图。读改工作流、增删节点与连线、整理布局、
开关工作流标签、给节点和工作流规范命名、按文件夹归类保存、批量扫参、把成品图和视频
取回对话。随包提供配套技能，装完插件自动装好技能。

> 派生自 [`dsh-comfyui-canvas`](https://cnb.cool/Loxi009/dsh-comfyui-canvas)（MIT）。
> 上游署名与逐条改动见 [NOTICE](NOTICE)。本包是独立发行版：有自己的包名、配置命名空间
> 与版本线。

| 项 | 数值 |
|---|---|
| 宿主工具 | **41** 个 `comfyui_*` |
| 桥接节点 | `ComfyUI-DSH-Canvas`，**39** 条命令 |
| 随包技能 | `comfyui-canvas-control`（SKILL.md + 3 篇 references + 1 个脚本），加载时自动同步 |
| 运行时画布 iframe | **1** 个（两个入口共用一个） |

## 这个包解决什么

- **画布就只有一个画布。** 标签栏视图与侧边分屏是两个入口，指向**同一个**内嵌
  ComfyUI 实例。以前两个入口各建一个 iframe，同时打开会得到两个 ComfyUI 前端、两个
  `client_id` 抢同一条桥接命令通道；现在它们只把一个视口矩形交给挂在 `document.body`
  上的唯一 iframe。切换入口只移动位置、**不重新导航**，浏览上下文与已打开的工作流都活着。
- **节点标题真的存得下来。** 普通保存走前端 `changeTracker`，其序列化器对普通
  `LGraphNode` 会短路，只写回 `pos`/`mode`，你设的标题被静默丢弃。
  `comfyui_save_workflow_snapshot` 取完整 `graph.serialize()` 快照，经专用后端端点直写磁盘。
- **技能教 agent 做事顺序。** 8 条铁律 + 41 个工具的完整参数矩阵 + 布局配方 + 文件格式
  的坑。插件加载时同步进 `~/.dsh/skills/comfyui-canvas-control/`，不用手工复制。
- **不白屏、不闪。** iframe 只在确认 ComfyUI 在线后才导航，所以永远不停在浏览器连接
  失败页；装载过之后，一次 `/system_stats` 超时（GPU 满载时很常见）只改状态圆点颜色，
  不会把用户正在看的画布黑掉再亮起来。

## 安装

### 1. 装 DSH 插件

从本地目录：

```text
dsh plugin add link:F:\DSH-skills\plugins\dsh-comfyui-canvas-control
```

也可以往 profile 的 `package.json` 里加 `link:` / `file:` 依赖再常规安装。随包
`cordis.patch.yml` 会自动完成挂载，**不需要手工改** `cordis.patch.yml`。

装完要**重启 DSH**。`lib/client.js` 属客户端层 —— 刷新页面或热重载插件都不够。

### 2. 装 ComfyUI 桥接节点

桥接是 ComfyUI 自定义节点。可以在对话里一键装：

```text
comfyui_setup_bridge  installDir="H:\AI\ComfyUI"  restart=true
```

也可以手工复制：

```text
comfyui-bridge\ComfyUI-DSH-Canvas\  →  <ComfyUI>\custom_nodes\ComfyUI-DSH-Canvas\
```

两条路落的目录名一致，所以**一个已装的桥接可以同时服务两个插件**。

### 3. 配置

设置 → **ComfyUI 画布**。`baseUrl` 指向你的 ComfyUI（默认
`http://127.0.0.1:8188`）；想让画布上的「启动」按钮能拉起服务，再填 `launchCommand`。

## 环境要求

- DSH，且 `@deepseek-ai/dsh-tools` 与 `@deepseek-ai/schemastery` 满足
  `peerDependencies` 里的版本（`@deepseek-ai/dsh-settings` 可选）。
- Node `^22.19.0 || >=24.0.0`。
- 一个可达的 ComfyUI 服务。**云端 ComfyUI 也能用** —— 桥接要装到「跑 ComfyUI 的那台
  机器」上，`baseUrl` 指向它即可。

## 安全

- 桥接挂在 ComfyUI 自己的 HTTP 服务下（`/dsh-bridge/*`）。默认**不鉴权**，与 ComfyUI
  自己的 `/prompt` 同一套信任模型。
- 在 ComfyUI 环境里设 `DSH_BRIDGE_TOKEN`，并在插件设置里填同样的值，即可要求每个请求
  带 `Authorization: Bearer <token>`。设置页会报告握手是否**真的生效** —— 只在插件里填
  了 token、ComfyUI 端没设，会显示成警告，不会静默失效。
- `comfyui_edit_source` 会写 `custom_nodes/<name>/`；`comfyui_upgrade` 会对 ComfyUI 仓库
  跑 `git pull`。这两个本质上都是特权操作，作为 agent 工具运行时受当前会话的 DSH 审批
  策略约束。

## 仓库结构

```text
lib/
  index.js               宿主侧：41 个工具、设置 schema、启动/控制 watcher、随包技能同步
  client.js              客户端侧：标签入口 + 分屏入口、唯一共享 iframe、状态圆点、设置页
  utils.js               共用工具（媒体类型、运行账本、批量矩阵）
comfyui-bridge/
  ComfyUI-DSH-Canvas/    ComfyUI 自定义节点（39 条命令）
    __init__.py            HTTP 端点：/dsh-bridge/{report,command,result,workflow,save-workflow,…}
    entry/bridge.js        注入前端：上报循环 + LiteGraph 命令执行器
    version.json           桥接版本，与插件内嵌副本比对
skill/
  comfyui-canvas-control/  配套技能（同时经 package.json "exports" 暴露）
    SKILL.md                决策层：8 条铁律 + 路由
    references/             工具矩阵、布局配方、工作流文件格式的坑
    scripts/pick-node.mjs   节点挑选辅助
locale/                  插件管理器用的中英文案
docs/                    架构图、截图、历史设计笔记
test/                    两套可重跑的验证脚本
```

## 开发

```bash
npm run check   # 四个 JS 入口全过 node --check
npm test        # 49 项机制 + 53 项模块级 DOM + 49 项技能同步断言
```

`test/verify-module-dom.mjs` 是重点：它把真实的 `lib/client.js` 装进假 DOM、跑
`apply()`、真实挂载三个 slot 组件，然后断言无论多少个入口处于激活状态，
`document.body` 里都**只有一个** iframe。这是对不变量本身的直接检查，不是它的替代指标。

两套脚本都不能替代真机跑 —— 客户端层的行为要重启 DSH 才看得到。

## 已知问题

- **尚未装进实际 profile。** 本版是「打包 + 版本管理」的产物；接进 profile 并对着真实
  DSH 重启验证，是下一步单独做的事。
- **「检查更新」查的是 npm。** 本包发布到 npm 之前，
  `registry.npmjs.org/dsh-comfyui-canvas-control/latest` 会返回错误而不是「已是最新」。
  功能本身可用，只是远端没有可比的版本。
- **不要和上游 `dsh-comfyui-canvas` 同时启用。** 两者配置条目 id 不同
  （`comfyui-canvas-control` vs `comfyui-canvas`），不会互盖设置；但都会注册一整套
  `comfyui_*` 工具与画布入口，同时开就是重复。
- **桥接节点目录名没改**（仍是 `ComfyUI-DSH-Canvas`），这是故意的：一个已装的桥接可以
  同时服务两个插件。

## 许可

MIT，见 [LICENSE](LICENSE)。上游署名与精确改动清单见 [NOTICE](NOTICE) 与
[CHANGELOG.md](CHANGELOG.md)。