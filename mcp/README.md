<!-- TOOL_COUNT: 36 -->

# comfyui-canvas MCP server

用**任何支持 MCP 的 agent 客户端**（Claude Desktop / Claude Code / ChatGPT / Kimi / Trae / WorkBuddy / ZCode /
Antigravity / 千问 / MiniMax …）操控用户本机**正在运行的 ComfyUI 画布**——不是后台 API，是用户眼前那张图。

- 传输：**stdio**（每行一个 JSON-RPC 2.0 对象）
- 依赖：**零运行时依赖**。不用 `@modelcontextprotocol/sdk`，只用 Node 内置模块（`node:readline` / `node:fs` / 全局 `fetch`）
- 要求：Node **>= 18**
- 工具数：**36**（其中 34 个沿用 DSH 插件形态的 `comfyui_*` 名字，另加 `comfyui_doctor` 与 `comfyui_raw_command`）

文件只有一个：`mcp/server.mjs`。自测是 `mcp/selftest.mjs`（不依赖真实 ComfyUI）。

---

## 1. 它到底在操控什么

```
agent 客户端
   │  MCP stdio（换行 JSON-RPC）
   ▼
mcp/server.mjs             ← 本文件，纯 HTTP 客户端
   │  HTTP  /dsh-bridge/*
   ▼
ComfyUI 里的桥接节点         ← custom_nodes/ComfyUI-DSH-Canvas（本包 comfyui-bridge/ 下）
   │  WebSocket  dsh-bridge-command
   ▼
浏览器里那个 ComfyUI 页面     ← 注入的 entry/bridge.js，真正执行 LiteGraph 操作
   │
   ▼
用户眼前的活画布
```

也就是说：**这条通道的最后一跳在用户浏览器里**。页面没开，前后端仍然通，但没有任何东西会执行命令。

## 2. 前提（两条，缺一不可）

1. **ComfyUI 必须装着桥接节点**：把本包的
   `comfyui-bridge/ComfyUI-DSH-Canvas/` 整个目录复制到 ComfyUI 的 `custom_nodes/` 下，然后**重启 ComfyUI**
   （新节点只在启动时加载）。装好后 ComfyUI 会多出 `/dsh-bridge/workflow`、`/dsh-bridge/command`、
   `/dsh-bridge/result/{id}`、`/dsh-bridge/save-workflow` 四条路由。
2. **浏览器里那个 ComfyUI 页面必须开着**。桥接脚本跑在页面内，页面加载即上报，之后每次改画布都会再报。
   页面关掉 = 没有前端可投递，所有画布工具都会失败并原样返回
   `no ComfyUI frontend has reported yet — open the ComfyUI page …`。

先跑一次 `comfyui_doctor`：它一次把「ComfyUI 通不通 / 有没有桥接路由 / 有没有页面在报 / 有几个前端」全说清。

## 3. 配到 MCP 客户端（通用形态）

各客户端的配置文件位置不一样（Claude Desktop 的 `claude_desktop_config.json`、Kimi / Trae / WorkBuddy 的
MCP 设置面板、ZCode 的 `mcp.json` …），但**内容都是同一个形状**：一个 `command` + 一个 `args`。

**形态 A：直接跑本文件（不装、不依赖 npm 安装位置之外的东西）**

```json
{
  "mcpServers": {
    "comfyui-canvas": {
      "command": "node",
      "args": ["<本包绝对路径>/mcp/server.mjs"],
      "env": {
        "COMFYUI_BASE_URL": "http://127.0.0.1:8188"
      }
    }
  }
}
```

Windows 上 `args` 里的路径写双反斜杠或正斜杠都行，例如
`"F:/DSH-skills/plugins/dsh-comfyui-canvas-control/mcp/server.mjs"`。
`command` 也允许写 `node.exe` 的绝对路径（有些 GUI 客户端不继承 shell 的 PATH）。

**形态 B：等发行方把 bin 接进 `package.json` 之后**

`package.json` 的 `bin` 字段由发行方维护（本目录不含 bin 入口）。一旦它存在，就可以写成不依赖本地路径的形式：

```json
{
  "mcpServers": {
    "comfyui-canvas": {
      "command": "npx",
      "args": ["-y", "dsh-comfyui-canvas-control"]
    }
  }
}
```

