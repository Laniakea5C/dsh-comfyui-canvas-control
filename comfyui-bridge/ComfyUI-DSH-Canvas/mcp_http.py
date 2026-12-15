"""ComfyUI-side independent MCP Streamable HTTP endpoint (protocol 2).

Loaded by ``ComfyUI-DSH-Canvas/__init__.py`` as a custom-node submodule. All
routes are registered on the *existing* ``server.PromptServer.instance``
route table: no second port, no second app, no duplicate state. Client/report/
result dictionaries are shared with the parent module, and outputs come from
the real ComfyUI ``prompt_queue.get_history(prompt_id=...)``.

  GET  /dsh-bridge/info   {version, protocol, clients, mcpPath}
  POST /dsh-bridge/mcp    JSON-RPC 2.0 (single JSON response, no SSE stream)
  GET  /dsh-bridge/mcp    405

Security: DSH_BRIDGE_TOKEN gates every /dsh-bridge/* route except the
browser-injected report/result/save-workflow routes; Origin and Host are
validated even when a token is configured.
"""

from __future__ import annotations

import asyncio
import base64
import json
import math
import time
from pathlib import Path
from typing import Any
from urllib.parse import quote

from aiohttp import web
import server
from . import (__version__ as VERSION, _clients, _reports, _latest, _client_summary,
               _command_results, _pending, _prune_clients, _guard, _body, _select, _dispatch_command)

MCP_PATH = "/dsh-bridge/mcp"
LATEST_PROTOCOL = "2026-07-28"
SUPPORTED_PROTOCOLS = ["2025-03-26", "2025-06-18", "2025-11-25", "2026-07-28"]
MCP_META_VERSION = "io.modelcontextprotocol/protocolVersion"
MCP_META_CAPS = "io.modelcontextprotocol/clientCapabilities"
MCP_META_SERVER_INFO = "io.modelcontextprotocol/serverInfo"
MCP_HEADER_VERSION = "MCP-Protocol-Version"
TOOL_TIMEOUT_S = 90
POLL_INTERVAL_S = 0.08
SERVER_INFO = {"name": "comfyui-canvas", "version": VERSION}
CAPABILITIES = {"tools": {"listChanged": False}}
INSTRUCTIONS = "Keep ComfyUI open. With multiple pages, use comfyui_clients to choose a targetClientId."
EXCLUDED_TOOLS = {"comfyui_raw_command", "comfyui_attach_file"}
_tool_cache = None


def _load_tools() -> list[dict]:
    global _tool_cache  # noqa: PLW0603
    if _tool_cache is None:
        path = Path(__file__).with_name("tools.json")
        data = json.loads(path.read_text(encoding="utf-8"))
        tools = data.get("tools") if isinstance(data, dict) else None
        if not isinstance(tools, list):
            raise RuntimeError("tools.json missing tools array")
        _tool_cache = [t for t in tools if t.get("name") not in EXCLUDED_TOOLS]
    return _tool_cache


# ── validation ───────────────────────────────────────────────────────────────

class ToolInputError(ValueError):
    pass


def _need(args: dict, key: str) -> Any:
    if key not in args or args[key] is None or args[key] == "":
        raise ToolInputError(f"缺少必需参数 {key}")
    return args[key]


def _need_str(args: dict, key: str) -> str:
    value = _need(args, key)
    if not isinstance(value, str):
        raise ToolInputError(f"参数 {key} 必须是字符串")
    return value


def _need_num(args: dict, key: str) -> float:
    value = _need(args, key)
    if type(value) not in (int,float) or not math.isfinite(value):
        raise ToolInputError(f"参数 {key} 必须是数字")
    return value


def _opt_num(args: dict, key: str) -> float | None:
    if key not in args or args[key] in (None, ""):
        return None
    return _need_num(args, key)


def _num_list(args: dict, key: str, *, minimum: int = 0) -> list[float] | None:
    if key not in args or args[key] is None:
        return None
    value = args[key]
    if not isinstance(value, list) or len(value) < minimum:
        raise ToolInputError(f"参数 {key} 必须是数组（至少 {minimum} 项）")
    return [_need_num({key: item}, key) for item in value]


def _optional_target(args: dict) -> str | None:
    value = args.get("targetClientId")
    if value is None:
        return None
    if not isinstance(value, str) or not value.strip():
        raise ToolInputError("targetClientId 必须是非空字符串")
    return value.strip()


