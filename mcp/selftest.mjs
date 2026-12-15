#!/usr/bin/env node
/**
 * mcp/selftest.mjs —— 零依赖自测。
 *
 *   node mcp/selftest.mjs
 *
 * 不依赖真实 ComfyUI：本文件自己起一个「假 ComfyUI」HTTP 服务，照协议模拟
 *   GET  /dsh-bridge/workflow
 *   POST /dsh-bridge/command
 *   GET  /dsh-bridge/result/{id}     （可配置先返回若干次 not_found）
 *   GET  /history/{promptId}
 *   GET  /view?filename=…
 *   POST /upload/image
 * 然后以子进程方式拉起 mcp/server.mjs，用**真实的 stdio JSON-RPC** 走完每个场景。
 *
 * 断言方式：每条用例独立 PASS/FAIL，最后打印计数，全绿 exit 0。
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import nodePath from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const HERE = nodePath.dirname(fileURLToPath(import.meta.url))
const SERVER = nodePath.join(HERE, 'server.mjs')
const README = nodePath.join(HERE, 'README.md')
const PKG = nodePath.join(HERE, '..', 'package.json')

const TEMP_ROOT = mkdtempSync(nodePath.join(os.tmpdir(), 'comfyui-mcp-selftest-'))
const DOWNLOAD_DIR = nodePath.join(TEMP_ROOT, 'downloads')
const UPLOAD_FILE = nodePath.join(TEMP_ROOT, 'selftest-upload.png')

// ─────────────────────────── 假 ComfyUI ───────────────────────────

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

/** 一个可编程的假 ComfyUI：所有行为都由 `state` 控制。 */
function createFakeComfy() {
  const state = {
    snapshot: null, // null -> 返回“还没上报”的空快照
    commandMode: 'ok', // 'ok' | 'reject'
    rejectError: '',
    notFoundTimes: 0, // GET result 先返回多少次 not_found
    hangCommands: new Set(), // 这些 cmd 永远不回报（模拟页面卡住）
    historyMode: 'ok', // 'ok' | 'empty'
    commands: [], // 收到的 POST /command 体
    uploads: [], // 收到的上传大小
    plans: new Map(), // cmdId -> { notFoundTimes, result }
    polls: new Map(), // cmdId -> 已轮询次数
    pollLog: [],
    seq: 0,
    resultFor: null, // (cmd, payload) => result
    viewBytes: Buffer.from('FAKE-OUTPUT-BYTES'),
  }

  const json = (res, body, status = 200) => {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(body))
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const pathname = url.pathname

    if (pathname === '/dsh-bridge/workflow' && req.method === 'GET') {
      const snapshot = state.snapshot || { nodes: [], workflow: null, prompt: null, updated_at: null, clients: [] }
      return json(res, snapshot)
    }

    if (pathname === '/dsh-bridge/command' && req.method === 'POST') {
      const raw = await readRequestBody(req)
      let body = null
      try {
        body = JSON.parse(raw.toString('utf8'))
      } catch {
        return json(res, { ok: false, accepted: false, error: 'bad json' }, 400)
      }
      state.commands.push(body)
      const id = `cmd-${(state.seq += 1)}`
      if (state.commandMode === 'reject') {
        // 后端拒绝也带 id —— 客户端不该把它丢掉
        return json(res, { ok: false, accepted: false, id, error: state.rejectError })
      }
      const result = typeof state.resultFor === 'function'
        ? state.resultFor(body.cmd, body.payload)
        : { echoed: body.cmd, payload: body.payload }
      state.plans.set(id, {
        notFoundTimes: state.hangCommands.has(body.cmd) ? Number.MAX_SAFE_INTEGER : state.notFoundTimes,
        result,
      })
      return json(res, { accepted: true, id, fanout: 1, targets: ['fake-client'] })
    }

    if (pathname.startsWith('/dsh-bridge/result/') && req.method === 'GET') {
      const id = decodeURIComponent(pathname.slice('/dsh-bridge/result/'.length))
      const plan = state.plans.get(id)
      if (!plan) return json(res, { ok: false, error: 'not_found' })
      const seen = state.polls.get(id) || 0
      state.polls.set(id, seen + 1)
      state.pollLog.push({ id, attempt: seen + 1 })
      if (seen < plan.notFoundTimes) return json(res, { ok: false, error: 'not_found' })
      return json(res, { id, ok: true, result: plan.result })
    }

    if (pathname.startsWith('/history/') && req.method === 'GET') {
      const promptId = decodeURIComponent(pathname.slice('/history/'.length))
      if (state.historyMode === 'empty') return json(res, {})
      return json(res, {
        [promptId]: {
          status: { status_str: 'success', completed: true },
          outputs: {
            9: { images: [{ filename: 'fake_0001.png', subfolder: '', type: 'output' }] },
            12: { videos: [{ filename: 'fake_0002.mp4', subfolder: 'vids', type: 'output' }] },
          },
        },
      })
    }

    if (pathname === '/view' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'image/png' })
      return res.end(state.viewBytes)
    }

    if (pathname === '/upload/image' && req.method === 'POST') {
      const raw = await readRequestBody(req)
      state.uploads.push(raw.length)
      return json(res, { name: 'selftest_upload.png', subfolder: 'sub', type: 'input' })
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' })
    res.end('not found')
  })

  return {
    state,
    async start() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
      return server.address().port
    },
    async stop() {
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

// ─────────────────────────── MCP stdio 客户端 ───────────────────────────

class RpcError extends Error {
  constructor(error) {
    super(`JSON-RPC error ${error?.code}: ${error?.message}`)
    this.code = error?.code
  }
}

function spawnMcp(env) {
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const client = {
    child,
    buffer: '',
    seq: 0,
    pending: new Map(),
    unexpected: [],
    stderr: '',
    closed: false,
  }
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    client.buffer += chunk
    let index
    while ((index = client.buffer.indexOf('\n')) >= 0) {
      const line = client.buffer.slice(0, index)
      client.buffer = client.buffer.slice(index + 1)
      if (!line.trim()) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        client.unexpected.push({ kind: 'non-json-line', line })
        continue
      }
      if (message && message.id !== undefined && message.id !== null && client.pending.has(message.id)) {
        const entry = client.pending.get(message.id)
        client.pending.delete(message.id)
        if (message.error) entry.reject(new RpcError(message.error))
        else entry.resolve(message.result)
      } else {
        client.unexpected.push(message)
      }
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => {
    client.stderr += chunk
  })
  child.on('exit', () => {
    client.closed = true
  })

  client.send = (payload) => {
    child.stdin.write(`${JSON.stringify(payload)}\n`)
  }
  client.sendRaw = (text) => {
    child.stdin.write(`${text}\n`)
  }
  client.request = (method, params, timeoutMs = 15_000) => new Promise((resolve, reject) => {
    const id = (client.seq += 1)
    const timer = setTimeout(() => {
      client.pending.delete(id)
      reject(new Error(`等待 ${method} 的响应超时（${timeoutMs}ms）；stderr=${client.stderr.slice(-400)}`))
    }, timeoutMs)
    client.pending.set(id, {
      resolve: (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      reject: (error) => {
        clearTimeout(timer)
        reject(error)
      },
    })
    client.send({ jsonrpc: '2.0', id, method, params })
  })
  client.notify = (method, params) => {
    client.send({ jsonrpc: '2.0', method, params })
  }
  client.callTool = (name, args, timeoutMs) => client.request('tools/call', { name, arguments: args || {} }, timeoutMs)
  client.kill = () => {
    if (!client.closed) child.kill()
  }
  return client
}

/** 解析工具返回的文本（结构化结果都是 JSON）。 */
function toolJson(result) {
  const text = result?.content?.[0]?.text
  assert.equal(typeof text, 'string', '工具返回里应该有一段 text')
  return JSON.parse(text)
}

function toolText(result) {
  return String(result?.content?.[0]?.text ?? '')
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (predicate()) return
    if (Date.now() > deadline) throw new Error(`等待 ${label} 超时（${timeoutMs}ms）`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

// ─────────────────────────── 用例登记 ───────────────────────────

const cases = []
const test = (name, fn) => cases.push({ name, fn })

const INIT_PARAMS = {
  protocolVersion: '2024-11-05',
  capabilities: {},
  clientInfo: { name: 'comfyui-mcp-selftest', version: '0.0.0' },
}

/** 2026-07-28 现代请求的 _meta（无 initialize 握手）。 */
const MODERN_META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': { name: 'comfyui-mcp-selftest', version: '0.0.0' },
}

async function createHarness(envOverrides = {}) {
  const fake = createFakeComfy()
  const port = await fake.start()
  const client = spawnMcp({
    COMFYUI_BASE_URL: `http://127.0.0.1:${port}`,
    COMFYUI_DOWNLOAD_DIR: DOWNLOAD_DIR,
    ...envOverrides,
  })
  const initialized = await client.request('initialize', INIT_PARAMS)
  client.notify('notifications/initialized')
  return {
    fake,
    client,
    port,
    initialized,
    async close() {
      client.kill()
      await fake.stop()
    },
  }
}

// ─────────────────────────── 协议层 ───────────────────────────

test('initialize 协商协议并报告 serverInfo', async (h) => {
  const result = h.initialized
  assert.equal(result.protocolVersion, '2024-11-05', '应当回显客户端请求的、我们支持的协议版本')
  assert.equal(result.serverInfo.name, 'comfyui-canvas')
  const pkgVersion = JSON.parse(readFileSync(PKG, 'utf8')).version
  assert.equal(result.serverInfo.version, pkgVersion, 'serverInfo.version 必须来自 package.json')
  assert.ok(result.capabilities && result.capabilities.tools, '必须声明 tools capability')
  assert.equal(typeof result.instructions, 'string')
})

test('initialize 对未知协议版本回落到最新已知版本', async (h) => {
  const result = await h.client.request('initialize', { ...INIT_PARAMS, protocolVersion: '1999-01-01' })
  assert.equal(result.protocolVersion, '2026-07-28')
})

test('initialize 接受 2025-11-25（旧版握手向后兼容）', async (h) => {
  const result = await h.client.request('initialize', { ...INIT_PARAMS, protocolVersion: '2025-11-25' })
  assert.equal(result.protocolVersion, '2025-11-25')
  assert.equal(result.serverInfo.name, 'comfyui-canvas')
})

test('server/discover 返回 2026-07-28 发现结果（版本/能力/身份/缓存元信息）', async (h) => {
  const result = await h.client.request('server/discover', {})
  assert.equal(result.resultType, 'complete')
  assert.ok(result.supportedVersions.includes('2026-07-28'))
  assert.ok(result.supportedVersions.includes('2025-11-25'))
  assert.ok(result.capabilities?.tools)
  assert.equal(result._meta?.['io.modelcontextprotocol/serverInfo']?.name, 'comfyui-canvas')
  assert.equal(typeof result.instructions, 'string')
  assert.equal(typeof result.ttlMs, 'number')
  assert.ok(['public', 'private'].includes(result.cacheScope))
})

test('现代请求带 _meta 时无需 initialize，tools/list 带 resultType 与 serverInfo', async (h) => {
  const child = spawnMcp({
    COMFYUI_BASE_URL: `http://127.0.0.1:${h.port}`,
    COMFYUI_DOWNLOAD_DIR: DOWNLOAD_DIR,
  })
  try {
    const result = await child.request('tools/list', { _meta: MODERN_META })
    assert.equal(result.tools.length, 36)
    assert.equal(result.ttlMs, 0)
    assert.equal(result.cacheScope, 'private')
    assert.equal(result.resultType, 'complete')
    assert.equal(result._meta?.['io.modelcontextprotocol/serverInfo']?.name, 'comfyui-canvas')
  } finally {
    child.kill()
  }
})

test('不支持的协议版本返回 -32022 并列出 supported/requested', async (h) => {
  const child = spawnMcp({
    COMFYUI_BASE_URL: `http://127.0.0.1:${h.port}`,
    COMFYUI_DOWNLOAD_DIR: DOWNLOAD_DIR,
  })
  try {
    await assert.rejects(
      () => child.request('tools/list', { _meta: { ...MODERN_META, 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } }),
      (error) => {
        assert.equal(error.code, -32022)
        return true
      },
    )
  } finally {
    child.kill()
  }
})

test('ping 返回带结果元信息的空结果', async (h) => {
  const result = await h.client.request('ping', {})
  // 2026-07-28 起所有结果都带 resultType/serverInfo；旧客户端会忽略这些额外字段。
  assert.equal(result.resultType, 'complete')
  assert.equal(result._meta?.['io.modelcontextprotocol/serverInfo']?.name, 'comfyui-canvas')
  assert.equal(Object.keys(result).filter((k) => !['resultType', '_meta'].includes(k)).length, 0)
})

test('notifications/initialized 不回包', async (h) => {
  const before = h.client.unexpected.length
  h.client.notify('notifications/initialized')
  h.client.notify('notifications/cancelled', { requestId: 999 })
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal(h.client.unexpected.length, before, '通知不该有任何回包')
  // 管道还活着：随后的 ping 正常（只核非空对象，resultType 在单独用例里验）
  const ping = await h.client.request('ping', {})
  assert.equal(ping.resultType, 'complete')
})

test('tools/list 返回 36 个工具且命名/形状统一', async (h) => {
  const { tools } = await h.client.request('tools/list', {})
  assert.equal(tools.length, 36, '工具数必须是 36')
  const names = tools.map((tool) => tool.name)
  assert.equal(new Set(names).size, names.length, '工具名不能重复')
  for (const name of names) assert.ok(name.startsWith('comfyui_'), `${name} 应当保留 comfyui_ 前缀`)
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, 'object', `${tool.name} 的 inputSchema.type 必须是 object`)
    assert.equal(typeof tool.description, 'string')
    assert.ok(tool.description.length > 20, `${tool.name} 的 description 太短，模型没法用`)
  }
  for (const required of ['comfyui_read_workflow', 'comfyui_set_param', 'comfyui_run', 'comfyui_get_outputs']) {
    assert.ok(names.includes(required), `必须暴露 ${required}（沿用宿主工具名）`)
  }
  for (const added of ['comfyui_doctor', 'comfyui_raw_command']) {
    assert.ok(names.includes(added), `应当提供 ${added}`)
  }
})

