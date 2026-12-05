# 参与开发

感谢你愿意帮忙。这个包不大，规矩也很简单：**改动必须带可重跑的验证**。

## 环境

- Node.js `^22.19.0 || >=24.0.0`
- 一个能跑的 ComfyUI（只做静态改动时可以不要；要验证真机行为才需要）

```bash
git clone <本仓库>
cd dsh-comfyui-canvas-control
node --version     # 确认 ≥ 22.19
npm run check      # 5 个 JS 入口语法检查
npm test           # 四套断言，合计 189 项
```

## 目录约定

| 目录 | 放什么 | 改它要跑什么 |
|---|---|---|
| `lib/` | 宿主侧插件（工具定义、设置、技能同步） | `npm run check` + 相关套件 |
| `lib/client.js` | 浏览器侧（画布前台、单 iframe） | `npm test`（两套 DOM/机制套件） |
| `comfyui-bridge/` | ComfyUI 自定义节点包（Python + 前端脚本） | `node --check entry/bridge.js` + `ast.parse` |
| `skill/` | 随包技能，AI 靠它才会用这 41 个工具 | `node test/verify-skill-coverage.mjs` |
| `mcp/` | MCP server（跨客户端通道，零依赖） | `node mcp/selftest.mjs` |
| `bin/` | CLI | `node bin/cli.mjs --help` |
| `assets/screenshots/` | 预览图，**不进 npm 包** | 无 |

## 提交前必过

```bash
npm run check && npm test
```

**四条硬规矩**（都是踩过坑换来的）：

1. **技能与工具必须同步改。** 加了工具不改 `skill/.../references/tool-matrix.md`，AI 就不知道它存在 —— `verify-skill-coverage.mjs` 会拦下来。反过来删了工具却在技能里留着，AI 会去调一个不存在的工具，那套断言也会拦。

2. **改过节点标题后必须用 `comfyui_save_workflow_snapshot` 保存，不能用 `comfyui_save_workflow`。** 后者走前端 `changeTracker`，其序列化器对普通 `LGraphNode` 短路，只写回 `pos`/`mode`，标题会被退回加载时的旧值。技能文档里任何地方都不许写成普通保存 —— 有断言守着。

3. **不要提交 `docs/` 或 `assets/` 里的图片到 npm 包。** 预览图会从 157 KB 撑回 5 MB。`scripts/check-pack.mjs` 会检查。

4. **测试断言不要写死「数量」以外的易漂移值。** 尤其别照着当时的条目数写断言（我们为此吃过一次三连假红：猜 45 条目实际 32、猜 19 依赖实际 20）。要比较就和 `.bak` 比，比差集，别比绝对值。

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
- [ ] 改了工具就改了技能，改了技能就跑了 `verify-skill-coverage.mjs`
- [ ] `node scripts/check-pack.mjs` 通过（打包体积、必备文件）
- [ ] CHANGELOG 加了一条（面向用户的变更）
- [ ] 如果动了真机行为，写清怎么复现验证的

## 许可

提交即表示你同意以本仓库的 MIT 许可发布你的贡献。
