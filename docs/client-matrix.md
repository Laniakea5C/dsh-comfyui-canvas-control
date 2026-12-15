# 跨 agent 客户端安装矩阵

对象：`dsh-comfyui-canvas-control`（ComfyUI 画布操控插件）
平台：Windows（路径统一写成 `%APPDATA%` / `%USERPROFILE%`，实际展开为 `C:\Users\<用户名>\...`）
写作时间：2026-12-05；2026-12-15 更新为「双端独立安装」口径（见下节）。
证据分级与未核实清单见文末；**任何标「未核实」的地方都不要照着配**。

---

## 0. 当前状态：两端独立安装，各选一种接入方式

这一节决定下面所有片段怎么读，必须先看。

### 0.1 双端拆包（2026-12-15）

| 端 | 分发物 | 包含 | 不含 |
|---|---|---|---|
| DSH 侧 | npm 包 / DSH 插件 | 原生工具、画布、CLI、stdio MCP、随包技能 | **不再复制/包含 ComfyUI 节点** |
| ComfyUI 侧 | 独立 ZIP | `ComfyUI-DSH-Canvas` 节点、前端脚本、原生 HTTP MCP（`POST /dsh-bridge/mcp`）、`GET /dsh-bridge/info` | 不要求 DSH 或 Node |

- 两端各装各的，**不要互相安装**：客户端只选一种接入方式（stdio 或远程 HTTP MCP），避免重复工具。
- CLI 的 `install` 子命令**已退役**：只输出迁移到 ComfyUI 侧独立 ZIP 的说明，**不写文件、不复制节点、不重启 ComfyUI**。
- 2.0 桥接在 ComfyUI 自身的 HTTP 端口上暴露 `GET /dsh-bridge/info`，返回
  `{version:'2.0.0', protocol:2, clients:[…], mcpPath:'/dsh-bridge/mcp'}`。
  本机 MCP 地址即 `<ComfyUI 地址>/dsh-bridge/mcp`（`clients` 为空表示没有页面开着）。
- 只有 stdio 需要本包的 `mcp/server.mjs`；远程 HTTP MCP 由 ComfyUI 侧节点提供，**不需要 Node**。

### 0.2 服务端（stdio MCP，2026-12-15 更新）

| 项 | 实测值 |
|---|---|
| 文件 | `mcp/server.mjs`（单文件） |
| 传输 | **stdio**，每行一个 JSON-RPC 2.0 对象 |
| 依赖 | 零运行时依赖（只用 Node 内置模块） |
| Node | **22.19+（22.x）或 24+** |
| 工具数 | **36**：34 个沿用 DSH 形态的 `comfyui_*` + `comfyui_doctor` + `comfyui_raw_command` |
| 自测 | `node mcp/selftest.mjs`、`node test/verify-cli.mjs` |
| 协议 | **双时代**：`server/discover` + 无握手的 2026-07-28（每请求 `_meta` 声明版本）；同时保留旧 `initialize`（含 2025-11-25、2025-06-18）。结果带 `resultType` 与 `_meta['io.modelcontextprotocol/serverInfo']`；不支持的版本回 -32022 |
| 多页面 | 读图走 `GET /dsh-bridge/workflow?targetClientId=…`，run/batch_run/保存及需要时的工具把 `targetClientId` 放在 `POST /dsh-bridge/command` 的 **body 顶层**（不塞 payload） |

实测命令与输出摘要见第 8 节。

### 0.3 两种接入形态

**形态 A：本地 stdio**——用 `node` 直接跑包内文件（或经 npm `bin` 入口 `comfyui-canvas-mcp`）：

```json
{
  "mcpServers": {
    "comfyui-canvas": {
      "command": "node",
      "args": ["F:/DSH-skills/plugins/dsh-comfyui-canvas-control/mcp/server.mjs"],
      "env": {
        "COMFYUI_BASE_URL": "http://127.0.0.1:8188"
      }
    }
  }
}
```

- 路径换成本机实际位置；正斜杠、双反斜杠都可以。
- `command` 也可以写 `node.exe` 绝对路径（`C:/Program Files/nodejs/node.exe`）——有些 GUI 客户端不继承 shell 的 PATH，Desktop 类客户端尤其常见。
- 环境变量（可选，全部有默认值）：

| 变量 | 默认 | 作用 |
|---|---|---|
| `COMFYUI_BASE_URL` | `http://127.0.0.1:8188` | ComfyUI 地址 |
| `COMFYUI_BRIDGE_TOKEN` | 空 | 桥接密钥，必须与 ComfyUI 侧 `DSH_BRIDGE_TOKEN` 一致 |
| `COMFYUI_TIMEOUT_MS` | `30000` | 单条命令等前端回报的总超时 |
| `COMFYUI_DOWNLOAD_DIR` | `<cwd>/comfyui-outputs` | `comfyui_get_outputs` 默认下载目录 |

**形态 B：本机 HTTP MCP**——ComfyUI 侧节点原生提供，无 Node 依赖。2.0 仅开放回环；下文所谓远程方言指 URL 配置格式，云端客户端无法直连本机的 127.0.0.1。不要公开端口。

```text
http://127.0.0.1:8188/dsh-bridge/mcp
```

先用 `GET /dsh-bridge/info` 确认 `version` / `protocol` / `clients` / `mcpPath`，再按客户端的远程方言填 URL（Claude Code 要 `type:"http"`；Antigravity 用 `serverUrl`；Qwen 用 `httpUrl`；MiniMax 用 `type:"streamable-http"`）。

下文每个客户端的主片段一律给**形态 A**（StdIO）；形态 B 的字段方言见第 3.3 节。

### 0.4 三条比配置更硬的前提

1. **ComfyUI 必须装着 2.0 独立桥接节点 ZIP**（解压后放入 `custom_nodes/`，重启 ComfyUI，新节点只在启动时加载）。装好后才有 `GET /dsh-bridge/info`、`/dsh-bridge/workflow`、`/dsh-bridge/command`、`/dsh-bridge/result/{id}`、`POST /dsh-bridge/mcp`。CLI 的 `install` 已退役，不再复制节点。
2. **浏览器里那个 ComfyUI 页面必须开着**。桥接脚本跑在页面内；页面关掉，前后端仍然通，但没有任何东西执行命令，所有画布工具会返回 `no ComfyUI frontend has reported yet`。
3. **多个页面时避免误排队/读错**。桥接按 `client_id` 派发，有多个候选页面时会拒绝没有指定目标的操作。先用 `comfyui_clients`（或 `GET /dsh-bridge/info` 的 `clients`）看现场，再给读图/运行/保存等工具传 `targetClientId`；写命令落到 command body 顶层，读图落到 `/workflow?targetClientId=`。

先跑 `comfyui-canvas doctor` 能一次看清这五件事（可达性 / 2.0 info 或旧桥 / 缺桥 / token / 在线前端数）。

### 0.5 这份矩阵的证据边界

- **服务端**：已实测（`node mcp/selftest.mjs`、`node test/verify-cli.mjs`；stdio 双时代握手 + 36 工具 + 多页面 targetClientId + 安全下载）。
- **客户端配置位置/键名**：逐个标了「官方」「实测」「未核实」。
- **逐客户端点通**：**没有做**，也做不了——9 个客户端里 6 个本机没装（见第 4 节）。所以片段标「可用」指的是「写法与路径已核实，且服务端能被拉起」，不指「我在这个客户端里亲眼看到工具列表」。

### 0.6 平台差异：配置路径按系统走（2026-12-05 修）

路径不是常量，是函数。三个根目录：

| 系统 | 应用配置根 | 依据 |
|---|---|---|
| Windows | `%APPDATA%`（未设则 `~/AppData/Roaming`） | 环境变量 |
| macOS | `~/Library/Application Support` | 系统约定 |
| Linux | `$XDG_CONFIG_HOME`，未设则 `~/.config` | XDG |

