# 模块索引

| 模块 | 源文件 | 一句话职责 |
|---|---|---|
| [01 配置与工具边界](01-config.md) | `lib/index.js`（配置段） | 定义宿主设置项、入口 id 与版本口径 |
| [02 宿主侧协议客户端](02-host-client.md) | `lib/bridge-client.js` | 对桥接 HTTP 做诊断、选页和命令轮询 |
| [03 宿主工具注册](03-host-tools.md) | `lib/index.js`（工具段） | 注册 41 个 `comfyui_*` 工具与宿主专属能力 |
| [04 stdio MCP](04-mcp-stdio.md) | `mcp/server.mjs` | 把画布工具暴露成零依赖的 stdio JSON-RPC |
| [05 节点侧 HTTP MCP](05-node-http.md) | `comfyui-bridge/ComfyUI-DSH-Canvas/mcp_http.py` | 在 ComfyUI 端口上提供 34 个 HTTP 工具 |
| [06 前端桥接](06-frontend-bridge.md) | `comfyui-bridge/ComfyUI-DSH-Canvas/entry/bridge.js` | 在浏览器页面里真正执行 LiteGraph 操作 |
| [07 技能与工具对账](07-skill.md) | `skill/comfyui-canvas-control/` | 让技能描述的工具与三个通道实际能力一致 |
| [08 CLI 与体检](08-cli.md) | `bin/cli.mjs`、`bin/paths.mjs` | 导出技能、生成 MCP 配置、诊断现场 |
| [09 打包与校验](09-packaging.md) | `scripts/check-pack.mjs`、`scripts/http-tools.mjs`、`scripts/release.py` | 生成 DSH 包、节点 ZIP、技能 ZIP 并自检 |

依赖方向：01 → 02 → 03；04 与 03 共用工具语义但独立进程；05 依赖 06 的前端回报；
07 依赖工具清单；08 依赖 04 与 07；09 校验上述产物的内容。无反向依赖。
