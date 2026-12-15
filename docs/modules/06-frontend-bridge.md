# 06 · 前端桥接（`entry/bridge.js`）

## 1. 职责边界

注入 ComfyUI 页面，上报画布状态、接收命令事件、执行 LiteGraph 操作并回传结果。
不决定谁该被控制，不安装任何东西。

## 2. 数据结构 / API

- 上报：页面加载与每次图变化后向 `/dsh-bridge/report` 提交节点摘要、workflow、
  打开的标签、`clientId` 与 `framed`。
- 接收：监听 `dsh-bridge-command` 事件，读取 `{id, cmd, payload, target}`，串行执行当前页的命令。
- 回传：POST `/dsh-bridge/result`，内容为 `{id, clientId, ok, result|error}`。主机按 `id` 轮询结果。

## 3. 关键算法

命令按白名单分派到图操作函数；`group` 的五个子动作在 `group` 分支内处理，
不能作为顶层命令单发。布局与连线操作会重算分组框；保存操作走前端工作流存储，
标题持久化需要快照工具指定的序列化路径。

## 4. 参数表

| 参数 | 值 / 默认 | 约束来源 |
|---|---|---|
| 页面 TTL 上报 | 依赖持续心跳 | 后端按 90 秒剔除未上报页面 |
| 命令事件名 | `dsh-bridge-command` | 前后端共享的协议常量，改名需两端同步 |
| 命令白名单 | 39 条（含 group 子动作） | `mcp/server.mjs` 的 COMMANDS 与工具映射 |

## 5. 踩坑记录

| 现象 | 原因 | 对策 |
|---|---|---|
| 两个 iframe 抢同一命令 | 两个页面各注册一套 WebSocket | 宿主只保留单 iframe，页面用 clientId 区分 |
| 普通保存丢标题 | serializer 对普通节点短路 | 标题场景走快照保存通道 |
| 1.62.2 警告 `deprecated_extension_graph_patch` | 每个工作流各有图实例 | 在 `beforeConfigureGraph` 和 `afterConfigureGraph` 处理上下文传入的图，不改 setup 初始图 |

> **状态台账**：本表只写技术解释；维护过程见 [`../BUGLOG.md`](../BUGLOG.md)，
> 当前状态见 [`../BUGS.md`](../BUGS.md)。

## 6. 技术变更归档

| 旧技术 | 现方案 | 日期 | 原因 |
|---|---|---|---|
| 单个隐式目标 | clientId 上报 + 显式定点 | 2026-12-15 | 多标签工作流现场需要区分页面 |

## 7. 扩展指引

新增前端命令时同步 `mcp/server.mjs` 白名单、工具实现与 `test/verify-frontend.mjs`。