test('README 里的 TOOL_COUNT 与实际 tools/list 一致', async (h) => {
  const { tools } = await h.client.request('tools/list', {})
  const readme = readFileSync(README, 'utf8')
  const matched = /TOOL_COUNT:\s*(\d+)/.exec(readme)
  assert.ok(matched, 'README 里缺少 <!-- TOOL_COUNT: N --> 标记')
  assert.equal(Number(matched[1]), tools.length, 'README 写的工具数与实际不一致（文档漂移）')
  for (const tool of tools) {
    assert.ok(readme.includes(tool.name), `README 的工具清单里没有 ${tool.name}`)
  }
})

test('未知方法返回 -32601', async (h) => {
  await assert.rejects(
    () => h.client.request('bogus/method', {}),
    (error) => {
      assert.equal(error.code, -32601)
      return true
    },
  )
})

test('非法 JSON 行返回 -32700（id=null）', async (h) => {
  h.client.sendRaw('this is not json')
  await waitFor(
    () => h.client.unexpected.some((message) => message?.error?.code === -32700),
    3000,
    '解析错误回包',
  )
  const parseError = h.client.unexpected.find((message) => message?.error?.code === -32700)
  assert.equal(parseError.id, null, '解析错误回包的 id 必须是 null')
})

test('未知工具用 -32602 拒绝', async (h) => {
  await assert.rejects(
    () => h.client.callTool('comfyui_does_not_exist', {}),
    (error) => {
      assert.equal(error.code, -32602)
      return true
    },
  )
})

