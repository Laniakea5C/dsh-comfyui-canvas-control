# 03 · 宿主工具注册（`lib/index.js` 工具段）

## 1. 职责边界

注册 41 个 `comfyui_*` 工具，覆盖读图、改图、布局、标签、运行、产物、诊断和宿主专属能力。
不实现画布操作本身；执行时通过模块 02 调桥接，或用 Node 原生能力处理本地文件与进程。

## 2. 数据结构 / API

每个工具由 `defineTool({ name, description, parameters, output, execute })` 定义。
`comfyui_config` 与 `comfyui_clients` 读节点状态；`comfyui_doctor` 给出人类可读结论；
`comfyui_setup_bridge` 是兼容名，只诊断并给迁移指引。

## 3. 关键算法

写工具在 `execute` 里先取得 `targetClientId`，再发命令；`read_workflow` 会归一节点 id 与
连线格式。扫参工具把 `matrix` 在宿主侧展开成多组 overrides，逐条排队并返回 prompt id。

宿主专属工具（配置、升级、重载、读写节点源码、附件上传）依赖 DSH 的设置与文件系统能力，
不映射到 HTTP MCP。

## 4. 参数表

| 参数 | 值 / 默认 | 约束来源 |
|---|---|---|
| 工具数量 | 41 | `test/verify-host.mjs` 断言注册表大小；改名会同时打断技能与肌肉记忆 |
| 标题保存 | 必须用 `save_workflow_snapshot` | 普通保存经 changeTracker 会丢失节点标题 |
| 运行后返回 | `promptId` + `nodeErrors` | `nodeErrors` 非空表示提交被拒，即使有 id 也不能当成功 |

## 5. 踩坑记录

| 现象 | 原因 | 对策 |
|---|---|---|
| 改标题后保存又变回旧值 | 普通保存走前端 changeTracker | 用快照工具；技能里也禁止写普通保存 |
| 旧安装参数传进来仍然写盘 | 兼容工具沿用了旧实现 | `setup_bridge` 只读，参数标为 legacy ignored |

> **状态台账**：本表只写技术解释；维护过程见 [`../BUGLOG.md`](../BUGLOG.md)，
> 当前状态见 [`../BUGS.md`](../BUGS.md) 的 BUG-15-02。

## 6. 技术变更归档

| 旧技术 | 现方案 | 日期 | 原因 |
|---|---|---|---|
| 宿主进程经 ctx.shell 管理桥接安装与重启 | 节点独立安装；宿主只诊断 | 2026-12-15 | 两端独立交付，宿主不再替用户改 ComfyUI |

## 7. 扩展指引

新增工具时按「宿主 → stdio → 技能矩阵 → HTTP tools.json」顺序同步，并跑
`test/verify-host.mjs` 与 `test/verify-skill-coverage.mjs`。