def _expand_matrix(matrix: Any) -> list[dict]:
    if not isinstance(matrix, dict) or not isinstance(matrix.get("fields"), list) or not matrix["fields"]:
        raise ToolInputError("matrix 需要 {fields:[{nodeId,key,values}], mode}")
    if len(matrix["fields"]) > 64 or matrix.get('mode','product') not in ('zip','product'):
        raise ToolInputError('matrix requires zip or product and at most 64 fields')
    fields = []
    count = 1
    for field in matrix["fields"]:
        if not isinstance(field, dict) or not isinstance(field.get("values"), list):
            raise ToolInputError("matrix 字段需要 {nodeId, key, values:[]}")
        width = len(field['values'])
        count = width if matrix.get('mode') == 'zip' else count * width
        if count < 1 or count > 256:
            raise ToolInputError('matrix limit: 1–256 runs')
        fields.append((_need_num(field,'nodeId'), _need_str(field,'key'), field['values']))
    if matrix.get("mode") == "zip":
        width = len(fields[0][2])
        if any(len(values) != width for _, _, values in fields):
            raise ToolInputError("zip 模式要求所有字段等长")
        return [{"overrides": [{"nodeId": n, "key": k, "value": v[i]} for n, k, v in fields]} for i in range(width)]
    runs: list[dict] = [{"overrides": []}]
    for node_id, key, values in fields:
        runs = [{"overrides": run["overrides"] + [{"nodeId": node_id, "key": key, "value": v}]} for run in runs for v in values]
    return runs


def _validate_overrides(value: Any) -> list[dict] | None:
    if value is None:
        return None
    if not isinstance(value, list):
        raise ToolInputError("overrides 必须是数组")
    out = []
    for item in value:
        if not isinstance(item, dict) or not {"nodeId", "key", "value"}.issubset(item):
            raise ToolInputError("overrides 元素需要 {nodeId,key,value}")
        entry: dict[str, Any] = {"nodeId": _need_num(item, "nodeId")}
        if "key" in item:
            entry["key"] = _need_str(item, "key")
        if "value" in item:
            entry["value"] = item["value"]
        out.append(entry)
    return out