**挂在「应用配置根」下的客户端**（其余客户端直接挂在 `$HOME` 下，三个系统同一形状）：

| 客户端 | Windows | macOS |
|---|---|---|
| Claude Desktop | `%APPDATA%\Claude\claude_desktop_config.json` | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| Trae | `%APPDATA%\Trae\User\mcp.json` | `~/Library/Application Support/Trae/User/mcp.json` |
| Trae CN | `%APPDATA%\Trae CN\User\mcp.json` | `~/Library/Application Support/Trae CN/User/mcp.json` |

> **2026-12-05 之前这里是错的。** 旧代码把每条路径写成 `process.env.APPDATA || path.join(HOME,'AppData','Roaming')`；macOS 上 `APPDATA` 为空，于是落到一个不存在的 `~/AppData/Roaming`，而 `--write` 照样打印「已写入」。现在 `bin/paths.mjs` 按平台选根目录，`test/verify-platform-paths.mjs` 用 24 条断言锁三个系统，并做过破坏实验：把 `darwin` 分支改回旧写法，4 条断言立刻变红。

**没有 Linux 构建的客户端**：Claude Desktop、Trae、Trae CN 只发布 Windows 与 macOS 版。Linux 上这三个返回「本系统无」，不提供 `--write` —— 写进去也没有进程会读。

本文件第 1、2 节的路径示例全部是 **Windows** 的。macOS 上把上表那三行换成第二列，其余客户端不变。

---

## 1. 总表

> 读法：**路径**列是 Windows 上这个文件在哪；**键名**列是顶层那个键叫什么；用户级/项目级两层用 ` / ` 分隔。
> 证据列：`实测` = 本机真实文件；`官方` = 官方文档原文；`社区` = 第三方文章（低一档）。
> 所有片段共享同一个服务端实测结果（§0.1），表里不再重复。

| 客户端 | 产品形态 | MCP 配置路径（Windows） | 配置格式与键名 | stdio / 远程 | 技能目录 | 需重启 | 证据 |
|---|---|---|---|---|---|---|---|
| **Claude Desktop** | 桌面应用（与 Claude Code 是两个产品） | `%APPDATA%\Claude\claude_desktop_config.json` | JSON，顶层 `mcpServers`；stdio 用 `command`/`args`/`env`，**无 `type` 字段** | stdio；远程走 Settings → Connectors（不写在这个文件） | 无技能目录，**Customize → Skills 上传 ZIP** | **是**（完全退出后重启） | 官方 + 实测 |
| **Claude Code CLI** | 终端 CLI（`claude`） | 用户/本地：`%USERPROFILE%\.claude.json`（顶层 `mcpServers` = user；`projects.<路径>.mcpServers` = local）<br>项目：`<项目>\.mcp.json` | JSON，`mcpServers`；远程条目必须写 `"type":"http"`/`"sse"`，**有 `url` 无 `type` 会被判配置错误并跳过** | stdio + http/sse | `%USERPROFILE%\.claude\skills\<name>\SKILL.md`；项目 `.claude\skills\` | 否（新会话即读；`claude mcp add` 立即写入） | 官方 + 实测 |
| **ChatGPT** | 网页/桌面客户端（**无本地配置文件**） | 无文件；`chatgpt.com/plugins` → Add custom MCP server | UI 表单：名称 + 描述 + 连接方式（URL 或 Secure MCP Tunnel） | **只接受远程**（Streamable HTTP）；本地 stdio 必须经 Secure MCP Tunnel 桥接 | 无目录；Skills 走 UI 安装/上传 | 否（Refresh + 开新会话） | 官方 |
| **Antigravity** | Google 的 App / CLI / IDE，同一套配置 | 全局 `%USERPROFILE%\.gemini\config\mcp_config.json`<br>工作区 `<工作区>\.agents\mcp_config.json` | JSON，`mcpServers`；stdio `command`/`args`/`env`，远程 `serverUrl`（也接受 `url`） | stdio + Streamable HTTP | 全局 `%USERPROFILE%\.gemini\config\skills\<name>\SKILL.md`；工作区 `.agents\skills\`（兼容旧 `.agent/skills`） | 官方未写「必须重启」；CLI 有 `/mcp` 面板 Restart | 官方 |
| **ZCode** | 智谱的 Agentic 开发环境（桌面 + CLI） | 用户 `%USERPROFILE%\.zcode\cli\config.json`<br>工作区 `<项目>\.zcode\config.json`<br>兼容 `<...>\.agents\mcp.json` | JSON；主配置用 **`mcp.servers`**（不是 `mcpServers`）；`.agents/mcp.json` 才用 `mcpServers` | stdio + HTTP/SSE | `%USERPROFILE%\.zcode\skills\<name>\SKILL.md`；项目 `.zcode\skills\`；兼容 `.agents/skills` | 否，但**新会话才生效**；已开会话发 `/reload` | 官方 + 实测 |
| **Kimi（Kimi Code）** | Kimi Code CLI + 桌面端（共用一套 MCP 配置） | 用户 `%USERPROFILE%\.kimi-code\mcp.json`<br>项目 `<项目>\.kimi-code\mcp.json` | JSON，`mcpServers`；远程用 `url`，旧 SSE 加 `"transport":"sse"` | stdio + 远程 | `%USERPROFILE%\.kimi-code\skills\<name>\SKILL.md`；也读 `~/.agents/skills` | 官方未写重启；配置启动时读取 | 官方（本机未装） |
| **千问** | **Qwen Code CLI**（`qwen`）是主对应产品；通义灵码另算 | Qwen Code：用户 `%USERPROFILE%\.qwen\settings.json`，项目 `<项目>\.qwen\settings.json` | JSON，`mcpServers`；stdio `command`/`args`/`env`；http 用 `httpUrl`，sse 用 `url` | stdio + http/sse | `%USERPROFILE%\.qwen\skills\<name>\SKILL.md`；项目 `.qwen\skills\`；也读 `.agents/skills` | **是**（官方：已在运行需重启） | 官方（本机未装） |
| **Trae** | 字节的 IDE（国际版 Trae / 国内版 Trae CN） | 项目 `<项目>\.trae\mcp.json`<br>全局 `%APPDATA%\Trae\User\mcp.json`（CN 为 `%APPDATA%\Trae CN\User\mcp.json`） | JSON，`mcpServers`；stdio `command`/`args`/`env`，支持 `${workspaceFolder}` | stdio（文档示例均为本地命令） | 全局 `%USERPROFILE%\.trae\skills\<name>\SKILL.md`；项目 `.trae\skills\` | 官方未写；MCP 面板添加/刷新 | 官方（项目级）+ 实测（全局文件） |
| **WorkBuddy** | 腾讯桌面 Agent（另有 WorkBuddy Code CLI = `codebuddy`） | 桌面端：**连接器 UI → 自定义连接器**（文件路径官方未公布，**未核实**）<br>CLI：`%USERPROFILE%\.codebuddy\mcp.json` | 桌面端：UI 表单<br>CLI：JSON，`mcpServers`，`type` 取 `stdio`/`http`/`sse` | 桌面端支持自定义 MCP 连接器；CLI 支持 stdio/http/sse | 桌面端未核实（本机见 `~/.workbuddy/skills`）；CLI：`%USERPROFILE%\.codebuddy\skills\` | 桌面端未核实；CLI 未核实 | 官方（CLI 与连接器概念）+ 实测（本机无 mcp.json） |
| **MiniMax** | **MiniMax Code**（桌面 Agent + `mcode` CLI）；不是海螺/旧 MiniMax Agent | 桌面：插件管理 → MCP Servers；本地 `mcp.json`，官方举例 `%USERPROFILE%\.minimax\mcp.json`<br>CLI：数据目录 `%USERPROFILE%\.minimax`（配置是 `config.yaml`） | JSON，`mcpServers`；`type` 取 `stdio`/`http`/`streamable-http`/`sse` | stdio + 远程 | 数据目录内（官方称 data dir 存 skills；具体子目录名**未核实**） | 官方未写；端内有启用/禁用/测试 | 官方 |

补充：本机还实测到 `.codex`（Codex CLI，`%USERPROFILE%\.codex\config.toml` 里是 `[mcp_servers.*]` 而非 JSON）与 `.cursor`（`%USERPROFILE%\.cursor\mcp.json`，`mcpServers`）。两者不在本次 9 个客户端范围内，但正好说明：**「MCP 配置」没有统一格式**，TOML/JSON、`mcpServers`/`mcp.servers`/`[mcp_servers]` 都存在，不能凭印象写。

---

## 2. 逐个客户端

### 2.1 Claude Desktop（桌面应用）

**形态**：Windows 桌面应用，配置是一个独立 JSON 文件；与 Claude Code 完全无关。

**MCP 文件**

```text
%APPDATA%\Claude\claude_desktop_config.json
```

**格式**：JSON；顶层 `mcpServers`；stdio 条目由 `command` + `args` + 可选 `env` 组成；本机文件里没有 `type` 字段。

**片段（形态 A；服务端已实测，本客户端未点通）**

```json
{
  "mcpServers": {
    "comfyui-canvas": {
      "command": "node",
      "args": ["F:/DSH-skills/plugins/dsh-comfyui-canvas-control/mcp/server.mjs"],
      "env": {
        "COMFYUI_BASE_URL": "http://127.0.0.1:8188"
      }
    }
  }
}
```

**Windows 坑**

- Desktop 从 GUI 启动，经常不继承 PATH。`command` 写 `node.exe` 绝对路径最稳；也可套一层 `cmd`：

  ```json
  { "command": "cmd", "args": ["/c", "node", "F:/DSH-skills/plugins/dsh-comfyui-canvas-control/mcp/server.mjs"] }
  ```

  本机现有条目走的就是绝对路径（`C:\Program Files\nodejs\node.exe` + 脚本路径）。
- JSON 里写反斜杠要双写（`F:\\DSH-skills\\...`）；用正斜杠最省事。
- 远程 MCP 不写进这个文件：Desktop 的远程服务走 **Settings → Connectors**。

**技能**：没有技能目录。路径是 **Customize → Skills**，把技能文件夹打成 ZIP 上传；前提是开启 code execution / 「Create and edit files」。装到账号维度，不落本机路径。

**生效**：改完必须**完全退出并重启**（官方 quickstart 明确要求 restart）。

**证据**
- 官方：<https://modelcontextprotocol.io/docs/2026-07-28/develop/connect-local-servers>（三平台路径、重启要求）
- 官方：<https://support.claude.com/en/articles/12512180-use-skills-in-claude>（Skills 上传 ZIP、需 code execution）
- 实测：`%APPDATA%\Claude\claude_desktop_config.json` 存在，内容为 `mcpServers` → 单条 stdio（`command: node.exe 绝对路径`、`args`、`env`）。

**核实级别**：路径与格式 **已核实**；片段 **可用（服务端实测）**；客户端点通 **未做**。

---

### 2.2 Claude Code CLI

**形态**：终端里的 `claude`，MCP 分三个作用域。

**MCP 文件与作用域**（官方原文对照）

| 作用域 | 存在哪 | 共享 |
|---|---|---|
| local（默认） | `%USERPROFILE%\.claude.json` 里 `projects.<项目路径>.mcpServers` | 否 |
| project | `<项目>\.mcp.json`，顶层 `mcpServers` | 是（可提交 git） |
| user | `%USERPROFILE%\.claude.json` 顶层 `mcpServers` | 否，但所有项目生效 |

**片段（形态 A）** —— 项目级 `.mcp.json`：

```json
{
  "mcpServers": {
    "comfyui-canvas": {
      "type": "stdio",
      "command": "node",
      "args": ["F:/DSH-skills/plugins/dsh-comfyui-canvas-control/mcp/server.mjs"]
    }
  }
}
```

命令行等价物（推荐）：

```text
claude mcp add --scope user comfyui-canvas -- node F:/DSH-skills/plugins/dsh-comfyui-canvas-control/mcp/server.mjs
```

形态 B（远程 HTTP MCP，无 Node 依赖）：`claude mcp add --transport http comfyui-canvas http://127.0.0.1:8188/dsh-bridge/mcp`（先确认 `GET /dsh-bridge/info` 的 `mcpPath`）

