#!/usr/bin/env node
/**
 * test/verify-cli.mjs —— CLI 与 stdio 的双端拆包验收（零依赖，node:* only）。
 *
 *   node test/verify-cli.mjs
 *
 * 覆盖五件事：
 *   1. install 旧命令只给迁移说明，不写 ComfyUI、不提示重启；
 *   2. doctor 识别 2.0 远程 info / 旧桥 / 缺桥 / token / 无前端；
 *   3. stdio 既支持 2026-07-28 server/discover，又保留旧 initialize，工具仍 36 个；
 *   4. 读图 / run / batch_run / 保存 / 需要时的工具支持 targetClientId，且不塞进 payload；
 *   5. 下载按不可信文件名消毒，不写出目标目录。
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import nodePath from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = nodePath.resolve(nodePath.dirname(fileURLToPath(import.meta.url)), '..')
const CLI = nodePath.join(ROOT, 'bin', 'cli.mjs')
const CLI_SRC = nodePath.join(ROOT, 'bin', 'cli.mjs')
const SERVER = nodePath.join(ROOT, 'mcp', 'server.mjs')
const SERVER_SRC = nodePath.join(ROOT, 'mcp', 'server.mjs')
const MATRIX = nodePath.join(ROOT, 'docs', 'client-matrix.md')
const TEMP = mkdtempSync(nodePath.join(tmpdir(), 'verify-cli-'))

let pass = 0
const failures = []
const ok = (name, fn) => {
  try {
    fn()
    pass++
    process.stdout.write(`PASS  ${name}\n`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    failures.push({ name, message })
    process.stdout.write(`FAIL  ${name}\n      ${message.replace(/\n/g, '\n      ')}\n`)
  }
}
const aok = async (name, fn) => {
  try {
    await fn()
    pass++
    process.stdout.write(`PASS  ${name}\n`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    failures.push({ name, message })
    process.stdout.write(`FAIL  ${name}\n      ${message.replace(/\n/g, '\n      ')}\n`)
  }
}

/** 跑一个 node 子进程；lines 是写到 stdin 的 JSON-RPC 行。 */
function runNode(file, args = [], env = {}, lines = [], timeoutMs = 20_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [file, ...args], {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      child.kill()
      reject(new Error(`子进程超时（${timeoutMs}ms）：${file} ${args.join(' ')}\nstdout=${stdout.slice(-600)}\nstderr=${stderr.slice(-600)}`))
    }, timeoutMs)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (c) => { stdout += c })
    child.stderr.on('data', (c) => { stderr += c })
    child.on('error', (error) => {
      if (done) return
      done = true
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
    for (const line of lines) child.stdin.write(`${typeof line === 'string' ? line : JSON.stringify(line)}\n`)
    child.stdin.end()
  })
}

const rpcLines = (...requests) => requests.map((r) => ({
  jsonrpc: '2.0', id: r.id, method: r.method, params: r.params ?? {},
}))

function responses(stdout) {
  return stdout.split('\n').filter(Boolean).map((line) => {
    try { return JSON.parse(line) } catch { return { nonJson: line } }
  })
}

// ─────────────────────────── 假 ComfyUI / 桥接 ───────────────────────────

