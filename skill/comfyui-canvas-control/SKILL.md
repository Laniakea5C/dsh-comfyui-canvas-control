---
name: comfyui-canvas-control
version: 1.0.0
description: 用 dsh-comfyui-canvas-control 插件的 41 个工具完整操控**界面上正在运行的** ComfyUI 画布——不是后台 API，是用户眼前那张图。读/改/跑工作流、传参考图、批量扫参、整理画布布局、开关工作流标签、给节点和工作流规范命名、按文件夹体系化归类保存、把成品图和视频呈现给用户。当用户说「在 ComfyUI 里出图/出视频」「改一下我现在开的这个工作流」「把节点排整齐」「打开那个工作流」「这几张参数跑一遍」「生成好了给我看看」「把这个工作流存到某个文件夹」时使用。
---

# 操控界面上的 ComfyUI

## 这是什么通道，为什么重要

本机有两条 ComfyUI 通道，**职责完全不同，不要混用**：

| 通道 | 能做什么 | 不能做什么 |
|---|---|---|
| 后台 API（`/prompt`、`comfyui-mcp`） | 提交任务、拿输出 | **看不到用户眼前那张图** |
| **本技能（`/dsh-bridge` 桥）** | 读写用户的活画布、增删节点、改连线、切标签 | 需要页面开着 |

用户说「你改一下我开的这个工作流」「照我现在画布上的样子跑」——只有本技能能做到。**优先走这条通道**，除非用户明确要求不碰界面。

## 铁律（违反就会白干或丢数据）

1. **先找成品，别手搭。** 做任何生成任务前先 `comfyui_list_workflows` 搜现成工作流（本机库实测 **4494** 个工作流，搜「文生视频」命中 212 个）。手搭节点图既慢又容易漏接必需输入（比如 cfg=1 时 KSampler 的 negative 仍要连线）。只有确认库里没有对应成品才自建。

   搜索技巧：`query` 是**路径子串**匹配，所以按目录名搜比按功能词搜更准——`00-★ 马上能用` / `01-★` 里是可跑的，`00-云端API（本机不可跑）` 这类目录名直接告诉你别碰。

2. **改完必须保存。** `comfyui_set_param` / `add_node` / `connect` 只改**内存里的画布**，不落盘。任务收尾时调 `comfyui_save_workflow`，否则用户下次打开还是旧样子——这是最容易漏的一步。

   **但别乱存**：用户原本开着的工作流，如果只是被他"看了看"没要求改，就不要 `save_workflow`——那会把他的临时状态写进文件。判断标准是**这次有没有真的改过参数/节点/连线**；改过才存。

3. **用完关掉不用的标签。** 每个标签都占内存和一次模型上下文。任务结束把这次**为完成任务而开的**标签用 `comfyui_close_workflow` 关掉。

   **怎么判断该关哪些**（不要凭感觉，按这三条）：

   | 情况 | 处置 |
   |---|---|
   | 这个标签是**我这次开的**，任务已完成 | 关 |
   | 这个标签是**用户原本就开着的** | **不关**，即使任务结束了 |
   | 有未保存改动但用户没要保存 | 先问一句，别 `force` |

   拿不准的一个判据：开任务前先 `comfyui_clients` 记下 `tabs` 列表，收尾时对比——**只关「现在有、开始没有」的那些**。这比凭记忆可靠。

4. **成品要立刻给用户看。** 生成完不要只报一句「好了」：
   - **图片 → 直接内嵌到对话**（Markdown `![说明](绝对路径)`）
   - **视频 → 给路径 + 可点击链接**（`[文件名](绝对路径)`），不要尝试内嵌播放
   - 一次出多张就都列出来，让用户挑；不要替他选

5. **有未保存修改的标签默认关不掉。** `comfyui_close_workflow` 会拒绝（回 `UNSAVED changes`）。这时先 `comfyui_save_workflow` 保存，再关；**只有用户明确说「不要了」才传 `force:true`**。