**坑**

- **有 `url` 就必须有 `type`**。官方明确：无 `type` 的条目按 stdio 读，「有 url 没 type」会被判配置错误并跳过，报错大意 `has a "url" but no "type"; add "type": "http"`。
- 项目级 `.mcp.json` 首次使用要交互批准，不是写完就自动信任。
- 本机 `.claude.json` 现成写法是 `command: "cmd"` + `args: ["/c", ...]`，可照抄这个形状。

**技能**：`%USERPROFILE%\.claude\skills\<技能名>\SKILL.md`（个人级）、`<项目>\.claude\skills\<技能名>\SKILL.md`（项目级）、以及插件/企业托管目录。本机 `~/.claude/skills/graphflow` 即个人级实例。

**生效**：不需要重启；新会话即生效。

**证据**
- 官方：<https://code.claude.com/docs/en/mcp>（三作用域、`~/.claude.json`、`.mcp.json`、`url` 无 `type` 报错）
- 官方：<https://code.claude.com/docs/en/skills>（`~/.claude/skills`、`.claude/skills`）
- 实测：`~/.claude.json` 顶层 `mcpServers` 有 `graphflow`（`cmd` + `/c` + `npx`）与 `memory`（`"type":"stdio"`）；`~/.claude/skills/` 存在。

**核实级别**：**已核实**；片段 **可用（服务端实测）**。

---

### 2.3 ChatGPT（Connectors / 开发者模式）

**形态**：SaaS。**没有本地配置文件**，不存在「往某个 json 里写 command」这条路。

**两条入口，官方文档都还在**

1. **现行 Plugins 路径**（help.openai.com 2026 版）：`chatgpt.com/plugins` → 加号 → **Add custom MCP server** → 名称/描述 → Connection 选 **URL**（要带 `/mcp`）或 **Secure MCP Tunnel** → 鉴权 → 确认风险提示 → Create as a plugin。
2. **旧的开发者模式路径**：Settings → Connectors → Advanced → 打开 Developer mode，再建连接器。第三方教程仍在传这条，但官方现行文档已改成 Plugins 入口。

**片段**：没有 JSON 可贴，能填的只有一个 URL：

```text
https://<你的公网域名>/mcp
```

本地 stdio 怎么办：**Secure MCP Tunnel**。官方原文允许 tunnel 去连「已配置的 stdio 或 HTTP MCP server」——ChatGPT 自己不 spawn 子进程，stdio 必须由隧道客户端在本机代跑。

**技能**：ChatGPT 有 Skills（OpenAI Academy 官方教程：对话里让 ChatGPT 生成草稿 → 安装；或上传包含 `SKILL.md` 的文件夹）。没有本机目录。

**生效**：不涉及重启；改完元数据在 Plugins 页点 **Refresh**，并**开新会话**。

**证据**
- 官方：<https://developers.openai.com/plugins/deploy/connect-chatgpt>（Add custom MCP server、URL 必须 `/mcp`、Secure MCP Tunnel 可接 stdio/HTTP）
- 官方：<https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt>（现行 Plugins 入口与风险确认）
- 官方：<https://openai.com/zh-Hans-CN/academy/skills/>（Skills 创建/安装/共享）