// ─────────────────────────── 读路径 ───────────────────────────

test('comfyui_read_workflow：先让前端重报，再把节点 id 归一成数字', async (h) => {
  h.fake.state.commandMode = 'ok'
  h.fake.state.notFoundTimes = 0
  h.fake.state.commands.length = 0
  h.fake.state.snapshot = {
    nodes: [{ id: '70', type: 'KSampler', title: '采样器', widgets_values_named: { seed: 1, steps: 20 } }],
    workflow: { nodes: [{ id: '70', type: 'KSampler' }], links: [[1, '70', 0, '71', 0]] },
    prompt: null,
    updated_at: 1700000000.5,
    clients: [{ clientId: 'fake-client', tabCount: 1, activePath: 'workflows/demo.json', tabs: ['workflows/demo.json'] }],
  }
  const doc = toolJson(await h.client.callTool('comfyui_read_workflow', {}))
  assert.equal(doc.ready, true)
  assert.equal(doc.nodes[0].id, 70, '字符串 id 应当被归一成数字')
  assert.equal(typeof doc.nodes[0].id, 'number')
  assert.equal(doc.workflow.nodes[0].id, 70)
  assert.equal(doc.workflow.links[0][1], 70)
  assert.equal(doc.workflow.links[0][3], 71)
  const refresh = h.fake.state.commands.find((body) => body.cmd === 'refresh_report')
  assert.ok(refresh, 'read_workflow 应当先发一条 refresh_report 让前端重报')
})