6. **判据看画布真值，不看命令回执。** 命令返回 `ok:true` 只代表投递成功。要确认改动生效，用 `comfyui_read_workflow` 或 `comfyui_inspect_canvas` 回读。

7. **改完立刻回读会读到旧值——那是时序，不是失败。** 桥接的上报有防抖（`scheduleReport`），`read_workflow` 返回的是**后端缓存的上报快照**。刚 `set_param` 完马上读，很可能拿到改动前的值。

   **实测证据**：设 `noise_seed=888888` 后立刻读 → 报 `20261113`（旧值）；等几秒再读 → `888888`（新值）。同一时刻直接查前端内存 `node.widgets[0].value` 也是 `888888`。

   ⇒ 判断改动是否生效，**至少等一个防抖周期**（约 2-3 秒）再读；或换个判据（看 `comfyui_run` 实际提交的参数）。**不要因为读到旧值就重复 set 或宣布失败。**

8. **新建工作流必须有意识地归类，别制造根目录垃圾堆。** 这是硬要求，不是建议。
   `comfyui_new_canvas` 只会在根目录产生 `Unsaved Workflow (N).json`，用完不归类就是灾难。
   凡是要**保留**的新工作流，一律用 `comfyui_create_workflow` 并传**带子目录的意义路径**，让它一次落到位的文件夹里：
   ```
   comfyui_create_workflow  path="02-★ H3 七色工作流/H3-文生视频-路口快切-@RunningHub"
   ```
   只有「临时试验、用完就删」的东西才用 `comfyui_new_canvas`。

9. **工作流与节点都要规范命名，让目录和画布自己会说话。**
   - 工作流名格式：`<模型/主题> - <功能> - <关键特征> @<来源>`，中文优先、禁用「新建/测试/未命名/123」这类无信息量名字。
   - 节点名用 `comfyui_rename_node` 改成**中文可读含义**（如把 `UNETLoader` 改成「H3-Video DiT (nfp4)」），让画布读起来像带注释的流程图，而不是一堆英文类名。
   - **改名后保存必须用 `comfyui_save_workflow_snapshot`，不是 `comfyui_save_workflow`**（v0.1.19 真机取证）：普通 `save_workflow` 走前端 `changeTracker`，其序列化器对普通 `LGraphNode` 有短路 `if (constructor===LGraphNode && lastSerialization) return {...lastSerialization, mode, pos}` —— **只写回 pos 和 mode，标题被回退成加载时的旧值**。实测先 `rename_node` 改标题→`save_workflow`→磁盘 `title` 字段 0 个，标题全丢。`save_workflow_snapshot` 走 `graph.serialize()` 完整快照并让后端直接写文件，标题能真正落盘（实测 19 节点 / title 保留 / 17108B）。
   - 不涉及改名、只改参数/布局时 `comfyui_save_workflow` 仍可用；但只要这次**改过节点标题**，就用 `comfyui_save_workflow_snapshot`。
   - 落盘 JSON 里标题字段的真名与前端写法**不同**：前端序列化器读的是 `node.lastSerialization`，但写进文件的键是 `node._state.last_serialization`（蛇形、带下划线）。所以想直接从磁盘快照核对标题，要查 `_state.last_serialization.title`；拿驼峰名去查会得到 `undefined`，很容易误判成「标题没存进去」——而这正是本工具要解决的那件事。

   提示：`save_workflow_snapshot` 的 `path` 用相对 user 根的路径（如 `workflows/开场40s.json`），省略则用当前标签路径。改名+保存后务必用 `comfyui_read_workflow` 回读确认 `workflow.nodes[].title` 在磁盘快照里。
   - 已有工作流要归位用 `comfyui_rename_workflow`（`name` 可带子目录），或 `comfyui_save_workflow_as` 另存副本到目标文件夹；两者都**拒绝覆盖同名**，安全。

