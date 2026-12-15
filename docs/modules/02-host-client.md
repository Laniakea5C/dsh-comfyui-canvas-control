# 02 · 宿主侧协议客户端（`lib/bridge-client.js`）

## 1. 职责边界

做四件事：校验 base URL、诊断桥接状态、选唯一页面、按 id 轮询命令结果。
不安装节点，不读本地文件，不在失败时改投别的页面。

## 2. 数据结构 / API

- `serverBase(base, port)`：只允许 http(s) 根地址，拒绝凭据、查询与片段。
- `diagnose(base, token, signal)`：返回 `bridgeState`、`bridgeVersion`、`bridgeProtocol`、
  `clientCount`、`mcpUrl` 与可操作的 `hint`。
- `listClients()` / `selectClient(base, token, mode, requested, signal)`：按 `framed` 过滤后定点。
- `dispatch(base, token, cmd, payload, signal, opts)`：POST command 后轮询 result。

## 3. 关键算法

诊断先试 `/dsh-bridge/info`：404/410 再试 `/clients` 判断旧桥；200 但没有 clients 数组则判缺桥；
协议不是 2 判不兼容。配置 token 后再用随机假令牌探一次，确认鉴权真的生效。

`selectClient` 先按 `framed === (mode === 'embedded')` 过滤；请求了具体 id 时校验它仍在线且模式正确；
没请求时只有恰好一个候选才返回，否则报错。失败绝不回落成广播。

## 4. 参数表

| 参数 | 值 / 默认 | 约束来源 |
|---|---|---|
| 诊断超时 | 4000 ms | 状态检查要快，失败时给用户明确的下一步 |
| 列页面超时 | 5000 ms | 比诊断略宽，但仍不能拖住工具调用 |
| 命令轮询间隔 | 250 ms | 前端回报通常很快；过密会制造无意义请求 |
| 命令默认超时 | 8000 ms | 画布交互工具的上限；重任务由调用方按需覆盖 |

## 5. 踩坑记录

| 现象 | 原因 | 对策 |
|---|---|---|
| 命令成功但页面没变 | 目标按最后上报者漂移 | `selectClient` 要求显式目标，失败不广播 |
| 说「已下发」却查不到结果 | 命令可能已执行而回报超时 | 超时文案明确提示先检查画布，不要自动重试 |
| 把 workflow 当探针很慢 | 快照可到数百 KB | 状态检查改用 `/clients` 与 `/info` |

> **状态台账**：本表只写技术解释；维护过程见 [`../BUGLOG.md`](../BUGLOG.md)，
> 当前状态见 [`../BUGS.md`](../BUGS.md) 的 BUG-15-01。

## 6. 技术变更归档

| 旧技术 | 现方案 | 日期 | 原因 |
|---|---|---|---|
| 广播给所有在线前端取首个成功 | 单目标定点 | 2026-12-15 | 非幂等操作会在多页面现场执行两次 |

## 7. 扩展指引

改协议诊断时同时更新 `test/verify-host.mjs` 的 401/403/404/410/协议不匹配分支。