function createBridge(state) {
  const requests = []
  let seq = 0
  const json = (res, body, status = 200) => {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const raw = Buffer.concat(chunks).toString('utf8')
    let body = null
    try { body = raw ? JSON.parse(raw) : null } catch { body = raw }
    requests.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, body })

    if (url.pathname === '/system_stats') return json(res, { system: { comfyui_version: '0.49.0' } })
    if (url.pathname === '/dsh-bridge/clients') return json(res, {clients:state.info?.clients ?? [{clientId:'page-a'}]})
    if (url.pathname === '/dsh-bridge/info') {
      if (state.infoStatus) return json(res, { error: 'no info' }, state.infoStatus)
      return json(res, state.info ?? {
        version: '2.0.0', protocol: 2,
        clients: [{ clientId: 'page-a', tabCount: 2, activePath: 'workflows/a.json' }],
        mcpPath: '/dsh-bridge/mcp',
      })
    }
    if (url.pathname === '/dsh-bridge/workflow') {
      if (state.workflowStatus) return json(res, { error: 'not found' }, state.workflowStatus)
      return json(res, state.snapshot ?? { nodes: [], workflow: null, prompt: null, updated_at: Date.now() / 1000, clients: [{ clientId: 'page-a', tabCount: 2 }] })
    }
    if (url.pathname === '/dsh-bridge/command' && req.method === 'POST') {
      if (state.commandStatus) return json(res, { ok: false, accepted: false, error: 'rejected' }, state.commandStatus)
      const id = `cmd-${++seq}`
      return json(res, { accepted: true, id, fanout: 1, targets: [] })
    }
    if (url.pathname.startsWith('/dsh-bridge/result/')) {
      return json(res, { id: url.pathname.split('/').at(-1), ok: true, result: state.result ?? { ok: true, promptId: 'p-1' } })
    }
    if (url.pathname.startsWith('/history/')) {
      return json(res, {
        'p-1': {
          status: { status_str: 'success', completed: true },
          outputs: { 9: { images: [{ filename: state.filename ?? 'good.png', subfolder: '', type: 'output' }] } },
        },
      })
    }
    if (url.pathname === '/view') {
      res.writeHead(200, { 'Content-Type': 'image/png' })
      return res.end('FAKE-BYTES')
    }
    return json(res, { error: 'not found' }, 404)
  })
  return {
    state,
    requests,
    async start() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
      return server.address().port
    },
    async stop() { await new Promise((resolve) => server.close(resolve)) },
  }
}

async function withBridge(state, fn) {
  const bridge = createBridge(state)
  const port = await bridge.start()
  try {
    return await fn({ bridge, port, base: `http://127.0.0.1:${port}` })
  } finally {
    await bridge.stop()
  }
}

// ─────────────────────────── 1. CLI 拆包 ───────────────────────────

