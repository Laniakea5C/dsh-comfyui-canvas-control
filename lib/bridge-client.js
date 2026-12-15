// Stable protocol boundary. No filesystem access, no node installation and no
// dependency on the server being on the same computer as the DSH process.
export const TARGET = { type: 'string', description: 'Page id from comfyui_clients; required when several pages match the selected mode.' }
const INSTALL = '解压 ComfyUI-DSH-Canvas 节点包到运行 ComfyUI 的 custom_nodes，重启 ComfyUI 并刷新画布。'

export function serverBase(base, port) {
  const url = new URL(base)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('baseUrl 应为不带凭据、查询参数或片段的 ComfyUI HTTP(S) 根地址。')
  }
  if (port !== undefined && port !== null && port !== '') {
    if (!/^\d+$/.test(String(port)) || +port < 1 || +port > 65535) throw new Error('Invalid ComfyUI port')
    url.port = String(port)
  }
  return url.href.replace(/\/+$/, '')
}

export function headers(token) {
  return { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) }
}

function deadline(signal, ms) {
  const timeout = AbortSignal.timeout(ms)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

const messages = {
  'offline': '无法连接 ComfyUI，请核对根地址和端口，并确认已启动。',
  'unauthorized': '核对 ComfyUI 进程的 DSH_BRIDGE_TOKEN 与客户端令牌。',
  'forbidden': '服务拒绝此来源，请核对回环地址、访问限制和反向代理。',
  'missing': `未检测到画布桥接路由。${INSTALL}`,
  'legacy': `检测到旧桥，未提供 2.x 的版本及 MCP 直连接口。${INSTALL}`,
  'incompatible': `节点协议不匹配，需要协议 2。${INSTALL}`,
  'no-frontend': '节点已加载，请打开 ComfyUI 画布页面并等到它完成上报。',
  'ready': '画布已连接。多页面时先用 comfyui_clients 选择目标。',
}

export async function diagnose(base, token, signal) {
  const check = async (route, secret = token) => {
    const response = await fetch(base + '/dsh-bridge/' + route, {
      redirect: 'error', headers: headers(secret), signal: deadline(signal, 4000),
    })
    const data = response.ok ? await response.json().catch(() => null) : null
    if (!response.ok) await response.body?.cancel()
    return { status: response.status, data }
  }
  let version = null, clients = [], auth = null, state = 'offline', protocol = null
  try {
    let route = 'info'
    let response = await check(route)
    if (response.status === 404 || response.status === 410 || (response.status === 200 && !response.data)) {
      route = 'clients'
      response = await check(route)
    }
    const { data, status } = response
    if (status === 401) state = 'unauthorized'
    else if (status === 403) state = 'forbidden'
    else if (status >= 500) state = 'offline'
    else if (!Array.isArray(data?.clients)) state = 'missing'
    else {
      clients = data.clients
      version = data.version || null
      protocol = data.protocol ?? null
      state = route === 'clients' ? 'legacy' : protocol !== 2 || !version || data.mcpPath !== '/dsh-bridge/mcp'
        ? 'incompatible' : clients.length ? 'ready' : 'no-frontend'
      // Do not return secrets or use a full workflow as an auth probe.
      if (token) {
        const bad = await check(route, 'invalid-' + crypto.randomUUID())
        if (bad.status === 401) auth = true
        else if (bad.status === 200) auth = false
      } else auth = false
    }
  } catch (error) {
    if (signal?.aborted) throw error
  }
  const compatible = ['no-frontend', 'ready'].includes(state)
  return {
    bridgeState: state, hint: messages[state], bridgeInstalled: compatible || ['legacy', 'incompatible'].includes(state),
    bridgeVersion: version, bridgeProtocol: protocol, bridgeUpToDate: compatible,
    mcpUrl: compatible ? `${base}/dsh-bridge/mcp` : null, clientCount: clients.length,
    bridgeAuthEffective: auth, bridgeAuthProbe: auth === true ? 'verified' : auth === false ? 'open' : state,
    checkedAt: Date.now(),
  }
}

export async function listClients(base, token, signal) {
  const response = await fetch(`${base}/dsh-bridge/clients`, {
    headers: headers(token), redirect: 'error', signal: deadline(signal, 5000),
  })
  if (!response.ok) throw new Error(`bridge HTTP ${response.status}: ${messages[({401:'unauthorized',403:'forbidden'})[response.status] || 'missing']}`)
  const data = await response.json().catch(() => null)
  if (!Array.isArray(data?.clients)) throw new Error(messages.missing)
  return data.clients
}

// Always select exactly one page. A failed lookup must never degrade into a
// broadcast: e.g. two pages handling 'run' would queue two real generations.
export async function selectClient(base, token, mode, requested, signal) {
  const clients = await listClients(base, token, signal)
  const allowed = clients.filter(c => c.clientId && c.framed === (mode === 'embedded'))
  if (requested != null) {
    if (allowed.some(c => c.clientId === requested)) return requested
    throw new Error(`targetClientId 不在线或不属于当前模式 (${mode})，请重新查询 comfyui_clients。`)
  }
  if (!allowed.length) throw new Error(`没有可用的 ${mode === 'embedded' ? 'DSH 内嵌' : '外部浏览器'} 画布。请打开相应页面或更改画布模式。`)
  if (allowed.length !== 1) throw new Error('多个画布在线，请使用 comfyui_clients 查询并传入 targetClientId。')
  return allowed[0].clientId
}

export async function dispatch(base, token, cmd, payload, signal, { pollMs = 250, timeoutMs = 8000 } = {}) {
  if (!payload.targetClientId) throw new Error('Missing targetClientId')
  const opts = { headers: headers(token), redirect: 'error', signal: deadline(signal, timeoutMs) }
  const response = await fetch(`${base}/dsh-bridge/command`, {
    ...opts, method: 'POST', body: JSON.stringify({ cmd, payload }),
  })
  if (!response.ok) throw new Error(`bridge command HTTP ${response.status}`)
  const { accepted, id, error } = await response.json()
  if (!accepted || !id) throw new Error(error || 'bridge command not accepted')
  while (!opts.signal.aborted) {
    const r = await fetch(`${base}/dsh-bridge/result/${encodeURIComponent(id)}`, opts)
    if (!r.ok) throw new Error(`bridge result HTTP ${r.status}`)
    const item = await r.json()
    if (item.error !== 'not_found') {
      if (!item.ok) throw new Error(item.error || 'command failed')
      return item.result
    }
    await new Promise(done => setTimeout(done, pollMs))
  }
  signal?.throwIfAborted()
  throw new Error(`命令 ${id} 等待结果超时，可能已执行；请先检查画布或队列，勿自动重试。`)
}
