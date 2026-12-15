# 工具参数矩阵

这里列 DSH 原生插件的 **41 个工具**（stdio MCP 36 项 = 其中 34 个同名工具 + `comfyui_doctor` + `comfyui_raw_command`；HTTP MCP 34 项 = stdio 去掉 `comfyui_attach_file` 与 `comfyui_raw_command`，且 `get_outputs` 只返回 `/view` 相对链接、不下载本地文件）。三端差异与接入地址见 `SKILL.md`，**用到哪个查哪个，不要整篇读。**

约定：
- 标 ★ 的是**写操作**（会改画布或磁盘）
- `targetClientId` 几乎所有工具都有，列在最后统一说明，单条里不再重复
- 参数 `required` 才必须传，其余有默认值

---

## 一、读（只看不改）

### `comfyui_clients`
无参数。列出当前连着的前端。
返回 `{count, clients:[{clientId, lastSeen, tabCount, activePath, tabs}]}`。
**count=0 就是没有页面开着**——后续所有命令都会失败，先解决这个。

### `comfyui_config`
无参数。2.0 只做**只读体检**：看连接状态 + 当前会话的画布专注状态（`activeView: "canvas"|"chat"`）+ 是否配置过启动命令（`hasLaunchCommand`）；**不回显启动命令本身**。
排查「命令发出去没人接」时先跑它。

### `comfyui_read_workflow`
可传 `targetClientId`。读当前画布：节点摘要 + 完整 workflow JSON。
查 `nodes[].widgets_values_named` 的简单值控件名称，不要假设完整 workflow 里也有该字段。
读到数字形式的字符串 ID（如 `"70"`）时，按写入工具要求转为数字。

### `comfyui_inspect_canvas`
无参数。只读体检。
返回 `{nodeCount, linkCount, groupCount, overlaps, overlapPairs, bbox, duplicateTitles}`。
重叠判据用**真实视觉矩形**（含 30px 标题栏），不是节点坐标框。
**整理完必跑这条确认 overlaps=0。**

### `comfyui_list_workflows`
| 参数 | 类型 | 说明 |
|---|---|---|
| `query` | string | 路径子串（不区分大小写） |
| `limit` | number | 默认 80，上限 500 |

大型库**先用关键词收窄再取**，别直接拉 500 条。

### `comfyui_read_source` / `comfyui_edit_source`
开发自定义节点用，日常画布操作不需要。
仅 DSH。`read_source(node)` 列目录；`read_source(node, path)` 读文件。
`edit_source(node, path, content)` 会改源码，先确认授权。`comfyui_reload` 只重启本插件本次启动的子进程，不按端口杀进程；外部启动的请用原启动器。

### `comfyui_debug`
无参数。检查画布结构问题（未连接的必需输入），会闪红提示节点，**不运行**。

### `comfyui_export_api`
无参数。把当前画布导成 **API 格式** JSON（`/prompt` 能直接吃的格式）。
画布有未连接必需输入时会被拒——先 `comfyui_debug`。

---

## 二、改画布（★ 写操作，只改内存，不落盘）

### ★ `comfyui_add_node`
| 参数 | 类型 | 说明 |
|---|---|---|
| `class` | string | **必需**。ComfyUI 节点类名，如 `KSampler` / `CLIPTextEncode` / `LoadImage` |
| `pos` | [x,y] | 可选画布坐标 |

返回 `{nodeId, type}`。`nodeId` 是字符串。
类名不存在会明确报 `unknown node class: XXX`。

### ★ `comfyui_remove_node`
| 参数 | 类型 |
|---|---|
| `nodeId` | number **必需** |

连带删掉它的所有连线。

### ★ `comfyui_move_node`
| 参数 | 类型 | 说明 |
|---|---|---|
| `nodeId` | number **必需** | |
| `pos` | [x,y] | 绝对坐标 |
| `offset` | [dx,dy] | 相对偏移（与 `pos` 二选一） |

组框会跟着重新贴合。

### ★ `comfyui_set_param`
| 参数 | 类型 | 说明 |
|---|---|---|
| `nodeId` | number **必需** | |
| `key` | string **必需** | widget 名，如 `text` / `seed` / `steps` / `cfg` / `filename_prefix` |
| `value` | 任意 | 字符串/数字/布尔 |