const cliSource = readFileSync(CLI_SRC, 'utf8')
ok('bin/cli.mjs 不再 import 节点复制所需的 cpSync / 不再定义 BRIDGE_SRC', () => {
  assert.doesNotMatch(cliSource, /BRIDGE_SRC/)
  // cpSync 仍用于写技能（SKILL_SRC），但不得再用于 comfyui-bridge 节点
  const cpCalls = [...cliSource.matchAll(/cpSync\(([^,]+),/g)].map((m) => m[1].trim())
  for (const arg of cpCalls) assert.equal(arg, 'SKILL_SRC', `cpSync 只能用于技能，实际：${arg}`)
})
ok('bin/cli.mjs 不含写节点目录的调用', () => {
  assert.doesNotMatch(cliSource, /custom_nodes['"`]\s*,\s*['"`]ComfyUI-DSH-Canvas/)
})

await aok('install 旧命令只给迁移说明，不写 ComfyUI 也不提示重启', async () => {
  const fake = nodePath.join(TEMP, 'fake-comfy')
  const nodes = nodePath.join(fake, 'custom_nodes')
  mkdirSync(nodes, { recursive: true })
  writeFileSync(nodePath.join(fake, 'main.py'), '# fake')
  const before = readdirSync(nodes).sort().join(',')
  const { code, stdout, stderr } = await runNode(CLI, ['install', '--comfyui-dir', fake])
  const text = stdout + stderr
  assert.equal(code, 0, `install 应正常退出并给迁移说明：${text.slice(0, 500)}`)
  assert.match(text, /不再|已拆|独立包|ZIP|ComfyUI 侧/)
  assert.match(text, /迁移/)
  assert.doesNotMatch(text, /必须重启 ComfyUI|重启 ComfyUI 进程/)
  assert.equal(readdirSync(nodes).sort().join(','), before, 'install 不得写入 custom_nodes/')
})

ok('help 不再把 install 宣传为装桥接节点', () => {
  // help 是同步检查，独立进程结果在下面的异步用例里核验；这里先锁源码文案
  assert.doesNotMatch(cliSource, /把桥接节点装进 ComfyUI/)
})

await aok('help 中 install 标为已退役并指向独立包', async () => {
  const { stdout } = await runNode(CLI, ['--help'])
  assert.match(stdout, /install/)
  assert.match(stdout, /已退役|迁移|独立包|ZIP/)
})

// ─────────────────────────── 2. doctor ───────────────────────────

await aok('doctor 识别 2.0 远程 /dsh-bridge/info（版本/协议/mcpPath/前端数）', async () => {
  await withBridge({}, async ({ bridge, base }) => {
    const { code, stdout, stderr } = await runNode(CLI, ['doctor'], { COMFYUI_BASE_URL: base })
    const text = stdout + stderr
    assert.equal(code, 0, `doctor 应全绿：${text.slice(0, 800)}`)
    assert.match(text, /2\.0\.0/)
    assert.match(text, /协议\s*2|protocol=2/)
    assert.match(text, /\/dsh-bridge\/mcp/)
    assert.match(text, /1 个前端|1 个页面/)
    assert.ok(bridge.requests.some((r) => r.path === '/dsh-bridge/info'), '必须请求 /dsh-bridge/info')
  })
})

await aok('doctor 把只有 workflow 的桥接判为旧版并给升级路径', async () => {
  await withBridge({ infoStatus: 404 }, async ({ base }) => {
    const { stdout, stderr } = await runNode(CLI, ['doctor'], { COMFYUI_BASE_URL: base })
    const text = stdout + stderr
    assert.match(text, /旧版桥接|旧桥接|旧版/)
    assert.match(text, /ZIP|独立包|升级/)
  })
})

await aok('doctor 在 info/workflow 都 404 时明确报缺桥接并指向 ComfyUI 包', async () => {
  await withBridge({ infoStatus: 404, workflowStatus: 404 }, async ({ base }) => {
    const { code, stdout, stderr } = await runNode(CLI, ['doctor'], { COMFYUI_BASE_URL: base })
    const text = stdout + stderr
    assert.equal(code, 1, '缺桥接应失败退出')
    assert.match(text, /桥接/)
    assert.match(text, /ZIP|独立包|custom_nodes/)
  })
})

await aok('doctor 带 token 请求 info 并在 401 时给出 token 不一致提示', async () => {
  await withBridge({ infoStatus: 401 }, async ({ bridge, base }) => {
    const { stdout, stderr } = await runNode(CLI, ['doctor'], {
      COMFYUI_BASE_URL: base,
      COMFYUI_BRIDGE_TOKEN: 'secret-token',
    })
    const text = stdout + stderr
    const info = bridge.requests.find((r) => r.path === '/dsh-bridge/info')
    assert.equal(info?.headers?.authorization, 'Bearer secret-token')
    assert.match(text, /token|令牌/i)
    assert.match(text, /不一致|不匹配|错误/)
  })
})

await aok('doctor 在无前端时如实报告页面未开', async () => {
  await withBridge({ info: { version: '2.0.0', protocol: 2, clients: [], mcpPath: '/dsh-bridge/mcp' } }, async ({ base }) => {
    const { stdout, stderr } = await runNode(CLI, ['doctor'], { COMFYUI_BASE_URL: base })
    const text = stdout + stderr
    assert.match(text, /0 个前端|0 个页面/)
    assert.match(text, /页面没开|页面必须打开|打开.*页面/)
  })
})

// ─────────────────────────── 3. MCP 协议 ───────────────────────────

const INIT_2025 = {
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'verify-cli', version: '0.0.0' } },
}

await aok('server/discover 按 2026-07-28 规范返回版本/能力/元信息', async () => {
  const { stdout } = await runNode(SERVER, [], {}, rpcLines({ id: 1, method: 'server/discover' }))
  const [res] = responses(stdout)
  assert.equal(res.error, undefined, JSON.stringify(res.error))
  const r = res.result
  assert.equal(r.resultType, 'complete')
  assert.ok(r.supportedVersions.includes('2026-07-28'))
  assert.ok(r.supportedVersions.includes('2025-11-25'))
  assert.ok(r.capabilities?.tools, '必须声明 tools 能力')
  assert.equal(r._meta?.['io.modelcontextprotocol/serverInfo']?.name, 'comfyui-canvas')
  assert.equal(typeof r._meta?.['io.modelcontextprotocol/serverInfo']?.version, 'string')
  assert.equal(typeof r.instructions, 'string')
  assert.equal(typeof r.ttlMs, 'number')
  assert.ok(r.cacheScope === 'public' || r.cacheScope === 'private')
})

await aok('现代客户端无需 initialize 直接 tools/list，结果带 resultType 与 serverInfo', async () => {
  const { stdout } = await runNode(SERVER, [], {}, [
    { jsonrpc: '2.0', id: 7, method: 'tools/list', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {}, 'io.modelcontextprotocol/clientInfo': { name: 'verify-cli', version: '0.0.0' } } } },
  ])
  const [res] = responses(stdout)
  assert.equal(res.error, undefined, JSON.stringify(res.error))
  assert.equal(res.result.tools.length, 36)
  assert.equal(res.result.resultType, 'complete')
  assert.equal(res.result._meta?.['io.modelcontextprotocol/serverInfo']?.name, 'comfyui-canvas')
})

