# 08 · CLI 与体检（`bin/cli.mjs`、`bin/paths.mjs`）

## 1. 职责边界

四个子命令：`install`（已退役，只给迁移提示）、`skill`（导出技能）、`mcp`（生成或写入配置）、
`doctor`（体检）。不复制节点、不联网安装、不静默覆盖用户配置。

## 2. 数据结构 / API

`CLIENTS` 注册表记录每个客户端的配置路径、键名、技能目录、证据等级与重启要求。
`clientConfigPath()` 按平台解析配置根；无构建的平台返回 `null`，不编路径。

## 3. 关键算法

写配置前在同目录生成带时间戳的 `.bak-comfyui-canvas-*` 备份；未核实路径不提供 `--write`。
`doctor` 分项报告 ComfyUI 可达性、2.0 info 或旧桥/缺桥、令牌、在线页面、MCP 入口与技能状态。

## 4. 参数表

| 参数 | 值 / 默认 | 约束来源 |
|---|---|---|
| 配置根 | Windows `%APPDATA%`、macOS `~/Library/Application Support`、Linux `$XDG_CONFIG_HOME` | 各系统实际读取位置；旧写法在 macOS 上静默失败 |
| 备份后缀 | `.bak-comfyui-canvas-<时间戳>` | 用户配置里可能有别人的条目 |
| 目标 | 需显式 `--target` 或 `all` | 避免一次命令改到未知客户端 |

## 5. 踩坑记录

| 现象 | 原因 | 对策 |
|---|---|---|
| macOS 上「已写入」但配置不生效 | 路径写进不存在的 `~/AppData/Roaming` | `bin/paths.mjs` 按平台取根，并加 24 条断言 |
| 旧 install 仍改用户机器 | 兼容命令沿用复制逻辑 | 改为只读迁移提示 |

> **状态台账**：本表只写技术解释；维护过程见 [`../BUGLOG.md`](../BUGLOG.md)，
> 当前状态见 [`../BUGS.md`](../BUGS.md) 的 BUG-15-02。

## 6. 技术变更归档

| 旧技术 | 现方案 | 日期 | 原因 |
|---|---|---|---|
| `install` 复制节点并重启 | 退役为迁移提示 | 2026-12-15 | 两端独立安装，不允许跨端写盘 |
| 固定 APPDATA 路径 | 按平台解析 | 2026-12-05 | 旧写法在非 Windows 上静默失效 |

## 7. 扩展指引

新增客户端时先补 [`../client-matrix.md`](../client-matrix.md) 的证据，再改注册表与
`test/verify-platform-paths.mjs`；没证据就标未核实。