**key 从 `read_workflow` 返回的 `widgets_values_named` 里取，不要猜。**
combo 类（如 `sampler_name`）传字符串；`control_after_generate` 传 `randomize|fixed|increment|decrement`。

### ★ `comfyui_connect`
| 参数 | 类型 |
|---|---|
| `srcId` / `srcSlot` | number **必需** |
| `dstId` / `dstSlot` | number **必需** |

返回 `{connected, linkId, dstInputLink}`。
**目标输入已被占用时会失败**——先 `comfyui_disconnect` 再连。

### ★ `comfyui_disconnect`
| 参数 | 类型 | 说明 |
|---|---|---|
| `nodeId` | number **必需** | |
| `slot` | number | 槽位索引 |
| `isInput` | boolean | true=断开输入，默认 false=输出 |
| `all` | boolean | 断开该节点全部连线（忽略 slot） |

### ★ `comfyui_inject_text`
| 参数 | 类型 | 说明 |
|---|---|---|
| `text` | string **必需** | |
| `nodeId` | number | 模式1：直接写这个节点的 widget |
| `widgetKey` | string | 默认 `"text"` |
| `newClass` | string | 模式2：新建一个该类的节点作为文本源 |
| `targetId` / `targetSlot` | number | 模式2：把新节点输出连到目标 |
| `sourceSlot` | number | 默认 0 |

只改文本时比 `set_param` 少传一个 key，但功能等价。

### ★ `comfyui_rename_node`
| 参数 | 类型 | 说明 |
|---|---|---|
| `nodeId` | number **必需** | 要改标题的节点 id |
| `title` | string **必需** | 新显示标题（≤120 字符） |

只改画布上那个节点的**显示标题**，不动节点类型、连线、widget 值。
**标题只在保存时落盘，而且必须用 `comfyui_save_workflow_snapshot`** ——
普通 `save_workflow` / `save_workflow_as` 会把普通节点的标题回退成加载时的旧值。

### ★ `comfyui_group`
| 参数 | 类型 | 说明 |
|---|---|---|
| `action` | enum **必需** | `add` / `rename` / `add_nodes` / `remove_nodes` / `list` |
| `title` | string | `add` 必需；`rename` 可选 |
| `id` | number | 组索引（从 `list` 拿） |
| `nodeIds` | number[] | 增删成员 |

---

## 三、布局（★ 写操作）

### ★ `comfyui_layout_graph`
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `dir` | `LR`\|`TB` | `LR` | 左→右 或 上→下 |
| `gapX` | number | 120 | 层间距 |
| `gapY` | number | 60 | 层内节点间距 |
| `maxRowHeight` | number | 2400 | 超过则换列 |
| `nodeIds` | number[] | 全部 | 只排这些（一般不用传） |

返回 `{laidOut, edges, layers, dir, overlapsBefore, overlapsAfter, bbox}`。
**按连线依赖分层**：上游在左、下游在右，连线不交叉。有环也不会死循环。
**判断排对了的标准**：所有连线满足「上游 x < 下游 x」。

### ★ `comfyui_tidy_nodes`
| 参数 | 类型 | 默认 |
|---|---|---|
| `gap` | number | 60 |
| `cols` | number | 约等于方形 |
| `nodeIds` | number[] | 全部 |

按**阅读顺序**（先 y 分带、再 x）重排网格，**不看连线**。
返回 `{tidied, cols, gap, overlapsBefore, overlapsAfter, bbox, includeGroups}`。
会留下交叉连线——要"整齐且好读"用 `layout_graph`。

### ★ `comfyui_space_nodes`
| 参数 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `nodeIds` | number[] **必需** | | 至少 2 个 |
| `gap` | number | 80 | **边缘之间的真实空白像素**，可为负（收紧） |
| `axis` | `x`\|`y` | `x` |

与 `align_nodes mode=distribute` 的本质差别：后者均分**中心点**，节点宽度不同时间隙忽大忽小；本工具控的是**边缘间隙**。
实测：三节点 `gap=80` → 边缘间隙精确 `[80,80]`。

### ★ `comfyui_align_nodes`
| 参数 | 类型 | 说明 |
|---|---|---|
| `nodeIds` | number[] **必需** | |
| `mode` | `align`\|`distribute`\|`grid` | |
| `edge` | `left`\|`right`\|`top`\|`bottom`\|`hcenter`\|`vcenter` | `mode=align` 用 |
| `axis` | `horizontal`\|`vertical` | `mode=distribute` 用 |
| `cols` / `gap` | number | `mode=grid` 用 |

