# ComfyUI 画布控制 2.0.0 · 安装手册

**使用 DSH 画布插件，必须分开安装两份。商店只安装 DSH 端，不会自动安装 ComfyUI 节点。**

1. **DSH 端**：在商店安装或更新到 2.0.0。已经装好这一版的，直接做第 2 步。若商店还没更新，可下载 [DSH 插件包（TGZ）](https://github.com/Laniakea5C/dsh-comfyui-canvas-control/releases/download/v2.0.0/dsh-comfyui-canvas-control-2.0.0.tgz)，在插件管理器添加该包，无需解压。
2. **ComfyUI 端**：退出 ComfyUI。把旧同名节点目录移到 `custom_nodes` 外备份，再把 [节点包（ZIP）](https://github.com/Laniakea5C/dsh-comfyui-canvas-control/releases/download/v2.0.0/ComfyUI-DSH-Canvas-2.0.0.zip) 解压到实际运行的 `ComfyUI/custom_nodes/`。最终路径应为 `ComfyUI/custom_nodes/ComfyUI-DSH-Canvas/__init__.py`，不要多套一层文件夹。重启 ComfyUI，强制刷新并保持画布打开。

**检查连接**：DSH「设置 → ComfyUI 画布」填 `http://127.0.0.1:8188`，按实际端口调整。让助手「列出在线画布，不做修改」，能看到目标页面即连接成功。DSH 已自带 Skill，不必重复安装。

只用 HTTP MCP 地址直连的用户只做第 2 步。请从 [v2.0.0 发布页](https://github.com/Laniakea5C/dsh-comfyui-canvas-control/releases/tag/v2.0.0) 的 **Assets** 选择对应文件；不要把 GitHub 自动生成的 `Source code (zip)` 当成节点包。

| 我想要 | 需要的文件 | 客户端填写什么 |
|---|---|---|
| MCP 地址直连，34 个工具 | `ComfyUI-DSH-Canvas-2.0.0.zip` | Streamable HTTP 地址：`http://127.0.0.1:8188/dsh-bridge/mcp` |
| DSH 内嵌画布、分屏、41 个原生工具 | 上面的 ZIP ＋ `dsh-comfyui-canvas-control-2.0.0.tgz` | 插件的 ComfyUI 根地址：`http://127.0.0.1:8188` |
| 客户端只支持 stdio，或需要本地文件上传，36 个工具 | 同一 ZIP ＋解压后的 TGZ，不用安装 DSH | 命令 `node`，参数指向解压后的 `package/mcp/server.mjs` |
| 额外给其他助手提供操作指南 | 可选 `comfyui-canvas-control-skill-2.0.0.zip` | 通过该客户端的技能管理器导入；不能代替服务 |

以下示例假定 ComfyUI 和客户端在同一台电脑，端口为 8188。若启动日志显示其他端口，把示例中的 8188 全部换成实际端口。**同一客户端不要同时启用原生、HTTP、stdio 三套同名工具。**

适配基线：[DSH 0.3.0-rc.2](https://github.com/deepseek-ai/DeepSeek-Harness/releases/tag/dsh-v0.3.0-rc.2)、[ComfyUI 0.49.0](https://github.com/Comfy-Org/ComfyUI/releases/tag/v0.49.0) 的配套前端 1.61.21，以及单独发布的 [前端 1.62.2](https://github.com/Comfy-Org/ComfyUI_frontend/releases/tag/v1.62.2)。不要求为安装本插件而强行更换前端。

## 1 · 在 ComfyUI 一侧安装节点（所有接法都做）

1. 保存工作流，等队列完成，退出实际提供画布的 ComfyUI 进程。不要只关浏览器标签。
2. 找到**这套实例实际使用的** `custom_nodes`。源码版通常在 `main.py` 旁；便携版通常为 `ComfyUI_windows_portable/ComfyUI/custom_nodes/`；桌面版按启动日志或节点管理器显示的用户目录，不要往应用程序资源目录里放。
3. 旧版用户先把旧 `ComfyUI-DSH-Canvas` 整目录备份到 `custom_nodes` **之外**。不要给旧目录随便改个名字留在原处，ComfyUI 仍可能加载它。解压节点 ZIP 到 `custom_nodes`，检查只有一层同名目录：

```text
custom_nodes/
└─ ComfyUI-DSH-Canvas/
   ├─ __init__.py
   ├─ mcp_http.py
   ├─ tools.json
   ├─ version.json
   └─ entry/bridge.js
```

4. 用原来的方式启动 ComfyUI，保持仅监听 `127.0.0.1`。正常的 ComfyUI Python 环境已包含 aiohttp；节点包不需要另装 Node.js、DSH、Python MCP SDK 或额外服务。不改启动参数也能先用外部浏览器测试。
5. 打开 `http://127.0.0.1:8188/`，等待画布加载完成。更新后请强制刷新（Windows：Ctrl+F5），并关闭使用旧脚本的重复页。**这是服务与页面扩展，节点菜单里不会多出一个要拖进工作流的方块。**

### 验收第一步：确认装对实例

浏览器打开 `http://127.0.0.1:8188/dsh-bridge/info`，或在 PowerShell 中运行：

```powershell
$base = 'http://127.0.0.1:8188'
$headers = @{}
if ($env:DSH_BRIDGE_TOKEN) { $headers.Authorization = "Bearer $env:DSH_BRIDGE_TOKEN" }
Invoke-RestMethod "$base/dsh-bridge/info" -Headers $headers | ConvertTo-Json -Depth 5
```

预期得到 `version: "2.0.0"`、`protocol: 2`、`mcpPath: "/dsh-bridge/mcp"` 和 `clients` 数组。这里的 `2` 是画布桥协议，不是 MCP 的日期版本。**数组为空表示服务已加载，但尚无可操控的页面。** 启用令牌时，浏览器直接打开诊断地址会返回 401，请用带请求头的命令。

## 2 · 客户端三选一

### A. 直接填写 MCP 地址（最少安装）

1. 在运行于本机的 MCP 客户端中新建服务，名称可填 `comfyui-canvas`，传输选 **Streamable HTTP**，不要选旧版 SSE 或 stdio。
2. URL 填 `http://127.0.0.1:8188/dsh-bridge/mcp`。若启用鉴权，在请求头中填写 `Authorization: Bearer <同一令牌>`；不要放在 URL 中。
3. 保存并重新连接，列出工具，应有 34 项。先调用 `comfyui_clients`。如果客户端给工具加了前缀，以实际列表为准。

支持 2025 年的 `initialize` 协商及 2026-07-28 的 `server/discover`。接口按 [Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) 使用 POST 和单次 JSON 响应；浏览器地址栏发送 GET 得到 **405 是正常的**。如果希望独立检查握手，可沿用上面的 PowerShell 变量：

```powershell
$headers.Accept = 'application/json, text/event-stream'
$request = @{
  jsonrpc = '2.0'; id = 1; method = 'initialize'
  params = @{ protocolVersion='2025-11-25'; capabilities=@{}; clientInfo=@{name='probe';version='1'} }
} | ConvertTo-Json -Depth 5
Invoke-RestMethod "$base/dsh-bridge/mcp" -Method Post -Headers $headers -ContentType 'application/json' -Body $request
```

HTTP 版不提供 `comfyui_attach_file` 或 `comfyui_raw_command`。取结果用 `comfyui_get_outputs(promptId)`，将结果中的 `/view?...` 接到 ComfyUI 根地址后访问。它不会把图片自动下载到聊天客户端，也不能读取客户端电脑里的参考图。

### B. 使用 DSH 原生插件（分屏、画布标签）

已从商店安装 2.0.0 的用户跳到下方第 3 步。手动安装时：

1. 把 TGZ 放到一个**长期保留**的目录，例如 `D:\Plugins\dsh-comfyui-canvas-control-2.0.0.tgz`。不用解压，不要放进 ComfyUI。DSH 本地依赖可能记录来源，卸载之前不要移动或删除该文件。
2. 在目标 DSH 配置的插件管理器里，选择添加插件包/从来源安装，输入 **TGZ 的绝对路径**。也可直接让 DSH 的插件管理工具安装该路径；核对包名、版本、权限及应用结果。无需手改配置文件或在 profile 里执行 `pnpm add`。如果显示已安装旧版而非升级，请先保存设置，按管理器提示更新或移除旧包再添加。若提示需要重启，再重启 DSH。
3. 在设置 → **ComfyUI 画布**，地址填 `http://127.0.0.1:8188`，不是结尾带 `/mcp` 的地址。端口框可留空。自行启动 ComfyUI 时，无需填写安装目录、启动命令；旧环境变量 `COMFYUI_URL` 可能覆盖宿主地址，建议清除或保持一致。
4. 选 **外部**：用普通浏览器打开 ComfyUI；或选 **内嵌**：点 DSH 画布标签或分屏按钮。内嵌和分屏共享同一画布。若内嵌返回 403，先切外部；确需内嵌才按第 4 节处理跨站限制。
5. 新会话调用 `comfyui_config`，检查 `bridgeState`、`bridgeVersion`、`canvasMode` 和 `clientCount`，再调用 `comfyui_clients`。插件提供 41 项原生工具和随包技能，**无需再注册 MCP 服务或导入技能 ZIP**。技能随插件挂载和释放，不自动修改 `~/.dsh/skills`。

`comfyui_setup_bridge` 仅诊断。旧的 `force`、`installDir` 和 `restart` 不触发复制或重启。插件只能停止或重启本次由它启动的子进程；由启动器、桌面应用或终端启动的 ComfyUI，请回原处管理。

### C. 使用 Node stdio（不需要 DSH）

安装 Node.js 22.19+（22.x）或 24+。将 TGZ 解到长期保留的空目录，例如在包所在目录执行：

```powershell
New-Item -ItemType Directory -Force 'D:\Plugins\canvas-v2' | Out-Null
tar -xzf .\dsh-comfyui-canvas-control-2.0.0.tgz -C 'D:\Plugins\canvas-v2'
node 'D:\Plugins\canvas-v2\package\bin\cli.mjs' doctor
```

服务命令是 `node`，参数是 `server.mjs` 的绝对路径。只用 Node 内置模块，不需要在解压目录运行 npm 安装。以下是采用 `mcpServers` 的客户端示例；其他客户端按其表单或文档填写，**不要覆盖整个现有配置**。

```json
{
  "mcpServers": {
    "comfyui-canvas": {
      "command": "node",
      "args": ["D:/Plugins/canvas-v2/package/mcp/server.mjs"],
      "env": {"COMFYUI_BASE_URL": "http://127.0.0.1:8188"}
    }
  }
}
```

GUI 找不到 Node 时，改用 `node.exe` 的绝对路径。需要鉴权时，给该子进程设置 `COMFYUI_BRIDGE_TOKEN`。保存并重新连接后应发现 36 项工具；先调用 `comfyui_doctor`。`comfyui_attach_file` 的源路径与 `COMFYUI_DOWNLOAD_DIR` 都在 **Node 所在的机器**。请将下载目录设到可写位置。CLI 的旧 `install` 命令只显示迁移说明。

## 3 · 可选技能和第一次操作

独立技能 ZIP 只为会读取 `SKILL.md` 的客户端提供操作说明。在该客户端支持的技能目录中保留 `comfyui-canvas-control/SKILL.md`、`references/` 和 `scripts/`，或者使用其 ZIP 导入入口；不要解到 `custom_nodes`。刷新技能目录或新开会话。相同技能已有旧副本时，先备份人工修改，避免旧的项目级技能遮住新版。可选的节点筛选脚本需要 Node，不影响 HTTP 服务独立运行。

第一次可以让助手执行这个**只读检查**：

> 列出在线画布，告诉我每个页面的类型和当前工作流。只有一个匹配页面时，读出节点和连线数；如果有多个，先问我选哪个。不要编辑、保存或运行。

`clientId` 指页面，`activePath` 指该页当前工作流，`tabs` 是这页打开的标签。多页时，请把选中的 `clientId` 作为后续读、改、运行和保存的 `targetClientId`。刷新页面后重新查询。保存测试请用工作流副本；改过节点显示标题时使用 `comfyui_save_workflow_snapshot`，然后重开核对。命令超时并不代表没有执行，先查画布或队列，不要重复入队。

## 4 · 安全和排错

节点端只接受本机回环请求，默认信任本机进程。建议启动前为 ComfyUI 进程设置随机 `DSH_BRIDGE_TOKEN`，重启后在客户端配置同样的值。DSH 可使用进程环境变量 `DSH_BRIDGE_TOKEN`，或设置页已有的桥接 Token 字段；设置字段可能持久化，请勿在共享配置中保存密钥。该令牌只保护桥接控制接口，不保护 ComfyUI 原生接口或同源页面回调。不要把 8188 直接公开到局域网或互联网。云端客户端的 `127.0.0.1` 不是你的电脑。

| 现象 | 处理方法 |
|---|---|
| 连接被拒绝、`offline` | 打开 ComfyUI 根地址，确认进程、端口、客户端所在电脑。 |
| `/info` 404、`missing` 或 `legacy` | 核对解压层级、启动日志、是否禁用自定义节点。旧版只有工作流接口；整包替换并重启。 |
| `incompatible` | 检查 `protocol` 是否为 2、`mcpPath` 是否正确。不要混用两版 Python 与 JS。 |
| 401 | 核对服务启动时读到的令牌和请求头。更改环境变量后重新启动相应进程。 |
| 403 | 检查是否本机回环、Origin 是否与 ComfyUI 同源。内嵌页面被 ComfyUI 自身拦截时优先用外部模式；若确需嵌入，可在仅监听 `127.0.0.1` 时为 ComfyUI 加上 `--enable-cors-header` 并指定受信的 DSH 来源，例如 `--enable-cors-header=dsh-app://app`。网页端用实际来源（协议、主机、端口），不要全局放开 `*`。 |
| `no-frontend`、`clients: []` | 页面未打开、未完成加载、扩展被禁用或脚本缓存未更新。强制刷新并确认模式匹配。 |
| 多个页面、读到错误工作流 | 先查 `comfyui_clients` 再选目标。刚关闭的页面最多约 90 秒后过期。 |
| 405、找不到工具 | 检查传输是否为 Streamable HTTP、完整路径是否为 `/dsh-bridge/mcp`。仅支持旧 SSE 的客户端改用 stdio。 |

## 5 · 更新、卸载与回退

- **升级**：保存工作、备份旧节点目录和客户端配置。停止 ComfyUI、整体换节点 ZIP、重启、强刷页面，先核对 `/info`。再单独换 DSH 包或 stdio 路径，重连。不要同时加载上游同名工具和本插件。
- **卸载**：在客户端删除相应 MCP 条目，或在 DSH 插件管理器停用并移除插件。独立导入过技能才需手动移除该副本。停止 ComfyUI 后，把节点目录移出 `custom_nodes` 并重启；不需要删除工作流、模型、输入或输出。
- **回退**：恢复备份的完整节点目录和相应旧客户端包，再重启并刷新。旧版不提供此 HTTP MCP 地址。

来源：[DSH 安装来源解析](https://github.com/deepseek-ai/DeepSeek-Harness/blob/dsh-v0.3.0-rc.2/packages/boot/plugin-manager/src/install-spec.ts) · [ComfyUI 自定义节点](https://docs.comfy.org/installation/install_custom_node) · [ComfyUI 服务路由](https://docs.comfy.org/development/comfyui-server/comms_routes)。