def _validate(name: str, args: dict) -> tuple[str, dict, str | None]:
    """Map the public tool names to the actual browser extension command names."""
    target = _optional_target(args)
    cmd = {"comfyui_inspect_canvas": "inspect", "comfyui_tidy_nodes": "tidy",
           "comfyui_space_nodes": "space", "comfyui_debug": "validate"}.get(name, name.removeprefix('comfyui_'))
    payload: dict[str, Any] = {}
    if name in ("comfyui_doctor", "comfyui_clients", "comfyui_read_workflow", "comfyui_get_outputs"):
        return "", {}, target
    if name == "comfyui_clear":
        if args.get("confirm") is not True:
            raise ToolInputError("comfyui_clear 需要显式传 confirm: true")
        return "clear", {}, target
    if name == "comfyui_batch_run":
        if "runs" in args and "matrix" in args:
            raise ToolInputError("runs 与 matrix 只能给一个")
        if "runs" in args:
            runs = args["runs"]
            if not isinstance(runs, list) or not 1 <= len(runs) <= 256:
                raise ToolInputError("runs 必须为 1–256 项")
            for run in runs:
                if not isinstance(run, dict):
                    raise ToolInputError("runs 元素必须是对象")
                if "overrides" in run:
                    _validate_overrides(run["overrides"])
        elif "matrix" in args:
            runs = _expand_matrix(args["matrix"])
        else:
            raise ToolInputError("batch_run 需要 runs 或 matrix")
        return "batch_run", {"runs": runs}, target
    if name == "comfyui_run":
        return "run", {"overrides": _validate_overrides(args.get("overrides"))}, target
    if name == "comfyui_set_param":
        payload = {"nodeId": _need_num(args, "nodeId"), "key": _need_str(args, "key")}
        if "value" not in args:
            raise ToolInputError("缺少必需参数 value")
        payload["value"] = args["value"]
        return cmd, payload, target
    if name == "comfyui_connect":
        return cmd, {"srcId": _need_num(args, "srcId"), "srcSlot": _need_num(args, "srcSlot"),
                     "dstId": _need_num(args, "dstId"), "dstSlot": _need_num(args, "dstSlot")}, target
    if name == "comfyui_add_node":
        return cmd, {"class": _need_str(args, "class"), "pos": _num_list(args, "pos", minimum=2)}, target
    if name == "comfyui_remove_node":
        return cmd, {"nodeId": _need_num(args, "nodeId")}, target
    if name == "comfyui_disconnect":
        return cmd, {"nodeId": _need_num(args, "nodeId"), "slot": _opt_num(args, "slot"),
                     "isInput": args.get("isInput") is True, "all": args.get("all") is True}, target
    if name == "comfyui_move_node":
        if "pos" not in args and "offset" not in args:
            raise ToolInputError("需要 pos 或 offset")
        return cmd, {"nodeId": _need_num(args, "nodeId"), "pos": _num_list(args, "pos", minimum=2),
                     "offset": _num_list(args, "offset", minimum=2)}, target
    if name == "comfyui_rename_node":
        return cmd, {"nodeId": _need_num(args, "nodeId"), "title": _need_str(args, "title")}, target
    if name == "comfyui_inject_text":
        payload = {"text": _need_str(args, "text"), "widgetKey": args.get("widgetKey") or "text"}
        for key in ("nodeId", "targetId", "targetSlot", "sourceSlot"):
            if key in args:
                payload[key] = _need_num(args, key)
        if "newClass" in args:
            payload["newClass"] = _need_str(args, "newClass")
        return cmd, payload, target
    if name == "comfyui_group":
        action = _need_str(args, "action")
        if action not in ("add", "rename", "add_nodes", "remove_nodes", "list"):
            raise ToolInputError("group action 非法")
        payload = {"action": action}
        for key in ("title", "id", "nodeIds"):
            if key in args:
                payload[key] = _need_str(args, key) if key == "title" else (_need_num(args, key) if key == "id" else _num_list(args, key))
        return cmd, payload, target
    if name in ("comfyui_layout_graph", "comfyui_tidy_nodes", "comfyui_space_nodes", "comfyui_align_nodes"):
        payload = {"nodeIds": _num_list(args, "nodeIds")}
        if name in ("comfyui_space_nodes", "comfyui_align_nodes") and not payload["nodeIds"]:
            raise ToolInputError(f"{name} 需要 nodeIds")
        for key in ("dir", "mode", "edge", "axis"):
            if key in args:
                payload[key] = _need_str(args, key)
        for key in ("gapX", "gapY", "maxRowHeight", "cols", "gap"):
            if key in args:
                payload[key] = _need_num(args, key)
        if "includeGroups" in args:
            payload["includeGroups"] = bool(args["includeGroups"])
        return cmd, payload, target
    if name in ("comfyui_open_workflow", "comfyui_create_workflow", "comfyui_save_workflow_as"):
        return cmd, {"path": _need_str(args, "path")}, target
    if name in ("comfyui_activate_workflow", "comfyui_close_workflow"):
        if "path" in args:
            payload["path"] = _need_str(args, "path")
        if "index" in args:
            payload["index"] = _need_num(args, "index")
        if not payload and name == 'comfyui_activate_workflow':
            raise ToolInputError(f"{name} 需要 path 或 index")
        if name == "comfyui_close_workflow" and args.get("force") is True:
            payload["force"] = True
        return cmd, payload, target
    if name == "comfyui_load_workflow":
        workflow = _need(args, "workflow")
        if not isinstance(workflow, dict):
            raise ToolInputError("workflow 必须是对象")
        if isinstance(workflow.get("nodes"), list) and isinstance(workflow.get("workflow"), dict):
            workflow = workflow["workflow"]
        return cmd, {"workflow": workflow}, target
    if name in ("comfyui_inspect_canvas", "comfyui_list_workflows", "comfyui_export_api", "comfyui_debug",
                "comfyui_new_canvas", "comfyui_save_workflow", "comfyui_save_workflow_snapshot",
                "comfyui_rename_workflow"):
        if name == "comfyui_list_workflows":
            if "query" in args:
                payload["query"] = _need_str(args, "query")
            if "limit" in args:
                payload["limit"] = _need_num(args, "limit")
        if name == "comfyui_save_workflow_snapshot" and "path" in args:
            payload["path"] = _need_str(args, "path")
        if name == "comfyui_rename_workflow" and "name" in args:
            payload["name"] = _need_str(args, "name")
        return cmd, payload, target
    raise ToolInputError(f"unknown tool: {name}")


async def call_command(cmd: str, payload: dict, target: str) -> Any:
    cmd_id = _dispatch_command(cmd, payload, target)
    try:
        deadline = time.monotonic() + TOOL_TIMEOUT_S
        while time.monotonic() < deadline:
            item = _command_results.pop(cmd_id, None)
            if item:
                if item.get('ok') is not True:
                    raise ToolInputError(f"命令 {cmd} 在前端执行失败：{item.get('error')}")
                return item.get('result')
            await asyncio.sleep(POLL_INTERVAL_S)
        raise ToolInputError(f"命令 {cmd}（{cmd_id}）未收到回执，请先核实执行状态，勿自动重试")
    finally:
        _pending.pop(cmd_id, None)