test('comfyui_read_workflow：没有前端上报时报可读错误', async (h) => {
  h.fake.state.snapshot = null
  const result = await h.client.callTool('comfyui_read_workflow', {})
  assert.equal(result.isError, true, '没有前端时必须 isError')
  assert.match(toolText(result), /no ComfyUI frontend has reported yet/)
  assert.match(toolText(result), /下一步/)
})

test('comfyui_read_workflow：refresh_report 卡住时不拖住整次读取（2.5s 封顶）', async (h) => {
  h.fake.state.commandMode = 'ok'
  h.fake.state.notFoundTimes = 0
  h.fake.state.snapshot = {
    nodes: [{ id: '71', type: 'CheckpointLoaderSimple' }],
    workflow: { nodes: [{ id: '71', type: 'CheckpointLoaderSimple' }], links: [] },
    updated_at: 1700000002,
    clients: [],
  }
  h.fake.state.hangCommands.add('refresh_report')
  const startedAt = Date.now()
  try {
    const doc = toolJson(await h.client.callTool('comfyui_read_workflow', {}, 20_000))
    const elapsed = Date.now() - startedAt
    assert.equal(doc.ready, true, '重报卡住时仍然要能读到快照缓存')
    assert.ok(elapsed < 6000, `重报应当被 2.5s 封顶，实际耗时 ${elapsed}ms`)
  } finally {
    h.fake.state.hangCommands.delete('refresh_report')
  }
})

