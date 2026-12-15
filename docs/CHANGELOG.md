# 产品变更日志（开发者文档体系）

这是日志，不是表格：只增不改，按轮次倒序。面向用户的发布说明见
[`../CHANGELOG.md`](../CHANGELOG.md)。

## 第一节 · 索引

| 功能 | 模块文档 |
|---|---|
| 宿主原生工具 | [`modules/03-host-tools.md`](modules/03-host-tools.md) |
| stdio MCP | [`modules/04-mcp-stdio.md`](modules/04-mcp-stdio.md) |
| 节点侧 HTTP MCP | [`modules/05-node-http.md`](modules/05-node-http.md) |
| 技能与工具对账 | [`modules/07-skill.md`](modules/07-skill.md) |
| CLI 与体检 | [`modules/08-cli.md`](modules/08-cli.md) |
| 分发包 | [`modules/09-packaging.md`](modules/09-packaging.md) |

## 第二节 · 旧功能归档

| 旧形态 | 现形态 | 类型 | 归档日期 | 原因 |
|---|---|---|---|---|
| CLI `install` 复制桥接到 `custom_nodes` | 只输出迁移说明 | 删除 | 2026-12-15 | 两端独立安装，不允许一端替另一端写盘 |
| DSH 包内携带 ComfyUI 节点目录 | 独立 ComfyUI 节点 ZIP | 替换 | 2026-12-15 | 避免跨端复制与非 Node 环境被迫安装 Node |
| 宿主启动时自动同步技能文件 | 插件注册内存技能；CLI `skill` 显式导出 | 修改 | 2026-12-15 | DSH 0.3 的技能注册作用域变更，避免启动写用户目录 |
| 宿主工具依赖 `ctx.shell` 管理长驻服务与升级 | 宿主进程直接 spawn；保留受限的宿主专属工具 | 修改 | 2026-12-15 | 新 DSH 执行器语义不同，跨端通道不应触发本机重启与源码写入 |

## 第三节 · 变更日志

### 2026-12-15 · 商店安装提示与 v2.0.0 下载入口

- 在商店摘要、项目首页和[安装手册](INSTALL.zh.md)开头写明两个安装位置，并分别提供 DSH TGZ 和节点 ZIP 的下载链接。原生插件用户不必额外导入 Skill；HTTP 直连用户只装节点包。

### 2026-12-15 · 双端独立交付

| 类型 | 内容 | 模块 |
|---|---|---|
| 增加 | 节点侧 Streamable HTTP MCP，34 个画布工具；工具表由 stdio 表生成 | 05 |
| 修改 | 宿主诊断区分 2.0 info / 旧桥 / 缺桥 / 鉴权 / 无前端 | 03 |
| 修改 | HTTP 与宿主侧出现多个候选时要求显式 `targetClientId` | 02、05 |
| 删除 | CLI `install` 的复制与重启行为 | 08 |
| 修改 | 技能改为插件内存注册 + CLI 显式导出 | 07 |
| 增加 | 本地发布脚本与包体校验 | 09 |

结构变化 🔷

```text
docs/
├── README.md / PROJECT.md / ARCHITECTURE.md
├── CHANGELOG.md / BUGLOG.md / BUGS.md
├── .dsh-docs.json
└── modules/              ← 本轮新增：按职责拆分的模块文档
```
