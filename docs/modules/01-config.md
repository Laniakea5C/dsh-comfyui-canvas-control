# 01 · 配置与工具边界（`lib/index.js` 配置段）

## 1. 职责边界

定义宿主设置项、入口 id、版本与遥测字段；不注册工具、不发送画布命令。

## 2. 数据结构 / API

`ConfigSchema` 是 z.object；设置页用 `ctx.fiber.entry.options.id` 定位条目，默认 id 为
`comfyui-canvas-control`。`resolveEntryId(ctx)` 在 fiber 结构变化时回退默认值。

## 3. 关键算法

配置读取以 `ctx.fiber.config` 与 `effectiveConfig` 为准；工具执行里取 `baseUrl()` /
`bridgeToken()` 后再交给协议客户端。`canvasMode` 决定宿主侧选页时匹配 `framed` 的哪一类。

## 4. 参数表

| 参数 | 值 / 默认 | 约束来源 |
|---|---|---|
| 默认 ComfyUI 地址 | `http://127.0.0.1:8188` | 本机默认端口；远程时由用户改 baseUrl |
| 入口 id | `comfyui-canvas-control` | `cordis.patch.yml` 的条目 id；用包名会报找不到可配置项 |
| 页面 TTL | 90 秒 | 超过这个时间没上报的页面视为关闭，避免过期 id 被选中 |

## 5. 踩坑记录

| 现象 | 原因 | 对策 |
|---|---|---|
| 设置页写不进去 | 用包名去定位配置条目 | 运行时读真实 entry id，回退 patch 声明的 id |
| 启动后配置被写脏 | 旧逻辑在加载时写设置 | 当前插件加载零设置写入；由用户操作触发 |

> **状态台账**：本表只写技术解释；维护过程见 [`../BUGLOG.md`](../BUGLOG.md)，
> 当前状态见 [`../BUGS.md`](../BUGS.md)。

## 6. 技术变更归档

| 旧技术 | 现方案 | 日期 | 原因 |
|---|---|---|---|
| 设置根用包名 | 用 cordis patch 的 entry id | 2026-12-05 | 命名空间与设置条目 id 不是同一个东西 |

## 7. 扩展指引

加设置项时同步更新 locale 与设置页渲染，并跑 `test/verify-host.mjs` 确认加载期不写盘。
