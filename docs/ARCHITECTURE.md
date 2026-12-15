# 技术文档

## 技术栈

- DSH 宿主插件：Node ESM、Cordis、`@deepseek-ai/dsh-tools`、schemastery。
- 跨客户端 stdio MCP：Node 内置模块 + 全局 `fetch`，无第三方运行时依赖。
- ComfyUI 节点：Python + aiohttp，路由挂在 ComfyUI 自己的 `PromptServer`。
- 浏览器桥接： vanilla JavaScript，随节点包以 `WEB_DIRECTORY` 注入。

## 三条接入通道

```text
A  DSH 原生   宿主工具 → lib/bridge-client.js → /dsh-bridge/* → 页面内 bridge.js → LiteGraph
B  stdio MCP  agent → mcp/server.mjs → /dsh-bridge/* → 页面内 bridge.js → LiteGraph
C  HTTP MCP   agent → POST /dsh-bridge/mcp → mcp_http.py → 页面内 bridge.js → LiteGraph
```

A 与 B 复用同一套 HTTP 桥接命令；C 不经过 Node，由节点进程直接完成 JSON-RPC 与命令派发。
三条通道最后都落到**一个已打开的 ComfyUI 页面**，因此「服务可达」不等于「画布可用」。

## 一次命令的完整数据流

1. 调用方先读 `/dsh-bridge/clients`（或 `GET /dsh-bridge/info`）拿在线页面列表。
2. 唯一候选自动选中；有多个候选时传 `targetClientId`，否则拒绝广播。DSH 先按配置模式筛选。
3. 后端用 `send_sync('dsh-bridge-command', envelope)` 把 `{id, cmd, payload, target}` 推给页面。
4. `entry/bridge.js` 在目标页面串行执行 LiteGraph 操作，回传 `{id, clientId, ok, result|error}`。快照只接受该页对应的一次性保存请求。
5. 后端按 `id` 轮询结果；命令可能已执行而回报超时，因此不要无条件重试非幂等操作。

产物路径独立：运行返回 `promptId`，取结果时读 ComfyUI `/history/{promptId}`，文件经 `/view` 下载。

## 模块边界

| 模块 | 能做 | 不做 |
|---|---|---|
| `lib/index.js` | 注册宿主工具与设置、编排宿主侧调用 | 不安装节点、不在启动时写用户技能目录 |
| `lib/bridge-client.js` | 地址校验、诊断、选页、命令轮询 | 不读本地文件、不猜第二个目标 |
| `lib/client.js` | 提供单实例画布前台 | 不创建第二个 iframe、不在离线时导航 |
| `mcp/server.mjs` | stdio JSON-RPC、工具表、附件与产物传输 | 不注册宿主专属工具、不写运行台账 |
| `mcp_http.py` | HTTP MCP、鉴权与来源校验、命令派发 | 不开第二端口、不读调用者本地路径 |
| `bin/cli.mjs` | 技能导出、MCP 配置生成、体检 | 不复制节点、不静默覆盖用户配置 |

依赖方向：宿主与 stdio 指向节点 HTTP 接口；节点 HTTP 指向前端命令事件；前端不反向依赖 Node。

## 页面定位规则

- 每个页面用 `clientId` 标识，`framed` 区分 DSH 内嵌画布与外部浏览器页面。
- 超过 TTL 未上报的页面会被剔除，避免过期 id 冒充在线。
- 只有一个在线页面时可自动选中；多个页面在线时，写操作必须指定 `targetClientId`，不会广播。
- 非幂等操作（切标签、关标签、运行）尤其要先定点，不能凭最后一次上报者猜测。

## 安全边界

- 节点路由校验 Origin 与 Host；配置 `DSH_BRIDGE_TOKEN` 后，非浏览器路由要求 Bearer 令牌。
- 当前节点侧 HTTP MCP 只接受回环来源；这不是「任何主机都能直连」的远程服务。
- 工具表不暴露读取调用者本地路径与任意命令的能力；产物只返回 ComfyUI 自己的结果信息。
- 用户配置写入前备份；未知客户端标「未核实」，不编路径。

## 性能与扩展

- 轻量 `/dsh-bridge/clients` 用作命令前探针；页面每 30 秒更新快照，超过 90 秒无上报则剔除。
- 命令结果按 id 短驻内存；大 workflow 快照只在读取工具里返回。
- 新增工具的顺序：先改宿主与 stdio 工具表 → 更新技能矩阵 → 重新生成 HTTP `tools.json`
  → 跑对应的模块测试与覆盖断言。跳过其中任一步都会造成三端工具不一致。
