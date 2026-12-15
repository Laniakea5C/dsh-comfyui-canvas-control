# 05 · 节点侧 HTTP MCP（`mcp_http.py`）

## 1. 职责边界

在 ComfyUI 自己的 aiohttp 路由表上提供 `POST /dsh-bridge/mcp` 与 `GET /dsh-bridge/info`，
完成 JSON-RPC、工具校验和命令派发。不开第二端口，不读调用者本地路径，
不提供任意命令或本机目录下载。

## 2. 数据结构 / API

- `tools.json`：34 个工具，由 `scripts/http-tools.mjs` 从 stdio 工具表生成。
- `dispatch(message, headers)`：处理 `server/discover`、`initialize`、`ping`、
  `tools/list`、`tools/call`；通知类消息不回包。
- `call_command(cmd, payload, target)`：经 WebSocket 事件把命令交给指定页面并轮询结果。

## 3. 关键算法

`_validate()` 把工具名映射成前端命令并校验参数；单页面时自动选中，多页面时
`targetClientId` 是硬要求。
`comfyui_get_outputs` 不走前端，直接读 ComfyUI `/history`，把产物 URL 返回给调用方。

来源校验要求 Origin 与 Host 都是回环；配置令牌后，非浏览器注入路由要求
`Authorization: Bearer <token>`。缺失前端时返回可读错误，不猜目标。

## 4. 参数表

| 参数 | 值 / 默认 | 约束来源 |
|---|---|---|
| 工具数 | 34 | 从 36 个 stdio 工具中排除 `comfyui_raw_command` 与 `comfyui_attach_file` |
| 协议版本 | 2；支持 2025-03-26 至 2026-07-28 | 与 stdio 的双时代协议对齐 |
| 命令超时 | 90 秒 | HTTP 通道没有 DSH 侧超时设置，留足页面执行时间 |
| 轮询间隔 | 0.08 秒 | 内存结果字典命中很快，无需长间隔 |
| 来源白名单 | 回环主机 | 当前只开放本机；远程访问需另行设计鉴权与来源策略 |

## 5. 踩坑记录

| 现象 | 原因 | 对策 |
|---|---|---|
| 旧桥被误判成可用 | 只看路由在不在 | `/info` 必须给出版本与 protocol 2 |
| 多页面重复执行 | 无目标广播 | 单页面自动选中；多页面强制显式 `targetClientId` |
| GET 被当成 SSE 流 | 客户端按旧习惯连 GET | GET 明确 405，只支持单次 POST 响应 |

> **状态台账**：本表只写技术解释；维护过程见 [`../BUGLOG.md`](../BUGLOG.md)，
> 当前状态见 [`../BUGS.md`](../BUGS.md)。

## 6. 技术变更归档

| 旧技术 | 现方案 | 日期 | 原因 |
|---|---|---|---|
| 由 stdio 进程代理所有客户端 | 节点内原生 HTTP MCP | 2026-12-15 | 只接受远程 URL 的客户端不该被迫装 Node |

## 7. 扩展指引

改工具表必须重新生成 `tools.json`；跑 `python -B test/test_http_mcp.py` 与
`node scripts/http-tools.mjs --check`。新增路由要同时补来源与令牌校验测试。