async def call_tool(name: str, args: dict) -> Any:
    cmd, payload, requested = _validate(name, args)
    if name == 'comfyui_doctor':
        clients = _client_summary()
        return {'ok': True, 'version': VERSION, 'protocolVersion': LATEST_PROTOCOL,
                'clientCount': len(clients), 'clients': clients}
    if name == 'comfyui_clients':
        clients = _client_summary()
        return {'count': len(clients), 'clients': clients, 'updatedAt': _latest.get('updated_at')}
    if name == 'comfyui_get_outputs':
        return _outputs(_need_str(args, 'promptId'))
    target = _select(requested)
    if name == 'comfyui_read_workflow':
        await call_command('refresh_report', {}, target)
        return {'ready': True, **_reports[_select(target)], 'clients': _client_summary()}
    return await call_command(cmd, {k:v for k,v in payload.items() if v is not None or k=='value'}, target)


def _outputs(prompt_id: str) -> dict:
    queue = getattr(server.PromptServer.instance, "prompt_queue", None) if server else None
    if queue is None:
        return {"promptId": prompt_id, "ready": False, "error": "ComfyUI queue unavailable"}
    history = queue.get_history(prompt_id=prompt_id)
    item = history.get(prompt_id) if isinstance(history, dict) else None
    if item is None:
        return {"promptId": prompt_id, "ready": False, "error": "历史里还没有这个 prompt_id"}
    outputs: list[dict] = []
    for node_id, node_output in (item.get("outputs") or {}).items():
        if not isinstance(node_output, dict):
            continue
        for kind, label in (("images", "image"), ("videos", "video"), ("gifs", "gif"), ("audio", "audio")):
            for file in (node_output.get(kind) or []):
                filename = file.get("filename") if isinstance(file, dict) else None
                if not filename:
                    continue
                subfolder = file.get("subfolder", "")
                file_type = file.get("type", "output")
                query = f"filename={quote(str(filename), safe='')}"
                if subfolder:
                    query += f"&subfolder={quote(str(subfolder), safe='')}"
                query += f"&type={quote(str(file_type), safe='')}"
                outputs.append({"nodeId": node_id, "kind": label, "filename": filename,
                                "subfolder": subfolder, "type": file_type, "url": f"/view?{query}"})
    return {"promptId": prompt_id, "ready": True,
            "status": (item.get("status") or {}).get("status_str"), "outputs": outputs}


# ── JSON-RPC ─────────────────────────────────────────────────────────────────

def _result(base: dict, version: str) -> dict:
    out = {**base, "_meta": {MCP_META_SERVER_INFO: SERVER_INFO}}
    if version == "2026-07-28":
        out["resultType"] = "complete"
    return out


def _request_version(message: dict, headers: dict) -> str | None:
    params = message.get("params") if isinstance(message.get("params"), dict) else {}
    meta = params.get("_meta") if isinstance(params.get("_meta"), dict) else {}
    body_version = meta.get(MCP_META_VERSION)
    header_version = headers.get(MCP_HEADER_VERSION)
    # Only modern clients mirror metadata in both the body and headers.
    if LATEST_PROTOCOL in (body_version, header_version):
        if body_version != header_version or headers.get('Mcp-Method') != message.get('method'):
            return None
        if message.get('method') == 'tools/call':
            name = headers.get('Mcp-Name', '')
            if name.startswith('=?base64?') and name.endswith('?='):
                try:
                    name = base64.b64decode(name[9:-2], validate=True).decode('utf-8')
                except ValueError:
                    return None
            if not name or name != params.get('name'):
                return None
    if body_version is not None and header_version is not None and body_version != header_version:
        return None
    version = body_version or header_version
    if version is None:
        return "2025-03-26"
    if not isinstance(version, str) or version not in SUPPORTED_PROTOCOLS:
        return ""
    return version


def _unsupported(version: str) -> dict:
    return {"code": -32022, "message": "Unsupported protocol version",
            "data": {"requested": version, "supported": SUPPORTED_PROTOCOLS}}