> 具体 bin 名以 `package.json` 的 `bin` 字段为准；在那之前用形态 A。
>
> **发布提醒（给维护者）**：`package.json` 的 `files` 数组目前不含 `mcp`。要让 npm 包里带上本目录，
> 需要把 `"mcp"` 加进 `files`，否则装上之后 `mcp/server.mjs` 不存在。

## 4. 环境变量

| 变量 | 默认 | 作用 |
|---|---|---|
| `COMFYUI_BASE_URL` | `http://127.0.0.1:8188` | ComfyUI 地址（可带端口/路径前缀）。远程或换端口时改这里 |
| `COMFYUI_BRIDGE_TOKEN` | 空 | 桥接共享密钥。设了就带 `Authorization: Bearer <token>`；**必须**与 ComfyUI 侧环境变量 `DSH_BRIDGE_TOKEN` 完全一致 |
| `COMFYUI_TIMEOUT_MS` | `30000` | 单条命令等待前端回报的总超时。个别本来就更慢的工具会取「本工具下限 / 本值」的较大者 |
| `COMFYUI_DOWNLOAD_DIR` | `<cwd>/comfyui-outputs` | `comfyui_get_outputs` 的默认下载目录 |

Token 只作用于 `/dsh-bridge/*`；`/upload/image`、`/history/*`、`/view` 是 ComfyUI 原生端点，不带 token
（与宿主插件同一信任模型：和 ComfyUI 自己的 `/prompt` 一样，信任本机访问者）。

## 5. 工具清单（36 个）

命名纪律：**沿用 DSH 插件形态已有的 `comfyui_*` 名字**。同一份技能文档（`skill/comfyui-canvas-control/SKILL.md`）
在 DSH 里和别的客户端里说的都是同一套名字，模型不用学两套。

### 5.1 体检与只读

| 工具 | 前端命令 | 说明 |
|---|---|---|
| `comfyui_doctor` | —（读 `/dsh-bridge/workflow`） | 一次体检：可达性、桥接路由、前端数、结论 + 下一步。**永不抛错**，坏配置也是正常返回 `ok:false` |
| `comfyui_clients` | —（读 `/dsh-bridge/workflow`） | 列出在线前端（clientId / 打开的标签 / 最后心跳）。`count>1` 时提醒非幂等操作要 `targetClientId` |
| `comfyui_read_workflow` | `refresh_report` → GET 快照 | 读当前画布：节点摘要 + 完整 workflow JSON。节点 id 归一成数字；`widgets_values_named` 的键就是 `set_param` 的 key |
| `comfyui_inspect_canvas` | `inspect` | 只读体检：节点/连线/分组数、重叠对、包围盒、重名标题 |
| `comfyui_list_workflows` | `list_workflows` | 列工作流库文件（`query` 子串过滤、`limit` 默认 80 上限 500），标出哪些已打开 |
| `comfyui_debug` | `validate`（+ `highlight`） | 结构校验：未连接的必需输入。会闪红标出问题节点，**不运行** |
| `comfyui_export_api` | `export_api` | 把画布导成 API 格式 JSON（`/prompt` 能直接吃） |

### 5.2 改画布（只改内存，不落盘）

| 工具 | 前端命令 | 说明 |
|---|---|---|
| `comfyui_add_node` | `add_node` | 加节点（`class` 必填，`pos` 可选）。类名不存在会明确报 `unknown node class: XXX` |
| `comfyui_remove_node` | `remove_node` | 删节点，连带删连线 |
| `comfyui_connect` | `connect` | 连线 `srcId:srcSlot → dstId:dstSlot`。目标输入已被占用会失败——先 `disconnect` |
| `comfyui_disconnect` | `disconnect` | 断线：单槽位（`slot`+`isInput`）或全断（`all:true`） |
| `comfyui_set_param` | `set_param` | 改 widget（`text`/`seed`/`steps`/`cfg`/combo…）。`key` 从 `widgets_values_named` 取，别猜 |
| `comfyui_move_node` | `move_node` | 移节点（绝对 `pos` 或相对 `offset`），所在分组框自动重新贴合 |
| `comfyui_rename_node` | `rename_node` | 改**显示标题**（不动类型/连线/widget）。标题要靠 `save_workflow_snapshot` 才能落盘 |
| `comfyui_inject_text` | `inject_text` | 一步把文本塞进画布：写已有 widget，或新建文本源节点并接线 |
| `comfyui_group` | `group`（+ `add`/`rename`/`add_nodes`/`remove_nodes`/`list` 子动作） | 分组框增删改查。`list` 会报 `groupingAvailable` |
| `comfyui_clear` | `clear` | 清空画布成空白。**必须** `confirm:true`；优先用 `comfyui_new_canvas` |