**核实级别**：入口与传输方式 **已核实**；本包在 ChatGPT 里 **不可直连**（需隧道），未做。

---

### 2.4 Antigravity（Google）

**形态**：App / CLI / IDE 三形态共用一套 `mcp_config.json` 结构。

**MCP 文件**

```text
全局：%USERPROFILE%\.gemini\config\mcp_config.json
工作区：<工作区>\.agents\mcp_config.json
插件：<plugin-root>\mcp_config.json
```

**格式**：JSON，顶层 `mcpServers`；**二选一**的传输字段——本地 `command`（+`args`/`env`/`cwd`），远程 `serverUrl`（也接受 `url` + `headers`）。没有 `type` 字段这一说，靠字段名区分。

**片段（待验证：本客户端未装，无法点通）**

```json
{
  "mcpServers": {
    "comfyui-canvas": {
      "command": "node",
      "args": ["F:/DSH-skills/plugins/dsh-comfyui-canvas-control/mcp/server.mjs"],
      "env": {
        "COMFYUI_BASE_URL": "http://127.0.0.1:8188"
      },
      "timeoutSeconds": 600
    }
  }
}
```

**坑**

- 社区反馈：往 `mcp_config.json` 塞 `"type"` 字段会被拒（Google 官方论坛帖）。按官方 schema 只用 `command` / `serverUrl`。
- 默认 **lazy 加载**：schema 缓存到 `~/.gemini/antigravity/mcp/<server>/<tool>.json`（CLI 是 `~/.gemini/antigravity-cli/mcp/...`），agent 通过 `call_mcp_tool` 间接调用。想直接进系统提示就加 `"eager": true`。
- 默认超时「连接 5 分钟 / 每次调用 3 分钟」，慢启动服务要显式给 `timeoutSeconds`。
- 可用 `agy mcp` 子命令增删，或 CLI 里 `/mcp` 面板 Restart / Disable。

**技能**：全局 `%USERPROFILE%\.gemini\config\skills\<技能名>\SKILL.md`；工作区 `.agents\skills\`（官方说默认 `.agents/skills`，仍兼容旧 `.agent/skills`）。App 里也可 Customizations → Skills 上传。

**生效**：官方没写「必须重启」。CLI 有 `/mcp` 面板 Restart；App/IDE 改完重启会话或应用最稳。

**证据**
- 官方：<https://antigravity.google/docs/mcp/>（两份 `mcp_config.json`、`mcpServers` schema、`command`/`serverUrl`、lazy/eager、timeout）
- 官方：<https://antigravity.google/docs/skills/>（`.agents/skills`、`SKILL.md` frontmatter）
- 官方 FAQ：<https://antigravity.google/docs/migration/workflows-to-skills/>（全局技能 `~/.gemini/config/skills/<name>/SKILL.md`）
- 社区：<https://discuss.ai.google.dev/t/mcp-config-json-wont-accept-type-field/120831>（`type` 字段被拒）

**核实级别**：路径与 schema **已核实（官方）**；客户端 **未装，未点通**。

---

### 2.5 ZCode（智谱）

**形态**：ZCode Agent 的开发环境（桌面 + CLI），设置页叫「MCP 服务器」。

**MCP 文件**

```text
用户：%USERPROFILE%\.zcode\cli\config.json      → 键 mcp.servers
工作区：<项目>\.zcode\config.json               → 键 mcp.servers
兼容：%USERPROFILE%\.agents\mcp.json            → 键 mcpServers
兼容：<项目>\.agents\mcp.json                   → 键 mcpServers
```

**格式**：JSON。注意 **主配置不是 `mcpServers` 而是 `mcp.servers`**，只有 `.agents/mcp.json` 才用通用 `mcpServers`。同一作用域里 `.zcode` 只要有任意服务器，`.agents/mcp.json` 就**整体被忽略**（不合并）。

**片段（待验证：本机已装 ZCode，但未在端内点通）**

```json
{
  "mcp": {
    "servers": {
      "comfyui-canvas": {
        "command": "node",
        "args": ["F:/DSH-skills/plugins/dsh-comfyui-canvas-control/mcp/server.mjs"],
        "env": {
          "COMFYUI_BASE_URL": "http://127.0.0.1:8188"
        }
      }
    }
  }
}
```

**坑**

- 停用不是删条目，而是写 `"enabled": false`；不写视为启用。
- **工作区作用域的服务器必须先「信任」才会连接**（防止仓库里的配置自动执行命令）。用户级与插件级不需要。
- 配置改过后要重新信任（信任绑定当时那份内容）。
- 生效时机：新会话直接吃到；已打开的会话发 `/reload`。所以「改完必须重启」是错的，重启只是 `/reload` 的粗暴替代。
- 设置页支持 `{"server-name": {...}}` 与 `{"mcpServers": {...}}` 两种粘贴结构，但落盘统一写成 `mcp.servers`。

**技能**：`%USERPROFILE%\.zcode\skills\<技能名>\SKILL.md`（用户级）、`<项目>\.zcode\skills\<技能名>\SKILL.md`（项目级），兼容 `.agents/skills`。`SKILL.md` 必须有 `name` + `description`；`name` 只能小写字母/数字/连字符；`description` ≤1024 字符。设置页「技能」可刷新/启用/停用。

**证据**
- 官方：<https://zcode.z.ai/cn/docs/mcp-services>（两份 config.json 的 `mcp.servers`、`.agents/mcp.json` 兼容与优先级、`enabled:false`、工作区信任、`/reload`）
- 官方：<https://zcode.z.ai/cn/docs/skill>（两处 skills 目录、frontmatter 规则）
- 实测：`~/.zcode/cli/config.json` 内容为 `{"mcp":{"servers":{"graphflow":{...}}}}`；`~/.zcode/skills/graphflow` 存在；`~/.zcode/AGENTS.md` 存在。
- 旁证：<https://github.com/zai-org/feedback/issues/139>（`enable`/`enabled` 字段混淆的 bug 报告）

**核实级别**：**已核实（官方 + 本机文件一致）**；客户端点通 **未做**。

---

### 2.6 Kimi（Kimi Code）

**形态**：Kimi Code 是 Kimi 的编程 agent（CLI + 桌面端），两者共用同一套 MCP 配置。**不是**「Kimi 智能助手」那个聊天桌面端。

**MCP 文件**

```text
用户：%USERPROFILE%\.kimi-code\mcp.json
项目：<项目>\.kimi-code\mcp.json
```

可用 `KIMI_CODE_HOME` 改家目录；旧版 `kimi-cli` 资料里出现过 `~/.kimi/mcp.json`，那是更早的路径，当前文档写的是 `.kimi-code`。

**格式**：JSON，顶层 `mcpServers`。stdio 用 `command`/`args`；远程直接 `url`；旧 SSE 加 `"transport": "sse"`；可选 `"deferred": true` 按需加载；远程 stdio 可加 `environment_id`。

**片段（待验证：本机未装）**

```json
{
  "mcpServers": {
    "comfyui-canvas": {
      "command": "node",
      "args": ["F:/DSH-skills/plugins/dsh-comfyui-canvas-control/mcp/server.mjs"]
    }
  }
}
```

**坑**：同名 server 以项目级为准；`config.toml` 里**不放** MCP 声明（官方明确：MCP 写在 `mcp.json`，不在 `config.toml`）。

**技能**：`%USERPROFILE%\.kimi-code\skills\<技能名>\SKILL.md`（目录形式），也读 `%USERPROFILE%\.agents\skills`；项目侧 `.kimi-code/skills` 与 `.agents/skills`。扁平 `.md` 也能识别（文件名即技能名），同名时目录形式优先。CLI 可用 `--skills-dir` 追加目录。

**生效**：官方未写重启；配置在启动时读取，装完开新会话。

**证据**
- 官方：<https://www.kimi.com/code/docs/kimi-code-cli/customization/mcp.html>（`mcpServers`、stdio/url/sse、`deferred`、`environment_id`）
- 官方：<https://www.kimi.com/code/docs/kimi-code-cli/configuration/config-files.html>（`~/.kimi-code/mcp.json`，MCP 不在 `config.toml`）
- 官方：<https://www.kimi.com/code/docs/kimi-code-cli/customization/skills.html>（`$KIMI_CODE_HOME/skills`，默认 `~/.kimi-code/skills`）
- 官方：<https://www.kimi.com/code/docs/kimi-code-desktop/settings-and-extensions.html>（桌面端与 CLI 共用 `mcp.json`）
- 本机：**未安装**（`%USERPROFILE%\.kimi-code` 不存在；`%APPDATA%\Kimi` 只有 `logs`，是聊天客户端残留）

**核实级别**：路径与格式 **已核实（官方）**；客户端 **未装，未点通**。

---

### 2.7 千问（Qwen Code / 通义灵码）

先澄清对应关系，这里最容易配错：

- **Qwen Code**（`qwen`，npm 包 `@qwen-code/qwen-code`）：开源 CLI，Gemini CLI 路线。**本矩阵按它写配置**。
- **通义灵码 / Lingma**（现并入 Qoder CN 系列）：IDE 插件形态的商业产品，MCP 在 IDE 设置里配，与 Qwen Code 的 `settings.json` **不是一回事**。它的配置文件路径本次**未核实**。

#### 2.7.1 Qwen Code CLI

**MCP 文件**

```text
用户：%USERPROFILE%\.qwen\settings.json
项目：<项目>\.qwen\settings.json
```

**格式**：JSON，顶层 `mcpServers`（与其他设置项平级共存）。stdio 用 `command`/`args`/`env`/`cwd`/`timeout`/`trust`；远程 http 用 **`httpUrl`**（+`headers`），旧 SSE 用 **`url`**。

**片段（待验证：本机未装）** —— 合并进已有 `settings.json`，不要整个覆盖：

```json
{
  "mcpServers": {
    "comfyui-canvas": {
      "command": "node",
      "args": ["F:/DSH-skills/plugins/dsh-comfyui-canvas-control/mcp/server.mjs"],
      "timeout": 30000,
      "trust": false
    }
  }
}
```

**坑**：`trust: true` 会跳过工具调用确认，第一次接新服务别开。命令行 `qwen mcp add --scope user|project` 也能写。

**技能**：`%USERPROFILE%\.qwen\skills\<技能名>\SKILL.md`（个人）、`<项目>\.qwen\skills\<技能名>\SKILL.md`（项目），也读 `~/.agents/skills` 与 `.agents/skills`；同名时 `.qwen` 优先。`name` 必须是字符串且只含字母数字与 `_:.-`；`description` 必填。

**生效**：**要重启**。官方原文：若添加服务器前 Qwen Code 已在运行，需在同一项目中重启。

**证据**
- 官方：<https://qwenlm.github.io/qwen-code-docs/zh/users/features/mcp/>（`~/.qwen/settings.json`、`.qwen/settings.json`、`mcpServers`、`httpUrl`/`url`、重启要求）
- 官方：<https://qwenlm.github.io/qwen-code-docs/zh/users/features/skills/>（`~/.qwen/skills/`、`.qwen/skills/`、`.agents/skills` 回退、frontmatter 校验）
- 本机：**未安装**（`%USERPROFILE%\.qwen` 不存在）

#### 2.7.2 通义灵码

**格式**：IDE 内配置（设置里添加 MCP 服务 / 从魔搭 MCP 广场导入），不是 JSON 文件直写。
**路径**：**未核实**。没有找到官方公布的配置文件路径，本机也无安装痕迹（无 `.lingma` 一类目录）。
**技能**：未核实。
**证据**：<https://help.aliyun.com/zh/lingma/guide-for-using-mcp>（阿里云官方 MCP 配置指南）。

**核实级别**：Qwen Code **已核实**（本机未装）；通义灵码 **只核实到「支持 MCP、在 IDE 内配置」，文件路径未核实**。

---

### 2.8 Trae（字节）

**形态**：IDE。国际版 Trae 与国内版 Trae CN 是两个安装，配置目录名不同。

**MCP 文件**

```text
项目级：<项目>\.trae\mcp.json
全局：%APPDATA%\Trae\User\mcp.json
      %APPDATA%\Trae CN\User\mcp.json        （国内版）
