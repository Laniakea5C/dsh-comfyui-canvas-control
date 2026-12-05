# dsh-comfyui-canvas-control

<img align="right" src="assets/icon-180.png" width="96" alt="">

[![CI](https://github.com/Laniakea5C/dsh-comfyui-canvas-control/actions/workflows/ci.yml/badge.svg)](https://github.com/Laniakea5C/dsh-comfyui-canvas-control/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![DSH tools](https://img.shields.io/badge/DSH_tools-41-4f46e5)](#capability-matrix)
[![MCP tools](https://img.shields.io/badge/MCP_tools-36-0891b2)](#capability-matrix)
[![Node](https://img.shields.io/badge/node-%5E22.19%20%7C%7C%20%3E%3D24-339933)](package.json)

**Two hands on one canvas.** You and the agent work the ComfyUI graph you actually have open —
the real LiteGraph editor, its own panels, its own shortcuts, nothing re-skinned and no
API-format round-trip behind your back. You drag a node; it wires the next ten. It renames a
node; the tab title changes while you watch. You keep the hand-feel, it takes the tedium, at
machine speed: read and edit the live graph, add and wire nodes, tune parameters, rename,
tidy the layout, open and close workflow tabs, run batches, and pull finished images and
videos back into the conversation.

Works three ways, from the same install:

| | How you use it | What you get |
|---|---|---|
| **A. DSH plugin** | Install into DeepSeek Harness | Everything, plus a **canvas tab** and a **split-screen canvas panel** |
| **B. MCP server** | Point any MCP client at it | Full canvas control + the bundled agent skill — no DSH required |
| **C. CLI** | `npx` one-liners | Install the bridge, write the skill, generate client configs, run a health check |

![Split canvas and chat, one shared ComfyUI frontend](assets/screenshots/01-split-canvas-chat.png)

## Why this exists

Most "ComfyUI + agent" setups talk to the backend `/prompt` endpoint. That is fine for
generation, but it cannot see what the user is doing. It cannot rename a node, rewire a
link, tidy a messy graph, or answer "what's in the workflow I have open right now".

This project takes the other path: a small ComfyUI custom node injects a script into the
ComfyUI **page**, the page reports its live graph to the backend, and the agent sends
LiteGraph commands back down the same pipe. The result is an agent that can act on the
canvas a human is looking at — and can hand it back in a better state than it found it.

## Quick start

### A. As a DSH plugin

```bash
dsh plugin --profile desktop add dsh-comfyui-canvas-control
```

Restart DSH (the client layer is a browser module — a page refresh is not enough). Then
Settings → **ComfyUI 画布** → set `baseUrl` (`http://127.0.0.1:8188` by default).

You get 41 `comfyui_*` tools, a canvas tab, and a split-screen panel. The bundled skill is
synced into `~/.dsh/skills/comfyui-canvas-control/` automatically at plugin load.

### B. As an MCP server (Claude, ChatGPT, Kimi, Trae, ZCode, Qwen, Antigravity, MiniMax…)

```bash
npx -y dsh-comfyui-canvas-control comfyui-canvas install   # 1. install the bridge
# 2. restart ComfyUI, then open the ComfyUI page in a browser
npx -y dsh-comfyui-canvas-control comfyui-canvas mcp --target claude-code --write
npx -y dsh-comfyui-canvas-control comfyui-canvas skill --target all
npx -y dsh-comfyui-canvas-control comfyui-canvas doctor    # 3. all green = ready
```

Or hand-write the client config:

```json
{
  "mcpServers": {
    "comfyui-canvas": {
      "command": "node",
      "args": ["<path-to-package>/mcp/server.mjs"],
      "env": { "COMFYUI_BASE_URL": "http://127.0.0.1:8188" }
    }
  }
}
```

Per-client config paths, formats and quirks are in
**[docs/client-matrix.md](docs/client-matrix.md)** — 9 clients, each with its exact file
path, key names and restart requirements. Note that **ZCode uses `mcp.servers`, not
`mcpServers`**, and ChatGPT only accepts remote URLs.

### C. As a CLI

```bash
npx dsh-comfyui-canvas-control comfyui-canvas list      # supported clients + config paths
npx dsh-comfyui-canvas-control comfyui-canvas doctor    # health check, 6 probes
npx dsh-comfyui-canvas-control comfyui-canvas --help    # everything else
```

## Capability matrix

| Capability | DSH plugin | MCP | CLI |
|---|:--:|:--:|:--:|
| Read / edit the live workflow | ✅ | ✅ | — |
| Add, remove, wire, disconnect nodes | ✅ | ✅ | — |
| Set parameters, rename nodes (persisted) | ✅ | ✅ | — |
| Tidy / grid / align layout | ✅ | ✅ | — |
| Open, switch, close, create workflow tabs | ✅ | ✅ | — |
| Run, batch-sweep, collect outputs | ✅ | ✅ | — |
| Attach local files to Load nodes | ✅ | ✅ | — |
| **Canvas tab in the app chrome** | ✅ | — | — |
| **Split-screen canvas panel** | ✅ | — | — |
| Bundled agent skill | auto | via `skill` cmd | `skill` cmd |
| Install the ComfyUI bridge | ✅ | — | ✅ |
| Read / edit custom-node source | ✅ | — | — |
| Restart or upgrade ComfyUI | ✅ | — | — |

**The one hard requirement, all modes:** the ComfyUI **page must be open** in a browser.
The bridge lives in that page. Close the tab and every canvas tool fails with
`no ComfyUI frontend has reported yet` — that is the precondition of the design, not a bug.

## How it works

```
your agent  ──►  MCP server / DSH host tools  ──►  ComfyUI  /dsh-bridge/*  ──►  page script
 (any client)      (36 or 41 tools)                (custom node, 39 cmds)      (LiteGraph)
```

The custom node `ComfyUI-DSH-Canvas` registers HTTP routes under ComfyUI's own server and
serves an injected script to the page. The page reports `{nodes, workflow, prompt, clients}`
upward and executes commands downward. Because it runs inside the page, it can call the
frontend's own stores — which is how it can open a *new* workflow tab through the app's own
new-workflow action instead of faking a click.

Two behaviours that took real debugging and are worth knowing:

- **Node titles only persist through the snapshot path.** The ordinary save goes through the
  frontend `changeTracker`, whose serializer short-circuits plain `LGraphNode`s and writes
  back only `pos`/`mode` — silently dropping any title. `comfyui_save_workflow_snapshot`
  sends a full `graph.serialize()` to a dedicated backend endpoint instead. The on-disk field
  is `_state.last_serialization` (snake case), while the frontend source reads camelCase.
- **One frontend, not two.** In DSH, the canvas tab and the split panel are two entry points
  to a *single* iframe living on `document.body`; switching entry points moves it instead of
  re-navigating. Before that fix, both entry points spun up their own ComfyUI with competing
  `client_id`s.

## Security and network behaviour

- **Two network destinations, both accounted for.**
  1. `http://127.0.0.1:8188` (your own ComfyUI) on every tool call — that is the job.
  2. `https://registry.npmjs.org/dsh-comfyui-canvas-control/latest` — **only** when you press
     "check for updates" in the plugin settings. One anonymous GET. Nothing else.
- **No silent auto-update.** This package never downloads or replaces its own code.
- **No install scripts.** No `preinstall` / `install` / `postinstall` / `prepare`.
- **No secrets are read.** The optional bridge token is compared locally and never persisted
  or logged.
- **Local surface.** `/dsh-bridge/*` is unauthenticated by default — the same trust model as
  ComfyUI's own `/prompt`. If you expose ComfyUI beyond `127.0.0.1`, **set the bridge token**.
  Full detail in [SECURITY.md](SECURITY.md).

## Requirements

| | |
|---|---|
| Node | `^22.19.0 \|\| >=24.0.0` |
| ComfyUI | any recent version; the bridge is a custom node, restart after installing |
| DSH (mode A only) | `@deepseek-ai/dsh-tools` + `@deepseek-ai/schemastery` per `peerDependencies` |

| Platform | Windows and macOS are the tested targets; Linux works for everything except `comfyui_reload` |

### Platforms

The plugin carries no OS gate: no `os` field in `package.json`, no `process.platform` branching in
the browser client, and the ComfyUI bridge is plain Python that only normalises separators. What
does differ per OS is where the *other* MCP clients keep their config, so `bin/paths.mjs` picks the
root and `test/verify-platform-paths.mjs` locks all three.

| | Windows | macOS | Linux |
|---|:--:|:--:|:--:|
| DSH tools | 41/41 | 40/41 | 40/41 |
| `comfyui_reload` (find the PID on a port, kill it) | ✅ | ✖ restart ComfyUI yourself | ✖ same |
| Canvas tab, split panel, skill, bridge, MCP server | ✅ | ✅ | ✅ |
| `comfyui-canvas` CLI | ✅ all clients | ✅ all clients | ⚠ Claude Desktop and Trae ship no Linux build |

`comfyui_reload` is the only Windows-only tool. It refuses with a sentence that says so — it does
not fail halfway — because it identifies the process by `netstat`/`taskkill`.

**Honest scope of the testing:** the OS differences are unit-tested per platform, but the whole
thing has only been run end to end on Windows. macOS support is by construction, not by a passing
soak test. If something breaks there, that is a bug worth reporting, not expected behaviour.

## Development

```bash
npm run check   # node --check on all 9 JS entry points
npm test        # 49 + 53 + 49 + 38 + 30 + 24 = 243 assertions
node scripts/check-pack.mjs   # 28 packaging assertions (size, required files, no images)
```

| Suite | What it locks down |
|---|---|
| `test/verify-single-frame.mjs` | the shared-iframe mechanism: no rebuild on entry switch, debounce, no blank page |
| `test/verify-module-dom.mjs` | loads the **real** `lib/client.js` into a stub DOM and asserts `body` holds exactly one iframe |
| `test/verify-skill-sync.mjs` | the six bundled-skill sync branches (install / keep / update / backup / missing / no version) |
| `test/verify-skill-coverage.mjs` | tool↔skill parity: all tools in the matrix, no self-contradicting doc lines, installed copy byte-identical |
| `mcp/selftest.mjs` | MCP protocol over real stdio against a fake ComfyUI: version negotiation, `not_found` polling, timeout, no-frontend paths |
| `test/verify-platform-paths.mjs` | the per-OS config roots: macOS uses Application Support (never `AppData`), Windows honours `%APPDATA%`, Linux honours `$XDG_CONFIG_HOME`, and a client with no build on this OS answers `null` instead of a plausible path |

CI runs these on **ubuntu-latest and windows-latest** plus the packaging check.

## Repository layout

```text
lib/                    DSH plugin (host 41 tools + browser client)
comfyui-bridge/
  ComfyUI-DSH-Canvas/   the ComfyUI custom node (39 commands, injected page script)
mcp/                    zero-dependency MCP stdio server (36 tools) + selftest
bin/cli.mjs             command line: install / skill / mcp / doctor
skill/                  the bundled agent skill (SKILL.md + references + script)
docs/client-matrix.md   9-client MCP setup matrix with evidence per row
assets/screenshots/     preview images (kept out of the npm tarball)
test/                   the four DSH-side suites
```

## Known limits

- **The page must be open.** Stated above, repeated because it is the #1 support question.
- **Several open ComfyUI tabs compete for command delivery.** Non-idempotent operations
  (activating or closing a tab) should pass an explicit `targetClientId`.
- **The market listing for this repo uses a git source**, not npm, so `npm install` is not
  required to try it.
- **Do not enable this and upstream `dsh-comfyui-canvas` at the same time** — different config
  ids, but both register a `comfyui_*` tool set and a canvas entry point.
- **The bridge directory name (`ComfyUI-DSH-Canvas`) is deliberately unchanged**, so one
  installed bridge serves either plugin.

## License

MIT — see [LICENSE](LICENSE). Derived from
[`dsh-comfyui-canvas`](https://cnb.cool/Loxi009/dsh-comfyui-canvas) (MIT); attribution and the
precise delta are in [NOTICE](NOTICE) and [CHANGELOG.md](CHANGELOG.md).

*中文说明见 [README.zh.md](README.zh.md)。*