async def dispatch(message: dict, headers: dict) -> dict | None:
    if not isinstance(message, dict) or message.get("jsonrpc") != "2.0":
        return {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "Invalid Request"}}
    method = message.get("method")
    has_id = "id" in message and message["id"] is not None
    if not isinstance(method, str):
        return ({"jsonrpc": "2.0", "id": message.get("id"), "error": {"code": -32600, "message": "Invalid Request"}} if has_id else None)
    if not has_id:
        return None
    msg_id = message["id"]
    params = message.get("params") if isinstance(message.get("params"), dict) else {}
    version = _request_version(message, headers)
    if version == "":
        requested = headers.get(MCP_HEADER_VERSION) or (params.get("_meta") or {}).get(MCP_META_VERSION) or "unknown"
        return {"jsonrpc": "2.0", "id": msg_id, "error": _unsupported(requested)}
    if version is None:
        return {"jsonrpc": "2.0", "id": msg_id, "error": {"code": -32020, "message": "Header/body protocol version mismatch"}}

    if method == "server/discover":
        return {"jsonrpc": "2.0", "id": msg_id, "result": _result({
            "supportedVersions": list(SUPPORTED_PROTOCOLS), "capabilities": CAPABILITIES,
            "instructions": INSTRUCTIONS, "ttlMs": 0, "cacheScope": "private"}, version)}
    if method == "initialize":
        requested = params.get("protocolVersion")
        return {"jsonrpc": "2.0", "id": msg_id, "result": _result({
            "protocolVersion": requested if requested in SUPPORTED_PROTOCOLS else LATEST_PROTOCOL,
            "capabilities": CAPABILITIES, "serverInfo": SERVER_INFO, "instructions": INSTRUCTIONS}, version)}
    if method in ("ping", "notifications/initialized"):
        return {"jsonrpc": "2.0", "id": msg_id, "result": _result({}, version)}
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": msg_id, "result": _result({"tools": _load_tools(), "ttlMs": 0, "cacheScope": "private"}, version)}
    if method == "tools/call":
        name = params.get("name")
        if not isinstance(name, str) or name not in {t["name"] for t in _load_tools()}:
            result = {"content": [{"type": "text", "text": f"unknown tool: {name}"}], "isError": True}
        else:
            try:
                args = params.get('arguments', {})
                if not isinstance(args, dict):
                    raise ToolInputError('arguments must be an object')
                schema = next(t['inputSchema'] for t in _load_tools() if t['name'] == name)
                if set(args).difference(schema.get('properties', {})):
                    raise ToolInputError('Unsupported tool argument')
                result = {'content': [{'type':'text', 'text': _render(await call_tool(name, args))}]}
            except (ValueError, OverflowError) as exc:
                result = {'content': [{'type':'text', 'text':str(exc)}], 'isError':True}
        return {"jsonrpc": "2.0", "id": msg_id, "result": _result(result, version)}
    return {"jsonrpc": "2.0", "id": msg_id, "error": {"code": -32601, "message": f"Method not found: {method}"}}


def _render(value: Any) -> str:
    return value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, separators=(",", ":"))


# ── real routes on ComfyUI's PromptServer ───────────────────────────────────

def mount() -> None:
    """Register v2 routes on the existing ComfyUI aiohttp route table."""
    if len(_load_tools()) != 34:
        raise RuntimeError("Unexpected HTTP tool catalog; replace the complete node package")
    routes = server.PromptServer.instance.routes

    @routes.get("/dsh-bridge/info")
    async def info(request: web.Request) -> web.Response:
        denied = _guard(request)
        if denied is not None:
            return denied
        _prune_clients()
        return web.json_response({"version": VERSION, "protocol": 2,
                                  "clients": _client_summary(), "mcpPath": MCP_PATH})

    @routes.post(MCP_PATH)
    async def mcp(request: web.Request) -> web.Response:
        denied = _guard(request)
        if denied is not None:
            return denied
        try:
            message = await _body(request)
        except web.HTTPBadRequest:
            return web.json_response({"jsonrpc": "2.0", "id": None,
                                      "error": {"code": -32700, "message": "Parse error"}})
        response = await dispatch(message, request.headers)
        if response is None:
            return web.Response(status=202)
        code = response.get('error', {}).get('code')
        status = 404 if code == -32601 else 400 if code in (-32020,-32022,-32600) else 200
        return web.json_response(response, status=status)


    @routes.get(MCP_PATH)
    async def mcp_get(request: web.Request) -> web.Response:
        denied = _guard(request)
        if denied is not None:
            return denied
        return web.Response(status=405, headers={"Allow": "POST"}, text="GET streams are not supported")