**`distribute` 在只有 2 个节点时**：不重叠就保持原样，重叠就按默认 40 推开（v0.1.15 修过旧版会把两者叠在一起的 bug）。
要控精确间距优先用 `comfyui_space_nodes`。

---

## 四、工作流标签

### ★ `comfyui_open_workflow`
| 参数 | 类型 | 说明 |
|---|---|---|
| `path` | string **必需** | 完整相对路径 / 文件名 / 唯一子串都行 |

返回 `{opened, reusedExistingFile, path, filename, isPersisted, nodes, links, before, after}`。
**复用文件绑定，不产生副本**——这是 v0.1.14 修的重点。
已经开着就直接切过去。

### ★ `comfyui_new_canvas`
无参数。走前端"新建空白工作流"，不模拟点击、不清空现有。

### ★ `comfyui_create_workflow`
| 参数 | 类型 | 说明 |
|---|---|---|
| `path` | string **必需** | 新工作流路径，允许子目录，`.json` 可省略 |

一步建出**带名字、带文件夹**的新空标签并设为激活。`comfyui_new_canvas` 只会在根目录
产出 `Unsaved Workflow (N).json`；凡是要保留的新工作流都走这个，别在根目录制造垃圾堆。
建完加节点，最后仍需 `comfyui_save_workflow` 落盘。

### ★ `comfyui_activate_workflow`
| 参数 | 类型 | 说明 |
|---|---|---|
| `path` | string | 路径/文件名/子串 |
| `index` | number | 或按标签序号 |

**一个页面只有一张图**，切过去才能编辑那个工作流。

### ★ `comfyui_close_workflow`
| 参数 | 类型 | 说明 |
|---|---|---|
| `path` | string | 关哪个；**省略=当前激活标签** |
| `force` | boolean | 有未保存修改时是否强关，默认 false（拒绝） |

返回 `{closed, wasActive, dirty, openCount, activePath, successor, mounted, before}`。
- 只关标签，**磁盘文件不动**
- 有未保存修改 → 拒绝，报 `tab has UNSAVED changes ... pass force:true`
- 关激活标签 → 自动选接替者（右→左）并**重新装图**（`mounted.nodes` 是新画布的节点数）
- 关光了 → 自动新建空白，不留幽灵态

### ★ `comfyui_rename_workflow`
| 参数 | 类型 |
|---|---|
| `name` | string（≤50 字符，拒绝路径/控制字符） |

不传 `name` 则只查询当前名字。

### ★ `comfyui_save_workflow`
无参数（**实测：即使传 `path` 也会被忽略**，始终写回当前标签的 activePath，不是可指定路径的保存工具）。
经前端 workflow store 的 `changeTracker` 持久化。
**改完画布必须调这个**，否则下次打开还是旧样子。
**但注意**：这条路径的序列化器会把普通 `LGraphNode` 的标题回退成加载时的旧值（只写 pos/mode）。**只要本次改过 `rename_node` 的标题，就改用 `comfyui_save_workflow_snapshot`。**

### ★ `comfyui_save_workflow_as`
| 参数 | 类型 | 说明 |
|---|---|---|
| `path` | string **必需** | 新路径，允许子目录，`.json` 可省略 |

把**当前激活**工作流另存为新文件（save-as），原文件不动、画布切到新文件。
**拒绝覆盖已存在的路径**（要覆盖就先删或换名）。
想要一份可复用、名字规范的工作流副本时用这个，而不是让它停在 `Unsaved Workflow`。
注意它同样走 `changeTracker`，所以**节点标题的持久化限制与 `save_workflow` 一致**——
改过标题就改用 `comfyui_save_workflow_snapshot`。

### ★ `comfyui_save_workflow_snapshot`（v0.1.19 新增，标题必用）
| 参数 | 类型 | 说明 |
|---|---|---|
| `path` | string? | 目标路径，相对 user 根，如 `workflows/开场40s.json` 或 `workflows/子目录/名字.json`；省略则用当前标签路径 |

走 `graph.serialize()` 完整快照 + 后端 `/dsh-bridge/save-workflow` 直接写文件，**节点标题真正落盘**。返回 `{saved, path, bytes, nodeCount, titlesSaved, viaSnapshot}`。
真机判据：19 节点、改名的 title 出现在磁盘 JSON 的 `nodes[119].title`，`titlesSaved=1`。
不重命名也不改标题时仍可用普通 `comfyui_save_workflow`。