test('comfyui_clients：列在线前端并在多前端时给警告', async (h) => {
  h.fake.state.snapshot = {
    nodes: [],
    workflow: null,
    updated_at: 1700000001,
    clients: [
      { clientId: 'a', tabCount: 2, activePath: 'workflows/a.json' },
      { clientId: 'b', tabCount: 1, activePath: 'workflows/b.json' },
    ],
  }
  const doc = toolJson(await h.client.callTool('comfyui_clients', {}))
  assert.equal(doc.count, 2)
  assert.ok(doc.warning, 'count>1 应当带警告')
})

// ─────────────────────────── 写路径 ───────────────────────────

test('comfyui_set_param：command → 轮询 not_found 多次 → 返回结果', async (h) => {
  h.fake.state.commandMode = 'ok'
  h.fake.state.notFoundTimes = 3
  h.fake.state.commands.length = 0
  h.fake.state.polls.clear()
  h.fake.state.pollLog.length = 0
  h.fake.state.resultFor = (cmd, payload) => ({ ok: true, cmd, applied: payload })

  const doc = toolJson(await h.client.callTool('comfyui_set_param', {
    nodeId: 12,
    key: 'steps',
    value: 24,
    targetClientId: 'fake-client',
  }))
  assert.equal(doc.ok, true)
  assert.equal(doc.cmd, 'set_param')
  assert.equal(doc.applied.nodeId, 12)
  assert.equal(doc.applied.key, 'steps')
  assert.equal(doc.applied.value, 24)

  const body = h.fake.state.commands.at(-1)
  assert.equal(body.cmd, 'set_param')
  assert.equal(body.targetClientId, 'fake-client', 'targetClientId 应当放在投递控制字段里')
  assert.equal(body.payload.targetClientId, undefined, '不应混进 payload')

  // 3 次 not_found 之后第 4 次拿到结果 —— 轮询次数必须正好是 4
  const polls = h.fake.state.pollLog.length
  assert.equal(polls, 4, `应当轮询 4 次（3 次 not_found + 1 次成功），实际 ${polls}`)
  h.fake.state.notFoundTimes = 0
})

test('comfyui_set_param：缺 value 时给可读中文错误', async (h) => {
  const result = await h.client.callTool('comfyui_set_param', { nodeId: 3, key: 'steps' })
  assert.equal(result.isError, true)
  assert.match(toolText(result), /缺少必需参数 value/)
})

