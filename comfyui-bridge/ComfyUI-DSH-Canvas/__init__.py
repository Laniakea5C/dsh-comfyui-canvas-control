"""Canvas bridge v2: one set of live pages for HTTP MCP, stdio and DSH."""
from __future__ import annotations

import hmac
import ipaddress
import json
import os
from pathlib import Path
import tempfile
import time
from urllib.parse import urlsplit
import uuid

import server
from aiohttp import web

__version__ = "2.0.0"
WEB_DIRECTORY = "entry"
NODE_CLASS_MAPPINGS = {}
__all__ = ["NODE_CLASS_MAPPINGS"]
MAX_REPORT_BYTES = 8 * 1024 * 1024
CLIENT_TTL_SECONDS = 90
_BRIDGE_TOKEN = os.environ.get("DSH_BRIDGE_TOKEN", "").strip()
_routes = server.PromptServer.instance.routes
_clients: dict[str, dict] = {}
_reports: dict[str, dict] = {}
_latest: dict = {}
_command_results: dict[str, dict] = {}
_pending: dict[str, tuple[str, float, str]] = {}


def _guard(request, *, browser_route=False):
    """Local-only. Browser callbacks cannot carry the private client token."""
    try:
        authority = request.headers.get('Host', '').lower()
        host = urlsplit('//' + authority)
        if host.hostname not in ('127.0.0.1', 'localhost', '::1') or host.netloc != authority or host.username is not None:
            raise ValueError
        if not ipaddress.ip_address(request.remote or '').is_loopback:
            raise ValueError
        origin = request.headers.get('Origin')
        if origin is not None and origin.lower() != request.scheme + '://' + authority:
            raise ValueError
    except ValueError:
        return web.json_response({'ok': False, 'error': 'untrusted origin or host'}, status=403)
    if request.method == 'POST' and request.content_type != 'application/json':
        return web.json_response({'ok': False, 'error': 'expected application/json'}, status=415)
    if not browser_route and _BRIDGE_TOKEN:
        actual = request.headers.get('Authorization', '').encode()
        if not hmac.compare_digest(actual, ('Bearer ' + _BRIDGE_TOKEN).encode()):
            return web.json_response({'ok': False, 'error': 'unauthorized'}, status=401)
    return None


async def _body(request):
    if request.content_length is not None and request.content_length > MAX_REPORT_BYTES:
        raise web.HTTPRequestEntityTooLarge(max_size=MAX_REPORT_BYTES, actual_size=request.content_length)
    raw = bytearray()
    async for part in request.content.iter_chunked(65536):
        raw.extend(part)
        if len(raw) > MAX_REPORT_BYTES:
            raise web.HTTPRequestEntityTooLarge(max_size=MAX_REPORT_BYTES, actual_size=len(raw))
    try:
        return json.loads(raw, parse_constant=lambda _: (_ for _ in ()).throw(ValueError()))
    except (ValueError, UnicodeDecodeError, RecursionError) as exc:
        raise web.HTTPBadRequest(text='invalid JSON') from exc


def _prune_clients():
    now = time.time()
    for cid in [k for k, v in _clients.items() if now - v['last_seen'] > CLIENT_TTL_SECONDS]:
        _clients.pop(cid, None)
        _reports.pop(cid, None)
    if _latest.get('client_id') not in _clients:
        _latest.clear()
    for key in [k for k, entry in _pending.items() if entry[1] < now]:
        _pending.pop(key, None)


def _client_summary():
    _prune_clients()
    return [{'clientId': cid, 'lastSeen': row['last_seen'], 'ageSeconds': round(time.time()-row['last_seen'], 1),
             'isLastReporter': cid == _latest.get('client_id'), 'framed': row['framed'],
             'kind': 'unknown' if row['framed'] is None else ('embedded' if row['framed'] else 'external'),
             'tabCount': row['tabCount'], 'activePath': row['activePath'], 'tabs': row['tabs']}
            for cid, row in sorted(_clients.items(), key=lambda pair: pair[1]['last_seen'], reverse=True)]


def _store_report(data):
    _prune_clients()
    cid = data.get('clientId') if isinstance(data, dict) else None
    if not isinstance(cid, str) or not cid.strip() or len(cid) > 256:
        raise web.HTTPBadRequest(text='missing clientId')
    if cid not in _clients and len(_clients) >= 32:
        raise web.HTTPTooManyRequests(text='too many canvas pages')
    now = time.time()
    _clients[cid] = {'last_seen': now, **{k: data.get(k) for k in ('tabCount','activePath','tabs','framed')}}
    _reports[cid] = {'nodes': data.get('nodes') or [], 'workflow': data.get('workflow'), 'prompt': data.get('prompt'),
                     'updated_at': now, 'client_id': cid, 'activeClientId': cid, 'activePath': data.get('activePath')}
    _latest.update(_reports[cid])


def _select(target=None, workflow_path=None):
    _prune_clients()
    if not _clients:
        raise ValueError('no ComfyUI frontend has reported yet — open the ComfyUI page first')
    if target is not None:
        if not isinstance(target, str) or target not in _clients:
            raise ValueError('no frontend matches targetClientId; query comfyui_clients again')
        return target
    choices = list(_clients)
    if workflow_path:
        norm = str(workflow_path).replace('\\', '/').lstrip('/')
        choices = [cid for cid, row in _clients.items() if row['activePath'] == norm]
    if len(choices) != 1:
        raise ValueError('Select one targetClientId from comfyui_clients; refusing to broadcast')
    return choices[0]