### 5.3 布局

| 工具 | 前端命令 | 说明 |
|---|---|---|
| `comfyui_layout_graph` | `layout_graph` | 按**连线依赖**分层排布（上游在左/上），`dir` 取 `LR` 或 `TB` |
| `comfyui_tidy_nodes` | `tidy` | 按**阅读顺序**重排成网格，`cols`/`gap` 可调。会留交叉线 |
| `comfyui_space_nodes` | `space` | 沿一个轴推开，`gap` 是**边缘之间的真实像素**（≥2 个节点） |
| `comfyui_align_nodes` | `align_nodes` | `mode` 取 `align` / `distribute` / `grid`：对齐边缘或中心、均分、网格 |

### 5.4 工作流标签

| 工具 | 前端命令 | 说明 |
|---|---|---|
| `comfyui_open_workflow` | `open_workflow` | **真·打开**：标签绑定到那个文件，之后再保存写回同一文件（不产生副本） |
| `comfyui_activate_workflow` | `activate_workflow` | 切活动标签（`path` 或 `index`）。一个页面只有一张图，切换才能编辑那个工作流 |
| `comfyui_new_canvas` | `new_canvas` | 走前端「新建空白工作流」 |
| `comfyui_create_workflow` | `create_workflow` | 一步建出带名字、带文件夹的新空标签（避免 `Unsaved Workflow` 垃圾堆） |
| `comfyui_close_workflow` | `close_workflow` | 关标签（文件不动）。脏标签需 `force:true`；关激活标签会自动装接替者 |
| `comfyui_rename_workflow` | `rename_workflow` | 重命名当前工作流（≤50 字，拒绝路径/控制字符）；不传 `name` 只查询 |
| `comfyui_save_workflow` | `save_workflow` | 走前端 workflow store 保存（无对话框），永远写回当前标签的 activePath |
| `comfyui_save_workflow_as` | `save_workflow_as` | 另存为新路径（可带子目录），拒绝覆盖已存在路径 |
| `comfyui_save_workflow_snapshot` | `save_workflow_snapshot` | `graph.serialize()` 完整快照 + 后端直写文件：**节点标题真正落盘** |
| `comfyui_load_workflow` | `load_workflow` | 把 JSON 灌进**当前**标签（不绑文件，会产生副本）。整图替换才用它 |

### 5.5 运行与取结果

| 工具 | 前端命令 | 说明 |
|---|---|---|
| `comfyui_run` | `run` | 跑当前画布，返回 `promptId`。`overrides` 临时改值、跑完还原。**`nodeErrors` 非空 = 提交失败**（即使有 promptId） |
| `comfyui_batch_run` | `batch_run` | 扫参：`runs`（逐个 override 集）或 `matrix`（`zip` 并行槽位 / `product` 笛卡尔积），每 run 一个 promptId |
| `comfyui_get_outputs` | —（读 `/history` + 下载 `/view`） | 取产物（image/video/gif/audio），列 URL 并下载到 `downloadDir`；`outputStem` → `<stem>.<NN>.<ext>` 不覆盖 |

### 5.6 资源与兜底

| 工具 | 前端命令 | 说明 |
|---|---|---|
| `comfyui_attach_file` | `/upload/image`（原生，非桥接）+ 可选 `set_param` | 上传本地文件进 ComfyUI 的 `input/`，可顺手把某个 Load 节点指过去（`nodeId`+`widgetKey`） |
| `comfyui_raw_command` | 任意 1 条（39 条白名单） | 高级兜底：`cmd` + 任意 `payload`，可选 `targetClientId` / `workflowPath` / `timeoutMs` |

## 6. 命令 → 工具 映射（39 条全量）

映射是从 `lib/index.js` 里**逐个工具读出来的**（每个 `execute` 里调哪条 `sendCommand(cmd, …)`），不是按名字猜的。