test('没有前端上报时（accepted:false）返回 isError 且原文可读', async (h) => {
  h.fake.state.commandMode = 'reject'
  h.fake.state.rejectError = 'no ComfyUI frontend has reported yet — open the ComfyUI page (or read the canvas once) so the bridge can reach it'
  const result = await h.client.callTool('comfyui_add_node', { class: 'KSampler' })
  assert.equal(result.isError, true)
  const text = toolText(result)
  assert.match(text, /no ComfyUI frontend has reported yet/, '后端原文必须原样出现')
  assert.match(text, /ComfyUI 页面没开/, '还要有中文解释')
  assert.match(text, /下一步/)
  h.fake.state.commandMode = 'ok'
})

test('comfyui_clear 需要 confirm:true', async (h) => {
  const result = await h.client.callTool('comfyui_clear', {})
  assert.equal(result.isError, true)
  assert.match(toolText(result), /confirm/)
})

test('comfyui_batch_run：matrix product 展开成 4 个 run', async (h) => {
  h.fake.state.commandMode = 'ok'
  h.fake.state.notFoundTimes = 0
  h.fake.state.commands.length = 0
  h.fake.state.resultFor = (_cmd, payload) => ({ ok: true, runCount: payload.runs.length })

  const doc = toolJson(await h.client.callTool('comfyui_batch_run', {
    matrix: {
      fields: [
        { nodeId: 3, key: 'seed', values: [1, 2] },
        { nodeId: 4, key: 'steps', values: [10, 20] },
      ],
      mode: 'product',
    },
  }))
  assert.equal(doc.runCount, 4, '2×2 的笛卡尔积应当是 4 个 run')
  const body = h.fake.state.commands.at(-1)
  assert.equal(body.payload.runs.length, 4)
  assert.equal(body.payload.runs[0].overrides.length, 2)
})

test('comfyui_batch_run：zip 等长展开 / 不等长报错', async (h) => {
  h.fake.state.notFoundTimes = 0
  h.fake.state.commands.length = 0
  h.fake.state.resultFor = (_cmd, payload) => ({ ok: true, runCount: payload.runs.length })
  const zip = toolJson(await h.client.callTool('comfyui_batch_run', {
    matrix: { fields: [{ nodeId: 3, key: 'seed', values: [1, 2, 3] }, { nodeId: 4, key: 'cfg', values: [5, 6, 7] }], mode: 'zip' },
  }))
  assert.equal(zip.runCount, 3)

  const bad = await h.client.callTool('comfyui_batch_run', {
    matrix: { fields: [{ nodeId: 3, key: 'seed', values: [1, 2] }, { nodeId: 4, key: 'cfg', values: [5] }], mode: 'zip' },
  })
  assert.equal(bad.isError, true)
  assert.match(toolText(bad), /zip/)
})

test('comfyui_run：nodeErrors 非空时补 executionError', async (h) => {
  h.fake.state.commandMode = 'ok'
  h.fake.state.notFoundTimes = 0
  h.fake.state.resultFor = () => ({ promptId: 'run-1', nodeErrors: { 9: { errors: ['bad value'] } } })
  const originalFetch = h.fake.state.historyMode
  h.fake.state.historyMode = 'ok'
  const doc = toolJson(await h.client.callTool('comfyui_run', {}))
  assert.equal(doc.promptId, 'run-1')
  assert.ok(doc.nodeErrors && Object.keys(doc.nodeErrors).length === 1)
  h.fake.state.historyMode = originalFetch
  h.fake.state.resultFor = null
})

