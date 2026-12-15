# 09 · 打包与校验（`scripts/`）

## 1. 职责边界

生成 DSH 侧 npm 包、ComfyUI 节点 ZIP 与技能 ZIP，并校验产物内容；不在本机安装、
不改 profile、不发布远端。

## 2. 数据结构 / API

- `scripts/check-pack.mjs`：检查 tarball 体积、必备文件、无图片/测试/开发文件、元数据与 bin 入口。
- `scripts/http-tools.mjs`：从 stdio 工具表生成或校验节点侧 `tools.json`。
- `npm run release:local`：调用 `scripts/release.py` 制作本地分发物。

## 3. 关键算法

`check-pack.mjs` 优先用 `npm pack --dry-run --json` 的真实清单；拿不到才退化成静态枚举并明示。
体积分两个口径：tarball 是用户下载量，解包体积是落盘占用，不能混用。

`http-tools.mjs` 拉起真实的 `mcp/server.mjs`，读 `tools/list`，排除两个不适配 HTTP 的工具后
原子替换 `tools.json`；`--check` 用于 CI 防漂移。

## 4. 参数表

| 参数 | 值 / 默认 | 约束来源 |
|---|---|---|
| tarball 上限 | 400 KB | 当前约 157 KB，留一倍余量；预览图曾把包撑到 4.96 MB |
| 解包上限 | 900 KB | 与 tarball 分开计，避免口径错误误判 |
| 必备文件 | `lib/`、CLI、stdio、技能、手册等 | 少一个装上就是坏的，而 npm 不会报错 |
| HTTP 工具数 | 34 | 从 36 个 stdio 工具中固定排除两个 |

## 5. 踩坑记录

| 现象 | 原因 | 对策 |
|---|---|---|
| 包体积从 157 KB 弹回 5 MB | 预览图被加回 `files` | 打包断言禁图片，图留在仓库 `assets/` |
| 校验把好包判死 | 拿解包体积比 tarball 上限 | 两个口径分开 |

> **状态台账**：本表只写技术解释；维护过程见 [`../BUGLOG.md`](../BUGLOG.md)，
> 当前状态见 [`../BUGS.md`](../BUGS.md)。

## 6. 技术变更归档

| 旧技术 | 现方案 | 日期 | 原因 |
|---|---|---|---|
| 单一 npm 包携带节点 | DSH TGZ + 节点 ZIP + 技能 ZIP | 2026-12-15 | 两端独立安装，非 Node 环境不需要 Node |

## 7. 扩展指引

改 `package.json.files`、`scripts/release.py` 或工具表后，必须跑
`npm run check`、`npm test`、`npm run test:http`、`node scripts/http-tools.mjs --check`；
本地发布只生成产物，不等于发布到远端。
