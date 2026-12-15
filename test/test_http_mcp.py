"""Protocol tests for the node-side independent HTTP MCP bridge.

Run: python -B test/test_http_mcp.py -v
The real ComfyUI-DSH-Canvas ``__init__.py`` entry point is loaded against a
PromptServer stub; routes registered by that entry point (and by mcp_http.py)
are mounted on an in-memory aiohttp app. No ComfyUI instance is required.
"""

from __future__ import annotations

import asyncio
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from typing import Any

from aiohttp import ClientSession, ClientTimeout, TCPConnector
from aiohttp.test_utils import TestServer


ROOT = Path(__file__).resolve().parents[1]
NODE_DIR = ROOT / "comfyui-bridge" / "ComfyUI-DSH-Canvas"
TOOLS_JSON = NODE_DIR / "tools.json"


class FakeRouteTable:
    def __init__(self) -> None:
        self.handlers: dict[tuple[str, str], Any] = {}

    def _decorate(self, method: str, path: str):
        def deco(fn):
            self.handlers[(method, path)] = fn
            return fn
        return deco

    def get(self, path: str):
        return self._decorate("GET", path)

    def post(self, path: str):
        return self._decorate("POST", path)


class FakeQueue:
    def __init__(self) -> None:
        self._history: dict[str, Any] = {}

    def get_history(self, *, prompt_id: str) -> dict:
        return {prompt_id: self._history[prompt_id]} if prompt_id in self._history else {}


class FakePromptServer:
    def __init__(self) -> None:
        self.routes = FakeRouteTable()
        self.sent: list[dict] = []
        self.prompt_queue = FakeQueue()
        self.user_manager = FakeUserManager()

    def send_sync(self, event: str, data: dict, sid=None) -> None:
        self.sent.append({"event": event, **data})


class FakeUserManager:
    def get_request_user_filepath(self, request, user):
        return str(Path(tempfile.gettempdir()) / "dsh-http-mcp-test-user")


class FakeServerModule:
    _instance: FakePromptServer | None = None

    @classmethod
    def install(cls) -> FakePromptServer:
        cls._instance = FakePromptServer()
        return cls._instance

    class _PromptServerProxy:
        @property
        def instance(cls_inner):
            return FakeServerModule._instance

    PromptServer = _PromptServerProxy()


def load_module():
    import types

    server = FakeServerModule.install()
    shim = types.ModuleType("server")
    shim.PromptServer = FakeServerModule.PromptServer
    sys.modules["server"] = shim
    package = "comfyui_dsh_canvas_http_test"
    for name in list(sys.modules):
        if name.startswith(package):
            sys.modules.pop(name, None)
    pkg = importlib.util.module_from_spec(
        importlib.util.spec_from_file_location(package, NODE_DIR / "__init__.py")
    )
    pkg.__path__ = [str(NODE_DIR)]
    sys.modules[package] = pkg
    pkg.__spec__.loader.exec_module(pkg)  # registers routes on FakePromptServer
    module = sys.modules[f"{package}.mcp_http"]
    return module, server


