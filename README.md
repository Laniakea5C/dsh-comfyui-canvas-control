# dsh-comfyui-canvas-control

Give a DeepSeek Harness agent real control over the ComfyUI canvas the user is **actually
looking at** — not the headless `/prompt` API, the graph on their screen. Read and edit
workflows, wire and delete nodes, tidy the layout, open and close workflow tabs, name and
file them properly, run batches, and pull finished images and videos back into the
conversation. Ships the matching agent skill and installs it for you.

> Derived from [`dsh-comfyui-canvas`](https://cnb.cool/Loxi009/dsh-comfyui-canvas) (MIT).
> See [NOTICE](NOTICE) for attribution and the exact delta. This package is an
> independent distribution with its own package name, config namespace and release line.

| | |
|---|---|
| Tools | **41** `comfyui_*` host tools |
| Bridge | `ComfyUI-DSH-Canvas` custom node, **39** commands |
| Skill | `comfyui-canvas-control` (SKILL.md + 3 references + 1 script), auto-synced on load |
| Canvas iframes at runtime | **1** (both entry points share it) |

## What you get

- **A canvas that behaves like one canvas.** The tab-bar view and the side split-screen
  are two entry points to *one* embedded ComfyUI instance. Opening both used to spin up two
  ComfyUI frontends with two `client_id`s racing for the same bridge command target; now
  they hand a viewport rectangle to a single iframe that lives on `document.body`.
  Switching entry points moves it and never re-navigates, so the browsing context — and the
  open workflow — survives.
- **Node titles that actually persist.** The ordinary save path goes through the frontend
  `changeTracker`, whose serializer short-circuits plain `LGraphNode`s and writes back only
  `pos`/`mode`, silently dropping any title you set. `comfyui_save_workflow_snapshot`
  takes a full `graph.serialize()` snapshot and writes it through a dedicated backend
  endpoint instead.
- **A skill that teaches the agent the order of operations.** 8 hard rules, the full
  41-tool parameter matrix, layout recipes, and the file-format quirks that bite. Synced
  into `~/.dsh/skills/comfyui-canvas-control/` at plugin load — no manual copy step.
- **No white page, no flicker.** The iframe only navigates once ComfyUI is confirmed
  online, so it never parks on a browser connection-error page. Once loaded, a stray
  `/system_stats` timeout (routine while the GPU is saturated) only changes the status dot
  colour — it does not blank the canvas the user is watching.

## Install

### 1. Install the DSH plugin

From a local checkout:

```text
dsh plugin add link:F:\DSH-skills\plugins\dsh-comfyui-canvas-control
```

Or add a `link:` / `file:` dependency to your profile's `package.json` and install as
usual. The bundled `cordis.patch.yml` wires the plugin row automatically — you do not need
to edit `cordis.patch.yml` by hand.

Restart DSH afterwards. `lib/client.js` is a client-layer module: refreshing the page or
hot-reloading the plugin is **not** enough.

### 2. Install the ComfyUI bridge node

The bridge is a ComfyUI custom node. You can install it from inside the conversation:

```text
comfyui_setup_bridge  installDir="H:\AI\ComfyUI"  restart=true
```

or copy it by hand:

```text
comfyui-bridge\ComfyUI-DSH-Canvas\  →  <ComfyUI>\custom_nodes\ComfyUI-DSH-Canvas\
```

Both routes land in the same directory name, so an existing bridge installation serves
either plugin.

### 3. Configure

Settings → **ComfyUI 画布**. Point `baseUrl` at your ComfyUI (`http://127.0.0.1:8188` by
default), and optionally set `launchCommand` so the canvas "Start" button can boot it.

## Requirements

- DSH with `@deepseek-ai/dsh-tools` and `@deepseek-ai/schemastery` at the versions declared
  in `peerDependencies` (`@deepseek-ai/dsh-settings` optional).
- Node `^22.19.0 || >=24.0.0`.
- A reachable ComfyUI server. The bridge works against a cloud ComfyUI too — install the
  bridge on the machine that *runs* ComfyUI, and point `baseUrl` at it.

## Security

- The bridge listens under ComfyUI's own HTTP server at `/dsh-bridge/*`. By default it is
  unauthenticated, the same trust model as ComfyUI's own `/prompt`.
- Set `DSH_BRIDGE_TOKEN` in ComfyUI's environment and put the same value in the plugin's
  `bridgeToken` setting to require `Authorization: Bearer <token>` on every request. The
  settings page reports whether the handshake actually took effect — a token typed into the
  plugin but not into ComfyUI shows up as a warning, not a silent failure.
- `comfyui_edit_source` writes into `custom_nodes/<name>/`; `comfyui_upgrade` runs
  `git pull` on the ComfyUI checkout. Both are privileged by nature. They are agent tools,
  so they run under the DSH approval policy in force for the session.

## Repository layout

```text
lib/
  index.js               host side: 41 tools, settings schema, launch/control watchers,
                         bundled-skill sync
  client.js              client side: canvas tab + split-screen entry points, the single
                         shared iframe, status dots, settings page
  utils.js               shared helpers (media types, run ledger, batch matrix)
comfyui-bridge/
  ComfyUI-DSH-Canvas/    the ComfyUI custom node (39 commands)
    __init__.py            HTTP endpoints: /dsh-bridge/{report,command,result,workflow,
                           save-workflow,...}
    entry/bridge.js        injected frontend: report loop + LiteGraph command executor
    version.json           bridge version, compared against the embedded copy
skill/
  comfyui-canvas-control/  the agent skill (also exported via package.json "exports")
    SKILL.md                decision layer: 8 hard rules + routing
    references/             tool-matrix, layout recipes, workflow-file quirks
    scripts/pick-node.mjs   node picker helper
locale/                  en/zh strings for the plugin manager
docs/                    architecture diagrams, historical design notes
assets/screenshots/      preview images (not shipped to npm)
test/                    two runnable verification suites
```

## Development

```bash
npm run check   # node --check on all four JS entry points
npm test        # 49 mechanism + 53 module-DOM + 49 skill-sync assertions
```

`test/verify-module-dom.mjs` is the interesting one: it loads the real `lib/client.js` into
a stub DOM, runs `apply()`, mounts all three slot components, and asserts that
`document.body` contains **exactly one** iframe no matter how many entry points are active.
That is a direct check of the invariant, not a proxy for it.

Neither suite replaces a real run — the client layer only shows its behaviour after a DSH
restart.

## Known issues

- **Not yet installed into a live profile.** This release is the packaged, version-
  controlled artifact; wiring it into a profile and verifying against a real DSH restart is
  a separate step.
- **The "check update" button queries npm.** Until this package is published to npm,
  `registry.npmjs.org/dsh-comfyui-canvas-control/latest` returns an error rather than
  "already latest". The feature works; it just has no remote version to compare against.
- **Do not enable this and upstream `dsh-comfyui-canvas` at the same time.** They use
  different config entry ids (`comfyui-canvas-control` vs `comfyui-canvas`) so they will not
  clobber each other's settings, but both register a `comfyui_*` tool set and a canvas entry
  point — you would get duplicate tools.
- **The bridge directory name is unchanged** (`ComfyUI-DSH-Canvas`) on purpose, so one
  installed bridge can serve either plugin.

## License

MIT. See [LICENSE](LICENSE). Upstream attribution and the precise list of changes are in
[NOTICE](NOTICE) and [CHANGELOG.md](CHANGELOG.md).