| # | 前端命令 | 暴露成的工具 | 备注 |
|---|---|---|---|
| 1 | `activate_workflow` | `comfyui_activate_workflow` | |
| 2 | `add_node` | `comfyui_add_node` | |
| 3 | `connect` | `comfyui_connect` | |
| 4 | `set_param` | `comfyui_set_param` | 也被 `attach_file` 内部复用 |
| 5 | `remove_node` | `comfyui_remove_node` | |
| 6 | `load_workflow` | `comfyui_load_workflow` | 自动解包 `read_workflow` 结果 |
| 7 | `open_workflow` | `comfyui_open_workflow` | |
| 8 | `list_workflows` | `comfyui_list_workflows` | |
| 9 | `disconnect` | `comfyui_disconnect` | |
| 10 | `run` | `comfyui_run` | 失败时补 `/history` 里的 `executionError` |
| 11 | `batch_run` | `comfyui_batch_run` | `matrix` 在 MCP 侧展开 |
| 12 | `validate` | `comfyui_debug` | 紧随其后再发 `highlight` |
| 13 | `highlight` | `comfyui_debug`（内部）/ `comfyui_raw_command` | |
| 14 | `refresh_report` | `comfyui_read_workflow`（先重报再读） | 超时短、失败可忽略 |
| 15 | `inject_text` | `comfyui_inject_text` | |
| 16 | `export_api` | `comfyui_export_api` | |
| 17 | `clear` | `comfyui_clear` | `confirm:true` 闸门 |
| 18 | `group` | `comfyui_group` | |
| 19 | `add` | `comfyui_group`（`action:"add"`） | **group 的子动作**，不是顶层命令 |
| 20 | `rename` | `comfyui_group`（`action:"rename"`） | 同上 |
| 21 | `add_nodes` | `comfyui_group`（`action:"add_nodes"`） | 同上 |
| 22 | `remove_nodes` | `comfyui_group`（`action:"remove_nodes"`） | 同上 |
| 23 | `list` | `comfyui_group`（`action:"list"`） | 同上 |
| 24 | `new_canvas` | `comfyui_new_canvas` | |
| 25 | `rename_workflow` | `comfyui_rename_workflow` | |
| 26 | `save_workflow` | `comfyui_save_workflow` | |
| 27 | `save_workflow_snapshot` | `comfyui_save_workflow_snapshot` | 标题必用 |
| 28 | `save_workflow_as` | `comfyui_save_workflow_as` | |
| 29 | `create_workflow` | `comfyui_create_workflow` | |
| 30 | `close_workflow` | `comfyui_close_workflow` | |
| 31 | `rename_node` | `comfyui_rename_node` | |
| 32 | `move_node` | `comfyui_move_node` | |
| 33 | `align_nodes` | `comfyui_align_nodes` | |
| 34 | `space` | `comfyui_space_nodes` | |
| 35 | `tidy` | `comfyui_tidy_nodes` | |
| 36 | `layout_graph` | `comfyui_layout_graph` | |
| 37 | `inspect` | `comfyui_inspect_canvas` | |
| 38 | `command` | **无专用工具** → `comfyui_raw_command` | 前端自己的 command store 执行器，需 `payload.id` |
| 39 | `ui_probe` | **无专用工具** → `comfyui_raw_command` | 前端 DOM / Vue 引脚诊断，排障用 |

`comfyui_raw_command` 收到第 19–23 号名字（group 子动作）会直接给可读提示，告诉你该写
`cmd:"group" + payload.action`——那 5 个名字单独发会被前端判成 `unknown command`。

## 7. 有意未暴露的 7 个宿主工具（及原因）

宿主插件注册了 41 个工具，这里刻意只暴露 34 个（+2 个 MCP 专属）。剩下 7 个及其理由：

