# Canvas Control 2.0 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 两份独立安装包、同步技能和一份可离线使用的中文安装手册。

**Architecture:** 原生 DSH 和 stdio 保持兼容；Python MCP 使用同一前端命令，不调用外部 Node。复用浏览器 WebSocket 和 ComfyUI HTTP 端口。

**Tech Stack:** Node ESM、Cordis、Python、aiohttp、ComfyUI 前端扩展。

**Spec:** [用户选定的直连方案](../specs/2026-12-15-dual-install-design.md)

## Global Constraints

- DSH 0.3.0-rc.2；ComfyUI 0.49.0 / 前端 1.61.21、1.62.2。保留原生和 stdio 工具名。
- 只改工作区源码和分发物，不安装、不改用户配置、不发布远端。无跨端复制和联网安装脚本。

## Review Focus

- 旧安装命令不应写盘，缺桥、旧桥、鉴权拒绝和无页面的建议必须不同。
- 多页面不能重复排队；已过期的页面不可冒充在线。
- HTTP 不读取调用者本地文件；拒绝不可信来源和错误令牌。
- 新旧 MCP 客户端分别核对 `server/discover` 与 `initialize`，不会将通知当作请求执行。
- 真正分发物在源树之外可用，Skill 与工具表一致，禁止缓存、备份和开发路径混入。

### 1. 独立 ComfyUI 节点

- [ ] 先写 `test/test_http_mcp.py` 断言初始化、发现、列表、无页面错误、拒绝错误来源，运行 `python -B test/test_http_mcp.py` 确认旧版无路由。
- [ ] 在 `comfyui-bridge/ComfyUI-DSH-Canvas/` 的 `__init__.py` 和 `mcp_http.py` 复用命令派发、结果和快照，提供 `POST /dsh-bridge/mcp` 与 `GET /dsh-bridge/info`。验证真实 aiohttp 往返与多页目标选择。
- [ ] `test/verify-frontend.mjs` 覆盖旧新入口和标签操作；适配 `entry/bridge.js`，运行 `node test/verify-frontend.mjs`。

### 2. DSH 和 stdio

- [ ] 先测试 `comfyui_setup_bridge` 传旧参数也不写入，`comfyui_status` 从 HTTP 识别节点版本。修改 `lib/index.js`、`lib/client.js`、`package.json` 适配 Host 和 Client；加载真实宿主模块核对工具注册。
- [ ] `mcp/selftest.mjs` 覆盖旧握手及新发现；更新 `mcp/server.mjs`、`bin/cli.mjs`，以独立子进程验证通知、列工具、体检与已退役的安装命令。

### 3. 技能、手册和交付

- [ ] 用 `test/verify-skill-coverage.mjs` 检查三条路径的差异及快照纪律，再更新 `skill/comfyui-canvas-control/`、工作区技能副本和 `docs/INSTALL.zh.md`。
- [ ] `scripts/check-pack.mjs` 先断言 TGZ 排除节点、保留 CLI/stdio，新增 `scripts/release.py` 制作节点与技能 ZIP、校验和。核对解包后完整清单和逐文件内容。
- [ ] 运行 `npm run check`、`npm test`、Python HTTP 测试及双包隔离联调；复核 Git diff 和本地提交，不改任何安装位。
