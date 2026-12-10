# ComfyUI-DSH-Canvas bridge backend
# Exposes the live ComfyUI canvas state to the dsh-comfyui-canvas-control plugin.
#
# M0: read path — the injected frontend passively reports graph changes.
# M1: write path — /dsh-bridge/command pushes LiteGraph commands to the
#     frontend over the ComfyUI WebSocket, results are stored for the caller.
# M3: optional shared-token auth (DSH_BRIDGE_TOKEN), report body size limit,
#     and per-tab command targeting via the last-reported clientId.

# Bridge release version. The DSH plugin compares this against its embedded
# copy (see version.json) to decide whether an update is needed.
__version__ = "1.0.0"

import os
import time
import uuid

import server
from aiohttp import web

WEB_DIRECTORY = "entry"
NODE_CLASS_MAPPINGS = {}
__all__ = ["NODE_CLASS_MAPPINGS"]

# Largest accepted /dsh-bridge/report body (bytes). A hostile or broken
# reporter must not be able to balloon ComfyUI's memory with one upload.
MAX_REPORT_BYTES = 8 * 1024 * 1024

# Optional shared secret. When set, every /dsh-bridge/* request must carry
# `Authorization: Bearer <token>`. When unset (the default), the bridge stays
# open for backward compatibility — same trust model as ComfyUI's own /prompt.
_BRIDGE_TOKEN = os.environ.get("DSH_BRIDGE_TOKEN", "").strip()

# Latest graph-change report from the injected frontend (M0 in-memory only).
_latest = {"nodes": [], "workflow": None, "prompt": None, "updated_at": None}

# Completed command results, keyed by command id (M1). Short-lived: the DSH
# tool polls a result, then this dict is trimmed opportunistically.
_command_results: dict[str, dict] = {}

# --- v0.1.14: multi-frontend registry -------------------------------------
#
# 背景（真机实测根因）：
#   旧实现把命令 target 定为 `_latest["client_id"]` —— 也就是**最后一次上报**
#   的那个前端。现场只要同时存在两个 ComfyUI 页面（用户的原生 ComfyUI 窗口、
#   DSH 的 iframe、浏览器的另一个标签），谁最后触发了一次 onChange，target
#   就切到谁。于是命令返回 ok:true，而用户盯着的那一页毫无变化。
#   实测证据：两页面 A/B，B 后上报 → 命令只改到 B（A 不动）；A 后上报 → 只改到 A。
#
# 修法：登记所有在线前端，命令默认「广播给全部，取第一个成功的结果」，
# 也允许调用方用 `targetClientId` 显式指定，或用 `workflowPath` 让每个前端
#   自己判断「我有没有打开这个工作流」，只有持有的那一个执行。
#
# key = clientId, value = {last_seen, tab_count, active_path, tabs}
_clients: dict[str, dict] = {}

# 一个前端超过这么久没上报，就认为它已经关掉了（秒）。命令不会等它。
CLIENT_TTL_SECONDS = 90


def _prune_clients() -> None:
    """Drop frontends that stopped reporting, so stale ids never get targeted."""
    cutoff = time.time() - CLIENT_TTL_SECONDS
    for cid in [k for k, v in _clients.items() if v.get("last_seen", 0) < cutoff]:
        _clients.pop(cid, None)


def _client_summary() -> list[dict]:
    _prune_clients()
    out = []
    for cid, info in _clients.items():
        out.append({
            "clientId": cid,
            "lastSeen": info.get("last_seen"),
            "ageSeconds": round(time.time() - info.get("last_seen", time.time()), 1),
            "isLastReporter": cid == _latest.get("client_id"),
            # v0.1.15: framed=True 表示这个前端跑在 iframe 里（= DSH 内嵌画布）。
            # 宿主据此按 controlEmbedded / controlBrowser 两个开关收窄命令目标。
            "framed": info.get("framed"),
            "kind": ("embedded" if info.get("framed") else "external") if info.get("framed") is not None else "unknown",
            "tabCount": info.get("tab_count"),
            "activePath": info.get("active_path"),
            "tabs": info.get("tabs"),
        })
    out.sort(key=lambda c: c.get("lastSeen") or 0, reverse=True)
    return out


def _authorized(request) -> bool:
    """True when no token is configured, or the request carries it."""
    if not _BRIDGE_TOKEN:
        return True
    header = request.headers.get("Authorization", "")
    return header == f"Bearer {_BRIDGE_TOKEN}"