| 宿主工具 | 为什么不在 MCP 里 |
|---|---|
| `comfyui_config` | 它读的是 **DSH 自身**的东西：设置存储里的 `baseUrl`/`token`/`comfyuiDir`/`launchCommand`/`projectDir`，还有当前会话的 `activeView`（用户是不是停在画布分屏）。没有 DSH 就没有这些值。MCP 形态里配置来自环境变量 → 由 `comfyui_doctor` 回答 |
| `comfyui_setup_bridge` | 安装期宿主管道：把桥接节点拷进本机 `custom_nodes/`，必要时重启 ComfyUI。它依赖 DSH 设置里的安装目录/启动命令，且本质是「改用户机器上的 ComfyUI 安装」，不属于画布操控。MCP 形态用第 2 节的复制步骤（或 README 的安装脚本） |
| `comfyui_upgrade` | `git pull` 核心 + `custom_nodes/` 下每个 git 仓库（本机实测 60+ 个，最长 2 小时），要 DSH 的 shell 服务与安装目录。危险、长驻、与画布无关 |
| `comfyui_reload` | 杀掉占用端口的进程再用 DSH 配置的启动命令重启（且当前实现仅 Windows）。从任意外部 agent 客户端触发「杀进程重启 ComfyUI」超出了本通道的信任边界 |
| `comfyui_read_source` | 读本机 `custom_nodes/<name>/` 源码。没有 HTTP 对应物，是纯本地文件读取，且需要 DSH 的安装目录与路径围栏 |
| `comfyui_edit_source` | **往本机 ComfyUI 源码目录写文件**。同上，且写文件比读文件的风险高一个量级——这条通道只做 HTTP（桥接 + 上传/取产物），不做任意文件写入 |
| `comfyui_attach_image` | 宿主里已标 `[DEPRECATED]`，被 `comfyui_attach_file` 完全覆盖。暴露两个名字完成同一件事，只会让模型学两套（且容易用旧名字调错参数） |

另外，宿主里 `comfyui_get_outputs` 会把每次运行写进项目目录的 `runs.json` 台账（记录 override → 产物），
MCP 形态**不写台账**：它无状态、跨调用没有 DSH 侧那份 run ledger。产物本身（含 `<stem>.<NN>.<ext>` 命名）
照常下载，返回值里有 `downloadDir`。

## 8. 能力边界（重点，别抱错期望）

**能做的（读写全通）**

- 读写工作流：读快照 / 完整 JSON、整图载入、按文件打开、另存、命名、快照落盘（保标题）
- 改图：增删节点、连线/断线、改 widget 参数、改节点标题、注入文本、分组框
- 布局：依赖分层布局、网格整理、边缘间距推开、对齐/均分
- 标签：列文件、打开、切换、新建、创建带名新标签、关闭、重命名
- 运行：跑当前图、扫参批量跑、导出 API JSON
- 产物：读 `/history` 列输出并下载图片/视频/GIF/音频到本地
- 上传：任意本地文件进 `input/`（图片/音频/视频/3D/文本），可顺手指向 Load 节点
- 排障：体检、结构校验、在线前端清单

**做不到的（宿主专属形态，MCP 给不了）**

- **标签栏画布入口 / 侧边分屏按钮**：那是 DSH 客户端 UI 注入的能力（把 ComfyUI 嵌进聊天侧的分屏画布），
  属于客户端界面，不是画布操作。MCP 形态没有宿主 UI，自然没有这两个入口。
- **DSH 侧设置面板联动**：`activeView`（用户是否停在画布标签）、一键装/升级桥接节点、重启 ComfyUI、
  读改自定义节点源码 —— 见第 7 节。
- **后台 API 通道**：本服务操控的是**用户眼前这一个前台 ComfyUI 进程的活画布**。
  它不排队任务、不接管队列、不是 `/prompt` 的替代品。若要无人值守批量跑，
  导出 API JSON（`comfyui_export_api`）后直接喂 ComfyUI 自己的 `/prompt` 更快也更稳。
- **跨机器路径**：`comfyui_attach_file` 读的是**运行本 MCP 服务的这台机器**上的文件；
  `comfyui_get_outputs` 下载也落在这台机器。ComfyUI 在远端时，两边路径体系不同，别混用。
- **多个页面时的“改对了但那页不是你在看的”**：命令默认广播给所有在线前端。幂等操作（改参数/移节点）无所谓；
  切标签、关标签这类非幂等操作**必须**传 `targetClientId`（先 `comfyui_clients` 拿 id）。

## 9. 故障排查