```

项目级 `.trae/mcp.json` 是官方文档明写的；全局那份是**本机实测**到的（官方文档只描述「Settings → MCP 添加」，没写全局文件名）。判定它是 Trae 自己文件的依据：Trae CN 那份里带 `"fromGalleryId": "byted-mcp-volcengine.3rd_party_mcp_server_puppeteer"`，这是 Trae 内置市场写入的字段。

**格式**：JSON，顶层 `mcpServers`；stdio `command`/`args`/`env`；支持 `${workspaceFolder}` 变量。

**片段（待验证：本机已装 Trae CN，但未在端内点通）**

```json
{
  "mcpServers": {
    "comfyui-canvas": {
      "command": "node",
      "args": ["F:/DSH-skills/plugins/dsh-comfyui-canvas-control/mcp/server.mjs"],
      "env": {},
      "cwd": "${workspaceFolder}"
    }
  }
}
```

**坑**：带 `fromGalleryId` 的条目是从市场装的，手改容易和 UI 状态打架——新加的自定义条目别抄这个字段。Trae 的 MCP 面板支持「Raw Config (JSON)」整段粘贴，比手改文件省事。

**技能**：全局 `%USERPROFILE%\.trae\skills\<技能名>\SKILL.md`（官方明写：Windows 是 `%userprofile%/.trae/skills`）；项目 `.trae\skills\`。官方另说可装到 `.agents/skills/`。UI 里是「设置 → 规则和技能 → 技能」，可上传 `SKILL.md` 或含 `SKILL.md` 的 ZIP。

**生效**：官方未写必须重启；MCP 面板添加后列表即时更新。手改文件后建议重开面板/窗口（**未核实**）。

**证据**
- 官方：<https://docs.trae.ai/ide/add-mcp-servers>（项目根 `.trae/` 下建 `mcp.json`、`mcpServers`、Raw Config 粘贴）
- 官方：<https://docs.trae.ai/ide/model-context-protocol>（MCP 概览）
- 官方：<https://docs.trae.ai/ide/skills>（`.trae/skills/` 项目级；`%userprofile%/.trae/skills` 全局；`.agents/skills`）
- 实测：`%APPDATA%\Trae\User\mcp.json`（`mcpServers` → graphflow）与 `%APPDATA%\Trae CN\User\mcp.json`（Puppeteer + graphflow，含 `fromGalleryId`）均存在；`~/.trae/skills/graphflow` 存在；`Trae CN` 有程序目录。

**核实级别**：项目级路径 **已核实（官方）**；全局路径 **已核实（本机实测，官方未写）**；客户端点通 **未做**。

---

### 2.9 WorkBuddy（腾讯）

**形态**：桌面 Agent（连接器体系）+ WorkBuddy Code CLI（`codebuddy`）。两个形态的配置**不共用**。

#### 2.9.1 桌面端

**入口**：左侧导航「连接器」→ 右上「自定义连接器」→ 按引导填 MCP 连接器。官方文档把它描述为 UI 流程，没有公布落盘文件路径。

**要填的字段**（自定义连接器表单，等价于形态 A）：

```text
命令：node
参数：F:/DSH-skills/plugins/dsh-comfyui-canvas-control/mcp/server.mjs
环境变量：COMFYUI_BASE_URL=http://127.0.0.1:8188
```

**没有官方 JSON 路径可贴**。社区有两种说法，**都未核实**：

- `%USERPROFILE%\.workbuddy\mcp.json`（多篇腾讯云社区文章）
- `%USERPROFILE%\.workbuddy-ai\mcp.json`（第三方博客，且指出旧官方指南 404、5.9.4 版入口在「专家 · 技能 · 连接器」）

本机实测：`%USERPROFILE%\.workbuddy\` 下**没有** `mcp.json`，只有 `connectors\`、`plugins\`、`mcp-tool-list.json`（后者是工具清单缓存，`{version, entries}` 按 hash 分组，不是配置）。所以「路径存在与否」，本机给不出正面证据。

**技能**：桌面端技能目录**未核实**。本机 `~/.workbuddy/skills\` 里只有两个迁移标记 json（`.disable_to_model_invocation_migration.json`、`.model_invocation_to_override_migration.json`），没有实际技能结构可佐证。

#### 2.9.2 WorkBuddy Code CLI

**MCP 文件**：`%USERPROFILE%\.codebuddy\mcp.json`（全局），项目级 `.codebuddy\mcp.json`；`settings.json` 与 `skills/` 同目录。

**格式**：JSON，`mcpServers`；`type` 取 `stdio`/`http`/`sse`；stdio 用 `command`/`args`/`env`；远程用 `url`/`headers`。

**片段（待验证：本机 CLI 未配置）**

```json
{
  "mcpServers": {
    "comfyui-canvas": {
      "type": "stdio",
      "command": "node",
      "args": ["F:/DSH-skills/plugins/dsh-comfyui-canvas-control/mcp/server.mjs"]
    }
  }
}
```

**技能**：`%USERPROFILE%\.codebuddy\skills\`（官方目录结构说明里有 `skills/`、`rules/`、`agents/`）。

**生效**：官方未写重启；CLI 用 `codebuddy mcp list` 核对是否读到。

**证据**
- 官方：<https://www.workbuddy.ai/docs/zh/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Connector>（连接器 + 自定义连接器 UI 路径）
- 官方：<https://www.workbuddy.ai/docs/zh/cli/mcp>（`mcpServers`、`type: stdio|http|sse`、`codebuddy mcp add`）
- 官方：<https://www.workbuddy.ai/docs/zh/cli/codebuddy-dir>（`~/.codebuddy/` 目录树含 `mcp.json`、`skills/`、`rules/`）
- 实测：`~/.workbuddy`（settings.json、mcp-tool-list.json、connectors、plugins、skills）存在但无 `mcp.json`；`~/.codebuddy` 只有 `diagnostics`、`logs`。

**核实级别**：CLI 侧 **已核实**；桌面端 **仅核实到 UI 入口，文件路径未核实**；均未点通。

---

### 2.10 MiniMax（MiniMax Code）

先澄清产品：这里说的是 **MiniMax Code**（`agent.minimax.io`，桌面 Agent + `mcode` CLI）。不是海螺 AI 网页端，也不是本机装的旧「MiniMax Agent」桌面端。

#### 2.10.1 桌面端 / Agent

**入口**：插件管理 → **MCP Servers** → 新建（表单）或 JSON 粘贴。支持粘贴单条服务器，或整段含 `mcpServers` 的对象。

**文件**：官方原话是「MCP 配置存在本机，手动编辑的常见位置是 MiniMax Code 本地数据目录下的 `mcp.json`，例如 `~/.minimax/mcp.json`」。注意这是**举例**，不是硬承诺；以端内显示为准。

**格式**：JSON，`mcpServers`；`type` 取 `stdio`/`http`/`streamable-http`/`sse`；公共字段 `enabled`、`description`、`timeout`。

**片段（待验证：本机未装 MiniMax Code）**

```json
{
  "mcpServers": {
    "comfyui-canvas": {
      "type": "stdio",
      "command": "node",
      "args": ["F:/DSH-skills/plugins/dsh-comfyui-canvas-control/mcp/server.mjs"],
      "enabled": true,
      "description": "ComfyUI live canvas control"
    }
  }
}
```

**坑**：插件包里分发的 `*.mcp.json` 只支持 `stdio`/`streamable-http`/`sse`，**不支持 `http` 别名**——要发布成插件就用 `streamable-http`。

#### 2.10.2 mcode CLI

**数据目录**：`%USERPROFILE%\.minimax`（可用 `MINIMAX_DATA_DIR` 改，`MAVIS_DATA_DIR` 是兼容回退）。运行配置是 `<data-dir>\config.yaml`；MCP 与技能在 TUI 里用 `/mcp`、`/skills` 检索。

**技能**：官方只说 data dir 里存放「配置、会话、日志、插件、技能」；**具体 skills 子目录名未核实**。

**生效**：官方未写重启；`/mcp` 面板可测连接、启停。

**证据**
- 官方：<https://agent.minimax.io/docs/code/agents/mcp.md>（MCP Servers 入口、`~/.minimax/mcp.json`、四种传输、插件 `*.mcp.json` 限制）
- 官方：<https://agent.minimax.io/docs/cli/configuration.md>（data dir `~/.minimax`、`config.yaml`、`/mcp` `/skills`）
- 实测：`%APPDATA%\MiniMax\minimax-agent-cn-config.json` 显示工作目录 `C:\Users\...\.minimax-agent-cn\projects`——这是**旧 MiniMax Agent 桌面端**，与 MiniMax Code 不是同一产品；`~/.minimax` 不存在。

**核实级别**：**已核实（官方）**，但 `mcp.json` 路径属官方举例；客户端未装，未点通。

---

## 3. 通用结论

### 3.1 三类客户端

| 类别 | 客户端 | 含义 |
|---|---|---|
| **能直接跑本地 stdio** | Claude Desktop、Claude Code、Antigravity、ZCode、Kimi Code、Qwen Code、Trae、WorkBuddy Code CLI、MiniMax Code | 配置里写 `command` + `args`，客户端自己 spawn 子进程；形态 A 直接可用 |
| **只接受远程 URL** | ChatGPT | 必须公网 HTTPS（`/mcp`）或 Secure MCP Tunnel；**不能**直接写 `node ...` |
| **桌面端只有 UI、没有公开文件路径** | WorkBuddy 桌面端、（Claude Desktop 的远程连接器） | 只能按界面填，别猜文件 |
| **根本不支持 MCP** | 本次 9 个里没有 | 通义灵码也支持 MCP，只是走 IDE 设置 |

### 3.2 键名并不统一

| 键名 | 出现在 |
|---|---|
| `mcpServers` | Claude Desktop、Claude Code、Antigravity、Kimi Code、Qwen Code、Trae、WorkBuddy CLI、MiniMax Code、ZCode 的 `.agents/mcp.json` |
| `mcp.servers` | ZCode 主配置（`~/.zcode/cli/config.json`、`<项目>/.zcode/config.json`） |
| `[mcp_servers.*]`（TOML） | 不在本次范围，但本机 `.codex/config.toml` 就是这个形状 |
| 无文件、纯 UI | ChatGPT、WorkBuddy 桌面端、通义灵码 |

### 3.3 传输字段的方言

- 本地：`command` + `args` + `env` 几乎通用；Antigravity 额外有 `cwd`、`timeoutSeconds`、`enabledTools`；Qwen 用 `timeout`/`trust`；MiniMax 用 `timeout`/`enabled`/`description`。
- 远程：Claude Code 必须 `type` + `url`；Antigravity 用 `serverUrl`（或 `url`）；Qwen 用 `httpUrl`（http）/ `url`（sse）；Kimi 用 `url`，旧 SSE 配 `transport: "sse"`；ZCode 用 `type` + URL；MiniMax 用 `type: "streamable-http" | "sse"` + `url`；WorkBuddy CLI 用 `type` + `url`。
- **没有一种写法能通吃**。复制粘贴时必须按目标客户端的键名改，尤其是 `mcp.servers` 与 `mcpServers` 这一对。

### 3.4 技能生态的两派

- **目录派**：Claude Code、Antigravity、ZCode、Kimi Code、Qwen Code、Trae、WorkBuddy CLI —— 都是「一个目录 + `SKILL.md`」，路径规律是 `.<client>/skills/<name>/SKILL.md`，且越来越多客户端同时读 `.agents/skills`。
- **上传派**：Claude Desktop、ChatGPT —— 只能通过界面装（ZIP 或文件夹），没有可直写的本机目录。

对本包的意义：技能母版是 `skill/comfyui-canvas-control/SKILL.md`，铺到目录派客户端就是复制到各自的 `skills/` 下。但要注意**工具数量对不上**：DSH 形态注册 41 个工具，MCP 形态暴露 36 个（34 个同名 + `comfyui_doctor` + `comfyui_raw_command`）。技能里提到、但 MCP 形态没有的工具，agent 会调不到；给非 DSH 客户端用时，先按 `mcp/README.md` 的工具清单核一遍。

### 3.5 一句话选型

- 只想今天就用上：**DSH 原生安装**（`dsh plugin add`），41 工具齐全，技能自动同步。
- 想在别的客户端里用：用**形态 A**（`node .../mcp/server.mjs`），优先 Claude Code / ZCode / Antigravity / Qwen Code / Trae —— 文件位置明确、stdio 直连、技能同构。
- 想在 ChatGPT 里用：先解决公网暴露（或 Secure MCP Tunnel），否则连配置这一步都到不了。

---

## 4. 本机环境实况

### 4.1 有什么

| 客户端 | 本机证据 | 判定 |
|---|---|---|
| Claude Desktop | `%APPDATA%\Claude\claude_desktop_config.json`（`mcpServers` → premiere-pro，stdio） | 配置在；`%LOCALAPPDATA%\AnthropicClaude` 不存在 → 程序目录缺失，**无法启动实测** |
| Claude Code | `%USERPROFILE%\.claude.json`（顶层 `mcpServers`：graphflow、memory）、`.claude\settings.json`、`.claude\skills\graphflow` | **已装、有真实 MCP 条目** |
| Trae CN | `%APPDATA%\Trae CN\User\mcp.json`、`%APPDATA%\Trae\User\mcp.json`、`~/.trae/skills/graphflow`、`%LOCALAPPDATA%\Programs\Trae CN` | **已装（国内版）**；国际版只有配置目录残留 |
| ZCode | `~/.zcode/cli/config.json`（`mcp.servers`）、`~/.zcode/skills/graphflow`、开始菜单 `ZCode.lnk` | **已装** |
| WorkBuddy | `~/.workbuddy\settings.json`、`mcp-tool-list.json`、`connectors\`、`plugins\`、`skills\` | 数据目录在；程序未出现在 `Programs` 列表 → 桌面端能否启动 **未确认** |
| Kimi 智能助手 | `%APPDATA%\Kimi\logs`、`%LOCALAPPDATA%\Programs\Kimi 智能助手` | 装的是**聊天客户端**，不是 Kimi Code |
| MiniMax | `%APPDATA%\MiniMax\minimax-agent-cn-config.json`（工作目录 `~/.minimax-agent-cn/projects`） | 装的是**旧 MiniMax Agent 桌面端**，不是 MiniMax Code |
| Cursor | `~/.cursor\mcp.json`（`mcpServers`）、`~/.cursor\skills\graphflow` | 已装（不在本次 9 个范围） |
| Codex CLI | `~/.codex\config.toml`（`[mcp_servers.*]`） | 已装（不在本次 9 个范围） |

### 4.2 缺什么

| 客户端 | 缺失证据 |
|---|---|
| Antigravity | `%USERPROFILE%\.gemini` 不存在；程序列表无 |
| ChatGPT 桌面端 | 未安装；网页端无法从本机文件验证 |
| Kimi Code | `%USERPROFILE%\.kimi-code` 不存在 |
| Qwen Code | `%USERPROFILE%\.qwen` 不存在 |
| 通义灵码 | 无 `.lingma` 类目录 |
| WorkBuddy Code CLI | `~/.codebuddy` 只有 `diagnostics`、`logs`，无 `mcp.json`、无 `skills` |
| MiniMax Code | `%USERPROFILE%\.minimax` 不存在；装的是旧 Agent |
| Trae（国际版） | 只有 `%APPDATA%\Trae\User\mcp.json` 数据，程序目录只有 `Trae CN` |

### 4.3 为什么验收只能做到「配置写入正确 + MCP 协议探针」

三个原因，按硬度排序：

1. **9 个客户端里 6 个本机完全没装**（Antigravity、ChatGPT 桌面、Kimi Code、Qwen Code、通义灵码、MiniMax Code），另加 Claude Desktop **只有配置文件、没有程序目录**。没装就无法「点通」，只能对照官方文档核键名。
2. **MCP 连上也不等于能操控画布**。真实链路是：客户端 → MCP（stdio 或远程 HTTP）→ `http://127.0.0.1:8188/dsh-bridge/*` → 已装桥接节点的 ComfyUI 前端 → LiteGraph。客户端配置只覆盖第一段。ComfyUI 是否在线、页面是否开着、桥接版本是否匹配、`baseUrl` 是否可达，都不在配置文件里。形态 A（绝对路径 + `node`）还会在两类地方翻车：GUI 客户端不继承 PATH、Windows 路径转义。
3. **多页面会互相干扰**。桥接按 `client_id` 派发命令，两个前端同时连着同一张画布时结果会被抢。所以「每装一个客户端就点一遍」本身会制造误判；必须用 `targetClientId` 定点。