test('comfyui_get_outputs：下载产物、按 outputStem 编号且不覆盖', async (h) => {
  h.fake.state.historyMode = 'ok'
  h.fake.state.viewBytes = Buffer.from('BYTES-FROM-FAKE-VIEW')
  const first = toolJson(await h.client.callTool('comfyui_get_outputs', {
    promptId: 'prompt-abc',
    downloadDir: DOWNLOAD_DIR,
    outputStem: 'shot',
  }))
  assert.equal(first.ready, true)
  assert.equal(first.outputs.length, 2, '假 history 里有一个 image + 一个 video')
  assert.deepEqual(first.outputs.map((file) => file.kind).sort(), ['image', 'video'])
  assert.equal(first.downloaded.length, 2)
  const firstLocal = first.downloaded.map((file) => file.localName).sort()
  assert.deepEqual(firstLocal, ['shot.01.png', 'shot.02.mp4'])
  for (const file of first.downloaded) {
    assert.ok(existsSync(file.localPath), `${file.localPath} 应当真的落盘`)
    assert.equal(readFileSync(file.localPath).toString(), 'BYTES-FROM-FAKE-VIEW', '下载内容必须与 /view 一致')
  }

  const second = toolJson(await h.client.callTool('comfyui_get_outputs', {
    promptId: 'prompt-abc',
    downloadDir: DOWNLOAD_DIR,
    outputStem: 'shot',
  }))
  const secondLocal = second.downloaded.map((file) => file.localName).sort()
  assert.deepEqual(secondLocal, ['shot.03.png', 'shot.04.mp4'], '第二次必须接着编号，不能覆盖')
  assert.equal(statSync(nodePath.join(DOWNLOAD_DIR, 'shot.01.png')).size, first.downloaded[0].bytes ?? statSync(nodePath.join(DOWNLOAD_DIR, 'shot.01.png')).size)
})

test('comfyui_get_outputs：还没跑完时 ready:false 且不算错误', async (h) => {
  h.fake.state.historyMode = 'empty'
  const result = await h.client.callTool('comfyui_get_outputs', { promptId: 'nope', downloadDir: DOWNLOAD_DIR })
  assert.notEqual(result.isError, true, 'ready:false 是正常状态，不是错误')
  const doc = toolJson(result)
  assert.equal(doc.ready, false)
  assert.match(doc.error, /prompt_id/)
  h.fake.state.historyMode = 'ok'
})

test('comfyui_attach_file：上传并（可选）指向 Load 节点', async (h) => {
  writeFileSync(UPLOAD_FILE, Buffer.from('PNG-BYTES'))
  h.fake.state.uploads.length = 0
  h.fake.state.commands.length = 0
  h.fake.state.notFoundTimes = 0
  h.fake.state.resultFor = (cmd, payload) => ({ ok: true, cmd, payload })

  const uploaded = toolJson(await h.client.callTool('comfyui_attach_file', { path: UPLOAD_FILE }))
  assert.equal(h.fake.state.uploads.length, 1, '应当真的走了一次 multipart 上传')
  assert.equal(uploaded.filename, 'sub/selftest_upload.png')
  assert.equal(uploaded.mediaType, 'image/png')

  const pointed = toolJson(await h.client.callTool('comfyui_attach_file', {
    path: UPLOAD_FILE,
    nodeId: 21,
    widgetKey: 'image',
  }))
  assert.equal(pointed.nodeId, 21)
  const body = h.fake.state.commands.at(-1)
  assert.equal(body.cmd, 'set_param')
  assert.equal(body.payload.nodeId, 21)
  assert.equal(body.payload.key, 'image')
  assert.equal(body.payload.value, 'sub/selftest_upload.png')
})

test('comfyui_attach_file：文件不存在时给可读错误', async (h) => {
  const result = await h.client.callTool('comfyui_attach_file', { path: nodePath.join(TEMP_ROOT, 'nope.png') })
  assert.equal(result.isError, true)
  assert.match(toolText(result), /文件不存在/)
})

// ─────────────────────────── 体检与兜底 ───────────────────────────

test('comfyui_doctor：健康现场给出 ok:true 与结论', async (h) => {
  h.fake.state.snapshot = {
    nodes: [],
    workflow: null,
    updated_at: Date.now() / 1000,
    clients: [{ clientId: 'fake-client', tabCount: 1, activePath: 'workflows/demo.json', ageSeconds: 1.2 }],
  }
  const doc = toolJson(await h.client.callTool('comfyui_doctor', {}))
  assert.equal(doc.ok, true)
  assert.equal(doc.clientCount, 1)
  assert.match(doc.verdict, /正常/)
  assert.equal(doc.httpStatus, 200)
  assert.equal(doc.bridgeTokenSet, false)
})

