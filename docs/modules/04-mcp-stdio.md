# 04 · stdio MCP（`mcp/server.mjs`）

## 1. 职责边界

用 Node 内置模块实现 MCP 的换行 JSON-RPC：握手/发现、列工具、调工具。
只做 HTTP 客户端与本地文件传输；不依赖 DSH，也不写 DSH 的运行台账。

## 2. 数据结构 / API

暴露 36 个工具：与 HTTP 通道共用的 34 个（含 `comfyui_doctor`），加上
`comfyui_raw_command` 和 `comfyui_attach_file`。HTTP 的取结果工具不提供下载选项。

协议同时支持现代 `server/discover`（每请求 `_meta` 声明版本）与旧 `initialize`；
现代请求声明了不支持的版本时返回 `-32022`。只有 HTTP 传输涉及请求头与正文的一致性校验。

## 3. 关键算法

stdin 每行一个 JSON 对象，逐条排队 `await`，避免并发调用搅乱轮询。stdout 只写 JSON-RPC，
日志一律走 stderr。结果超过 4000 字符时不缩进，避免大 workflow 拖慢客户端。

附件上传读运行本进程机器上的文件；产物下载落在同一台机器。两个能力都不跨机器。

## 4. 参数表

| 参数 | 默认 | 约束来源 |
|---|---|---|
| `COMFYUI_BASE_URL` | `http://127.0.0.1:8188` | 与宿主插件共用本机默认端口 |
| `COMFYUI_TIMEOUT_MS` | 30000 | 慢工具声明自己的下限，取较大者 |
| 轮询间隔 | 150 ms 起，×1.5 退避，封顶 500 ms | 减少空轮询又不让交互明显迟滞 |
| 工具数 | 36 | `mcp/selftest.mjs` 与 README 的 `TOOL_COUNT` 双重校验 |

## 5. 踩坑记录

| 现象 | 原因 | 对策 |
|---|---|---|
| 客户端解析崩溃 | 曾把日志打到 stdout | stdout 只输出 JSON-RPC |
| 进程关不掉 | `AbortSignal.timeout()` 留下 timer | 显式 controller + clearTimeout |
| 技能提到工具但调不到 | 两个通道工具集不同 | 技能矩阵写明通道差异，运行覆盖断言 |

> **状态台账**：本表只写技术解释；维护过程见 [`../BUGLOG.md`](../BUGLOG.md)，
> 当前状态见 [`../BUGS.md`](../BUGS.md)。

## 6. 技术变更归档

| 旧技术 | 现方案 | 日期 | 原因 |
|---|---|---|---|
| 仅旧版 initialize 握手 | 双时代协议 + server/discover | 2026-12-15 | 新客户端可跳过握手；旧客户端仍需兼容 |

## 7. 扩展指引

改工具表后运行 `node mcp/selftest.mjs`、`node scripts/http-tools.mjs --check`，
并同步 [`07-skill.md`](07-skill.md) 与 [`05-node-http.md`](05-node-http.md)。
