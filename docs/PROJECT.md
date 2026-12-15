# 产品文档

## 定位

一个面向 ComfyUI 活画布的控制包：让 agent 读取当前画布、增删节点与连线、改参数、
整理布局、管理标签、运行工作流并取回产物。它控制的是用户眼前那个浏览器页面里的
工作流，不是把 JSON 丢给后台队列的 `/prompt` 封装。

2.0 起按端拆分：DSH 侧是 npm 包与插件，ComfyUI 侧是独立节点 ZIP，另有技能 ZIP。
两端各自安装，互不复制；详细设计见
[`superpowers/specs/2026-12-15-dual-install-design.md`](superpowers/specs/2026-12-15-dual-install-design.md)。

## 用户场景

- 在 DSH 聊天里用标签栏画布或侧边分屏，边看边改工作流。
- 在其他本机 MCP 客户端里用 stdio 或回环 HTTP 地址操控同一张画布。
- 通过随包技能让 agent 知道工具怎么组合、什么时候先读画布、什么时候必须定点。

## 功能清单

| 功能 | 入口 | 细节 |
|---|---|---|
| 宿主原生工具、设置页、技能注册 | DSH 插件 | [`modules/03-host-tools.md`](modules/03-host-tools.md) |
| 画布前台与单 iframe | DSH 客户端层 | [`modules/02-host-client.md`](modules/02-host-client.md) |
| 零依赖 stdio MCP | `mcp/server.mjs` | [`modules/04-mcp-stdio.md`](modules/04-mcp-stdio.md) |
| 节点侧原生 HTTP MCP | `POST /dsh-bridge/mcp` | [`modules/05-node-http.md`](modules/05-node-http.md) |
| 浏览器内命令执行 | `entry/bridge.js` | [`modules/06-frontend-bridge.md`](modules/06-frontend-bridge.md) |
| 技能与工具对齐 | `skill/` | [`modules/07-skill.md`](modules/07-skill.md) |
| CLI 与体检 | `bin/cli.mjs` | [`modules/08-cli.md`](modules/08-cli.md) |
| 分发包与校验 | `scripts/` | [`modules/09-packaging.md`](modules/09-packaging.md) |

## 版本口径

- npm 包版本、桥接节点 `version.json` 与 `__init__.py.__version__` 三处一致，当前 2.0.0。
- HTTP 工具清单由 stdio 工具表生成，单独带 `version` 字段；新增工具后要重新生成并核验。
- 面向用户的变更记在 [`CHANGELOG.md`](CHANGELOG.md)；仓库根的 `CHANGELOG.md` 与本文同目录同名文件
  是两个不同文件，前者是发布说明，后者是开发体系规定的文档日志。

## 已知边界

- 页面没开时，所有依赖前端执行的画布工具都会失败；这是桥接脚本运行在页面内的必然结果。
- 多个 ComfyUI 页面同时在线时，写操作必须指定 `targetClientId`；只有一个页面时自动选中。
- HTTP 通道只开放回环来源，不读取调用者本地文件；stdio 的附件工具只在运行该进程的机器上有效。
- 逐客户端点通、桌面端真实安装与模型推理都不属于本项目的已验收范围；见
  [`client-matrix.md`](client-matrix.md) 的证据分级。