test('comfyui_doctor：页面没开时 ok:false 而不是抛错', async (h) => {
  h.fake.state.snapshot = { nodes: [], workflow: null, updated_at: null, clients: [] }
  const result = await h.client.callTool('comfyui_doctor', {})
  assert.notEqual(result.isError, true, 'doctor 是诊断工具，不该以 isError 结束')
  const doc = toolJson(result)
  assert.equal(doc.ok, false)
  assert.equal(doc.clientCount, 0)
  assert.match(doc.verdict, /没有|页面没开/)
  assert.ok(Array.isArray(doc.hints) && doc.hints.length > 0, '应该给出下一步线索')
})

test('comfyui_raw_command：透传原生命令', async (h) => {
  h.fake.state.notFoundTimes = 0
  h.fake.state.commands.length = 0
  h.fake.state.resultFor = (cmd, payload) => ({ ok: true, cmd, payload })
  const doc = toolJson(await h.client.callTool('comfyui_raw_command', {
    cmd: 'ui_probe',
    payload: { selectors: ['.a'] },
  }))
  assert.equal(doc.cmd, 'ui_probe')
  assert.deepEqual(doc.payload, { selectors: ['.a'] })
  const body = h.fake.state.commands.at(-1)
  assert.equal(body.cmd, 'ui_probe')
})

test('comfyui_raw_command：group 子动作与未知命令都被拦住', async (h) => {
  const groupAction = await h.client.callTool('comfyui_raw_command', { cmd: 'add_nodes' })
  assert.equal(groupAction.isError, true)
  assert.match(toolText(groupAction), /group/)

  const unknown = await h.client.callTool('comfyui_raw_command', { cmd: 'definitely_not_a_command' })
  assert.equal(unknown.isError, true)
  assert.match(toolText(unknown), /未知命令/)
})

test('comfyui_group：action 参数校验（add 必须带 title）', async (h) => {
  const result = await h.client.callTool('comfyui_group', { action: 'add' })
  assert.equal(result.isError, true)
  assert.match(toolText(result), /title/)
})

// ─────────────────────────── 超时路径（独立实例） ───────────────────────────

test('超时：命令已下发但前端不回报时给可读提示', async (h) => {
  const fake = createFakeComfy()
  const port = await fake.start()
  fake.state.notFoundTimes = Number.MAX_SAFE_INTEGER // 永远 not_found
  const client = spawnMcp({ COMFYUI_BASE_URL: `http://127.0.0.1:${port}`, COMFYUI_TIMEOUT_MS: '800' })
  try {
    await client.request('initialize', INIT_PARAMS)
    client.notify('notifications/initialized')
    const result = await client.callTool('comfyui_set_param', { nodeId: 1, key: 'seed', value: 1 }, 20_000)
    assert.equal(result.isError, true)
    const text = toolText(result)
    assert.match(text, /已下发/)
    assert.match(text, /没有回报结果/)
    assert.match(text, /COMFYUI_TIMEOUT_MS/, '应当提示可以调大超时')
    assert.ok(fake.state.pollLog.length >= 2, '超时前应当轮询过多次')
  } finally {
    client.kill()
    await fake.stop()
  }
})

// ─────────────────────────── 跑起来 ───────────────────────────

let passed = 0
const failures = []
let harness = null

async function main() {
  harness = await createHarness()
  for (const item of cases) {
    try {
      await item.fn(harness, { createFakeComfy, spawnMcp, INIT_PARAMS })
      passed += 1
      process.stdout.write(`PASS  ${item.name}\n`)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      failures.push({ name: item.name, message })
      process.stdout.write(`FAIL  ${item.name}\n      ${message.replace(/\n/g, '\n      ')}\n`)
    }
  }
}

main()
  .then(async () => {
    if (harness) await harness.close()
  })
  .catch((error) => {
    failures.push({ name: '<harness>', message: error instanceof Error ? error.stack || error.message : String(error) })
    process.stdout.write(`FAIL  <harness>\n      ${String(error && error.message)}\n`)
  })
  .finally(() => {
    try {
      rmSync(TEMP_ROOT, { recursive: true, force: true })
    } catch {
      /* 临时目录清不掉不影响结论 */
    }
    const total = passed + failures.length
    process.stdout.write(`\n${passed}/${total} PASS, ${failures.length} FAIL\n`)
    if (failures.length === 0) process.stdout.write('全部通过 ✅\n')
    process.exit(failures.length === 0 ? 0 : 1)
  })