await aok('不支持的协议版本返回 -32022 且列出 supported/requested', async () => {
  const { stdout } = await runNode(SERVER, [], {}, [
    { jsonrpc: '2.0', id: 9, method: 'tools/list', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '1900-01-01', 'io.modelcontextprotocol/clientCapabilities': {} } } },
  ])
  const [res] = responses(stdout)
  assert.equal(res.error?.code, -32022)
  assert.ok(res.error.data.supported.includes('2026-07-28'))
  assert.equal(res.error.data.requested, '1900-01-01')
})

await aok('旧 initialize（2025-11-25）仍握手成功并回 serverInfo', async () => {
  const { stdout } = await runNode(SERVER, [], {}, [INIT_2025])
  const [res] = responses(stdout)
  assert.equal(res.result?.protocolVersion, '2025-11-25')
  assert.equal(res.result?.serverInfo?.name, 'comfyui-canvas')
  assert.equal(typeof res.result?.serverInfo?.version, 'string')
  assert.ok(res.result?.capabilities?.tools)
})

ok('stdio 只 import node:*，无第三方依赖', () => {
  const source = readFileSync(SERVER_SRC, 'utf8')
  const imports = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1])
  assert.ok(imports.length > 0)
  for (const name of imports) assert.match(name, /^node:/, `不允许第三方依赖：${name}`)
})

// ─────────────────────────── 4. 多页面 targetClientId ───────────────────────────

const TARGET_TOOLS = [
  'comfyui_clear', 'comfyui_rename_workflow',
  'comfyui_read_workflow', 'comfyui_inspect_canvas', 'comfyui_run', 'comfyui_batch_run',
  'comfyui_get_outputs', 'comfyui_save_workflow', 'comfyui_save_workflow_as',
  'comfyui_save_workflow_snapshot', 'comfyui_attach_file',
]

await aok('多页面相关工具都在 inputSchema 暴露 targetClientId（工具仍 36 个）', async () => {
  const { stdout } = await runNode(SERVER, [], {}, rpcLines({ id: 1, method: 'tools/list' }))
  const { tools } = responses(stdout)[0].result
  assert.equal(tools.length, 36)
  for (const name of TARGET_TOOLS) {
    const tool = tools.find((t) => t.name === name)
    assert.ok(tool, `缺工具 ${name}`)
    assert.equal(tool.inputSchema.properties?.targetClientId?.type, 'string', `${name} 缺 targetClientId`)
  }
})