因此可交付的验收边界是：

- **A 档（可做，已做）**：配置文件位置、键名、JSON 合法性；本机真实文件作为格式基准（`~/.claude.json`、`~/.zcode/cli/config.json`、两处 Trae `mcp.json`、`%APPDATA%\Claude\claude_desktop_config.json`）。
- **B 档（可做，已做）**：对 `mcp/server.mjs` 做 stdio 探针（`server/discover` / 旧 `initialize` / `tools/list`），核对 serverInfo、36 工具、双时代版本、-32022 与多页面 targetClientId；`node mcp/selftest.mjs` 与 `node test/verify-cli.mjs` 全绿。这验证「进程能被拉起、协议能对上、工具表完整」，不验证客户端 UI。
- **C 档（本机做不到）**：9 个客户端逐个点通并实拍。缺 6 个客户端，做不到就写做不到。

---

## 5. 未核实清单

把不确定的东西集中列出，避免混在正文里被当成事实。

| # | 事项 | 现状 | 为什么不编 |
|---|---|---|---|
| 1 | WorkBuddy **桌面端** MCP 配置文件路径 | 官方只给 UI；社区有 `~/.workbuddy/mcp.json` 与 `~/.workbuddy-ai/mcp.json` 两种说法；本机无该文件 | 说法冲突且官方未公布；写错会让用户改一个没人读的文件 |
| 2 | WorkBuddy 桌面端技能目录 | 本机 `~/.workbuddy/skills` 只有迁移标记，无技能结构 | 没有可佐证的真实目录 |
| 3 | 通义灵码 MCP 配置文件路径与技能目录 | 只确认「IDE 内配置、支持 MCP」 | 阿里云文档描述的是操作流程，未给文件路径 |
| 4 | MiniMax Code 的 skills 子目录名 | 官方只说 data dir 存 skills | 未给确切子目录 |
| 5 | MiniMax Code `mcp.json` 是否唯一权威位置 | 官方措辞是「常见位置，例如 `~/.minimax/mcp.json`」 | 「例如」不等于承诺 |
| 6 | Trae 全局 `mcp.json` 的官方路径 | 本机实测存在且内容像 Trae 自己写的，但官方文档只写项目级 `.trae/mcp.json` | 实测能证明「文件在」，不能证明「官方推荐改这个」 |
| 7 | Trae 改完文件是否必须重启 | 官方未写 | 不猜 |
| 8 | Kimi Code 是否需要重启 | 官方只写启动时读取 | 不猜 |
| 9 | Antigravity 改文件后是否必须重启 | 官方只提供 Restart 操作，未写强制重启 | 不猜 |
| 10 | Claude Desktop 是否还装有程序本体 | 有配置、无程序目录 | 只能写「配置文件在、程序不在」 |
| 11 | 各客户端对 2.0 远程 HTTP MCP 的具体字段支持 | 只验证了 `GET /dsh-bridge/info` 的 stdio 侧与协议规范 | 未在 9 个客户端里逐个点通远程 URL，字段方言按各自官方文档，不猜 |
| 12 | 各客户端是否接受「`node` + 本机绝对路径」 | 只在服务端侧验证了握手，客户端侧未逐一点通 | 6 个客户端没装，点不了 |

