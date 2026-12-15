<!-- TOOL_COUNT: 36 -->

# ComfyUI Canvas Control · MCP stdio

## 1. 安装与连接

先按[安装手册](../docs/INSTALL.zh.md)安装独立的 ComfyUI 节点 ZIP，重启 ComfyUI 并保持画布页面打开。该目录只提供客户端一侧的 stdio 服务，**没有节点安装器**。Node.js 要求与包清单一致：22.19+（22.x）或 24+。无需 npm 安装或 DSH。

```json
{
  "mcpServers": {
    "comfyui-canvas": {
      "command": "node",
      "args": ["D:/Plugins/canvas-v2/package/mcp/server.mjs"],
      "env": { "COMFYUI_BASE_URL": "http://127.0.0.1:8188" }
    }
  }
}
```

在客户端里用解压后的实际绝对路径替换示例。多个页面时先调用 `comfyui_clients`，按工作流选择一个 `targetClientId`，不广播。超时后先核对队列再决定是否重试。诊断工具为 `comfyui_doctor`。批量运行上限为每次 256 组、矩阵 64 个字段。

如果客户端支持本机 Streamable HTTP，可直接连接 `http://127.0.0.1:8188/dsh-bridge/mcp`，**不要再配 stdio**。此时以下清单中 `comfyui_attach_file` 和 `comfyui_raw_command` 不可用，`comfyui_get_outputs` 只接受 `promptId` 并返回 `/view` 相对链接。

## 2. 环境变量

| 变量 | 默认 | 作用 |
|---|---|---|
| `COMFYUI_BASE_URL` | `http://127.0.0.1:8188` | ComfyUI 地址（可带端口/路径前缀）。换端口时改这里 |
| `COMFYUI_BRIDGE_TOKEN` | 空 | 桥接共享密钥。设了就带 `Authorization: Bearer <token>`；**必须**与 ComfyUI 侧环境变量 `DSH_BRIDGE_TOKEN` 完全一致 |
| `COMFYUI_TIMEOUT_MS` | `30000` | 单条命令等待前端回报的总超时。个别本来就更慢的工具会取「本工具下限 / 本值」的较大者 |
| `COMFYUI_DOWNLOAD_DIR` | `<cwd>/comfyui-outputs` | `comfyui_get_outputs` 的默认下载目录 |

Token 只作用于 `/dsh-bridge/*`；`/upload/image`、`/history/*`、`/view` 是 ComfyUI 原生端点，不带 token
（与宿主插件同一信任模型：和 ComfyUI 自己的 `/prompt` 一样，信任本机访问者）。

## 3. 工具清单（36 个）

命名纪律：**沿用 DSH 插件形态已有的 `comfyui_*` 名字**。同一份技能文档（`skill/comfyui-canvas-control/SKILL.md`）
在 DSH 里和别的客户端里说的都是同一套名字，模型不用学两套。

### 3.1 体检与只读

| 工具 | 前端命令 | 说明 |
|---|---|---|
| `comfyui_doctor` | —（读 `/dsh-bridge/info`） | 一次体检：可达性、桥接路由、前端数、结论 + 下一步。**永不抛错**，坏配置也是正常返回 `ok:false` |
| `comfyui_clients` | —（读 `/dsh-bridge/clients`） | 列出在线前端（clientId / 打开的标签 / 最后心跳）。`count>1` 时提醒非幂等操作要 `targetClientId` |
| `comfyui_read_workflow` | `refresh_report` → GET 快照 | 读当前画布：节点摘要 + 完整 workflow JSON。节点 id 归一成数字；`widgets_values_named` 的键就是 `set_param` 的 key |
| `comfyui_inspect_canvas` | `inspect` | 只读体检：节点/连线/分组数、重叠对、包围盒、重名标题 |
| `comfyui_list_workflows` | `list_workflows` | 列工作流库文件（`query` 子串过滤、`limit` 默认 80 上限 500），标出哪些已打开 |
| `comfyui_debug` | `validate`（+ `highlight`） | 结构校验：未连接的必需输入。会闪红标出问题节点，**不运行** |
| `comfyui_export_api` | `export_api` | 把画布导成 API 格式 JSON（`/prompt` 能直接吃） |