## 标准工作流（照着走）

### A. 出图 / 出视频（最常见）

```
1. comfyui_list_workflows  搜关键词找成品           ← 不要跳过
2. comfyui_open_workflow   打开它（会复用文件绑定，不产生副本）
3. comfyui_read_workflow   读节点，找出要改的 nodeId 与 widget 名
4. comfyui_set_param       逐个改参数（提示词/尺寸/步数）
   或 comfyui_inject_text  只改文本时更省事
5. comfyui_attach_file     有参考图就传（nodeId + widgetKey 一步到位）
6. comfyui_run             跑，拿 promptId
7. comfyui_get_outputs     取文件（图片/视频/gif/音频）
8. 呈现给用户（图片内嵌、视频给链接）
9. comfyui_save_workflow   保存改动
10. comfyui_close_workflow 关掉这次为任务开的标签
```

第 4 步要看清楚 widget 名：`comfyui_read_workflow` 返回的每个节点带 `widgets_values_named`，**那个对象的键就是可用的 key**（如 `text` / `seed` / `steps` / `cfg` / `filename_prefix`）。不要凭猜。

### B. 修改用户正在看的工作流

```
1. comfyui_clients          确认有前端连着（count=0 就是没页面开着，先让用户开）
2. comfyui_read_workflow    读当前画布
3. 按需改：set_param / add_node / remove_node / connect / disconnect
4. comfyui_inspect_canvas   核对没有重叠、连线完好
5. comfyui_save_workflow    存盘
```

### C. 批量扫参数

用 `comfyui_batch_run`，两种写法**二选一**：

- `runs`：显式列出每一组 `[{nodeId, key, value}]`
- `matrix`：声明式 `{fields:[{nodeId,key,values}], mode:"zip"|"product"}`
  - `zip` = 并行槽位（第 1 组的 seed 配第 1 组的 steps）
  - `product` = 笛卡尔积（所有组合都跑）

每组的 `promptId` 分别用 `comfyui_get_outputs` 取名，传 `outputStem` 让文件名自动编号不覆盖。

### D. 整理画布（把图弄干净）

四个工具的分工**不要用错**：

| 工具 | 依据 | 什么时候用 |
|---|---|---|
| `comfyui_layout_graph` | **按连线依赖**分层（上游在左、下游在右） | 想要逻辑清晰的流程图。不清楚用户要什么时**首选这个** |
| `comfyui_tidy_nodes` | 按阅读顺序排网格，**不看连线** | 图被改乱了，只想弄整齐 |
| `comfyui_space_nodes` | 精确控制两个节点之间的**边缘空白** | 用户说「这两个拉开 200 像素」 |
| `comfyui_align_nodes` | 对齐/均分/网格 | 用户明确说「左对齐」「水平均分」 |
| `comfyui_inspect_canvas` | 只读体检 | **收尾必跑**，确认 overlaps=0 |

**`comfyui_layout_graph` 与 `comfyui_tidy_nodes` 不是替代关系**：tidy 会把图排整齐，但**连线会交叉**；layout_graph 按依赖排，连线不交叉。要"整齐且好读"用 layout_graph。

`comfyui_space_nodes` 与 `comfyui_align_nodes mode=distribute` 的差别：前者控的是**真实边缘间隙**（用户说"拉开 200"就用它），后者均分的是**中心点**（节点宽度不同时间隙会忽大忽小）。

### E. 工作流标签管理（含命名与归类）