| 症状 | 原因 | 处置 |
|---|---|---|
| `连不上 ComfyUI：… ECONNREFUSED` | ComfyUI 没跑，或地址/端口不对 | 浏览器直接打开 `COMFYUI_BASE_URL` 验证；远程就用正确地址 |
| `HTTP 404 … /dsh-bridge/workflow` | 桥接节点没装 / 装了没重启 | 复制 `comfyui-bridge/ComfyUI-DSH-Canvas/` 到 `custom_nodes/`，重启 ComfyUI |
| `HTTP 401 / 403` | token 两边不一致 | `COMFYUI_BRIDGE_TOKEN` 必须等于 ComfyUI 侧 `DSH_BRIDGE_TOKEN`；两边都不设就都留空 |
| `no ComfyUI frontend has reported yet — open the ComfyUI page …` | **页面没开**（最常见） | 在浏览器打开 ComfyUI 页面；页面开着仍报，看浏览器控制台有无桥接脚本报错 |
| `no frontend matches target (…)` | `targetClientId` / `workflowPath` 没匹配到在线页面 | `comfyui_clients` 看现场，照着传；或干脆不传让后端广播 |
| `命令 X 已下发（id=…），但前端在 N 秒内没有回报结果` | 页面卡住 / 命令太重 / 超时太短 | 确认页面可操作；调大 `COMFYUI_TIMEOUT_MS`；单条命令可用 `comfyui_raw_command` 的 `timeoutMs` |
| `命令 X 在前端执行失败：unknown node class: XXX` | 节点类名不存在（插件没装/拼错） | 先用 ComfyUI 自己的节点列表核实类名 |
| `connection rejected by LiteGraph` / 连线失败 | 目标输入已被占用或类型不匹配 | 先 `comfyui_disconnect` 再 `comfyui_connect` |
| 改完标题保存后标题丢了 | 走了 `save_workflow` / `save_workflow_as`（changeTracker 会把普通节点标题回退） | 改用 `comfyui_save_workflow_snapshot` |
| `comfyui_get_outputs` 一直 `ready:false` | 还没跑完，或 promptId 写错 | 稍后再查；确认 `promptId` 来自 `comfyui_run`/`comfyui_batch_run` |
| 工具返回 `isError: true` 但文案像正常结论 | 这是**预期**：失败一律 `isError` + 可读中文原因，异常栈只进 stderr | — |

## 10. 自测

```bash
node mcp/selftest.mjs
```

零依赖、不碰真实 ComfyUI：自己起一个假 ComfyUI（模拟 4 条桥接路由 + `/history` + `/upload/image` + `/view`），
再以子进程方式拉起本 server，用真实 JSON-RPC 走完全程。覆盖：

- `initialize` / `ping` / `tools/list`（工具数、命名、schema 形状）/ 未知方法 `-32601` / 通知不回包
- 一次完整 `tools/call`：`command → result 轮询 → 文本返回`
- `not_found` 连续若干次后才返回结果（验证轮询退避与次数）
- 「没有前端上报」的失败路径（`isError` + 文案含 `no ComfyUI frontend has reported yet`）
- 超时路径（用小超时的第二个实例验证「已下发但没回报」的文案）
- `comfyui_get_outputs` 真的把假产物下载到临时目录
- README 里的 `TOOL_COUNT` 标记与实际 `tools/list` 长度一致（防文档漂移）

全绿退出码 0，否则非 0 并列出失败项。

## 11. 实现说明（给维护者）

- **零依赖**：只用 `node:readline` / `node:fs` / `node:path` / `node:url` + 全局 `fetch` / `FormData` / `Blob`。
  `import` 列表里没有一条第三方包——市场安全审查与 `npx` 秒装都靠这条。
- **stdio 帧格式**：每行一个 JSON 对象，无 `Content-Length` 头。stdout **只**输出 JSON-RPC；日志一律走 stderr
  （一旦往 stdout 打日志，客户端解析立刻崩）。
- **轮询**：150ms 起步、逐次 ×1.5 退避、封顶 500ms；`{ok:false,error:"not_found"}` 视为「还没好」，继续等。
- **超时**：默认 30s（`COMFYUI_TIMEOUT_MS`）。本来就更慢的工具声明自己的下限（如 `batch_run` 60s、
  `open_workflow` 25s、`layout_graph` 20s），取「下限 / 全局」的较大者；`comfyui_raw_command` 可逐次覆盖。
- **错误文案**：面向用户一律中文；后端原文（尤其 `no ComfyUI frontend has reported yet …`）**原样保留**，
  再附一句中文「下一步怎么办」。异常栈不进 `content`。
- **结果渲染**：结构化结果 JSON 化；≤4000 字符用 2 空格缩进，更大的压成一行（workflow JSON 动辄上百 KB）。
- **请求串行**：stdin 的每一行进队逐条 `await`，避免并发工具调用把轮询/画布状态搅在一起。