### 3.2 改画布（只改内存，不落盘）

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

### 3.3 布局

| 工具 | 前端命令 | 说明 |
|---|---|---|
| `comfyui_layout_graph` | `layout_graph` | 按**连线依赖**分层排布（上游在左/上），`dir` 取 `LR` 或 `TB` |
| `comfyui_tidy_nodes` | `tidy` | 按**阅读顺序**重排成网格，`cols`/`gap` 可调。会留交叉线 |
| `comfyui_space_nodes` | `space` | 沿一个轴推开，`gap` 是**边缘之间的真实像素**（≥2 个节点） |
| `comfyui_align_nodes` | `align_nodes` | `mode` 取 `align` / `distribute` / `grid`：对齐边缘或中心、均分、网格 |

### 3.4 工作流标签

| 工具 | 前端命令 | 说明 |
|---|---|---|
| `comfyui_open_workflow` | `open_workflow` | **真·打开**：标签绑定到那个文件，之后再保存写回同一文件（不产生副本） |
| `comfyui_activate_workflow` | `activate_workflow` | 切活动标签（`path` 或 `index`）。一个页面只显示一张活动图，先切换再编辑 |
| `comfyui_new_canvas` | `new_canvas` | 走前端「新建空白工作流」 |
| `comfyui_create_workflow` | `create_workflow` | 一步建出带名字、带文件夹的新空标签（避免 `Unsaved Workflow` 垃圾堆） |
| `comfyui_close_workflow` | `close_workflow` | 关标签（文件不动）。脏标签需 `force:true`；关激活标签会自动装接替者 |
| `comfyui_rename_workflow` | `rename_workflow` | 重命名当前工作流（可带相对子目录）；不传 `name` 只查询 |
| `comfyui_save_workflow` | `save_workflow` | 走前端 workflow store 保存（无对话框），永远写回当前标签的 activePath |
| `comfyui_save_workflow_as` | `save_workflow_as` | 另存为新路径（可带子目录），拒绝覆盖已存在路径 |
| `comfyui_save_workflow_snapshot` | `save_workflow_snapshot` | `graph.serialize()` 完整快照 + 后端直写文件：**节点标题真正落盘** |
| `comfyui_load_workflow` | `load_workflow` | 把 JSON 灌进**当前**标签（不绑文件，会产生副本）。整图替换才用它 |

### 3.5 运行与取结果

| 工具 | 前端命令 | 说明 |
|---|---|---|
| `comfyui_run` | `run` | 跑当前画布，返回 `promptId`。`overrides` 临时改值、跑完还原。**`nodeErrors` 非空 = 提交失败**（即使有 promptId） |
| `comfyui_batch_run` | `batch_run` | 扫参：`runs`（逐个 override 集）或 `matrix`（`zip` 并行槽位 / `product` 笛卡尔积），每 run 一个 promptId |
| `comfyui_get_outputs` | —（读 `/history` + 下载 `/view`） | 取产物（image/video/gif/audio），列 URL 并下载到 `downloadDir`；`outputStem` → `<stem>.<NN>.<ext>` 不覆盖 |

### 3.6 资源与兜底

| 工具 | 前端命令 | 说明 |
|---|---|---|
| `comfyui_attach_file` | `/upload/image`（原生，非桥接）+ 可选 `set_param` | 上传本地文件进 ComfyUI 的 `input/`，可顺手把某个 Load 节点指过去（`nodeId`+`widgetKey`） |
| `comfyui_raw_command` | 任意 1 条（39 条白名单） | 高级兜底：`cmd` + 任意 `payload`，可选 `targetClientId` / `workflowPath` / `timeoutMs` |

## 4. 命令 → 工具 映射（39 条全量）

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
