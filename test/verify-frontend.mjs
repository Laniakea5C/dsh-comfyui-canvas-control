/**
 * 新版 ComfyUI 前端适配回归（1.61.21 固定 / 1.62.2 单独发布）。
 *
 * 两层验证：
 *  1) 源码静态断言（先剥注释再匹配，避免注释里的旧词造成假阳性/假阴性）；
 *  2) 用 node:vm 真正执行 bridge.js（剥离两条官方 shim import、注入 mock 宿主），
 *     验证多标签上报、改名→快照持久化、WebSocket 命令 target 过滤与心跳。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import path from 'node:path'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const bridgePath = path.join(root, 'comfyui-bridge/ComfyUI-DSH-Canvas/entry/bridge.js')
const bridge = readFileSync(bridgePath, 'utf8')
const code = bridge.split('\n')
  .filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line))
  .join('\n')

let pass = 0
const rows = []
async function ok(name, fn) {
  try {
    await fn()
    pass++
    rows.push(`  PASS  ${name}`)
  } catch (error) {
    rows.push(`  FAIL  ${name}\n        ${String(error?.message ?? error).split('\n')[0]}`)
    process.exitCode = 1
  }
}

// ── 1. 静态适配断言 ────────────────────────────────────────────────────────
await ok('从官方 shim 路径导入 app / api，无裸模块', () => {
  assert.match(code, /import\s*\{\s*app\s*\}\s*from\s*["']\.\.\/\.\.\/scripts\/app\.js["']/)
  assert.match(code, /import\s*\{\s*api\s*\}\s*from\s*["']\.\.\/\.\.\/scripts\/api\.js["']/)
  assert.ok(!/from\s*["']@comfy/i.test(code))
})

await ok('LiteGraph 只走全局注入，不再 import 不存在的 scripts/litegraph.js', () => {
  assert.ok(!/litegraph\.js/.test(code))
  assert.match(code, /window\.LiteGraph/)
  assert.match(code, /window\.comfyAPI\?\.litegraph/)
})

await ok('workflowStore 仍从 vue app 的 pinia 读取', () => {
  assert.match(code, /globalProperties\?\.\$pinia/)
  assert.match(code, /_s\?\.get\(["']workflow["']\)/)
})

await ok('/prompt 走 api.fetchApi；/report、/result、/save-workflow 带 Comfy-User', () => {
  assert.match(code, /api\.fetchApi\(["']\/prompt["']/)
  assert.match(code, /["']Comfy-User["']\s*:/)
  for (const re of [
    /fetch\(REPORT_URL,[\s\S]{0,200}headers:\s*REPORT_HEADERS\(\)/,
    /fetch\(RESULT_URL,[\s\S]{0,200}headers:\s*REPORT_HEADERS\(\)/,
    /fetch\(["']\/dsh-bridge\/save-workflow["'],[\s\S]{0,200}headers:\s*REPORT_HEADERS\(\)/,
  ]) assert.match(code, re)
})

await ok('命令按 target 过滤，事件名不变，心跳 30s 且唯一', () => {
  assert.match(code, /COMMAND_EVENT\s*=\s*["']dsh-bridge-command["']/)
  assert.match(code, /if\s*\(msg\.target\s*!==\s*CLIENT_ID\)\s*return/)
  assert.match(code, /HEARTBEAT_MS\s*=\s*30000/)
  assert.match(code, /if\s*\(heartbeatTimer\s*!==\s*null\)\s*return/)
  assert.match(code, /visibilitychange/)
})

await ok('rename_node 同时补丁蛇形真名 / _state / 旧驼峰', () => {
  assert.match(code, /patch\(node,\s*["']last_serialization["']/)
  assert.match(code, /patch\(node\._state,\s*["']last_serialization["']/)
  assert.match(code, /patch\(node,\s*["']lastSerialization["']/)
  assert.match(code, /patchedFields/)
})

await ok('setup 无 graph 时不提前 return，扩展只注册一次', () => {
  const setup = code.slice(code.indexOf('  setup() {'))
  assert.ok(!/if\s*\(\s*!\s*graph\s*\)\s*return/.test(setup))
  assert.equal([...code.matchAll(/app\.registerExtension\(/g)].length, 1)
  assert.match(code, /_dshSerializePatched/)
})

// ── 2. 真实 bridge.js 执行验证 ────────────────────────────────────────────
const fetchCalls = []
const timers = { intervals: [], timeouts: [] }
const listeners = {}
const store = {
  openWorkflows: [
    { path: 'workflows/A.json', content: '{"nodes":[]}' },
    { path: 'workflows/B.json', content: '{"nodes":[]}' },
  ],
  activeWorkflow: null,
}
store.activeWorkflow = store.openWorkflows[0]

const groupSerializeProto = { serialize() { return { title: 'g' } } }
const node = {
  id: '9', type: 'KSampler', title: '旧标题', pos: [10, 20], size: [210, 120], flags: {}, widgets: [{name:'steps',value:12}],
  last_serialization: { id: '9', title: '旧标题' },
  _state: { last_serialization: { id: '9', title: '旧标题' } },
  lastSerialization: { id: '9', title: '旧标题' },
  setDirtyCanvas() {},
}
const graph = {
  nodes: [node], links: {}, onChange: null,
  configure() {},
  getNodeById(id) { return String(id) === String(node.id) ? node : null },
  serialize() {
    return { nodes: [{ id: node.id, type: node.type, title: node.title, pos: node.pos, size: node.size }], links: [], last_node_id: 9, last_link_id: 0 }
  },
  setDirtyCanvas() {},
}
const fakeApp = {
  graph,
  registerExtension(ext) { fakeApp.extension = ext },
  canvas: { setDirty() {} },
  loadGraphData: async () => {},
  graphToPrompt: async () => ({ output: {} }),
}
const fakeApi = {
  user: 'alice',
  addEventListener(type, fn) { listeners[type] = fn },
  fetchApi: async () => ({ ok: true, status: 200, json: async () => ({ prompt_id: 'p1' }) }),
}
const sandbox = {
  console: { error() {}, warn() {}, log() {} },
  window: {
    self: {}, top: {},
    LiteGraph: { createNode: () => null, LGraphGroup: { prototype: groupSerializeProto } },
    addEventListener: (type, fn) => { listeners['window:' + type] = fn },
  },
  document: {
    hidden: false, body: {},
    querySelector(sel) {
      return (sel === '#vue-app' || sel === '#app')
        ? { __vue_app__: { config: { globalProperties: { $pinia: { _s: new Map([['workflow', store]]) } } } } }
        : null
    },
    querySelectorAll: () => [],
    addEventListener: (type, fn) => { listeners['document:' + type] = fn },
  },
  localStorage: { getItem: (k) => (k === 'comfyui_user' ? 'alice' : null) },
  crypto: { randomUUID: () => 'client-A' },
  fetch: async (url, opts) => {
    fetchCalls.push({ url, opts })
    return { ok: true, status: 200, json: async () => ({ ok: true, path: 'workflows/A.json', bytes: 100, nodeCount: 1, titlesSaved: 1 }) }
  },
  setTimeout: (fn, ms) => { timers.timeouts.push({ fn, ms }); return timers.timeouts.length },
  clearTimeout: () => {},
  setInterval: (fn, ms) => { timers.intervals.push({ fn, ms }); return timers.intervals.length },
  clearInterval: () => {},
  __app: fakeApp,
  __api: fakeApi,
}
sandbox.globalThis = sandbox
vm.createContext(sandbox)
const stripped = bridge.split('\n').filter((line) => !/^\s*import\s*\{/.test(line)).join('\n')
vm.runInContext(
  `const app = globalThis.__app;\nconst api = globalThis.__api;\n${stripped}\nglobalThis.__dsh = { executeCommand, report, CLIENT_ID };\n`,
  sandbox,
  { filename: 'bridge.js' },
)
const dsh = sandbox.__dsh

await ok('真实执行：注册唯一扩展，setup 后启动 30s 心跳', async () => {
  assert.ok(fakeApp.extension, 'registerExtension 未捕获')
  fakeApp.extension.setup()
  assert.equal(timers.intervals.length, 1)
  assert.equal(timers.intervals[0].ms, 30000)
  // resolveLiteGraph() 是 async，其 .then(打补丁) 在微任务里；让它 flush。
  await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
  assert.equal(groupSerializeProto._dshSerializePatched, true)
  assert.equal(graph.onChange, null, '1.62.x forbids setup patches on the initial graph')
  const second = {onChange: null}
  fakeApp.extension.beforeConfigureGraph({}, [], fakeApp, {graph:second})
  const installed = second.onChange
  fakeApp.extension.beforeConfigureGraph({}, [], fakeApp, {graph:second})
  assert.equal(typeof installed,'function')
  assert.equal(second.onChange, installed)
  fakeApp.extension.setup()
  assert.equal(timers.intervals.length,1)
})

await ok('多标签上报：/report 带 Comfy-User 且含两个工作流标签', async () => {
  await dsh.report()
  const r = fetchCalls.find((c) => c.url === '/dsh-bridge/report')
  assert.ok(r, '没有 /report 请求')
  assert.equal(r.opts.headers['Comfy-User'], 'alice')
  const body = JSON.parse(r.opts.body)
  assert.equal(body.clientId, 'client-A')
  assert.equal(body.tabCount, 2)
  assert.deepEqual(body.tabs, ['workflows/A.json', 'workflows/B.json'])
  assert.equal(body.activePath, 'workflows/A.json')
  assert.equal(body.nodes[0].widgets_values_named.steps,12)
})

await ok('失败或重复的临时覆盖不能改变原图',async()=>{
  const overrides=[{nodeId:9,key:'steps',value:4},{nodeId:9,key:'steps',value:6}]
  await dsh.executeCommand('run',{overrides})
  assert.equal(node.widgets[0].value,12)
  await assert.rejects(dsh.executeCommand('batch_run',{runs:[{overrides:[...overrides,{nodeId:10,key:'missing',value:1}]}]}))
  assert.equal(node.widgets[0].value,12)
})

await ok('rename_node 改名同步三种序列化字段并返回 patchedFields', async () => {
  const out = await dsh.executeCommand('rename_node', { nodeId: '9', title: '中文标题' })
  assert.equal(node.title, '中文标题')
  assert.equal(node.last_serialization.title, '中文标题')
  assert.equal(node._state.last_serialization.title, '中文标题')
  assert.equal(node.lastSerialization.title, '中文标题')
  assert.equal(Array.from(out.patchedFields).join('|'), 'last_serialization|_state.last_serialization|lastSerialization')
})

await ok('save_workflow_snapshot 提交带新标题的快照到后端，带用户头', async () => {
  await dsh.executeCommand('save_workflow_snapshot', { path: 'workflows/A.json' })
  const r = fetchCalls.find((c) => c.url === '/dsh-bridge/save-workflow')
  assert.ok(r, '没有快照保存请求')
  assert.equal(r.opts.headers['Comfy-User'], 'alice')
  const body = JSON.parse(r.opts.body)
  assert.equal(body.workflow.nodes[0].title, '中文标题')
})

await ok('WebSocket 命令：target 不匹配不执行；匹配时回执 /result', async () => {
  assert.ok(listeners['dsh-bridge-command'])
  const before = fetchCalls.length
  await listeners['dsh-bridge-command']({ detail: { id: 'c1', cmd: 'highlight', payload: { ids: ['9'] }, target: 'client-B' } })
  assert.equal(fetchCalls.length, before, 'target 不匹配的标签执行了命令')
  await listeners['dsh-bridge-command']({ detail: { id: 'c2', cmd: 'highlight', payload: { ids: ['9'] }, target: 'client-A' } })
  const r = fetchCalls.slice(before).find((c) => c.url === '/dsh-bridge/result')
  assert.ok(r, '匹配 target 后没有回执')
  assert.equal(r.opts.headers['Comfy-User'], 'alice')
  assert.deepEqual(JSON.parse(r.opts.body).result.highlighted, ['9'])
})

await ok('心跳与 visibilitychange 补报都触发 /report', () => {
  assert.ok(listeners['document:visibilitychange'])
  const before = fetchCalls.length
  timers.intervals[0].fn()
  listeners['document:visibilitychange']()
  const reports = fetchCalls.slice(before).filter((c) => c.url === '/dsh-bridge/report')
  assert.equal(reports.length, 2)
})

await ok('标签索引、同名冲突和未保存保护',async()=>{
  await assert.rejects(dsh.executeCommand('close_workflow',{index:99}),/Invalid tab index/)
  await assert.rejects(dsh.executeCommand('close_workflow',{path:'.json'}),/Ambiguous workflow/)
  store.openWorkflows[1].isModified=true
  await assert.rejects(dsh.executeCommand('close_workflow',{index:1}),/UNSAVED changes/)
  assert.equal(store.openWorkflows.length,2)
})

console.log(rows.join('\n'))
console.log(`\n结果: ${pass} PASS / ${rows.length - pass} FAIL`)