def _reject_unauthorized(request) -> web.Response | None:
    if _authorized(request):
        return None
    return web.json_response({"ok": False, "error": "unauthorized"}, status=401)


@server.PromptServer.instance.routes.get("/dsh-bridge/workflow")
async def get_workflow(request):
    """DSH reads the last reported canvas state (nodes summary + workflow JSON).

    v0.1.14: 额外带 `clients` —— 所有在线前端的清单（各自打开了哪些工作流）。
    多标签/多窗口现场，调用方靠它决定命令投给谁。
    """
    denied = _reject_unauthorized(request)
    if denied:
        return denied
    return web.json_response({**_latest, "clients": _client_summary()})


@server.PromptServer.instance.routes.get("/dsh-bridge/clients")
async def get_clients(request):
    """只回在线前端清单（轻量）。宿主每次发命令前用它决定投给谁。

    为什么不复用 /dsh-bridge/workflow：那个端点带上整份 workflow（本机实测 269KB），
    当探针用会白白拖慢每一次命令。
    """
    denied = _reject_unauthorized(request)
    if denied:
        return denied
    return web.json_response({"clients": _client_summary()})


@server.PromptServer.instance.routes.post("/dsh-bridge/report")
async def report(request):
    """The injected frontend posts graph changes here.

    This endpoint is called by the injected bridge.js inside the ComfyUI page,
    which cannot hold the optional token, so it is intentionally NOT gated by
    `_reject_unauthorized`. It only mutates the in-memory `_latest` snapshot
    and never triggers execution, so it adds no execution surface beyond what
    ComfyUI's own unauthenticated /prompt already exposes.
    """
    try:
        raw = await request.read()
    except Exception:
        return web.Response(status=400, text="read failed")
    if len(raw) > MAX_REPORT_BYTES:
        return web.Response(status=413, text=f"report body exceeds {MAX_REPORT_BYTES} bytes")
    try:
        import json

        data = json.loads(raw)
    except Exception:
        return web.Response(status=400, text="invalid json")
    if not isinstance(data, dict):
        return web.Response(status=400, text="expected a json object")
    _latest["nodes"] = data.get("nodes") or []
    _latest["workflow"] = data.get("workflow")
    _latest["prompt"] = data.get("prompt")
    _latest["client_id"] = data.get("clientId")
    _latest["updated_at"] = time.time()
    # v0.1.14: 登记这个前端还活着，并记下它的标签页清单。
    # tabs 让命令可以按「哪个前端持有这个工作流」精确投递，而不是只打到最后一个上报者。
    cid = data.get("clientId")
    if cid:
        _clients[cid] = {
            "last_seen": time.time(),
            "tab_count": data.get("tabCount"),
            "active_path": data.get("activePath"),
            "tabs": data.get("tabs"),
            "framed": data.get("framed"),
        }
    return web.json_response({"accepted": True})