---

## 6. 参考链接

官方文档（按引用顺序）：

- MCP 本地服务器接入（Claude Desktop 路径/重启）：<https://modelcontextprotocol.io/docs/2026-07-28/develop/connect-local-servers>
- Claude Code MCP：<https://code.claude.com/docs/en/mcp>
- Claude Code Skills：<https://code.claude.com/docs/en/skills>
- Claude Skills 使用说明：<https://support.claude.com/en/articles/12512180-use-skills-in-claude>
- ChatGPT 自定义 MCP 连接：<https://developers.openai.com/plugins/deploy/connect-chatgpt>
- ChatGPT 连接器帮助：<https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt>
- ChatGPT Skills（OpenAI Academy）：<https://openai.com/zh-Hans-CN/academy/skills/>
- Antigravity MCP：<https://antigravity.google/docs/mcp/>
- Antigravity Skills：<https://antigravity.google/docs/skills/>
- Antigravity 工作流迁移（全局技能路径）：<https://antigravity.google/docs/migration/workflows-to-skills/>
- ZCode MCP：<https://zcode.z.ai/cn/docs/mcp-services>
- ZCode Skill：<https://zcode.z.ai/cn/docs/skill>
- Kimi Code MCP：<https://www.kimi.com/code/docs/kimi-code-cli/customization/mcp.html>
- Kimi Code 配置文件：<https://www.kimi.com/code/docs/kimi-code-cli/configuration/config-files.html>
- Kimi Code Skills：<https://www.kimi.com/code/docs/kimi-code-cli/customization/skills.html>
- Kimi Code 桌面端设置：<https://www.kimi.com/code/docs/kimi-code-desktop/settings-and-extensions.html>
- Qwen Code MCP：<https://qwenlm.github.io/qwen-code-docs/zh/users/features/mcp/>
- Qwen Code Skills：<https://qwenlm.github.io/qwen-code-docs/zh/users/features/skills/>
- 通义灵码 MCP：<https://help.aliyun.com/zh/lingma/guide-for-using-mcp>
- Trae 添加 MCP：<https://docs.trae.ai/ide/add-mcp-servers>
- Trae MCP 概览：<https://docs.trae.ai/ide/model-context-protocol>
- Trae Skills：<https://docs.trae.ai/ide/skills>
- WorkBuddy 连接器：<https://www.workbuddy.ai/docs/zh/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Connector>
- WorkBuddy / CodeBuddy CLI MCP：<https://www.workbuddy.ai/docs/zh/cli/mcp>
- CodeBuddy 目录结构（含 `mcp.json`、`skills/`）：<https://www.workbuddy.ai/docs/zh/cli/codebuddy-dir>
- MiniMax Code MCP：<https://agent.minimax.io/docs/code/agents/mcp.md>
- MiniMax Code CLI 配置：<https://agent.minimax.io/docs/cli/configuration.md>

