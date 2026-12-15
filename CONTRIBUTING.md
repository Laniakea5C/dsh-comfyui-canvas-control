# 参与开发

感谢你愿意帮忙。这个包不大，规矩也很简单：**改动必须带可重跑的验证**。

## 环境

- Node.js `^22.19.0 || >=24.0.0`
- Python 3.12+ 用于本地打包与测试；HTTP 协议套件使用 aiohttp。
- 一个能跑的 ComfyUI（只做静态改动时可以不要；要验证真机行为才需要）

```bash
git clone <本仓库>
cd dsh-comfyui-canvas-control
node --version     # 确认 ≥ 22.19
npm run check      # JS 入口语法检查
npm test           # Node 侧断言 + tools.json 一致性
npm run test:http  # 节点侧 HTTP MCP 协议测试（需 Python aiohttp）
npm run release:local  # 只生成本地分发物，不安装、不发布
```

分发物有三份：DSH 侧 npm/TGZ（宿主、画布、CLI、stdio MCP、随包技能）、
ComfyUI 侧节点 ZIP（HTTP MCP 与前端脚本）、独立技能 ZIP。两端各装各的，
不允许一端替另一端写盘或启动服务。设计依据见
[`docs/superpowers/specs/2026-12-15-dual-install-design.md`](docs/superpowers/specs/2026-12-15-dual-install-design.md)，
开发者文档入口见 [`docs/README.md`](docs/README.md)。

### 可选：解包实测

从官方发布获取**全新且可丢弃**的 ComfyUI 0.49.0 源码和前端静态文件，不要传已有安装根目录。
外层 Python 需要 requests、Pillow、Playwright 和本机 Chrome；`--python` 指向可运行该核心且带 MCP Python SDK 2.3 的测试解释器。两版前端分别传自己的静态根目录（含 `index.html`），`--version` 只作记录，不会替你下载或选版。先执行 `npm run release:local`，再执行：

```text
python -B test/verify-live.py --core <干净核心目录> --python <测试解释器> --frontend <静态目录> --version 1.61.21
python -B test/verify-live.py --core <干净核心目录> --python <测试解释器> --frontend <另一静态目录> --version 1.62.2
```

脚本从发行归档解包，指定独立的用户、输入、输出和节点目录，在随机回环端口验证两种 MCP、标题持久化、读回和无模型 CPU 执行。DSH 真实宿主模块测试需 `DSH_INSTALL_DIR` 与 `DSH_NODE_EXECUTABLE`，普通 CI 走显式标注的替身。它不会安装插件或操作已有服务。

## 目录约定

| 目录 | 放什么 | 改它要跑什么 |
|---|---|---|
| `lib/` | 宿主侧插件（工具定义、设置、协议客户端） | `npm run check` + `test/verify-host.mjs` |
| `lib/client.js` | 浏览器侧（画布前台、单 iframe） | `npm test`（两套 DOM/机制套件） |
| `comfyui-bridge/` | ComfyUI 独立节点包（Python HTTP MCP + 前端脚本） | `npm run test:http` + `test/verify-frontend.mjs` |
| `skill/` | 随包技能，AI 靠它才会用这些工具 | `node test/verify-skill-coverage.mjs` |
| `mcp/` | MCP server（跨客户端通道，零依赖） | `node mcp/selftest.mjs` |
| `bin/` | CLI | `node bin/cli.mjs --help` |
| `scripts/` | 包体校验、HTTP 工具表生成、本地发布 | `scripts/check-pack.mjs`、`scripts/http-tools.mjs --check` |
| `assets/screenshots/` | 预览图，**不进 npm 包** | 无 |

## 提交前必过

```bash
npm run check && npm test && npm run test:http
```

**四条硬规矩**（都是踩过坑换来的）：

1. **技能与工具必须同步改。** 加了工具不改 `skill/.../references/tool-matrix.md`，AI 就不知道它存在 —— `verify-skill-coverage.mjs` 会拦下来。反过来删了工具却在技能里留着，AI 会去调一个不存在的工具，那套断言也会拦。

2. **改过节点标题后必须用 `comfyui_save_workflow_snapshot` 保存，不能用 `comfyui_save_workflow`。** 后者走前端 `changeTracker`，其序列化器对普通 `LGraphNode` 短路，只写回 `pos`/`mode`，标题会被退回加载时的旧值。技能文档里任何地方都不许写成普通保存 —— 有断言守着。

3. **不要提交 `docs/` 或 `assets/` 里的图片到 npm 包。** 预览图会从 157 KB 撑回 5 MB。`scripts/check-pack.mjs` 会检查。

4. **测试断言不要写死「数量」以外的易漂移值。** 尤其别照着当时的条目数写断言（我们为此吃过一次三连假红：猜 45 条目实际 32、猜 19 依赖实际 20）。要比较就和 `.bak` 比，比差集，别比绝对值。

5. **三条通道的工具要按依赖顺序同步。** 宿主与 stdio 先改，再用 `scripts/http-tools.mjs` 重新生成节点侧 `tools.json`，最后更新技能矩阵。HTTP 通道当前只开放本机回环，不读取调用者本地文件；单页面可自动选中，多页面必须显式 `targetClientId`。

## 提交信息

用 `<type>(<scope>): <一句话>` 的格式，中文正文可以：

```
fix(skill): 消掉三处「改名后仍叫你用普通 save_workflow」的自相矛盾
feat(mcp): 新增 39 个 MCP 工具，复用 /dsh-bridge 协议
docs(readme): 三种使用姿势并列
```

正文里说清**为什么**改，不只是改了什么。有真机取证的把数字带上（例如「实测 19 节点 / title 保留 / 17108B」）—— 这类证据下次排查时能省很多时间。

## 提 PR 前

- [ ] `npm run check && npm test` 全绿
- [ ] 动了节点或工具表时 `npm run test:http` 全绿
- [ ] 改了工具就改了技能，改了技能就跑了 `verify-skill-coverage.mjs`
- [ ] `node scripts/check-pack.mjs` 与 `node scripts/http-tools.mjs --check` 通过
- [ ] CHANGELOG 加了一条（面向用户的变更）
- [ ] 如果动了真机行为，写清怎么复现验证的

## 许可

提交即表示你同意以本仓库的 MIT 许可发布你的贡献。
