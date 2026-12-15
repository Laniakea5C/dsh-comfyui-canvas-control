// Exercise the real Host entry without installing a bundle or opening a user profile.
// Desktop: use its Electron Node runtime and shipped peers. CI: substitute only the
// two imports; the registration, routing, diagnostics and requests are production code.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire, registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(process.argv[2] || fileURLToPath(new URL('..', import.meta.url)))
if (!process.env.CANVAS_TEST_ROOT) {
  const dir = mkdtempSync(path.join(tmpdir(), 'canvas-test-'))
  try {
    const runtime = process.env.DSH_NODE_EXECUTABLE || process.execPath
    const result = spawnSync(runtime, [fileURLToPath(import.meta.url), root, ...process.argv.slice(3)], {
      cwd: dir, windowsHide: true, encoding: 'utf8', timeout: 30000,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', HOME: dir, USERPROFILE: dir,
        DSH_HOME: path.join(dir, '.dsh'), CANVAS_TEST_ROOT: dir, COMFYUI_URL: '', COMFYUI_BASE_URL: '', DSH_BRIDGE_TOKEN: '' },
    })
    process.stdout.write(result.stdout || '')
    process.stderr.write(result.stderr || '')
    if (result.error) throw result.error
    process.exitCode = result.status ?? 1
  } finally { rmSync(dir, { recursive: true, force: true }) }
} else {
  const dir = process.env.CANVAS_TEST_ROOT
  assert.equal(process.cwd(), dir)
  const install = process.env.DSH_INSTALL_DIR
  const peer = install ? createRequire(path.join(install, 'package.json')) : null
  const stubs = {
    '@deepseek-ai/dsh-tools': 'export const defineTool = x => x',
    '@deepseek-ai/schemastery': 'const z=new Proxy(()=>z,{get:()=>z});export default z',
  }
  registerHooks({ resolve(specifier, context, next) {
    if (Object.hasOwn(stubs, specifier) && context.parentURL?.startsWith(pathToFileURL(root).href)) {
      const url = peer ? pathToFileURL(peer.resolve(specifier)).href : 'data:text/javascript,' + encodeURIComponent(stubs[specifier])
      return { shortCircuit: true, url }
    }
    return next(specifier, context)
  } })
  const { apply, Config } = await import(pathToFileURL(path.join(root, 'lib/index.js')).href)
  const registry = new Map(), skills = [], sent = [], changes = [], cleanup = []
  let status = 200, clients = [], protocol = 2
  const service = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    res.setHeader('Content-Type', 'application/json')
    const reply = data => res.end(JSON.stringify(data))
    if (url.pathname === '/prefix/dsh-bridge/info') {
      res.statusCode = status
      return reply({ version: '2.0.0', protocol, clients, mcpPath: '/dsh-bridge/mcp' })
    }
    if (url.pathname === '/prefix/dsh-bridge/clients' && status !== 410) return reply({ clients })
    if (url.pathname === '/prefix/dsh-bridge/command') {
      let text = ''; for await (const chunk of req) text += chunk
      sent.push(JSON.parse(text)); return reply({ accepted: true, id: 'one' })
    }
    if (url.pathname === '/prefix/dsh-bridge/result/one') return reply({ ok: true, result: { promptId: 'p' } })
    if (url.pathname === '/prefix/dsh-bridge/workflow') return reply({ updated_at: 1, client_id: url.searchParams.get('targetClientId'),
      workflow: { nodes: [{ id: '12' }], links: [{ id: 3, origin_id: 10, target_id: 12 }] } })
    res.statusCode = 404; reply({ error: 'not found' })
  })
  await new Promise(resolve => service.listen(0, '127.0.0.1', resolve))
  try {
    const port = service.address().port
    const config = { baseUrl: 'http://127.0.0.1:1/prefix/', port, canvasMode: 'external', comfyuiDir: dir }
    mkdirSync(path.join(dir, 'custom_nodes'))
    if (peer) {
      console.log('DSH', peer('./package.json').version, 'Node', process.version)
      const schema = Config['~standard']
      for (const value of [{}, config, { port: '' }]) assert.deepEqual((await schema.validate(value)).issues, undefined)
    } else console.log('Standalone CI: peers stubbed')
    const ctx = { fiber: { config, effectiveConfig: config, entry: { options: { id: 'canvas-test' } } },
      skills: { register: s => skills.push(s) }, tools: { register(t) { assert(!registry.has(t.name)); registry.set(t.name, t) } },
      settings: { update: (...args) => changes.push(args) }, effect: fn => cleanup.push(fn()), on() {} }
    apply(ctx, config)
    const call = (n, a = {}) => registry.get('comfyui_' + n).execute(a, { signal: AbortSignal.timeout(5000) })
    assert.equal(registry.size, 41)
    assert.equal(skills[0]?.name, 'comfyui-canvas-control', 'skill must be registered in memory')
    if (peer) {
      const { Context } = peer('@deepseek-ai/cordis')
      const { SkillRegistry } = peer('@deepseek-ai/dsh-skill')
      const scoped = new SkillRegistry(new Context())
      const dispose = scoped.register(skills[0])
      const loaded = await scoped.get(skills[0].name)
      assert.equal(loaded.content, skills[0].content)
      assert.equal(loaded.resourceBase.path, skills[0].resourceBase.path)
      dispose(); assert.equal(await scoped.get(skills[0].name),undefined)
    }
    assert(skills[0].content.includes('comfyui_read_workflow'))
    assert(existsSync(path.join(skills[0].resourceBase.path, 'references/tool-matrix.md')))
    assert(!existsSync(path.join(dir, '.dsh', 'skills')))
    assert.equal(changes.length, 0, 'no startup settings writes')
    const setup = await call('setup_bridge', { installDir: dir, force: true, restart: true })
    assert.deepEqual(readdirSync(path.join(dir, 'custom_nodes')), [])
    assert.equal(setup.restarted, false)
    assert.equal(setup.bridgeState, 'no-frontend')
    assert.equal(setup.mcpUrl, `http://127.0.0.1:${port}/prefix/dsh-bridge/mcp`)
    for (const [http, state] of [[401,'unauthorized'], [403,'forbidden'], [404,'legacy'], [410,'missing']]) {
      status = http; assert.equal((await call('setup_bridge')).bridgeState, state)
    }
    status = 200; protocol = 3
    assert.equal((await call('config')).bridgeState, 'incompatible')
    protocol = 2; clients = [{clientId:'a',framed:false}, {clientId:'b',framed:false}, {clientId:'c',framed:true}]
    const cfg = await call('config'); assert.equal(cfg.bridgeState, 'ready'); assert.equal(cfg.bridgeVersion, '2.0.0')
    assert.equal((await call('clients')).count, 3)
    await assert.rejects(call('run'), /targetClientId/)
    await assert.rejects(call('run', {targetClientId:'c'}), /targetClientId/)
    assert.equal(sent.length, 0)
    for (const [name,args] of [['run',{}], ['batch_run',{runs:[{overrides:[]}]}], ['save_workflow_snapshot',{}], ['read_workflow',{}]]) {
      const schema = registry.get('comfyui_' + name).parameters
      assert((peer ? schema.properties : schema).targetClientId, `missing targetClientId on ${name}`)
      const result = await call(name, { ...args, targetClientId: 'b' })
      assert.equal(sent.at(-1).payload.targetClientId, 'b')
      if (name === 'read_workflow') {
        assert.equal(result.client_id, 'b'); assert.equal(result.workflow.nodes[0].id, 12)
        assert.equal(result.workflow.links[0].origin_id, 10, 'ComfyUI v1 object links must survive normalization')
      }
    }
    assert.equal(sent.length, 4)
    assert.equal(sent.filter(x => x.cmd === 'run').length, 1)
    if (process.argv[3] === '--smoke-read') {
      const [url, targetClientId, title] = process.argv.slice(4)
      assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/)
      config.baseUrl = url; delete config.port
      const diagnostic = await call('config')
      assert.equal(diagnostic.bridgeState,'ready')
      const result = await call('read_workflow',{targetClientId})
      assert.equal(result.nodes[0].title,title)
      assert.equal(result.nodes[0].widgets_values_named.width,64)
      assert.equal(result.workflow.links.length,1)
      console.log('PASS DSH host read from isolated live canvas')
    }
    console.log('PASS 41 native tools, in-memory skill, no setup writes, diagnostics, single-target routing, graph links')
  } finally { for (const dispose of cleanup) dispose?.(); service.closeAllConnections(); service.close() }
}