await aok('run / batch_run / save 把 targetClientId 放在 command body 顶层而非 payload', async () => {
  await withBridge({ result: { ok: true, promptId: 'p-1' } }, async ({ bridge, base }) => {
    const calls = [
      { id: 1, method: 'tools/call', params: { name: 'comfyui_run', arguments: { targetClientId: 'page-a' } } },
      { id: 2, method: 'tools/call', params: { name: 'comfyui_batch_run', arguments: { targetClientId: 'page-a', runs: [{ overrides: [] }] } } },
      { id: 3, method: 'tools/call', params: { name: 'comfyui_save_workflow', arguments: { targetClientId: 'page-a' } } },
      { id: 4, method: 'tools/call', params: { name: 'comfyui_save_workflow_snapshot', arguments: { targetClientId: 'page-a' } } },
    ]
    const { stdout } = await runNode(SERVER, [], {
      COMFYUI_BASE_URL: base,
      COMFYUI_TIMEOUT_MS: '3000',
    }, rpcLines(INIT_2025, ...calls))
    const results = responses(stdout)
    for (const r of results) assert.ok(!r.error, JSON.stringify(r.error))
    const commands = bridge.requests.filter((r) => r.path === '/dsh-bridge/command')
    assert.equal(commands.length, 4, '应有 4 条命令')
    for (const command of commands) {
      assert.equal(command.body.targetClientId, 'page-a', 'targetClientId 必须在 body 顶层')
      assert.equal(command.body.payload?.targetClientId, undefined, 'targetClientId 不得混进 payload')
    }
    assert.deepEqual(
      commands.map((c) => c.body.cmd),
      ['run', 'batch_run', 'save_workflow', 'save_workflow_snapshot'],
    )
  })
})

await aok('读图/读快照带 targetClientId 时用 /workflow?targetClientId= 定点读取', async () => {
  await withBridge({}, async ({ bridge, base }) => {
    const { stdout } = await runNode(SERVER, [], { COMFYUI_BASE_URL: base, COMFYUI_TIMEOUT_MS: '3000' }, rpcLines(
      INIT_2025,
      { id: 2, method: 'tools/call', params: { name: 'comfyui_read_workflow', arguments: { targetClientId: 'page-a' } } },
    ))
    const result = responses(stdout).find((r) => r.id === 2)
    assert.ok(!result?.error, JSON.stringify(result?.error))
    const reads = bridge.requests.filter((r) => r.path === '/dsh-bridge/workflow')
    assert.ok(reads.length >= 1)
    assert.ok(reads.some((r) => r.query?.targetClientId === 'page-a'), 'GET /dsh-bridge/workflow 应带 targetClientId 查询参数')
    const refresh = bridge.requests.find((r) => r.path === '/dsh-bridge/command' && r.body?.cmd === 'refresh_report')
    assert.equal(refresh?.body?.targetClientId, 'page-a', 'refresh_report 也应定点投递')
  })
})

// ─────────────────────────── 5. 安全下载 ───────────────────────────

await aok('下载拒绝不可信文件名中的路径穿越，不写出目标目录', async () => {
  const downloadDir = nodePath.join(TEMP, 'downloads')
  mkdirSync(downloadDir, { recursive: true })
  await withBridge({ filename: '../../escaped.txt' }, async ({ base }) => {
    const { stdout } = await runNode(SERVER, [], {
      COMFYUI_BASE_URL: base,
      COMFYUI_DOWNLOAD_DIR: downloadDir,
      COMFYUI_TIMEOUT_MS: '3000',
    }, rpcLines(
      INIT_2025,
      { id: 2, method: 'tools/call', params: { name: 'comfyui_get_outputs', arguments: { promptId: 'p-1', outputStem: '../bad' } } },
    ))
    const result = responses(stdout).find((r) => r.id === 2)
    assert.ok(!result?.error, JSON.stringify(result?.error))
    const text = result.result.content[0].text
    const doc = JSON.parse(text)
    assert.equal(doc.downloaded.length, 0, '危险文件名不得落盘')
    assert.ok(doc.downloadErrors?.length > 0, '必须报告拒绝原因')
    assert.ok(!existsSync(nodePath.join(TEMP, 'escaped.txt')), '不得写到目标目录外')
    for (const name of readdirSync(downloadDir)) assert.ok(!name.includes('..'), `非法文件名落盘：${name}`)
  })
})

