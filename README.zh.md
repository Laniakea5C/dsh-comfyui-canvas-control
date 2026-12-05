# dsh-comfyui-canvas-control

<img align="right" src="assets/icon-180.png" width="96" alt="">

[![CI](https://github.com/Laniakea5C/dsh-comfyui-canvas-control/actions/workflows/ci.yml/badge.svg)](https://github.com/Laniakea5C/dsh-comfyui-canvas-control/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![DSH 工具](https://img.shields.io/badge/DSH_%E5%B7%A5%E5%85%B7-41-4f46e5)](#能力矩阵)
[![MCP 工具](https://img.shields.io/badge/MCP_%E5%B7%A5%E5%85%B7-36-0891b2)](#能力矩阵)
[![Node](https://img.shields.io/badge/node-%5E22.19%20%7C%7C%20%3E%3D24-339933)](package.json)

**同一张画布，两双手。** 你和你开着的那张 ComfyUI 图，由人和 agent 一起动手 —— 真正的
LiteGraph 编辑器、原来的面板、原来的快捷键，不换皮，也不在背后偷偷绕一圈 API JSON。
你拖一个节点，它把后面十个接好；它给节点改名，标签栏的标题当场就变。手感还是你的，
重复劳动归它，按机器的速度跑：读写活图、增删接线、调参、改标题、整理布局、开关工作流
标签、批量跑参、把成品图和视频取回来。

一份安装，三种用法：

| | 怎么用 | 拿到什么 |
|---|---|---|
| **A. DSH 插件** | 装进 DeepSeek Harness | 全部能力，**外加标签栏画布入口和侧边分屏画布** |
| **B. MCP 服务** | 任何 MCP 客户端指过来 | 全套画布操控 + 随包技能，**不需要装 DSH** |
| **C. CLI** | `npx` 一行命令 | 装桥接、写技能、生成客户端配置、体检 |

![分屏：左边画布右边对话，共用同一个 ComfyUI 前端](assets/screenshots/01-split-canvas-chat.png)

## 为什么做这个

现在多数「ComfyUI + agent」方案都是打后端 `/prompt`。生成够用，但它**看不见用户正在做什么**：
改不了节点名、接不了线、整理不了乱成一团的图，也回答不了「我现在开的这个工作流里有什么」。

这个项目走的是另一条路：一个很小的 ComfyUI 自定义节点往 ComfyUI **页面**里注入脚本，
页面把实时图结构上报给后端，agent 再顺着同一条管道把 LiteGraph 命令下发回去。
结果是 agent 能对你正在看的那张画布动手 —— 而且交还给你的图比它接手时更整齐。

## 快速开始

### A. 装成 DSH 插件

```bash
dsh plugin --profile desktop add dsh-comfyui-canvas-control
```

重启 DSH（客户端层是浏览器模块，刷新页面不够）。然后 设置 → **ComfyUI 画布** → 填 `baseUrl`
（默认 `http://127.0.0.1:8188`）。

拿到 41 个 `comfyui_*` 工具、一个标签栏画布、一个侧边分屏。随包技能会在插件加载时自动同步到
`~/.dsh/skills/comfyui-canvas-control/`，不用手动拷。

### B. 配成 MCP 服务（Claude / ChatGPT / Kimi / Trae / ZCode / 千问 / Antigravity / MiniMax…）

```bash
npx -y dsh-comfyui-canvas-control comfyui-canvas install   # 1. 装桥接
# 2. 重启 ComfyUI，然后在浏览器里打开 ComfyUI 页面
npx -y dsh-comfyui-canvas-control comfyui-canvas mcp --target claude-code --write
npx -y dsh-comfyui-canvas-control comfyui-canvas skill --target all
npx -y dsh-comfyui-canvas-control comfyui-canvas doctor    # 3. 全绿即可用
```

或者手写客户端配置：

```json
{
  "mcpServers": {
    "comfyui-canvas": {
      "command": "node",
      "args": ["<包所在路径>/mcp/server.mjs"],
      "env": { "COMFYUI_BASE_URL": "http://127.0.0.1:8188" }
    }
  }
}
```

9 个客户端的确切配置文件路径、格式和各自的坑，都在
**[docs/client-matrix.md](docs/client-matrix.md)**。特别提醒：**ZCode 用的是 `mcp.servers`
而不是 `mcpServers`**；ChatGPT 只接受远程 URL，不认本地 stdio。

### C. 用 CLI

```bash
npx dsh-comfyui-canvas-control comfyui-canvas list      # 支持的客户端与配置路径
npx dsh-comfyui-canvas-control comfyui-canvas doctor    # 体检，六项探针
npx dsh-comfyui-canvas-control comfyui-canvas --help    # 其余
```

## 能力矩阵

| 能力 | DSH 插件 | MCP | CLI |
|---|:--:|:--:|:--:|
| 读写当前活画布 | ✅ | ✅ | — |
| 增删节点、接线、断线 | ✅ | ✅ | — |
| 改参数、改节点名（能落盘） | ✅ | ✅ | — |
| 整理布局、网格、对齐 | ✅ | ✅ | — |
| 开关/切换/新建工作流标签 | ✅ | ✅ | — |
| 跑任务、批量扫参、取输出 | ✅ | ✅ | — |
| 把本地文件接到 Load 节点 | ✅ | ✅ | — |
| **应用里的标签栏画布入口** | ✅ | — | — |
| **侧边分屏画布面板** | ✅ | — | — |
| 随包 agent 技能 | 自动 | `skill` 子命令 | `skill` 子命令 |
| 安装 ComfyUI 桥接 | ✅ | — | ✅ |
| 读改写自定义节点源码 | ✅ | — | — |
| 重启 / 升级 ComfyUI | ✅ | — | — |

**所有形态共有的硬前提：ComfyUI 页面必须是开着的。** 桥接跑在那个页面里。把标签关了，
所有画布工具都会报 `no ComfyUI frontend has reported yet` —— 这是设计前提，不是 bug。

## 工作原理

```
你的 agent  ──►  MCP 服务 / DSH 宿主工具  ──►  ComfyUI  /dsh-bridge/*  ──►  页面脚本
 （任意客户端）      （36 或 41 个工具）          （自定义节点，39 条命令）      （LiteGraph）
```

自定义节点 `ComfyUI-DSH-Canvas` 在 ComfyUI 自己的 HTTP 服务下注册路由，并给页面注入脚本。
页面上报 `{nodes, workflow, prompt, clients}`，并向下执行命令。因为脚本跑在页面里，
它能调用前端自己的 store —— 这也是为什么它能通过应用自己的「新建工作流」动作开新标签，
而不是靠模拟点击。

两个真机调出来的、值得知道的行为：

- **节点标题只有走快照路径才能落盘。** 普通保存经过前端 `changeTracker`，它的序列化器对普通
  `LGraphNode` 短路，只写回 `pos`/`mode` —— 你设的标题会被静默丢掉。
  `comfyui_save_workflow_snapshot` 改为把完整的 `graph.serialize()` 发给一个专门的后端端点。
  磁盘上的字段真名是 `_state.last_serialization`（蛇形），而前端源码里读的是驼峰。
- **一个前端，不是两个。** 在 DSH 里，标签栏画布和分屏面板是同一个 iframe 的两个入口，
  那个 iframe 挂在 `document.body` 上；切换入口只是移动它，不会重新导航。修这个之前，
  两个入口会各自起一个 ComfyUI，两个 `client_id` 抢同一个命令目标。

## 安全与网络行为

- **只有两个网络目的地，都能交代清楚。**
  1. `http://127.0.0.1:8188`（你自己的 ComfyUI），每次工具调用都会访问 —— 这就是它的工作。
  2. `https://registry.npmjs.org/dsh-comfyui-canvas-control/latest` —— **只有**你在插件设置里
     点「检查更新」时发一次匿名 GET。除此之外没有别的。
- **没有静默自动更新。** 本包不会在后台下载或替换自己的代码。
- **没有安装脚本。** 没有 `preinstall` / `install` / `postinstall` / `prepare`。
- **不读取密钥。** 可选的桥接密钥只在本地做等值比较，不持久化、不写日志。
- **本地暴露面。** `/dsh-bridge/*` 默认无鉴权 —— 与 ComfyUI 自己的 `/prompt` 同一套信任模型。
  如果你把 ComfyUI 暴露到 `127.0.0.1` 之外，**务必设置桥接密钥**。详见 [SECURITY.md](SECURITY.md)。

## 环境要求

| | |
|---|---|
| Node | `^22.19.0 \|\| >=24.0.0` |
| ComfyUI | 近期版本均可；桥接是自定义节点，装完要重启 |
| DSH（仅形态 A） | `@deepseek-ai/dsh-tools` + `@deepseek-ai/schemastery`，版本见 `peerDependencies` |

| 平台 | Windows 与 macOS 是实测目标；Linux 除 `comfyui_reload` 外都可用 |

### 平台支持

插件本身没有平台门禁：`package.json` 里没有 `os` 字段，浏览器客户端里没有 `process.platform` 分支，
ComfyUI 桥接是纯 Python 且只做分隔符归一。真正按系统变化的是**别的 MCP 客户端把配置存在哪**，
所以由 `bin/paths.mjs` 选根目录，`test/verify-platform-paths.mjs` 把三个系统都锁住。

| | Windows | macOS | Linux |
|---|:--:|:--:|:--:|
| DSH 工具 | 41/41 | 40/41 | 40/41 |
| `comfyui_reload`（按端口找进程再杀掉） | ✅ | ✖ 自己重启 ComfyUI | ✖ 同上 |
| 画布标签页、分屏、技能、桥接、MCP 服务 | ✅ | ✅ | ✅ |
| `comfyui-canvas` CLI | ✅ 全部客户端 | ✅ 全部客户端 | ⚠ Claude Desktop 与 Trae 没有 Linux 版 |

`comfyui_reload` 是唯一的 Windows 专属工具。它靠 `netstat` + `taskkill` 定位进程，所以在其他系统上
**直接抛一句说明白的话**，不会做一半才失败。

**测试边界说实话**：各系统的路径差异是逐平台单测的，但整条链路只在 Windows 上端到端跑过。
macOS 的支持是「按构造正确」，不是「跑过 soak test」。那边要是坏了，那是 bug，值得报。

## 开发

```bash
npm run check   # 9 个 JS 入口逐个 node --check
npm test        # 49 + 53 + 49 + 38 + 30 + 24 = 243 项断言
node scripts/check-pack.mjs   # 28 项打包体检（体积、必备文件、不许有图片）
```

| 套件 | 锁死的是什么 |
|---|---|
| `test/verify-single-frame.mjs` | 共享 iframe 机制：切入口不重建、去抖、不出白页 |
| `test/verify-module-dom.mjs` | 把**真实的** `lib/client.js` 装进假 DOM，断言 `body` 里始终只有一个 iframe |
| `test/verify-skill-sync.mjs` | 随包技能同步的六个分支（安装/保持/更新/备份/缺件/无版本） |
| `test/verify-skill-coverage.mjs` | 工具↔技能对账：工具全覆盖、文档无自相矛盾、安装位逐字节一致 |
| `mcp/selftest.mjs` | 真 stdio 跑 MCP 协议对假 ComfyUI：版本协商、`not_found` 轮询、超时、无前端上报 |
| `test/verify-platform-paths.mjs` | 三系统的配置根目录：macOS 走 Application Support（绝不出现 AppData）、Windows 认 `%APPDATA%`、Linux 认 `$XDG_CONFIG_HOME`；本系统没有该客户端的构架时返回 null，而不是编一个像样的路径 |

CI 在 **ubuntu-latest 与 windows-latest** 双平台跑这些，外加打包体检。

## 目录结构

```text
lib/                    DSH 插件（宿主 41 工具 + 浏览器客户端）
comfyui-bridge/
  ComfyUI-DSH-Canvas/   ComfyUI 自定义节点（39 条命令 + 注入的页面脚本）
mcp/                    零依赖 MCP stdio 服务（36 工具）+ 自测
bin/cli.mjs             命令行：install / skill / mcp / doctor
skill/                  随包 agent 技能（SKILL.md + references + 脚本）
docs/client-matrix.md   9 个客户端的 MCP 配置矩阵，每行都标证据来源
assets/screenshots/     预览图（不进 npm 包）
test/                   DSH 侧四套断言
```

## 已知限制

- **页面必须开着。** 上面说过，这里再说一次，因为这是第一大咨询问题。
- **同时开多个 ComfyUI 标签时，命令投递会抢。** 非幂等操作（切换标签、关闭标签）
  应该显式传 `targetClientId`。
- **本仓库在市场里用 git 源收录**，不依赖 npm，所以不用 `npm install` 就能试。
- **不要同时启用本插件和上游 `dsh-comfyui-canvas`** —— 配置 id 不同不会互覆盖，但两边都注册
  `comfyui_*` 工具集和画布入口。
- **桥接目录名（`ComfyUI-DSH-Canvas`）是故意不改的**，这样装一次桥接两边插件都能用。

## 许可

MIT —— 见 [LICENSE](LICENSE)。派生自
[`dsh-comfyui-canvas`](https://cnb.cool/Loxi009/dsh-comfyui-canvas)（MIT）；署名与精确改动清单在
[NOTICE](NOTICE) 和 [CHANGELOG.md](CHANGELOG.md) 里。

*English docs: [README.md](README.md).*