社区材料（只作旁证，不作配置依据）：

- Antigravity `type` 字段被拒：<https://discuss.ai.google.dev/t/mcp-config-json-wont-accept-type-field/120831>
- ZCode `enable`/`enabled` 字段问题：<https://github.com/zai-org/feedback/issues/139>
- WorkBuddy 自定义连接器与文件路径（第三方，说法冲突）：<https://www.atlascloud.ai/zh/blog/tips/workbuddy-mcp>

---

## 7. 证据分级说明

- **实测**：本机存在该文件，且本文引用了真实内容/结构。证明「在这台机器上成立」，不证明「官方推荐这么写」。
- **官方**：官方文档页面原文。证明「这样写是支持的行为」，不证明「这台机器上跑得起来」。
- **社区**：第三方博客、论坛、GitHub issue。只用于补充现象（例如某字段有 bug），不作路径来源。
- **未核实**：三者都没有。本文一律显式标出，不填推测值。

变更本文件时请遵守同一规则：**新增一行，必须能回答「这条证据来自哪」**；答不上来就写「未核实」。

---

## 8. 本轮实测记录

环境：Windows，Node 版本以 `node --version` 为准；仓库 `F:\DSH-skills\plugins\dsh-comfyui-canvas-control`。

### 8.1 自测

```text
> node mcp/selftest.mjs
...
PASS  34/34 PASS, 0 FAIL / 全部通过 ✅

> node test/verify-cli.mjs
...
PASS  22/22 PASS, 0 FAIL / 全部通过 ✅
```

### 8.2 协议探针（stdio）

向 `node mcp/server.mjs` 的 stdin 写 JSON-RPC。现代客户端可跳过握手，直接带 `_meta` 调 `server/discover` 或 `tools/list`；旧客户端仍可用 `initialize`。

```text
> {"jsonrpc":"2.0","id":1,"method":"server/discover"}
{"jsonrpc":"2.0","id":1,"result":{"resultType":"complete","supportedVersions":["2024-11-05","2025-03-26","2025-06-18","2025-11-25","2026-07-28"],"capabilities":{"tools":{"listChanged":false}},"instructions":"…","ttlMs":0,"cacheScope":"public","_meta":{"io.modelcontextprotocol/serverInfo":{"name":"comfyui-canvas","version":"<pkg.version>"}}}}
> {"jsonrpc":"2.0","id":2,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"x","version":"0"}}}
{"jsonrpc":"2.0","id":2,"result":{"protocolVersion":"2025-11-25","serverInfo":{"name":"comfyui-canvas","version":"<pkg.version>"},"capabilities":{"tools":{"listChanged":false}},"instructions":"…","resultType":"complete","_meta":{"io.modelcontextprotocol/serverInfo":{…}}}}
> {"jsonrpc":"2.0","id":3,"method":"tools/list"}
{"jsonrpc":"2.0","id":3,"result":{"tools":[{"name":"comfyui_doctor",…}, …36 个…],"resultType":"complete"}}
[comfyui-canvas] stdin 已关闭，退出
[exit=0]
```

结论：**stdio 双时代握手、`server/discover`、serverInfo、工具表（36）均正常**；这验证的是服务端，不是任何客户端的 UI。

### 8.3 双端拆包状态

```text
> comfyui-canvas install --comfyui-dir <任意路径>
comfyui-canvas install 已退役
桥接节点与stdio/HTTP MCP 已拆成 ComfyUI 侧独立包。这个命令不再复制节点、
不写 custom_nodes/，也不会重启 ComfyUI —— 迁移由用户在 ComfyUI 侧执行一次。

> comfyui-canvas doctor   # 对 2.0 桥接
✓ 桥接版本 2.0.0 · 协议 2 · mcpPath /dsh-bridge/mcp
✓ 有 ComfyUI 页面连着   1 个前端
✓ MCP server 存在
```

即：**CLI 不再复制/包含节点，install 只给迁移说明；doctor 能识别 2.0 info**。这就是第 0 节结论的直接证据。