await aok('下载消毒 outputStem，只允许安全文件名', async () => {
  const downloadDir = nodePath.join(TEMP, 'downloads-safe')
  mkdirSync(downloadDir, { recursive: true })
  await withBridge({ filename: 'good.png' }, async ({ base }) => {
    const { stdout } = await runNode(SERVER, [], {
      COMFYUI_BASE_URL: base,
      COMFYUI_DOWNLOAD_DIR: downloadDir,
      COMFYUI_TIMEOUT_MS: '3000',
    }, rpcLines(
      INIT_2025,
      { id: 2, method: 'tools/call', params: { name: 'comfyui_get_outputs', arguments: { promptId: 'p-1', outputStem: 'shot' } } },
    ))
    const doc = JSON.parse(responses(stdout).find((r) => r.id === 2).result.content[0].text)
    assert.equal(doc.downloaded.length, 1)
    assert.equal(doc.downloaded[0].localName, 'shot.01.png')
    const resolved = nodePath.resolve(downloadDir, doc.downloaded[0].localName)
    assert.equal(nodePath.dirname(resolved), nodePath.resolve(downloadDir))
  })
})

await aok('显式导出技能只写指定的临时目录，重复导出不覆盖同版本',async()=>{
  const dir=nodePath.join(TEMP,'explicit-skill')
  for (const action of ['installed','kept']) {
    const out=await runNode(CLI,['skill','--dir',dir])
    assert.equal(out.code,0,out.stderr);assert(out.stdout.includes(action))
    assert.equal(readFileSync(nodePath.join(dir,'comfyui-canvas-control','SKILL.md'),'utf8'),readFileSync(nodePath.join(ROOT,'skill','comfyui-canvas-control','SKILL.md'),'utf8'))
  }
})
await aok('多页下 clients 和 doctor 不读取重型快照',async()=>{
  const clients=[{clientId:'A'},{clientId:'B'}]
  await withBridge({info:{clients,version:'2.0.0',protocol:2,mcpPath:'/dsh-bridge/mcp'},workflowStatus:409},async({bridge,base})=>{
    const {stdout}=await runNode(SERVER,[],{COMFYUI_BASE_URL:base},rpcLines(...['clients','doctor'].map((n,i)=>({id:i+1,method:'tools/call',params:{name:'comfyui_'+n,arguments:{}}}))))
    const [pages,report]=responses(stdout).map(r=>JSON.parse(r.result.content[0].text))
    assert.equal(pages.count,2);assert.equal(report.bridgeVersion,'2.0.0');assert.equal(report.clientCount,2)
    assert(!bridge.requests.some(r=>r.path.endsWith('/workflow')))
  })
})

// ─────────────────────────── 6. 文档遗留文案 ───────────────────────────

ok('client-matrix.md 不再声称「没有 bin」「29/29」「待发布入口」', () => {
  const doc = readFileSync(MATRIX, 'utf8')
  assert.doesNotMatch(doc, /没有 npm bin 入口/)
  assert.doesNotMatch(doc, /29\/29/)
  assert.doesNotMatch(doc, /bin 键不存在/)
  assert.doesNotMatch(doc, /形态 B（待发布）/)
})

ok('client-matrix.md 说明双端独立安装、2.0 info 与本地/远程两种 MCP', () => {
  const doc = readFileSync(MATRIX, 'utf8')
  assert.match(doc, /独立包|ZIP/)
  assert.match(doc, /2\.0\.0/)
  assert.match(doc, /dsh-bridge\/info/)
  assert.match(doc, /dsh-bridge\/mcp/)
  assert.match(doc, /stdio/)
})

// ─────────────────────────── 汇总 ───────────────────────────

try { rmSync(TEMP, { recursive: true, force: true }) } catch { /* 清不掉不影响结论 */ }
const total = pass + failures.length
process.stdout.write(`\n${pass}/${total} PASS, ${failures.length} FAIL\n`)
if (failures.length === 0) process.stdout.write('全部通过 ✅\n')
process.exitCode = failures.length === 0 ? 0 : 1