@server.PromptServer.instance.routes.post("/dsh-bridge/command")
async def command(request):
    """DSH tool dispatches a LiteGraph command to a canvas frontend.

    v0.1.14 多前端投递（真机根因修复）：
      旧实现只发给「最后一次上报」的那一个前端（`_latest["client_id"]`）。
      现场同时开着两个 ComfyUI 页面时，命令会落到用户没在看的那一页：
      返回 ok:true，而用户盯着的那张画布纹丝不动 —— 表现就是「改参数没反应」
      「改连线没反应」「切了标签后原来的图就改不动了」。

    现在的投递规则，按优先级：
      1) payload.targetClientId  —— 调用方显式指定某个前端
      2) payload.workflowPath    —— 只发给「已打开这个工作流」的前端（多标签场景）
      3) 其余情况                —— 广播给所有在线前端；第一个成功的结果即返回
                                   （所有前端执行同一条命令是幂等的：同一份工作流
                                     有同一个节点 id，改同一个 widget 得到同一个结果）

    返回体里带 `fanout`，列出实际投递了几个前端，方便调用方判断现场状况。
    """
    denied = _reject_unauthorized(request)
    if denied:
        return denied
    try:
        data = await request.json()
    except Exception:
        return web.Response(status=400, text="invalid json")
    if not isinstance(data, dict) or "cmd" not in data:
        return web.Response(status=400, text="expected { cmd, ... }")

    _prune_clients()
    if not _clients:
        # 没有任何前端上报过：要么 ComfyUI 页面没开，要么桥接没被注入。
        # 不再退化成「猜一个 target」，直接给出可操作的诊断。
        cmd_id = data.get("id") or uuid.uuid4().hex
        return web.json_response({
            "ok": False,
            "accepted": False,
            "id": cmd_id,
            "error": "no ComfyUI frontend has reported yet — open the ComfyUI page "
                     "(or read the canvas once) so the bridge can reach it",
        })

    cmd_id = data.get("id") or uuid.uuid4().hex
    payload = data.get("payload") or {}
    explicit_target = payload.get("targetClientId") or data.get("targetClientId")
    want_path = payload.get("workflowPath") or data.get("workflowPath")

    # 选出接收者
    if explicit_target:
        targets = [explicit_target] if explicit_target in _clients else []
    elif want_path:
        norm = str(want_path).replace("\\", "/").lstrip("/")
        targets = [
            cid for cid, info in _clients.items()
            if any(str(t).replace("\\", "/").lstrip("/") == norm
                   for t in (info.get("tabs") or []))
            or str(info.get("active_path") or "").replace("\\", "/").lstrip("/") == norm
        ]
    else:
        targets = list(_clients.keys())

    if not targets:
        return web.json_response({
            "ok": False,
            "accepted": False,
            "id": cmd_id,
            "error": (
                f"no frontend matches target ({explicit_target or want_path}) — "
                f"open clients: {[c['clientId'] for c in _client_summary()]}"
            ),
        })

    envelope = {
        "id": cmd_id,
        "cmd": data.get("cmd"),
        # 把投递控制字段剔掉，避免前端把它们当成命令参数
        "payload": {k: v for k, v in payload.items()
                    if k not in ("targetClientId", "workflowPath")},
    }
    sent = []
    for cid in targets:
        try:
            server.PromptServer.instance.send_sync(
                "dsh-bridge-command", {**envelope, "target": cid}
            )
            sent.append(cid)
        except Exception as exc:
            return web.json_response({"ok": False, "error": f"ws send failed: {exc}"})

    return web.json_response({
        "accepted": True,
        "id": cmd_id,
        # fanout > 1 表示同一条命令投给了多个前端 —— 对幂等命令是正确的，
        # 对「切换活动标签」这类非幂等命令调用方应改用 targetClientId 收窄。
        "fanout": len(sent),
        "targets": sent,
    })


@server.PromptServer.instance.routes.post("/dsh-bridge/result")
async def result(request):
    """The injected frontend reports a command's outcome.

    Frontend-originated like /report, so not token-gated. A spoofed POST would
    need to guess the random command id, and it only records an in-memory
    outcome — it never dispatches execution.
    """
    try:
        data = await request.json()
    except Exception:
        return web.Response(status=400, text="invalid json")
    cmd_id = data.get("id")
    if not cmd_id:
        return web.Response(status=400, text="missing id")
    _command_results[cmd_id] = data
    # Opportunistic trim: keep only the newest 200 results.
    if len(_command_results) > 200:
        for stale in list(_command_results)[: len(_command_results) - 200]:
            _command_results.pop(stale, None)
    return web.json_response({"accepted": True})


@server.PromptServer.instance.routes.get("/dsh-bridge/result/{cmd_id}")
async def get_result(request):
    """DSH tool polls a command result by id."""
    denied = _reject_unauthorized(request)
    if denied:
        return denied
    cmd_id = request.match_info.get("cmd_id", "")
    item = _command_results.get(cmd_id)
    if item is None:
        return web.json_response({"ok": False, "error": "not_found"})
    return web.json_response(item)


