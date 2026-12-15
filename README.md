# ComfyUI Canvas Control · 2.0.0

**在 DSH 里使用需分开安装：DSH 装插件，ComfyUI 的 `custom_nodes` 目录装节点。** [中文安装说明](https://github.com/Laniakea5C/dsh-comfyui-canvas-control/blob/v2.0.0/docs/INSTALL.zh.md)

**DSH users need two separate installs.** The store installs only the DSH plugin.

1. **DSH:** Install version 2.0.0 from the store, or add the [DSH plugin (TGZ)](https://github.com/Laniakea5C/dsh-comfyui-canvas-control/releases/download/v2.0.0/dsh-comfyui-canvas-control-2.0.0.tgz) in Plugin Manager without unpacking it.
2. **ComfyUI:** Stop ComfyUI, extract the [node package (ZIP)](https://github.com/Laniakea5C/dsh-comfyui-canvas-control/releases/download/v2.0.0/ComfyUI-DSH-Canvas-2.0.0.zip) into `ComfyUI/custom_nodes/`, then restart ComfyUI and refresh the canvas. Keep the page open.

Set the DSH plugin's base URL to `http://127.0.0.1:8188` or your actual local port. For direct HTTP MCP, only step 2 is needed.

[中文介绍](README.zh.md) · [Release downloads](https://github.com/Laniakea5C/dsh-comfyui-canvas-control/releases/tag/v2.0.0) · [Security](SECURITY.md) · [Changes](CHANGELOG.md)

Work with the graph you actually have open in ComfyUI. Read a workflow, wire nodes, edit widgets, arrange groups, run a sweep, save the graph and collect results. The DSH view and split panel share a single canvas.

## Start with the ComfyUI node, then choose one client

1. Stop ComfyUI. Unzip **ComfyUI-DSH-Canvas-2.0.0.zip** into the active `custom_nodes` folder. Check for `custom_nodes/ComfyUI-DSH-Canvas/__init__.py`. Move old copies outside `custom_nodes` first. Restart ComfyUI and hard-refresh its page. This is a web extension, not a graph node to drag into your workflow.
2. Check `GET http://127.0.0.1:8188/dsh-bridge/info`. Expect `protocol: 2` and a page in `clients`. Keep the page open. The node serves MCP on ComfyUI's port without Node.js, DSH, a sidecar or extra pip packages.
3. Choose **one** integration per client:

| Integration | Setup | Tools |
|---|---|---:|
| Streamable HTTP | Set URL to `http://127.0.0.1:8188/dsh-bridge/mcp`. POST returns JSON; a GET returning 405 is expected. | 34 |
| DSH native | Add **dsh-comfyui-canvas-control-2.0.0.tgz** via Plugin Manager using its absolute path. Set the ComfyUI base URL, **not** the MCP URL. Select embedded or external mode. | 41 |
| MCP stdio | Extract that TGZ and run `node /absolute/path/to/package/mcp/server.mjs` from your client. No DSH installation required. | 36 |

The DSH bundle contains no Python node. Its skill registers in memory. **comfyui-canvas-control-skill-2.0.0.zip** is for clients that support standalone skills. Do not install the same skill twice.

The HTTP tool set does not read files on the caller's computer. It omits `comfyui_attach_file` and `comfyui_raw_command` and returns `/view` links instead of downloading outputs. For local upload or downloads use DSH or [stdio](mcp/README.md).

## First call

Call `comfyui_clients`, pick `clientId` using `kind`, `activePath` and `tabs`, then call `comfyui_read_workflow` with `targetClientId`. Multiple pages are not a broadcast group. Do not blindly retry a timed-out generation. Use `comfyui_save_workflow_snapshot` to persist custom node titles and check by reopening a copy.

## Compatibility and trust

Targets [DSH 0.3.0-rc.2](https://github.com/deepseek-ai/DeepSeek-Harness/releases/tag/dsh-v0.3.0-rc.2), [ComfyUI 0.49.0](https://github.com/Comfy-Org/ComfyUI/releases/tag/v0.49.0) with frontend 1.61.21 or [1.62.2](https://github.com/Comfy-Org/ComfyUI_frontend/releases/tag/v1.62.2). The extension uses ComfyUI's page APIs and workflow store, which may change in later releases.

Local loopback only. Do not expose ComfyUI publicly. Optionally set `DSH_BRIDGE_TOKEN` before starting ComfyUI, then supply the same Bearer token in the HTTP client or `COMFYUI_BRIDGE_TOKEN` in stdio. The bridge token is not authentication for ComfyUI itself. Never put credentials in URLs.

MIT. Derived from [dsh-comfyui-canvas](https://cnb.cool/Loxi009/dsh-comfyui-canvas); see [LICENSE](LICENSE) and [NOTICE](NOTICE).
