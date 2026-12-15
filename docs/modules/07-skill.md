# 07 · 技能与工具对账（`skill/comfyui-canvas-control/`）

## 1. 职责边界

给 agent 提供决策层说明与工具参数矩阵；不实现任何工具，也不替代安装手册。

## 2. 数据结构 / API

`SKILL.md` 是入口，`references/tool-matrix.md` 是参数矩阵，`references/layout-recipes.md`
与 `references/workflow-file-quirks.md` 存布局和工作流格式经验，`scripts/pick-node.mjs`
是选节点的辅助脚本。

## 3. 关键算法

宿主用 `bundledSkill()` 从包目录读出 frontmatter 与正文，注册为插件生命周期内的技能；
CLI `skill` 才把目录显式写到目标客户端。覆盖前比较版本并备份旧 `SKILL.md`。

对账断言检查：工具 ↔ 技能矩阵覆盖、本包增量能力在技能中有记载、
安装位副本与包内母版逐字节一致。

## 4. 参数表

| 参数 | 值 / 默认 | 约束来源 |
|---|---|---|
| 技能名 | `comfyui-canvas-control` | DSH 技能名语法：小写字母、数字、连字符 |
| 覆盖策略 | 目标不存在或包内版本更高才写 | 技能是用户资产，可能被手改 |
| 通道差异 | 宿主 41 / stdio 36 / HTTP 34 | 技能必须说明哪些工具只在某条通道可用 |

## 5. 踩坑记录

| 现象 | 原因 | 对策 |
|---|---|---|
| 技能写了一个不存在的工具 | 工具改名后技能没同步 | `verify-skill-coverage.mjs` 拦截 |
| 启动写用户技能目录 | 旧同步逻辑落盘 | 改为内存注册 + CLI 显式导出 |

> **状态台账**：本表只写技术解释；维护过程见 [`../BUGLOG.md`](../BUGLOG.md)，
> 当前状态见 [`../BUGS.md`](../BUGS.md) 的 BUG-15-03。

## 6. 技术变更归档

| 旧技术 | 现方案 | 日期 | 原因 |
|---|---|---|---|
| 插件加载时写 `~/.dsh/skills` | 内存注册 + 显式 CLI 导出 | 2026-12-15 | 遵守 DSH 0.3 生命周期并避免覆盖用户修改 |

## 7. 扩展指引

任何工具增删改都要同步矩阵并跑 `node test/verify-skill-coverage.mjs`；
技能 ZIP 的内容必须与包内 `skill/` 一致。