def _dispatch_command(cmd, payload, target):
    if len(_pending) >= 256:
        raise ValueError('Too many pending canvas commands')
    cmd_id = uuid.uuid4().hex
    _pending[cmd_id] = (target, time.time()+120, cmd)
    server.PromptServer.instance.send_sync('dsh-bridge-command', {
        'id': cmd_id, 'cmd': cmd, 'payload': payload, 'target': target,
    })
    return cmd_id


@_routes.get('/dsh-bridge/workflow')
async def get_workflow(request):
    denied = _guard(request)
    if denied is not None:
        return denied
    target = request.query.get('targetClientId')
    clients = _client_summary()
    if not clients and target is None:
        return web.json_response({'clients': [], 'updated_at': None, 'nodes': [], 'workflow': None})
    try:
        cid = _select(target)
    except ValueError as exc:
        return web.json_response({'error': str(exc), 'clients': clients}, status=404 if target is not None else 409)
    return web.json_response({**_reports[cid], 'clients': clients})


@_routes.get('/dsh-bridge/clients')
async def get_clients(request):
    denied = _guard(request)
    if denied is not None:
        return denied
    return web.json_response({'clients': _client_summary(), 'updated_at': _latest.get('updated_at')})


@_routes.post('/dsh-bridge/report')
async def report(request):
    denied = _guard(request, browser_route=True)
    if denied is not None:
        return denied
    _store_report(await _body(request))
    return web.json_response({'accepted': True})


@_routes.post('/dsh-bridge/command')
async def command(request):
    denied = _guard(request)
    if denied is not None:
        return denied
    data = await _body(request)
    if not isinstance(data, dict) or not isinstance(data.get('cmd'), str) or not isinstance(data.get('payload', {}), dict):
        raise web.HTTPBadRequest(text='expected {cmd, payload}')
    payload = dict(data.get('payload', {}))
    target = payload.pop('targetClientId', data.get('targetClientId'))
    path = payload.pop('workflowPath', data.get('workflowPath'))
    try:
        if data.get('targetClientId') is not None and target != data['targetClientId']:
            raise ValueError('conflicting targetClientId values')
        cid = _select(target, path)
        cmd_id = _dispatch_command(data['cmd'], payload, cid)
    except ValueError as exc:
        return web.json_response({'ok': False, 'accepted': False, 'error': str(exc)})
    return web.json_response({'accepted': True, 'id': cmd_id, 'fanout': 1, 'targets': [cid]})


@_routes.post('/dsh-bridge/result')
async def result(request):
    denied = _guard(request, browser_route=True)
    if denied is not None:
        return denied
    data = await _body(request)
    key = data.get('id') if isinstance(data, dict) else None
    if not isinstance(key, str) or not isinstance(data.get('ok'), bool):
        raise web.HTTPBadRequest(text='missing command id or ok')
    expected = _pending.get(key)
    if not expected or expected[1] < time.time() or data.get('clientId') != expected[0]:
        return web.json_response({'accepted': False}, status=409)
    del _pending[key]
    _command_results[key] = data
    if len(_command_results) > 200:
        _command_results.pop(next(iter(_command_results)))
    return web.json_response({'accepted': True})


@_routes.get('/dsh-bridge/result/{cmd_id}')
async def get_result(request):
    denied = _guard(request)
    if denied is not None:
        return denied
    return web.json_response(_command_results.get(request.match_info['cmd_id'], {'ok':False, 'error':'not_found'}))


@_routes.post('/dsh-bridge/save-workflow')
async def save_workflow_snapshot(request):
    """Persist the full graph rather than the frontend change tracker's partial state."""
    denied = _guard(request, browser_route=True)
    if denied is not None:
        return denied
    data = await _body(request)
    workflow = data.get('workflow') if isinstance(data, dict) else None
    if not isinstance(workflow, dict) or not isinstance(workflow.get('nodes'), list):
        raise web.HTTPBadRequest(text='missing workflow.nodes')
    rel = str(data.get('path') or '').replace('\\', '/').strip()
    if not rel.lower().endswith('.json'):
        raise web.HTTPBadRequest(text='path must end with .json')
    parts = rel.removeprefix('workflows/').split('/')
    if any(not p or p.endswith(('.', ' ')) or ':' in p or '\x00' in p for p in parts):
        raise web.HTTPForbidden(text='invalid workflow path')
    # A same-origin callback must correspond to one outstanding save request.
    key = data.get('commandId')
    expected = _pending.get(key) if isinstance(key, str) else None
    if (not expected or expected[1] < time.time() or expected[0] != data.get('clientId')
            or expected[2] != 'save_workflow_snapshot'):
        raise web.HTTPForbidden(text='no pending snapshot for this page')
    _pending[key] = (expected[0], expected[1], 'snapshot_consumed')
    user = server.PromptServer.instance.user_manager.get_request_user_filepath(request, None)
    if not user:
        raise web.HTTPForbidden(text='cannot resolve workflow directory')
    root = (Path(user) / 'workflows').resolve()
    target = root.joinpath(*parts)
    if not target.resolve().is_relative_to(root) or not target.parent.resolve().is_relative_to(root):
        raise web.HTTPForbidden(text='target escapes workflows')
    body = json.dumps(workflow, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as tmp:
        tmp.write(body)
    try:
        os.replace(tmp.name, target)
    finally:
        Path(tmp.name).unlink(missing_ok=True)
    return web.json_response({'ok': True, 'path': 'workflows/'+'/'.join(parts), 'bytes':len(body),
                              'nodeCount':len(workflow['nodes']), 'titlesSaved':sum(1 for n in workflow['nodes'] if isinstance(n,dict) and n.get('title'))})


# Missing MCP must fail node loading, not silently downgrade to an old bridge.
from .mcp_http import mount
mount()