---

## 五、运行与取结果

### ★ `comfyui_run`
| 参数 | 类型 | 说明 |
|---|---|---|
| `overrides` | `[{nodeId,key,value}]` | 本次运行临时改值，**跑完画布恢复原样** |

返回 `{promptId, nodeErrors, ...}`。
**关键**：`nodeErrors` 非空表示参数校验失败——**即使有 `promptId` 也算失败**，必须看这个字段。

### ★ `comfyui_batch_run`
`runs` 与 `matrix` **二选一**：

```
runs: [{overrides:[{nodeId,key,value}]}, ...]
matrix: {fields:[{nodeId,key,values:[...]}], mode:"zip"|"product"}
```

多页面时 `run` 和 `batch_run` 均需 `targetClientId`。单批最多 256 次、矩阵最多 64 个字段。按 `runs[].promptId` 依次用 `get_outputs` 收。

### `comfyui_get_outputs`
| 参数 | 类型 | 说明 |
|---|---|---|
| `promptId` | string **必需** | |
| `downloadDir` | string | 仅原生/stdio。默认分别为项目目录、`COMFYUI_DOWNLOAD_DIR` 或 `comfyui-outputs` |
| `outputStem` | string | 仅原生/stdio，自动编号为 `<stem>.<NN>.<ext>` |

`outputs[]` 带 `kind`（image/video/gif/audio）、`filename`、`url`。HTTP 只传 `promptId`，按 `/view` 链接取文件。原生下载读 `downloaded[].local`，stdio 读 `downloaded[].localPath`。
还在跑时返回 `ready:false`，继续等。

**呈现规则**：`kind=image` → 内嵌 `![说明](绝对路径)`；`kind=video` → 给 `[文件名](绝对路径)` 链接，不内嵌。

---

## 六、资源与运行环境

### ★ `comfyui_attach_file`
| 参数 | 类型 | 说明 |
|---|---|---|
| `path` | string **必需** | 本地绝对路径 |
| `mediaType` | string | 省略则按扩展名推断 |
| `nodeId` | number | 上传后顺手把某个 Load 节点指向它 |
| `widgetKey` | string | 该 Load 节点的 widget 名，默认 `image`；音频用 `audio`、视频用 `video`、3D 用 `mesh` |

**一步完成"上传+指向"**，比先传再 set_param 少一次调用。

### `comfyui_attach_image`
已弃用，用 `comfyui_attach_file`。

### ★ `comfyui_clear`
| 参数 | 类型 | 说明 |
|---|---|---|
| `confirm` | boolean | **必须 true**，否则拒绝 |

清空画布成空白工作流。**这是破坏性的**——优先用 `comfyui_new_canvas` 开新标签，而不是清掉用户当前这张。

---

## 七、维护类（日常不用）

2.0 起，`comfyui_config` 与 `comfyui_setup_bridge` 都**只做只读体检和迁移提示**：不复制桥接文件、不重启 ComfyUI。节点由用户按 ComfyUI 包说明手动放进 `custom_nodes/`。`comfyui_config` 用 `hasLaunchCommand` 表示是否配过启动命令，不再回显命令内容。
`comfyui_reload`（仅重启本次由插件启动的子进程）、`comfyui_upgrade`（更新 Git 仓库）只在 DSH 提供。`comfyui_load_workflow` 三端都有，它把 JSON 灌进当前标签，**不绑文件**。HTTP 没有 `comfyui_attach_file` / `comfyui_raw_command`。

---

## 通用参数：`targetClientId`

几乎所有工具都接受。含义：**只把命令投给这一个前端**。

- 只有一个页面开着 → 不用传
- 多个页面开着 → **画布读写都要传**，否则存在多个候选时 2.0 会拒绝执行
- `comfyui_clients` 拿 `clientId`

不要根据最近上报时间猜目标；先核对 `kind`、`activePath` 和 `tabs`，仍不能确定时询问用户。

---

## 参数类型的两个坑

1. **节点 ID 与页面 ID 不同**。写入工具的 `nodeId` 用数字，`targetClientId` 用页面返回的完整字符串。
2. **`value` 是 JSON 类型**。数字传数字（`steps: 20` 不要传 `"20"`），布尔传布尔。字符串参数里的数字除外（某些 widget 就是字符串）。