| 动作 | 工具 | 说明 |
|---|---|---|
| 打开已有 | `comfyui_open_workflow` | 复用文件绑定，**不产生副本** |
| 新建空白（临时） | `comfyui_new_canvas` | 只在根目录产生 Unsaved Workflow (N)，**仅用于用完就删的试验** |
| **新建并归类（要保留的）** | `comfyui_create_workflow` | 传带子目录的意义路径，一次落到位的文件夹；建完加节点后需 `save_workflow` |
| 切换 | `comfyui_activate_workflow` | 一个页面只有一张图，切过去才能编辑 |
| 关闭 | `comfyui_close_workflow` | 只关标签，**不删磁盘文件** |
| 改名 / 移到文件夹 | `comfyui_rename_workflow` | `name` 可带子目录；拒绝覆盖同名 |
| **另存到文件夹（留原件）** | `comfyui_save_workflow_as` | 复制一份到目标路径并切过去，原文件不动；直接落盘，无需再 save |
| 保存当前 | `comfyui_save_workflow` | 把内存改动写回当前文件 |
| 节点改名 | `comfyui_rename_node` | 只改显示标题；改完**必须**用 `comfyui_save_workflow_snapshot` 落盘（普通 `save_workflow` 会把标题退回旧值，见铁律 9） |

**关闭语义要跟用户讲清**：`comfyui_close_workflow` 只是从标签栏移除，磁盘文件原样保留。真想删文件不归本插件管。

**关闭当前激活标签时**，桥接会自动跳到右侧标签（没有就左边）并重新装图；如果关光了会自动新建空白，不会留下"标签栏空了但画布还是旧图"的鬼状态。

### F. 建立整洁的工作流目录（主动做，不要等用户提）

用户明确要求：**agent 要有意识地整理工作流目录、规范化命名、按文件夹体系化归类**，目标是「整洁明了易用」。这不是可选项。

**本机已有的目录分级**（`comfyui_list_workflows` 按目录名搜即可确认，别自己重造一套）：
- `00-★ 马上能用` / `01-★ 我设计的商业工作流` —— 可跑的成品
- `02-★ H3 七色工作流`、`04-★ 电影分镜辅助生图`、`11-官方模板库`
- `00-云端API（本机不可跑）` —— 这类名字直接告诉你别碰

**归类决策树**：
```
要保留的新工作流？
├─ 是 → comfyui_create_workflow path="<已有分级目录>/<规范名>"
│        └─ 加节点 → rename_node 改中文标题 → save_workflow_snapshot 落盘
└─ 否（临时试验）→ comfyui_new_canvas（用完 close，不落盘）
已有工作流要归位？ → comfyui_rename_workflow name="<目标目录>/<规范名>"
想留原件又造一份？ → comfyui_save_workflow_as path="<目标目录>/<规范名>"
```

**命名规范**（工作流名与节点名都适用）：
- 工作流：`<模型/主题> - <功能> - <关键特征> @<来源>`，如 `H3-Video - 文生视频 - 24fps同步音频 @原创`
- 用中文、信息量优先；**禁止**「新建工作流 / 测试 / 未命名 / 123 / 副本」这类无信息量名字
- 节点名用 `comfyui_rename_node` 改成功能中文名，让画布自带说明性
- 路径参数里的 `.json` 可省略；子目录不存在时前端会创建

**收尾自检**：`comfyui_list_workflows` 按目标目录名搜一次，确认新文件确实落在预期文件夹、名字符合规范；不要只看命令回执。

## 呈现成品的规矩

用户的原话要求：**图片直接显示在对话，视频给位置信息，点击打开**。

```
图片：![简短说明](F:\path\to\output.png)
视频：[output_00001.mp4](F:\path\to\output_00001.mp4)  ← 不要内嵌播放器
```

- 路径用**绝对路径**
- 多张图就逐张列出，附一句各自的差异（seed/参数/构图）
- 不要只说"已生成"，也不要把路径藏在长段落里

`comfyui_get_outputs` 的返回里每个文件带 `kind`（image/video/gif/audio）与 `path`，按 kind 决定呈现方式。

**成品到底落在哪**（本机路径关系，别猜）：