class HttpMcpTests(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        cls._token_before = os.environ.pop("DSH_BRIDGE_TOKEN", None)
        cls.mod, cls.fake_server = load_module()

    @classmethod
    def tearDownClass(cls):
        if cls._token_before is not None:
            os.environ["DSH_BRIDGE_TOKEN"] = cls._token_before

    async def asyncSetUp(self):
        from aiohttp import web

        app = web.Application()
        for (method, path), handler in self.fake_server.routes.handlers.items():
            app.router.add_route(method, path, handler)
        self.server = TestServer(app)
        await self.server.start_server()
        self.base = str(self.server.make_url("")).rstrip("/") + "/"
        self.bridge = sys.modules[self.mod.__package__]
        self.bridge._clients.clear()
        self.bridge._reports.clear()
        self.bridge._command_results.clear()
        self.bridge._latest.clear()
        self.fake_server.prompt_queue._history.clear()
        user_dir = tempfile.TemporaryDirectory()
        self.addCleanup(user_dir.cleanup)
        self.fake_server.user_manager.get_request_user_filepath = lambda request, file: user_dir.name
        self.fake_server.sent.clear()
        self._original_send_sync = self.fake_server.send_sync

    async def asyncTearDown(self):
        self.fake_server.send_sync = self._original_send_sync
        await self.server.close()

    async def rpc(self, method, *, params=None, id=1, headers=None, version="2025-06-18", status=200):
        payload: dict[str, Any] = {"jsonrpc": "2.0", "method": method, "id": id}
        if params is None:
            params = {"_meta": {"io.modelcontextprotocol/protocolVersion": version,
                                "io.modelcontextprotocol/clientCapabilities": {}}}
        payload["params"] = params
        metadata = {}
        if version == '2026-07-28':
            metadata = {'MCP-Protocol-Version':version, 'Mcp-Method':method}
            if method == 'tools/call':
                metadata['Mcp-Name'] = params['name']
        async with ClientSession(connector=TCPConnector(ssl=False), timeout=ClientTimeout(total=60)) as sess:
            res = await sess.post(self.base + "dsh-bridge/mcp", json=payload,
                                  headers={"Origin": self.base.rstrip('/'), **metadata, **(headers or {})})
            body = await res.json(content_type=None)
            self.assertEqual(res.status, status, body)
            return body

    def report(self, client_id: str, **extra):
        data = {"clientId": client_id, "nodes": [], "workflow": {}, "tabs": [], "framed": False, **extra}
        self.bridge._store_report(data)

    def token(self, value):
        old = self.bridge._BRIDGE_TOKEN
        self.bridge._BRIDGE_TOKEN = value
        return old

    def autoreply(self, result):
        def capture(event, data):
            self.fake_server.sent.append({"event": event, **data})
            self.bridge._command_results[data['id']] = {"id": data["id"], "ok": True, "result": result}
        self.fake_server.send_sync = capture

    async def test_01_info_shape(self):
        async with ClientSession() as sess:
            res = await sess.get(self.base + "dsh-bridge/info")
        info = await res.json()
        self.assertEqual(res.status, 200)
        self.assertEqual(info["version"], "2.0.0")
        self.assertEqual(info["protocol"], 2)
        self.assertEqual(info["mcpPath"], "/dsh-bridge/mcp")
        self.assertIsInstance(info["clients"], list)

    async def test_02_mcp_get_405(self):
        async with ClientSession() as sess:
            res = await sess.get(self.base + "dsh-bridge/mcp")
        self.assertEqual(res.status, 405)
        self.assertIn("POST", res.headers.get("Allow", ""))

    async def test_03_legacy_initialize_versions(self):
        for version in ("2025-03-26", "2025-06-18", "2025-11-25"):
            with self.subTest(version=version):
                body = await self.rpc("initialize", params={"protocolVersion": version,
                                                            "capabilities": {},
                                                            "clientInfo": {"name": "probe", "version": "1"}},
                                      version=version)
                self.assertEqual(body["result"]["protocolVersion"], version)
                self.assertEqual(body["result"]["serverInfo"]["version"], "2.0.0")

    async def test_04_server_discover_2026(self):
        body = await self.rpc("server/discover", version="2026-07-28")
        result = body["result"]
        self.assertIn("2026-07-28", result["supportedVersions"])
        self.assertIn("2025-06-18", result["supportedVersions"])
        self.assertEqual(result["resultType"], "complete")
        self.assertEqual(result["_meta"]["io.modelcontextprotocol/serverInfo"]["version"], "2.0.0")

    async def test_05_meta_version_required_when_header_present(self):
        body = await self.rpc("tools/list",
                              params={"_meta": {"io.modelcontextprotocol/clientCapabilities": {}}},
                              headers={"MCP-Protocol-Version": "2026-07-28"},status=400)
        self.assertEqual(body["error"]["code"], -32020)

    async def test_06_tools_list_34_filtered(self):
        body = await self.rpc("tools/list")
        names = [t["name"] for t in body["result"]["tools"]]
        self.assertEqual(len(names), 34)
        self.assertNotIn("comfyui_raw_command", names)
        self.assertNotIn("comfyui_attach_file", names)
        self.assertIn("comfyui_batch_run", names)
        self.assertIn("comfyui_clear", names)

    async def test_07_no_frontend_error(self):
        body = await self.rpc("tools/call", params={"name": "comfyui_read_workflow", "arguments": {}})
        self.assertTrue(body["result"]["isError"])
        self.assertIn("no ComfyUI frontend has reported", body["result"]["content"][0]["text"])

    async def test_08_valid_command_async(self):
        self.report("A")
        self.autoreply({"ok": True, "changed": 1})
        body = await self.rpc("tools/call", params={"name": "comfyui_set_param",
                                                    "arguments": {"nodeId": 1, "key": "steps", "value": 20,
                                                                  "targetClientId": "A"}})
        self.assertNotIn("isError", body["result"])
        payload = json.loads(body["result"]["content"][0]["text"])
        self.assertEqual(payload["changed"], 1)
        self.assertEqual(self.fake_server.sent[0]["cmd"], "set_param")
        self.assertEqual(self.fake_server.sent[0]["target"], "A")

    async def test_09_validation_error(self):
        body = await self.rpc("tools/call", params={"name": "comfyui_set_param",
                                                    "arguments": {"nodeId": "x", "key": "steps", "value": 1}})
        self.assertTrue(body["result"]["isError"])
        self.assertIn("nodeId", body["result"]["content"][0]["text"])

    async def test_10_clear_confirmation(self):
        body = await self.rpc("tools/call", params={"name": "comfyui_clear", "arguments": {}})
        self.assertTrue(body["result"]["isError"])
        self.assertIn("confirm", body["result"]["content"][0]["text"])

    async def test_11_batch_matrix(self):
        self.report("A")
        captured = []

        def capture(event, data):
            captured.append(data)
            self.bridge._command_results[data['id']] = {"id": data["id"], "ok": True, "result": {"runs": data["payload"]["runs"]}}

        self.fake_server.send_sync = capture
        body = await self.rpc("tools/call", params={"name": "comfyui_batch_run",
            "arguments": {"matrix": {"fields": [{"nodeId": 1, "key": "seed", "values": [1, 2]}], "mode": "zip"},
                          "targetClientId": "A"}})
        self.assertNotIn("isError", body["result"])
        self.assertEqual([r["overrides"][0]["value"] for r in captured[0]["payload"]["runs"]], [1, 2])

    async def test_12_unknown_tool(self):
        body = await self.rpc("tools/call", params={"name": "comfyui_raw_command", "arguments": {}})
        self.assertTrue(body["result"]["isError"])
        self.assertIn("unknown tool", body["result"]["content"][0]["text"].lower())

    async def test_13_outputs_relative_view(self):
        self.fake_server.prompt_queue._history["p1"] = {
            "status": {"status_str": "success", "completed": True},
            "outputs": {"9": {"images": [{"filename": "out.png", "subfolder": "s", "type": "output"}]}},
        }
        body = await self.rpc("tools/call", params={"name": "comfyui_get_outputs",
                                                    "arguments": {"promptId": "p1"}})
        result = json.loads(body["result"]["content"][0]["text"])
        self.assertTrue(result["ready"])
        self.assertTrue(result["outputs"][0]["url"].startswith("/view?"))
        self.assertIn("filename=out.png", result["outputs"][0]["url"])
        self.assertNotIn("downloadDir", result)

    async def test_14_auth(self):
        old = self.token("secret-token")
        try:
            async with ClientSession() as sess:
                for headers in ({}, {"Authorization": "Bearer wrong"}):
                    res = await sess.get(self.base + "dsh-bridge/info", headers=headers)
                    self.assertEqual(res.status, 401)
                res = await sess.get(self.base + "dsh-bridge/info",
                                     headers={"Authorization": "Bearer secret-token"})
                self.assertEqual(res.status, 200)
        finally:
            self.token(old)

    async def test_15_origin_host_even_with_token(self):
        old = self.token("secret-token")
        try:
            for headers in ({"Origin": "https://evil.example", "Authorization": "Bearer secret-token"},
                            {"Origin": "http://127.0.0.1:8188", "Host": "evil.example",
                             "Authorization": "Bearer secret-token"}):
                with self.subTest(headers=headers):
                    async with ClientSession() as sess:
                        res = await sess.post(self.base + "dsh-bridge/mcp", json={"jsonrpc": "2.0",
                            "id": 1, "method": "tools/list", "params": {}}, headers=headers)
                        self.assertEqual(res.status, 403)
        finally:
            self.token(old)

    async def test_16_browser_routes_without_token(self):
        old = self.token("test-secret")
        try:
            async with ClientSession() as sess:
                self.bridge._pending['r1']=('B',time.time()+10,'run')
                self.bridge._pending['r2']=('B',time.time()+10,'save_workflow_snapshot')
                for path, body in (("dsh-bridge/report", {"clientId": "B", "nodes": []}),
                                   ("dsh-bridge/result", {"id": "r1", "clientId":"B", "ok": True, "result": {}}),
                                   ("dsh-bridge/save-workflow", {"path": "workflows/a.json", "clientId":"B", "commandId":"r2",
                                                                 "workflow": {"nodes": []}})):
                    res = await sess.post(self.base + path, json=body)
                    self.assertEqual(res.status, 200, path)
                self.assertEqual((await sess.post(self.base+path,json=body)).status,403,'snapshot requests must be single use')
        finally:
            self.token(old)

    async def test_17_single_auto_multiple_require_target(self):
        self.report("A")
        self.autoreply({"promptId": "only"})
        body = await self.rpc('tools/call', params={'name':'comfyui_run','arguments':{}})
        self.assertNotIn('isError',body['result'])
        self.assertEqual([e['target'] for e in self.fake_server.sent],['A'])
        self.report('B')
        for tool, args in (("comfyui_run", {}), ("comfyui_batch_run", {"runs": [{"overrides": []}]}),
                           ("comfyui_set_param", {"nodeId": 1, "key": "steps", "value": 2})):
            with self.subTest(tool=tool):
                body = await self.rpc("tools/call", params={"name": tool, "arguments": args})
                self.assertTrue(body["result"]["isError"])
                self.assertIn("targetClientId", body["result"]["content"][0]["text"])

    async def test_18_explicit_target_delivered(self):
        self.report("A")
        self.report("B")
        self.autoreply({"target": "B"})
        body = await self.rpc("tools/call", params={"name": "comfyui_run",
                                                    "arguments": {"targetClientId": "B"}})
        self.assertNotIn("isError", body["result"])
        self.assertEqual(self.fake_server.sent[0]["target"], "B")

    async def test_19_legacy_command_requires_target(self):
        self.report("A")
        self.report("B")
        async with ClientSession() as sess:
            res = await sess.post(self.base + "dsh-bridge/command",
                                  json={"cmd": "list", "payload": {}})
            body = await res.json()
        self.assertFalse(body["ok"])
        self.assertIn("targetClientId", body["error"])

    async def test_20_workflow_target_snapshot(self):
        self.report("A", nodes=[{"id": 1}], workflow={"tag": "A"})
        self.report("B", nodes=[{"id": 2}], workflow={"tag": "B"})
        async with ClientSession() as sess:
            res = await sess.get(self.base + "dsh-bridge/workflow?targetClientId=B")
            body = await res.json()
        self.assertEqual(body["workflow"], {"tag": "B"})
        self.assertEqual(body["activeClientId"], "B")
        self.assertEqual(len(body["clients"]), 2)

    async def test_21_stale_client_pruned(self):
        self.report("A")
        self.bridge._clients['A']['last_seen'] = time.time() - 301
        async with ClientSession() as sess:
            res = await sess.get(self.base + "dsh-bridge/clients")
            body = await res.json()
        self.assertEqual(body["clients"], [])
        self.assertNotIn('A',self.bridge._reports)

    async def test_24_real_reports_and_tool_mapping(self):
        async with ClientSession() as sess:
            for cid in ('A','B'):
                res=await sess.post(self.base+'dsh-bridge/report',json={'clientId':cid,'workflow':{'nodes':[cid]}})
                self.assertEqual(res.status,200)
            self.autoreply({'reported':True})
            for name,cmd,extra in [('inspect_canvas','inspect',{}),('tidy_nodes','tidy',{}),('space_nodes','space',{'nodeIds':[1,2]}),('debug','validate',{}),('read_workflow','refresh_report',{})]:
                body=await self.rpc('tools/call',params={'name':'comfyui_'+name,'arguments':{'targetClientId':'A',**extra}})
                self.assertNotIn('isError',body['result'])
                self.assertEqual(self.fake_server.sent[-1]['cmd'],cmd)
            snapshot=json.loads(body['result']['content'][0]['text'])
            self.assertEqual(snapshot['workflow']['nodes'], ['A'])
            self.assertEqual(snapshot['client_id'],'A')
            self.assertGreater(snapshot['updated_at'],0)
            self.assertEqual((await sess.get(self.base+'dsh-bridge/workflow?targetClientId=X')).status,404)
            self.assertEqual((await sess.get(self.base+'dsh-bridge/workflow')).status,409)

    async def test_25_legacy_header_only_and_browser_guards(self):
        body=await self.rpc('tools/list',params={},headers={'MCP-Protocol-Version':'2025-11-25'})
        self.assertEqual(len(body['result']['tools']),34)
        async with ClientSession() as sess:
            for route in ('report','save-workflow','result','command'):
                r=await sess.post(self.base+'dsh-bridge/'+route,json={},headers={'Origin':'https://untrusted.example'})
                self.assertEqual(r.status,403,route)
            for name in ('../x.json','/x.json','C:/x.json','workflows/../x.json'):
                r=await sess.post(self.base+'dsh-bridge/save-workflow',json={'path':name,'workflow':{'nodes':[]}})
                self.assertEqual(r.status,403,name)

    async def test_26_output_contract_and_limits(self):
        tools=(await self.rpc('tools/list'))['result']['tools']
        schemas={t['name']:t['inputSchema']['properties'] for t in tools}
        self.assertEqual(set(schemas['comfyui_get_outputs']),{'promptId'})
        for t in tools:
            if t['name'] not in ('comfyui_get_outputs','comfyui_doctor','comfyui_clients'):
                self.assertIn('targetClientId',schemas[t['name']],t['name'])
        with self.assertRaises(ValueError):
            self.mod._expand_matrix({'fields':[{'nodeId':2,'key':'steps','values':list(range(100))}]*4})

    async def test_27_modern_transport(self):
        version='2026-07-28'
        result=(await self.rpc('tools/list',version=version))['result']
        self.assertEqual(result['ttlMs'],0)
        self.assertEqual(result['cacheScope'],'private')
        self.assertEqual((await self.rpc('tools/list',version=version,headers={'Mcp-Method':'ping'},status=400))['error']['code'],-32020)
        self.assertEqual((await self.rpc('missing',version=version,status=404))['error']['code'],-32601)
        self.assertEqual((await self.rpc('tools/list',version='3000-01-01',headers={'MCP-Protocol-Version':'3000-01-01'},status=400))['error']['code'],-32022)
        params={'name':'comfyui_clients','arguments':{},'_meta':{'io.modelcontextprotocol/protocolVersion':version}}
        self.assertEqual((await self.rpc('tools/call',version=version,params=params,headers={'Mcp-Name':'comfyui_run'},status=400))['error']['code'],-32020)
        async with ClientSession() as sess:
            res=await sess.post(self.base+'dsh-bridge/mcp',json={'jsonrpc':'2.0','method':'notifications/initialized'})
            self.assertEqual(res.status,202)
            self.assertEqual(await res.read(),b'')


class GeneratorTests(unittest.TestCase):
    def test_22_tools_json(self):
        data = json.loads(TOOLS_JSON.read_text(encoding="utf-8"))
        names = [t["name"] for t in data["tools"]]
        self.assertEqual(data["version"], "2.0.0")
        self.assertEqual(len(names), 34)
        self.assertNotIn("comfyui_raw_command", names)
        self.assertNotIn("comfyui_attach_file", names)

    def test_23_generator_check(self):
        script = ROOT / "scripts" / "http-tools.mjs"
        proc = subprocess.run(["node", str(script), "--check"], cwd=str(ROOT),
                              capture_output=True, text=True, timeout=60)
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)


if __name__ == "__main__":
    unittest.main()