# --- v0.1.19: 快照落盘（绕开前端 changeTracker）-----------------------------
#
# 为什么需要这个端点（2026-12-05 真机取证）：
#   前端 store 的 saveWorkflow 走 `changeTracker.prepareForSave()` + 写
#   `activeState`。那条路径下节点标题会被序列化器的 LGraphNode 短路覆盖回
#   旧值（`if (this.constructor===LGraphNode && e.lastSerialization) return
#   {...lastSerialization, mode, pos}`），所以**布局能存、标题存不了**。
#   而 `graph.serialize()` 本身是完整的（实测返回的 nodes[] 里带 title）。
#   因此这里的做法是：前端把 `graph.serialize()` 的完整 JSON 发过来，由
#   **后端**直接写文件。写盘完全沿用 ComfyUI 自己的用户数据目录规则，
#   不引入新的越权面。
#
# 安全边界（与 /report 同一信任模型，均不 token 校验，因为它们由页面内
# 的 bridge.js 发起、页面拿不到 token）：
#   - 只允许写到 `user/<user>/workflows/` 之下（拒绝 `..` 与绝对路径）
#   - 只接受 .json 后缀
#   - 体积上限复用 MAX_REPORT_BYTES
#   - 不做任何执行，仅落盘


def _user_workflows_dir(request) -> str:
    """返回当前请求用户自己的 workflows 目录（绝对路径）。

    注意 `get_request_user_filepath` 的 `type` 只认 "userdata"（见
    app/user_manager.py L72-76，传其它值会抛 KeyError —— 这是 v0.1.19 首版
    踩到的 500 根因）。它返回的是 user 根目录，所以这里再拼一层 workflows。
    """
    um = server.PromptServer.instance.user_manager
    user_root = um.get_request_user_filepath(request, None)  # 该用户的 user 根目录
    return os.path.join(user_root, "workflows")


@server.PromptServer.instance.routes.post("/dsh-bridge/save-workflow")
async def save_workflow_snapshot(request):
    """把前端 `graph.serialize()` 的完整 JSON 原样落到 user 的 workflows/ 下。

    请求体：
      {"path": "workflows/子目录/名字.json", "workflow": {...}}
    返回：
      {"ok": true, "path": "<相对 user 根的路径>", "bytes": N, "titlesSaved": N}
    """
    import json

    try:
        raw = await request.read()
    except Exception:
        return web.Response(status=400, text="read failed")
    if len(raw) > MAX_REPORT_BYTES:
        return web.Response(status=413, text=f"body exceeds {MAX_REPORT_BYTES} bytes")
    try:
        data = json.loads(raw)
    except Exception:
        return web.Response(status=400, text="invalid json")
    if not isinstance(data, dict):
        return web.Response(status=400, text="expected a json object")

    workflow = data.get("workflow")
    if not isinstance(workflow, dict) or not isinstance(workflow.get("nodes"), list):
        return web.Response(status=400, text="missing workflow.nodes")

    rel = str(data.get("path") or "").replace("\\", "/").strip()
    if not rel:
        return web.Response(status=400, text="missing path")
    if not rel.lower().endswith(".json"):
        return web.Response(status=400, text="path must end with .json")
    # 归一化：必须以 workflows/ 开头，拒绝 .. 与盘符/绝对前缀
    if not rel.startswith("workflows/"):
        rel = "workflows/" + rel.lstrip("/")
    parts = [p for p in rel.split("/") if p not in ("", ".")]
    if any(p == ".." for p in parts):
        return web.Response(status=403, text="path traversal rejected")
    if ":" in parts[0] or rel.startswith("/"):
        return web.Response(status=403, text="absolute path rejected")

    user_root = server.PromptServer.instance.user_manager.get_request_user_filepath(request, None)
    if not user_root:
        return web.Response(status=500, text="cannot resolve user directory")
    wf_root = os.path.abspath(os.path.join(user_root, "workflows"))
    # parts 首段是 "workflows"，其余是子目录与文件名 —— 直接相对 user 根拼
    target = os.path.abspath(os.path.join(user_root, *parts))
    if os.path.commonpath([target, wf_root]) != wf_root:
        return web.Response(status=403, text="target escapes workflows dir")

    body = json.dumps(workflow, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    try:
        os.makedirs(os.path.dirname(target), exist_ok=True)
        tmp = target + ".dsh-tmp"
        with open(tmp, "wb") as f:
            f.write(body)
        os.replace(tmp, target)
    except OSError as exc:
        return web.json_response({"ok": False, "error": f"write failed: {exc}"}, status=500)

    titles = sum(1 for n in workflow["nodes"] if isinstance(n, dict) and n.get("title"))
    return web.json_response({
        "ok": True,
        "path": "/".join(parts),
        "absolutePath": target,
        "bytes": len(body),
        "nodeCount": len(workflow["nodes"]),
        "titlesSaved": titles,
    })