- ComfyUI 的 `output` 目录是 NTFS Junction → `G:\aigc\output`
- ComfyUI 的 `input` 目录 → `G:\aigc\input`
- `comfyui_get_outputs` **不传 `downloadDir`** 时，会**下载一份副本**到「项目目录」（`<DSH 工作区>/projects/<workflow_name>/`），并把这次运行的 trace 追加进 `runs.json`

⇒ 两种呈现路线，按场景选：

| 场景 | 做法 |
|---|---|
| 只是给用户看成品 | 直接用 `path` 里的真实路径（`G:\aigc\output\...`），**不必再下载副本** |
| 需要归档/整理/批量对比 | 传 `downloadDir` + `outputStem`，让副本落在指定目录并自动编号 |

**先看再贴**：图片路径确认存在（`Test-Path`）再写进 Markdown，否则用户看到的是一张裂图。

## 常见坑

| 症状 | 原因 | 处理 |
|---|---|---|
| `comfyui_clients` 返回 count=0 | 用户的 ComfyUI 页面没开 | 让用户打开页面，或先 `comfyui_config` 检查连接 |
| 命令 `ok:true` 但画布没变 | 多页面，命令投给了别的前端 | `comfyui_clients` 查明，传 `targetClientId` |
| 改了参数，重开还是旧值 | **没保存** | `comfyui_save_workflow` |
| `open_workflow` 后画布还是上一张 | 切标签和装图是两件事，桥接已处理；若仍出现，`comfyui_activate_workflow` 重切一次 | |
| `close_workflow` 报 `UNSAVED changes` | 该标签有未保存修改 | 先存盘；用户说不要了才传 `force:true` |
| 节点 id 找不到 | 新版前端 id 是**字符串** | 传数字也行（内部统一转字符串），但回执里是字符串 |
| 出图报 `node_errors` | 参数校验失败 | 提交失败也可能返回 `promptId`，**必须看 `nodeErrors` 字段**，别只看有没有 id |
| 批量跑完文件互相覆盖 | 没传 `outputStem` | 传了会自动编号 `<stem>.<NN>.<ext>` |
| 新命令报 `unknown command: rename_node` | 页面加载的还是旧 bridge.js（扩展 js 有缓存） | 在 ComfyUI 页面强制刷新一次（Ctrl+F5）；后端 serve 的字节已是新版不代表前端已加载 |
| `save_workflow_as` 报 already exists | 目标路径有同名文件 | 换名字或文件夹；不会覆盖，这是保护 |
| `rename_node` 后重开标题没变 | 用了普通 `save_workflow`——它把标题退回加载时的旧值 | 改完用 `comfyui_save_workflow_snapshot` 重存，再 `comfyui_read_workflow` 核对 `nodes[].title` |

## 参数硬规则（本机约定，别自己发明）

- **cfg 一律 = 1**。H3-Image 是蒸馏模型，cfg=1 时 negative 分支完全不参与计算；cfg=1.5 实测耗时约 2.5 倍且质量无提升。
- **seed 始终随机**。固定 seed 只锁初始噪声、不锁内容，换参考图就变；唯一正当用途是做对照实验。
- 推论：脚本里不要写死 cfg 和 seed，`control_after_generate` 保持 `randomize`。

## 什么时候**不要**用本技能

- 用户只想批量提交不关心界面 → 直接走后台 API，更快
- 需要真正删除磁盘上的工作流文件 → 本插件不做破坏性删除
- ComfyUI 没启动 → 先用插件的启动功能（`comfyui_config` 看状态），或让用户手动启动

## 详细资料

- `references/tool-matrix.md` —— 41 个工具的完整参数矩阵（要用哪个查哪个）
- `references/layout-recipes.md` —— 布局场景配方（含实测数字）
- `references/workflow-file-quirks.md` —— 工作流文件里类型信息大面积缺失的真相（写解析脚本必看）
- `scripts/pick-node.mjs` —— 从 `read_workflow` 输出里按类型/标题挑节点 id 与可用 widget 名，也能列连线流向
