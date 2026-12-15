#!/usr/bin/env node
/**
 * comfyui-canvas —— 零依赖的 MCP server（stdio 传输）。
 *
 * 它把 dsh-comfyui-canvas-control 插件里那套「操控活画布」的能力，暴露给任何支持
 * MCP 的 agent 客户端（Claude / ChatGPT / Kimi / Trae / WorkBuddy / ZCode /
 * Antigravity / 千问 / MiniMax …），不需要装 DSH。
 *
 * 架构（一句话）：
 *   本文件 = HTTP 客户端 → ComfyUI 里的桥接节点（custom_nodes/ComfyUI-DSH-Canvas）
 *   → 浏览器里那个 ComfyUI 页面（注入的 bridge.js）→ 真正执行 LiteGraph 操作。
 *   所以「页面没开」时所有画布工具都会失败，这不是 bug，是这条通道的前提。
 *
 * 硬约束（不要改）：
 *   - 零运行时依赖：只用 Node 内置模块。**不许** import @modelcontextprotocol/sdk
 *     或任何第三方包 —— npx 要秒装，市场安全审查也会盯这一点。
 *   - stdio 传输：换行分隔的 JSON-RPC 2.0（每行一个对象），不用 Content-Length 头。
 *   - Node ESM + 全局 fetch（>= 18）。
 *   - stdout 只允许出现 JSON-RPC 报文；所有日志走 stderr。
 *
 * 后端 HTTP 协议（已实测，照抄不发明）：
 *   GET  {base}/dsh-bridge/workflow         读画布快照（含 clients 清单）
 *   POST {base}/dsh-bridge/command          { cmd, payload, id?, targetClientId?, workflowPath? }
 *   GET  {base}/dsh-bridge/result/{cmd_id}  轮询结果；not_found = 还没好，继续等
 *   POST {base}/dsh-bridge/save-workflow    { path, workflow } 快照落盘（由前端代发）
 *   可选认证：COMFYUI_BRIDGE_TOKEN → Authorization: Bearer <token>
 *            （只对 /dsh-bridge/* 生效；/upload/image、/history、/view 是 ComfyUI
 *              原生端点，不带 token，和宿主插件同一信任模型）
 */

import { createInterface } from 'node:readline'
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import nodePath from 'node:path'
import { fileURLToPath } from 'node:url'

// ─────────────────────────────── 常量 ───────────────────────────────

const HERE = nodePath.dirname(fileURLToPath(import.meta.url))

/** 读本包 package.json 的 version；读不到就退化，绝不因此起不来。 */
function readPackageVersion() {
  try {
    const raw = readFileSync(nodePath.join(HERE, '..', 'package.json'), 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed.version === 'string' && parsed.version) return parsed.version
  } catch {
    /* 包结构被裁剪（例如只发布 mcp/ 目录）——用兜底版本号 */
  }
  return '0.0.0'
}

const VERSION = readPackageVersion()
const SERVER_INFO = { name: 'comfyui-canvas', version: VERSION }

/**
 * 双时代（dual-era）协议：
 *   - 现代 2026-07-28：每个请求用 _meta 声明版本，无 initialize 握手，
 *     server 必须实现 server/discover（MCP 官方规范 2026-07-28）。
 *   - 旧版 2025-11-25 及更早：initialize 握手，保留原样兼容既有客户端。
 */
const PROTOCOL_VERSION = '2026-07-28'
const SUPPORTED_PROTOCOLS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25', '2026-07-28']
const LEGACY_PROTOCOL_VERSION = '2025-06-18'
const SERVER_CAPABILITIES = { tools: { listChanged: false } }
const DISCOVERY_INSTRUCTIONS =
  '操控用户本机正在运行的 ComfyUI 画布（不是后台 API，是用户眼前那张图）。' +
  '第一次动手前先跑 comfyui_doctor：它一次看清 ComfyUI 有没有在跑、页面有没有在报、有几个前端在线。' +
  '页面没开时所有画布工具都会失败并返回 "no ComfyUI frontend has reported yet" —— 那不是 bug，' +
  '而是这条通道的前提（桥接脚本跑在 ComfyUI 页面里）。'

const DEFAULT_BASE_URL = 'http://127.0.0.1:8188'
const DEFAULT_TIMEOUT_MS = 30_000
/** 轮询间隔：150ms 起步，逐次退避，封顶 500ms。 */
const POLL_START_MS = 150
const POLL_MAX_MS = 500
/** 结果文本超过这个长度就不再格式化缩进（省 token）。 */
const PRETTY_LIMIT = 4000

/**
 * 协议里真实存在的 39 条命令名（comfyui_raw_command 的白名单）。
 *
 * 注意其中 5 条是 `group` 的**子动作**（bridge.js 里是 group 分支内的内层 switch），
 * 不是顶层命令：单独发 cmd:"add" 会被前端判成 unknown command。见 GROUP_ACTIONS。
 */
const COMMANDS = [
  'activate_workflow', 'add', 'add_node', 'add_nodes', 'align_nodes', 'batch_run', 'clear',
  'close_workflow', 'command', 'connect', 'create_workflow', 'disconnect', 'export_api', 'group',
  'highlight', 'inject_text', 'inspect', 'layout_graph', 'list', 'list_workflows', 'load_workflow',
  'move_node', 'new_canvas', 'open_workflow', 'refresh_report', 'remove_node', 'remove_nodes',
  'rename', 'rename_node', 'rename_workflow', 'run', 'save_workflow', 'save_workflow_as',
  'save_workflow_snapshot', 'set_param', 'space', 'tidy', 'ui_probe', 'validate',
]

/** 这 5 个名字是 `group` 的子动作，必须包在 cmd:"group" + payload.action 里发。 */
const GROUP_ACTIONS = ['add', 'add_nodes', 'list', 'remove_nodes', 'rename']

const MEDIA_TYPE_BY_EXT = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
  wav: 'audio/wav', mp3: 'audio/mpeg', ogg: 'audio/ogg', flac: 'audio/flac', m4a: 'audio/mp4', aac: 'audio/aac',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska', avi: 'video/x-msvideo',
  glb: 'model/gltf-binary', gltf: 'model/gltf+json', obj: 'model/obj', fbx: 'model/fbx', stl: 'model/stl',
  txt: 'text/plain', md: 'text/markdown', srt: 'application/x-subrip',
  json: 'application/json', csv: 'text/csv', yaml: 'application/yaml', yml: 'application/yaml',
}

// ─────────────────────────────── 环境配置 ───────────────────────────────
//
// 每次调用现读环境变量：这样同一个进程换不了配置，但测试/嵌入方在 import 之后
// 改 process.env 仍然有效，行为可预测。

function toPositiveInt(value, fallback) {
  const n = Number.parseInt(String(value ?? ''), 10)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

function config() {
  const rawBase = String(process.env.COMFYUI_BASE_URL || '').trim()
  let url
  try { url = new URL(rawBase || DEFAULT_BASE_URL) } catch { throw new Error('Invalid COMFYUI_BASE_URL') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Set COMFYUI_BASE_URL to an HTTP(S) root without credentials, query or fragment.')
  }
  return {
    baseUrl: url.href.replace(/\/+$/, ''),
    token: String(process.env.COMFYUI_BRIDGE_TOKEN || '').trim(),
    timeoutMs: toPositiveInt(process.env.COMFYUI_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
    downloadDir: String(process.env.COMFYUI_DOWNLOAD_DIR || '').trim(),
  }
}

// ─────────────────────────────── 错误与文案 ───────────────────────────────

/**
 * 面向用户的工具错误。message 是给模型直接读的中文；hint 是「下一步怎么办」。
 * 永远不要把异常栈塞进 text —— 模型看不懂，还白烧 token。
 */
class ToolError extends Error {
  constructor(message, hint = '') {
    super(message)
    this.name = 'ToolError'
    this.hint = hint
  }
}

/** 把这些错误拼成给模型看的一段话。 */
function humanizeError(error) {
  const message = error instanceof Error ? error.message : String(error)
  const hint = error instanceof ToolError && error.hint ? error.hint : ''
  return hint ? `${message}\n\n下一步：${hint}` : message
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function clampNumber(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

// ─────────────────────────────── HTTP 层 ───────────────────────────────

function bridgeHeaders(extra) {
  const headers = { ...(extra || {}) }
  const { token } = config()
  if (token) headers.Authorization = `Bearer ${token}`
  return headers
}

/** 带超时的 fetch；把网络层异常翻译成可读中文。 */
async function fetchWithTimeout(url, options = {}) {
  const timeoutMs = toPositiveInt(options.timeoutMs, config().timeoutMs)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, {
      method: options.method || 'GET',
      redirect: 'error',
      headers: options.headers,
      body: options.body,
      signal: controller.signal,
    })
  } catch (error) {
    const name = error && typeof error === 'object' ? error.name : ''
    const message = error instanceof Error ? error.message : String(error)
    if (name === 'AbortError' || /abort/i.test(message)) {
      throw new ToolError(
        `请求超时（${timeoutMs} ms）：${url}`,
        'ComfyUI 可能很忙或没响应。可用环境变量 COMFYUI_TIMEOUT_MS 调大超时后重启本服务。',
      )
    }
    if (/ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|fetch failed|socket hang up/i.test(message)) {
      throw new ToolError(
        `连不上 ComfyUI：${url} —— ${message}`,
        '确认 ComfyUI 正在运行（浏览器能打开该地址），端口没写错；远程/别的端口请设置 COMFYUI_BASE_URL。',
      )
    }
    throw new ToolError(`HTTP 请求失败：${url} —— ${message}`)
  } finally {
    clearTimeout(timer)
  }
}

/** 把非 2xx 的响应翻译成可读错误（401/404 是两种最常见的配置问题）。 */
function httpFailure(res, body, what) {
  const status = res.status
  const snippet = String(body || '').slice(0, 300).trim()
  if (status === 401 || status === 403) {
    return new ToolError(
      `桥接拒绝了请求（HTTP ${status}）：${what}`,
      'COMFYUI_BRIDGE_TOKEN 必须与 ComfyUI 侧的环境变量 DSH_BRIDGE_TOKEN 完全一致（含大小写、别带多余空格）；没设 token 时请把本端的也清空。',
    )
  }
  if (status === 404) {
    return new ToolError(
      `这个 ComfyUI 上没有对应的桥接路由（HTTP 404）：${what}`,
      '说明 ComfyUI-DSH-Canvas 桥接节点还没装进 custom_nodes/，或者装了但没重启 ComfyUI。',
    )
  }
  return new ToolError(`桥接请求失败（HTTP ${status}）：${what}${snippet ? ` —— ${snippet}` : ''}`)
}

/** 把可选的目标页面写进 URL 查询串，避免多个页面误读同一个缓存。 */
function withTarget(url, targetClientId) {
  const id = typeof targetClientId === 'string' && targetClientId.trim() ? targetClientId.trim() : ''
  return id ? `${url}?targetClientId=${encodeURIComponent(id)}` : url
}

/** 读画布快照：GET /dsh-bridge/workflow?targetClientId=…（带 clients 清单）。 */
async function getSnapshot(targetClientId, route = 'workflow') {
  const { baseUrl, timeoutMs } = config()
  const url = withTarget(`${baseUrl}/dsh-bridge/${route}`, targetClientId)
  const res = await fetchWithTimeout(url, {
    headers: bridgeHeaders(),
    timeoutMs: Math.min(timeoutMs, 15_000),
  })
  const text = await res.text()
  if (route === 'clients' && res.status === 404) return getSnapshot()
  if (!res.ok) throw httpFailure(res, text, `GET /dsh-bridge/${route}`)
  if (!text) return {}
  try {
    return JSON.parse(text)
  } catch {
    throw new ToolError(
      '桥接返回的不是合法 JSON：GET /dsh-bridge/workflow',
      '可能 COMFYUI_BASE_URL 指到了一个普通网页/代理，而不是 ComfyUI 本体。',
    )
  }
}

/**
 * 组合超时：工具自带的 floor（这条命令本来就慢）与全局超时取大；
 * 显式传了 timeoutMs（comfyui_raw_command）就用它，并夹在合理区间内。
 */
function resolveTimeout(floorMs = 0, explicit) {
  if (Number.isFinite(explicit) && explicit > 0) return clampNumber(explicit, 500, 900_000)
  const base = config().timeoutMs
  return Math.max(base, Number.isFinite(floorMs) ? floorMs : 0)
}

/** 后端明确拒绝（accepted:false）时的文案。原文 error 必须原样保留给用户看。 */
function commandRejected(cmd, error, cmdId) {
  const reason = String(error || '（后端没有给出原因）')
  let hint = ''
  if (/no ComfyUI frontend has reported/i.test(reason)) {
    hint = 'ComfyUI 页面没开。桥接脚本跑在页面里：请在浏览器里打开 ComfyUI 页面，加载后它会自动上报，再重试这条命令。'
  } else if (/no frontend matches target/i.test(reason)) {
    hint = 'targetClientId / workflowPath 没有匹配到任何在线页面。先用 comfyui_clients 看现场有哪几个前端，再照着传。'
  } else if (/unauthorized/i.test(reason)) {
    hint = '认证失败：COMFYUI_BRIDGE_TOKEN 与 ComfyUI 侧的 DSH_BRIDGE_TOKEN 不一致。'
  }
  const wrapped = new ToolError(`ComfyUI 桥接没有接受命令 ${cmd}：${reason}`, hint)
  wrapped.cmdId = cmdId
  return wrapped
}

function timeoutError(cmd, cmdId, totalMs) {
  const wrapped = new ToolError(
    `命令 ${cmd} 已下发（id=${cmdId}），但前端在 ${(totalMs / 1000).toFixed(1)} 秒内没有回报结果。`,
    '这通常意味着 ComfyUI 页面卡住了、被关掉了，或者这条命令本身太重（大工作流 / 大批量）。' +
      '建议：确认页面还在前台且能操作；用 comfyui_doctor 看还有没有前端在线；' +
      '必要时把 COMFYUI_TIMEOUT_MS 调大，或用 comfyui_raw_command 给单个命令传更大的 timeoutMs。',
  )
  wrapped.cmdId = cmdId
  wrapped.timedOut = true
  return wrapped
}

/**
 * 轮询结果。协议要点：
 *   { ok:false, error:'not_found' } —— 还没好，继续轮询（不是失败！）
 *   { id, ok:true,  result:{...} }  —— 成功
 *   { id, ok:false, error:'...' }   —— 前端执行失败
 */
async function pollResult(cmdId, cmd, totalMs, startedAt) {
  const { baseUrl } = config()
  let interval = POLL_START_MS
  let polls = 0
  let lastTransient = null
  for (;;) {
    polls += 1
    let item = null
    let transient = null
    try {
      const res = await fetchWithTimeout(`${baseUrl}/dsh-bridge/result/${encodeURIComponent(cmdId)}`, {
        headers: bridgeHeaders(),
        timeoutMs: Math.min(8000, Math.max(1000, totalMs)),
      })
      const text = await res.text()
      if (!res.ok) {
        transient = httpFailure(res, text, `GET /dsh-bridge/result/${cmdId}`)
      } else if (text) {
        try {
          item = JSON.parse(text)
        } catch {
          transient = new ToolError(`轮询结果返回的不是合法 JSON（id=${cmdId}）`)
        }
      }
    } catch (error) {
      transient = error instanceof Error ? error : new ToolError(String(error))
    }
    if (transient) lastTransient = transient

    if (item && item.error !== 'not_found') {
      if (item.ok === false) {
        throw new ToolError(
          `命令 ${cmd} 在前端执行失败：${String(item.error || '（前端没有给出原因）')}`,
          '这条错误来自 ComfyUI 页面里的桥接脚本本身（例如节点 id 不存在、目标输入已被占用）。' +
            '先 comfyui_read_workflow / comfyui_inspect_canvas 核对现场，再重试。',
        )
      }
      return item.result !== undefined ? item.result : { ok: true }
    }

    if (Date.now() - startedAt >= totalMs) {
      const err = timeoutError(cmd, cmdId, totalMs)
      if (lastTransient) err.hint = `${err.hint}\n最后一次轮询的传输异常：${lastTransient.message}`
      throw err
    }
    await sleep(interval)
    interval = Math.min(POLL_MAX_MS, Math.round(interval * 1.5))
    void polls
  }
}

/**
 * 下发一条桥接命令并等待前端结果。整条链路：
 *   POST /dsh-bridge/command → 拿 id（**accepted:false 也带 id，别丢**）→ 轮询结果。
 *
 * options.capMs：给「尽力而为」的调用封顶（例如读快照前的 refresh_report），
 *                这样即使页面卡住也不会把整次读操作拖满全局超时。
 */
async function callCommand(cmd, payload = {}, options = {}) {
  const { baseUrl } = config()
  let totalMs = resolveTimeout(options.floorMs, options.timeoutMs)
  if (Number.isFinite(options.capMs) && options.capMs > 0) totalMs = Math.min(totalMs, options.capMs)
  const startedAt = Date.now()

  const body = { cmd, payload: payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {} }
  // 投递控制字段按协议放在 body 顶层（后端也会兜底看 payload 里的同名键）。
  if (options.targetClientId) body.targetClientId = String(options.targetClientId)
  if (options.workflowPath) body.workflowPath = String(options.workflowPath)

  const res = await fetchWithTimeout(`${baseUrl}/dsh-bridge/command`, {
    method: 'POST',
    headers: bridgeHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(body),
    timeoutMs: Math.min(totalMs, 15_000),
  })
  const text = await res.text()
  if (!res.ok) throw httpFailure(res, text, `POST /dsh-bridge/command (${cmd})`)

  let parsed = null
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    throw new ToolError(
      `桥接的 /dsh-bridge/command 返回的不是合法 JSON（cmd=${cmd}）`,
      '大概率 COMFYUI_BASE_URL 没指向 ComfyUI 本体（指到了别的网页/代理）。',
    )
  }
  const cmdId = parsed && parsed.id ? String(parsed.id) : ''
  if (!parsed || !parsed.accepted) throw commandRejected(cmd, parsed && parsed.error, cmdId)
  if (!cmdId) throw new ToolError(`桥接接受了命令 ${cmd} 却没有返回 id，无法轮询结果`)
  return await pollResult(cmdId, cmd, totalMs, startedAt)
}

/** 原生 ComfyUI 端点（不是桥接）：读 /history/{promptId}。 */
async function fetchHistoryItem(promptId) {
  const { baseUrl } = config()
  const res = await fetchWithTimeout(`${baseUrl}/history/${encodeURIComponent(promptId)}`, {
    timeoutMs: 15_000,
  })
  const text = await res.text()
  if (!res.ok) throw httpFailure(res, text, `GET /history/${promptId}`)
  let history = null
  try {
    history = text ? JSON.parse(text) : null
  } catch {
    throw new ToolError(`ComfyUI 的 /history 返回的不是合法 JSON（promptId=${promptId}）`)
  }
  return history && history[promptId] ? history[promptId] : null
}

// ─────────────────────────────── 纯函数 ───────────────────────────────

/**
 * 节点/连线 id 归一成数字。新版前端把 id 报成字符串（"70"），而所有写操作都
 * 声明 number —— 不归一，模型每个调用都得自己转，跨客户端就会被各家转换搞错。
 * 非数字 id 原样保留。
 */
function normalizeSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return snapshot
  const toNumberish = (value) => {
    const n = Number(value)
    return Number.isFinite(n) ? n : value
  }
  const out = { ...snapshot }
  if (Array.isArray(snapshot.nodes)) {
    out.nodes = snapshot.nodes.map((node) => {
      if (!node || typeof node !== 'object' || !('id' in node)) return node
      return { ...node, id: toNumberish(node.id) }
    })
  }
  if (snapshot.workflow && typeof snapshot.workflow === 'object' && Array.isArray(snapshot.workflow.nodes)) {
    out.workflow = {
      ...snapshot.workflow,
      nodes: snapshot.workflow.nodes.map((node) => {
        if (!node || typeof node !== 'object' || !('id' in node)) return node
        return { ...node, id: toNumberish(node.id) }
      }),
      links: Array.isArray(snapshot.workflow.links)
        ? snapshot.workflow.links.map((link) => {
          if (!Array.isArray(link)) return link
          return [link[0], toNumberish(link[1]), link[2], toNumberish(link[3]), ...link.slice(4)]
        })
        : snapshot.workflow.links,
    }
  }
  return out
}

/** batch_run 的 matrix 形式展开成具体的 runs（zip = 并行槽位，product = 笛卡尔积）。 */
function expandBatchMatrix(args) {
  if (Array.isArray(args?.runs)) {
    if (args.matrix || !args.runs.length || args.runs.length > 256) throw new ToolError('use runs (1–256) OR matrix')
    return args.runs
  }
  const matrix = args?.matrix
  if (!matrix || typeof matrix !== 'object') {
    throw new ToolError(
      'comfyui_batch_run 需要 runs 或 matrix 之一',
      '要么传 runs：[{overrides:[{nodeId,key,value}]}, …]，要么传 matrix：{fields:[{nodeId,key,values:[…]}], mode:"zip"|"product"}。',
    )
  }
  const fields = Array.isArray(matrix.fields) ? matrix.fields : []
  if (fields.length === 0) {
    throw new ToolError('matrix.fields 必须是非空数组，元素形如 {nodeId, key, values:[…]}')
  }
  const normalized = fields.map((field) => {
    if (!field || typeof field !== 'object' || !Array.isArray(field.values)) {
      throw new ToolError(`matrix 字段非法：需要 {nodeId, key, values: []}，收到 ${JSON.stringify(field)}`)
    }
    return { nodeId: field.nodeId, key: field.key, values: field.values }
  })
  const mode = matrix.mode === 'zip' ? 'zip' : 'product'
  if (fields.length > 64 || normalized.some(f => !f.values.length || f.values.length > 256) ||
      (mode === 'product' && normalized.reduce((n, f) => n * f.values.length, 1) > 256)) {
    throw new ToolError('Batch limit: 64 fields, 256 runs. Split the request.')
  }

  if (mode === 'zip') {
    const length = Math.min(...normalized.map((field) => field.values.length))
    for (const field of normalized) {
      if (field.values.length !== length) {
        throw new ToolError(
          `zip 模式要求所有字段等长（收到 ${field.values.length} 与 ${length}）`,
          '把每个字段的 values 补齐到同样长度，或者改用 mode:"product"（全组合）。',
        )
      }
    }
    const runs = []
    for (let i = 0; i < length; i += 1) {
      runs.push({ overrides: normalized.map((f) => ({ nodeId: f.nodeId, key: f.key, value: f.values[i] })) })
    }
    return runs
  }

  // product：逐字段做笛卡尔积，字段顺序稳定（最后一个字段变化最快）
  let combos = [[]]
  for (const field of normalized) {
    const next = []
    for (const combo of combos) {
      for (const value of field.values) {
        next.push([...combo, { nodeId: field.nodeId, key: field.key, value }])
      }
    }
    combos = next
  }
  return combos.map((combo) => ({ overrides: combo }))
}

/** 扫描目录里已有的 `<stem>.<NN>.<ext>`，返回下一个编号（没有就 1）。 */
function nextStemNumber(existingNames, stem) {
  if (!stem) return 1
  const prefix = `${stem}.`
  const numbers = []
  for (const name of existingNames) {
    if (!String(name).startsWith(prefix)) continue
    const rest = String(name).slice(prefix.length)
    const dot = rest.indexOf('.')
    if (dot <= 0) continue
    const numText = rest.slice(0, dot)
    if (/^\d+$/.test(numText)) numbers.push(Number(numText))
  }
  return numbers.length > 0 ? Math.max(...numbers) + 1 : 1
}

/** 从 ComfyUI history 里抽出结构化的执行错误（null = 没出错）。 */
function extractExecutionError(item) {
  const status = item?.status
  if (!status) return null
  const shape = (e) => ({
    nodeId: e.node_id ?? null,
    nodeType: e.node_type ?? null,
    exceptionType: e.exception_type ?? null,
    message: e.exception_message ?? null,
    traceback: Array.isArray(e.traceback) ? e.traceback.join('\n').slice(0, 2000) : (e.traceback ?? null),
  })
  if (status.execution_error && typeof status.execution_error === 'object') return shape(status.execution_error)
  if (Array.isArray(status.messages)) {
    for (const entry of status.messages) {
      if (Array.isArray(entry) && entry[0] === 'execution_error' && entry[1] && typeof entry[1] === 'object') {
        return shape(entry[1])
      }
    }
  }
  return null
}

function mediaTypeOf(ext) {
  const key = String(ext || '').trim().toLowerCase().replace(/^\./, '')
  return MEDIA_TYPE_BY_EXT[key] || null
}

// ─────────────────────────────── 参数校验 ───────────────────────────────

function needString(args, key, hint) {
  const value = args?.[key]
  if (typeof value !== 'string' || value === '') {
    throw new ToolError(`缺少必需参数 ${key}${hint ? `（${hint}）` : ''}`)
  }
  return value
}

function needNumber(args, key, hint) {
  const value = args?.[key]
  if (value === undefined || value === null || value === '') {
    throw new ToolError(`缺少必需参数 ${key}${hint ? `（${hint}）` : ''}`)
  }
  const n = Number(value)
  if (!Number.isFinite(n)) throw new ToolError(`参数 ${key} 必须是数字，收到 ${JSON.stringify(value)}`)
  return n
}

function optionalNumber(args, key, hint) {
  const value = args?.[key]
  if (value === undefined || value === null || value === '') return undefined
  const n = Number(value)
  if (!Number.isFinite(n)) throw new ToolError(`参数 ${key} 必须是数字，收到 ${JSON.stringify(value)}`)
  return n
}

function optionalNumberArray(args, key) {
  const value = args?.[key]
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value)) throw new ToolError(`参数 ${key} 必须是数字数组`)
  return value.map((item) => {
    const n = Number(item)
    if (!Number.isFinite(n)) throw new ToolError(`参数 ${key} 里出现了非数字：${JSON.stringify(item)}`)
    return n
  })
}

/** 把工具参数里的 targetClientId 抽出来（几乎所有写操作都吃它）。 */
function targetOf(args) {
  const value = args?.targetClientId
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

// ─────────────────────────────── 工具注册表 ───────────────────────────────
//
// 命名纪律：**沿用宿主插件已有的 comfyui_* 名字**。同一份技能文档在 DSH 里和
// 别的客户端里都能用，模型不用学两套名字。description 也尽量与宿主保持一致。
//
// 每个工具：{ name, description, inputSchema, run(args) }。
// inputSchema 只写 properties/required —— 故意不写 additionalProperties:false，
// 避免不同客户端的参数校验把合法的多余字段直接拒掉。

const TARGET_PARAM = {
  type: 'string',
  description: 'Select one page using clientId from comfyui_clients. Required when multiple pages are open.',
}

const TOOLS = [
  // ── 体检 ───────────────────────────────────────────────────────────────
  {
    name: 'comfyui_doctor',
    description: 'One-shot health check for this channel (MCP form of comfyui_config + comfyui_clients): is ComfyUI reachable, ' +
      'does it expose the /dsh-bridge routes, is any ComfyUI page reporting, how many frontends are online. ' +
      'Run this FIRST when anything looks wrong — it returns a human-readable verdict plus structured facts. ' +
      'It never throws: a broken setup is reported as ok:false with hints.',
    inputSchema: { type: 'object', properties: {} },
    async run() {
      const { baseUrl, token, timeoutMs, downloadDir } = config()
      const report = {
        ok: false,
        baseUrl,
        serverName: SERVER_INFO.name,
        serverVersion: VERSION,
        protocolVersion: PROTOCOL_VERSION,
        bridgeTokenSet: Boolean(token),
        timeoutMs,
        defaultDownloadDir: downloadDir || nodePath.join(process.cwd(), 'comfyui-outputs'),
        httpStatus: null,
        hasReport: false,
        reportAgeSeconds: null,
        clientCount: 0,
        clients: [],
        bridgeVersion: null,
        verdict: '',
        hints: [],
      }

      let res
      try {
        res = await fetchWithTimeout(`${baseUrl}/dsh-bridge/info`, {
          headers: bridgeHeaders(),
          timeoutMs: Math.min(timeoutMs, 8000),
        })
        if (res.status === 404) {
          await res.body?.cancel()
          res = await fetchWithTimeout(`${baseUrl}/dsh-bridge/workflow`, { headers: bridgeHeaders(), timeoutMs: 5000 })
        }
      } catch (error) {
        report.verdict = `连不上 ComfyUI（${baseUrl}）：${error instanceof Error ? error.message : String(error)}`
        report.hints.push('确认 ComfyUI 正在运行：浏览器里直接打开上面的 baseUrl 应该能看到 ComfyUI 界面。')
        report.hints.push('如果 ComfyUI 不在本机或不是 8188 端口，请设置环境变量 COMFYUI_BASE_URL 后重启本 MCP 服务。')
        return report
      }

      report.httpStatus = res.status
      const text = await res.text()
      if (res.status === 401 || res.status === 403) {
        report.verdict = `桥接在跑，但拒绝了这个请求（HTTP ${res.status}）：token 不对。`
        report.hints.push('把 COMFYUI_BRIDGE_TOKEN 设成和 ComfyUI 侧环境变量 DSH_BRIDGE_TOKEN 完全一样的值；两边都没设时本端也要留空。')
        return report
      }
      if (res.status === 404) {
        report.verdict = '这个地址是 ComfyUI，但没有 /dsh-bridge/* 路由：桥接节点没装或没生效。'
        report.hints.push('把 ComfyUI-DSH-Canvas 放进 ComfyUI 的 custom_nodes/ 目录，然后重启 ComfyUI（新节点只在启动时加载）。')
        report.hints.push('装完重启后，浏览器刷新一次 ComfyUI 页面，页面里的桥接脚本才会开始上报。')
        return report
      }
      if (!res.ok) {
        report.verdict = `桥接响应异常（HTTP ${res.status}）`
        report.hints.push('看一眼 ComfyUI 的控制台输出，那里会有桥接节点的报错。')
        return report
      }

      let snapshot = null
      try {
        snapshot = text ? JSON.parse(text) : null
      } catch {
        report.verdict = '桥接返回的不是合法 JSON：COMFYUI_BASE_URL 可能指到了别的网页或代理。'
        report.hints.push(`确认 ${baseUrl} 是 ComfyUI 本体（默认 http://127.0.0.1:8188）。`)
        return report
      }

      const clients = Array.isArray(snapshot?.clients) ? snapshot.clients : []
      report.clientCount = clients.length
      report.clients = clients.map((client) => ({
        clientId: client?.clientId ?? null,
        ageSeconds: Number.isFinite(client?.ageSeconds) ? client.ageSeconds : null,
        tabCount: client?.tabCount ?? null,
        activePath: client?.activePath ?? null,
        isLastReporter: client?.isLastReporter === true,
      }))
      report.hasReport = clients.length > 0 || Boolean(snapshot?.updated_at)
      if (report.hasReport && Number.isFinite(snapshot.updated_at)) {
        report.reportAgeSeconds = Math.max(0, Math.round(Date.now() / 1000 - snapshot.updated_at))
      }
      report.bridgeVersion = snapshot?.version || null

      if (report.clientCount === 0) {
        report.verdict = report.hasReport
          ? '没有前端在线（上次上报已过期，超过 90 秒没心跳）：命令会返回 no ComfyUI frontend has reported yet。'
          : 'ComfyUI 在跑，桥接也在，但还没有任何页面在报：ComfyUI 页面没开。'
        report.hints.push('在浏览器里打开 ComfyUI 页面（就是显示画布的那个），页面加载后桥接脚本会立即上报，再重试工具调用。')
        report.hints.push('如果页面明明开着还是 0，检查浏览器控制台有没有 ComfyUI-DSH-Canvas 的报错，或者换个浏览器/关掉拦截脚本的扩展。')
      } else if (report.clientCount > 1) {
        report.ok = true
        report.verdict = `正常：${report.clientCount} 个 ComfyUI 前端同时在线。按工作流选择一个 targetClientId。`
        report.hints.push('切换/关闭标签这类非幂等操作必须传 targetClientId，否则可能改到你没在看的那个页面。')
      } else {
        report.ok = report.hasReport
        report.verdict = report.hasReport
          ? `正常：1 个前端在线，画布最后上报于 ${report.reportAgeSeconds} 秒前。`
          : '有 1 个前端注册了，但还没上报过画布内容：刷新一次 ComfyUI 页面。'
      }
      report.hints.push(`桥接节点版本无法通过 HTTP 探测（附注：serverVersion=${VERSION}）；版本比对只有 DSH 插件形态能做（读本地 version.json）。`)
      return report
    },
  },

  // ── 读 ─────────────────────────────────────────────────────────────────
  {
    name: 'comfyui_clients',
    description: 'List the ComfyUI frontends currently connected to this server (each with the workflows it has open). ' +
      'Use it when an edit reports success but the canvas you are looking at does not change — that means more than one ' +
      'ComfyUI page is open and the command landed elsewhere. Then pass targetClientId on the edit tool to pin it.',
    inputSchema: { type: 'object', properties: { targetClientId: TARGET_PARAM } },
    async run() {
      const snapshot = await getSnapshot(undefined, 'clients')
      const clients = Array.isArray(snapshot.clients) ? snapshot.clients : []
      return {
        count: clients.length,
        warning: clients.length > 1
          ? '多个 ComfyUI 前端同时在线：请用 targetClientId 指定唯一目标。'
          : null,
        updatedAt: snapshot.updated_at ?? null,
        clients,
      }
    },
  },
  {
    name: 'comfyui_read_workflow',
    description: 'Read the current ComfyUI canvas state: node list summary plus the full workflow JSON. Use before editing ' +
      'the canvas so you know which node ids exist and how they are connected. Each node carries widgets_values_named — ' +
      'its keys are exactly what comfyui_set_param accepts.',
    inputSchema: { type: 'object', properties: { targetClientId: TARGET_PARAM } },
    async run(args) {
      // 先让指定页面立刻重报一次，避免读到另一个标签页的陈旧缓存。尽力而为：
      // 封顶 2.5s，页面卡住也不能把这次读拖住（读失败就用缓存）。
      const targetClientId = targetOf(args)
      await callCommand('refresh_report', {}, { targetClientId, capMs: 2500 }).catch(() => null)
      const snapshot = await getSnapshot(targetClientId)
      if (!snapshot || !snapshot.updated_at) {
        throw new ToolError(
          'ComfyUI 还没有上报任何画布状态：no ComfyUI frontend has reported yet。',
          '桥接脚本跑在页面里，页面没开就没有画布可读。在浏览器打开 ComfyUI 页面（加载即上报）后重试；' +
            '如果页面明明开着，跑一次 comfyui_doctor 看现场。',
        )
      }
      return { ready: true, ...normalizeSnapshot(snapshot) }
    },
  },
  {
    name: 'comfyui_inspect_canvas',
    description: 'One-shot read of the live canvas state: active workflow path, node/link counts, groups, and per-node ' +
      'geometry (pos/size/title/type). Cheaper than comfyui_read_workflow when you only need to reason about layout ' +
      'rather than edit.',
    inputSchema: { type: 'object', properties: { targetClientId: TARGET_PARAM } },
    async run(args) {
      return callCommand('inspect', {}, { targetClientId: targetOf(args), floorMs: 12_000 })
    },
  },
  {
    name: 'comfyui_list_workflows',
    description: 'List workflow files in the ComfyUI library (optionally filtered by a case-insensitive substring), plus ' +
      'which ones are currently open. Use this to find the exact path for comfyui_open_workflow instead of guessing — ' +
      'an unopened/unknown path is what pushes callers into load_workflow (which makes detached copies).',
    inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Case-insensitive substring filter over paths.' }, limit: { type: 'number', description: 'Max entries returned (default 80, cap 500).' }, targetClientId: TARGET_PARAM } },
    async run(args) {
      const limit = optionalNumber(args, 'limit')
      return callCommand('list_workflows', {
        query: typeof args?.query === 'string' ? args.query : undefined,
        limit,
      }, { targetClientId: targetOf(args), floorMs: 15_000 })
    },
  },
  {
    name: 'comfyui_debug',
    description: 'Validate the current ComfyUI canvas. Checks the live graph for structural problems (unconnected required ' +
      'inputs) without running it, flashes the offending nodes, and returns the error map. Dynamic-slot nodes are ' +
      'reported as warnings, not errors.',
    inputSchema: { type: 'object', properties: { targetClientId: TARGET_PARAM } },
    async run(args) {
      const targetClientId = targetOf(args)
      const result = await callCommand('validate', {}, { targetClientId, floorMs: 8000 })
      const nodeErrors = result?.nodeErrors ?? {}
      const warnings = result?.warnings ?? {}
      const offendingIds = Array.isArray(result?.offendingIds) ? result.offendingIds : Object.keys(nodeErrors)
      if (offendingIds.length > 0) {
        // 闪红只是提示，封顶 5s，别为了高亮把一次校验拖成超时。
        await callCommand('highlight', { ids: offendingIds }, { targetClientId, capMs: 5000 }).catch(() => null)
      }
      return { nodeErrors, warnings, highlighted: offendingIds }
    },
  },
  {
    name: 'comfyui_export_api',
    description: 'Export the current ComfyUI canvas as an API-format workflow JSON (the format ComfyUI /prompt and ' +
      'comfy-cli run_workflow consume). Build a graph on the canvas, export it, then run it at scale. Run comfyui_debug ' +
      'first if the canvas has unconnected required inputs (graphToPrompt will reject them).',
    inputSchema: { type: 'object', properties: { targetClientId: TARGET_PARAM } },
    async run(args) {
      return callCommand('export_api', {}, { targetClientId: targetOf(args), floorMs: 10_000 })
    },
  },

  // ── 改画布（只改内存，不落盘）──────────────────────────────────────────
  {
    name: 'comfyui_add_node',
    description: 'Add a node to the live ComfyUI canvas. `class` is the ComfyUI node class (e.g. "KSampler", "VAEDecode"). ' +
      '`pos` is an optional [x, y] canvas position. The node appears on the canvas immediately.',
    inputSchema: {
      type: 'object',
      properties: {
        class: { type: 'string', description: 'ComfyUI node class name, e.g. KSampler / CLIPTextEncode / LoadImage' },
        pos: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2, description: 'Optional [x, y] canvas position.' },
        targetClientId: TARGET_PARAM,
      },
      required: ['class'],
    },
    async run(args) {
      const nodeClass = needString(args, 'class', 'ComfyUI 节点类名，如 KSampler')
      const pos = Array.isArray(args?.pos) ? args.pos.map(Number) : undefined
      return callCommand('add_node', { class: nodeClass, pos }, { targetClientId: targetOf(args) })
    },
  },
  {
    name: 'comfyui_remove_node',
    description: 'Remove a node (and its connections) from the live ComfyUI canvas.',
    inputSchema: {
      type: 'object',
      properties: { nodeId: { type: 'number', description: 'Node id to remove' }, targetClientId: TARGET_PARAM },
      required: ['nodeId'],
    },
    async run(args) {
      const nodeId = needNumber(args, 'nodeId', '要删的节点 id')
      return callCommand('remove_node', { nodeId }, { targetClientId: targetOf(args) })
    },
  },
  {
    name: 'comfyui_connect',
    description: 'Connect two nodes on the live ComfyUI canvas: srcId:srcSlot to dstId:dstSlot. Slots are output/input ' +
      'indexes; use comfyui_read_workflow to see exact ids. To REPLACE an existing link, first comfyui_disconnect the ' +
      'destination input (LiteGraph refuses to overwrite an occupied input).',
    inputSchema: {
      type: 'object',
      properties: {
        srcId: { type: 'number', description: 'Source node id' },
        srcSlot: { type: 'number', description: 'Source output slot index' },
        dstId: { type: 'number', description: 'Destination node id' },
        dstSlot: { type: 'number', description: 'Destination input slot index' },
        targetClientId: TARGET_PARAM,
      },
      required: ['srcId', 'srcSlot', 'dstId', 'dstSlot'],
    },
    async run(args) {
      const payload = {
        srcId: needNumber(args, 'srcId', '上游节点 id'),
        srcSlot: needNumber(args, 'srcSlot', '上游输出槽位序号'),
        dstId: needNumber(args, 'dstId', '下游节点 id'),
        dstSlot: needNumber(args, 'dstSlot', '下游输入槽位序号'),
      }
      return callCommand('connect', payload, { targetClientId: targetOf(args) })
    },
  },
  {
    name: 'comfyui_disconnect',
    description: 'Remove connection(s) from a node on the live canvas. `slot` + `isInput` removes one link (output side by ' +
      'default); `all: true` removes every link on the node. To REPLACE a link: disconnect the target input, then ' +
      'comfyui_connect — LiteGraph will not silently overwrite an occupied input.',
    inputSchema: {
      type: 'object',
      properties: {
        nodeId: { type: 'number', description: 'Node id whose link(s) to remove.' },
        slot: { type: 'number', description: 'Slot index to disconnect (omit when all=true).' },
        isInput: { type: 'boolean', description: 'true = disconnect an INPUT slot; default false (output slot).' },
        all: { type: 'boolean', description: 'Remove every link on the node (inputs + outputs).' },
        targetClientId: TARGET_PARAM,
      },
      required: ['nodeId'],
    },
    async run(args) {
      return callCommand('disconnect', {
        nodeId: needNumber(args, 'nodeId', '节点 id'),
        slot: optionalNumber(args, 'slot'),
        isInput: args?.isInput === true,
        all: args?.all === true,
      }, { targetClientId: targetOf(args), floorMs: 8000 })
    },
  },
  {
    name: 'comfyui_set_param',
    description: 'Set a widget value on a node in the live ComfyUI canvas (e.g. a prompt text, seed, steps, or a combo such ' +
      'as control_after_generate = randomize|fixed|increment|decrement). Take `key` from widgets_values_named returned by ' +
      'comfyui_read_workflow — do not guess. Numbers must be numbers (steps: 20, not "20").',
    inputSchema: {
      type: 'object',
      properties: {
        nodeId: { type: 'number', description: 'Node id' },
        key: { type: 'string', description: 'Widget name, e.g. "text", "seed", "steps", "cfg"' },
        value: { description: 'New widget value: string, number, boolean, or whatever the widget expects.' },
        targetClientId: TARGET_PARAM,
      },
      required: ['nodeId', 'key', 'value'],
    },
    async run(args) {
      const nodeId = needNumber(args, 'nodeId', '节点 id')
      const key = needString(args, 'key', 'widget 名，从 widgets_values_named 里取')
      if (!Object.prototype.hasOwnProperty.call(args || {}, 'value')) {
        throw new ToolError('缺少必需参数 value', '要写成 {"nodeId": 12, "key": "steps", "value": 20}；value 允许是 0/false/""。')
      }
      return callCommand('set_param', { nodeId, key, value: args.value }, { targetClientId: targetOf(args) })
    },
  },
  {
    name: 'comfyui_move_node',
    description: 'Move a node on the live ComfyUI canvas by absolute `pos` [x,y] or relative `offset` [dx,dy]. Group boxes ' +
      'containing the node are re-fitted automatically, so moving a group member keeps its box hugging it.',
    inputSchema: {
      type: 'object',
      properties: {
        nodeId: { type: 'number', description: 'Node id to move.' },
        pos: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2, description: 'Absolute canvas position [x, y].' },
        offset: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2, description: 'Relative offset [dx, dy].' },
        targetClientId: TARGET_PARAM,
      },
      required: ['nodeId'],
    },
    async run(args) {
      const nodeId = needNumber(args, 'nodeId', '节点 id')
      const pos = Array.isArray(args?.pos) ? args.pos.map(Number) : undefined
      const offset = Array.isArray(args?.offset) ? args.offset.map(Number) : undefined
      if (!pos && !offset) throw new ToolError('需要 pos（绝对坐标）或 offset（相对偏移）之一')
      return callCommand('move_node', { nodeId, pos, offset }, { targetClientId: targetOf(args), floorMs: 8000 })
    },
  },
  {
    name: 'comfyui_rename_node',
    description: 'Change a node DISPLAY TITLE on the live canvas (the text above the box). Does NOT change the node type, ' +
      'its links or its widget values. The title only persists when saved, and plain save_workflow/save_workflow_as ' +
      'revert ordinary node titles — use comfyui_save_workflow_snapshot when titles must survive.',
    inputSchema: {
      type: 'object',
      properties: {
        nodeId: { type: 'number', description: 'Node id to retitle.' },
        title: { type: 'string', description: 'New display title (max 120 chars).' },
        targetClientId: TARGET_PARAM,
      },
      required: ['nodeId', 'title'],
    },
    async run(args) {
      return callCommand('rename_node', {
        nodeId: needNumber(args, 'nodeId', '节点 id'),
        title: needString(args, 'title', '新的显示标题，≤120 字符'),
      }, { targetClientId: targetOf(args), floorMs: 8000 })
    },
  },
  {
    name: 'comfyui_inject_text',
    description: 'Inject text into the live ComfyUI canvas. With nodeId: writes the text to that node widget (default key ' +
      '"text"). With newClass: creates a new node of that class, sets its widget, and (if targetId given) connects it to ' +
      'the target input — a text source you can wire. A convenience wrapper over add_node + set_param + connect.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The text to inject.' },
        nodeId: { type: 'number', description: 'Target node id to write the widget directly (mode 1).' },
        widgetKey: { type: 'string', description: 'Widget name to write (default "text").' },
        newClass: { type: 'string', description: 'Create a new node of this class as the text source, e.g. "CLIPTextEncode" (mode 2).' },
        targetId: { type: 'number', description: "Connect the new node's output to this target node input." },
        targetSlot: { type: 'number', description: 'Target input slot index for the connection.' },
        sourceSlot: { type: 'number', description: 'Source output slot index, default 0.' },
        targetClientId: TARGET_PARAM,
      },
      required: ['text'],
    },
    async run(args) {
      return callCommand('inject_text', {
        text: needString(args, 'text', '要注入的文本'),
        nodeId: optionalNumber(args, 'nodeId'),
        widgetKey: typeof args?.widgetKey === 'string' && args.widgetKey ? args.widgetKey : 'text',
        newClass: typeof args?.newClass === 'string' ? args.newClass : undefined,
        targetId: optionalNumber(args, 'targetId'),
        targetSlot: optionalNumber(args, 'targetSlot'),
        sourceSlot: optionalNumber(args, 'sourceSlot') ?? 0,
      }, { targetClientId: targetOf(args), floorMs: 10_000 })
    },
  },
  {
    name: 'comfyui_group',
    description: 'Organize nodes into named groups on the live ComfyUI canvas (LiteGraph groups). Actions: add (create a ' +
      'group, optionally with nodes), rename, add_nodes, remove_nodes, list. Use it so logical blocks ' +
      '(prompt/sampler/output) stay readable. `list` reports groupingAvailable=false on frontends without groups.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'rename', 'add_nodes', 'remove_nodes', 'list'], description: 'Group operation.' },
        title: { type: 'string', description: 'Group title (required for add; optional for rename).' },
        id: { type: 'number', description: 'Group index (from list) for rename/add_nodes/remove_nodes.' },
        nodeIds: { type: 'array', items: { type: 'number' }, description: 'Node ids to add to / remove from the group.' },
        targetClientId: TARGET_PARAM,
      },
      required: ['action'],
    },
    async run(args) {
      const action = needString(args, 'action', 'add | rename | add_nodes | remove_nodes | list')
      if (!['add', 'rename', 'add_nodes', 'remove_nodes', 'list'].includes(action)) {
        throw new ToolError(`group action 只能是 add|rename|add_nodes|remove_nodes|list，收到 ${action}`)
      }
      if (action === 'add' && (typeof args?.title !== 'string' || !args.title)) {
        throw new ToolError('action=add 时必须给 title（分组框标题）')
      }
      if (action !== 'add' && action !== 'list' && optionalNumber(args, 'id') === undefined) {
        throw new ToolError(`action=${action} 时必须给 id（先用 action:"list" 拿到分组索引）`)
      }
      return callCommand('group', {
        action,
        title: typeof args?.title === 'string' ? args.title : undefined,
        id: optionalNumber(args, 'id'),
        nodeIds: optionalNumberArray(args, 'nodeIds'),
      }, { targetClientId: targetOf(args), floorMs: 8000 })
    },
  },
  {
    name: 'comfyui_clear',
    description: 'Clear the live ComfyUI canvas to a blank workflow (new-workflow start). This DISCARDS the current graph ' +
      'from the canvas view; run comfyui_read_workflow first if you need a copy. Prefer comfyui_new_canvas when the user ' +
      'might want their current graph back.',
    inputSchema: {
      type: 'object',
      properties: { targetClientId: TARGET_PARAM, confirm: { type: 'boolean', description: 'Must be true to clear. Default false.' } },
    },
    async run(args) {
      if (args?.confirm !== true) {
        throw new ToolError(
          'comfyui_clear 需要显式传 confirm: true —— 它会把当前画布清空（当前图从视图里丢掉）。',
          '如果只是想开一张新图，用 comfyui_new_canvas 更安全（它不清掉用户当前这张）。',
        )
      }
      return callCommand('clear', {}, { targetClientId: targetOf(args), floorMs: 8000 })
    },
  },

  // ── 布局 ───────────────────────────────────────────────────────────────
  {
    name: 'comfyui_layout_graph',
    description: 'Auto-layout the WHOLE graph (or a subset) by dependency depth: nodes that feed others are placed in ' +
      'earlier columns/rows, so the reading order follows the data flow. dir "LR" (default) or "TB". This is the ' +
      'structural layout, not the grid reflow — use comfyui_tidy_nodes for a grid.',
    inputSchema: {
      type: 'object',
      properties: {
        nodeIds: { type: 'array', items: { type: 'number' }, description: 'Optional node ids to restrict the scope (default: all).' },
        dir: { type: 'string', enum: ['LR', 'TB'], description: '"LR" (default, horizontal flow) or "TB" (vertical flow).' },
        gapX: { type: 'number', description: 'Horizontal gap in pixels (default 120).' },
        gapY: { type: 'number', description: 'Vertical gap in pixels (default 60).' },
        maxRowHeight: { type: 'number', description: 'Row height cap before wrapping (default 2400).' },
        targetClientId: TARGET_PARAM,
      },
    },
    async run(args) {
      return callCommand('layout_graph', {
        nodeIds: optionalNumberArray(args, 'nodeIds'),
        dir: args?.dir === 'TB' ? 'TB' : 'LR',
        gapX: optionalNumber(args, 'gapX'),
        gapY: optionalNumber(args, 'gapY'),
        maxRowHeight: optionalNumber(args, 'maxRowHeight'),
      }, { targetClientId: targetOf(args), floorMs: 20_000 })
    },
  },
  {
    name: 'comfyui_tidy_nodes',
    description: 'Reflow nodes into a tidy GRID so nothing overlaps and the canvas stays readable. Preserves the existing ' +
      'reading order (sorts by row band, then x). Pass nodeIds to restrict the scope; cols to fix the column count. ' +
      'For dependency-ordered layout use comfyui_layout_graph.',
    inputSchema: {
      type: 'object',
      properties: {
        nodeIds: { type: 'array', items: { type: 'number' }, description: 'Optional node ids to arrange (default: all).' },
        cols: { type: 'number', description: 'Column count (default: auto, roughly square).' },
        gap: { type: 'number', description: 'Gap in pixels (default 60).' },
        includeGroups: { type: 'boolean', description: 'Also re-fit group boxes (default true).' },
        targetClientId: TARGET_PARAM,
      },
    },
    async run(args) {
      return callCommand('tidy', {
        nodeIds: optionalNumberArray(args, 'nodeIds'),
        cols: optionalNumber(args, 'cols'),
        gap: optionalNumber(args, 'gap'),
        includeGroups: args?.includeGroups !== false,
      }, { targetClientId: targetOf(args), floorMs: 20_000 })
    },
  },
  {
    name: 'comfyui_space_nodes',
    description: 'Push nodes apart along one axis so nothing covers anything else — the "untangle" step, typically after a ' +
      'batch of add_node calls. Needs at least 2 nodes. gap is the real pixel gap between node EDGES (unlike ' +
      'align_nodes distribute, which equalizes centres).',
    inputSchema: {
      type: 'object',
      properties: {
        nodeIds: { type: 'array', items: { type: 'number' }, description: 'Node ids to separate (>=2).' },
        axis: { type: 'string', enum: ['x', 'y'], description: '"x" (default) or "y".' },
        gap: { type: 'number', description: 'Minimum gap in pixels (default 80).' },
        targetClientId: TARGET_PARAM,
      },
      required: ['nodeIds'],
    },
    async run(args) {
      const nodeIds = optionalNumberArray(args, 'nodeIds')
      if (!nodeIds || nodeIds.length < 2) throw new ToolError('comfyui_space_nodes 至少需要 2 个节点 id')
      return callCommand('space', {
        nodeIds,
        axis: args?.axis === 'y' ? 'y' : 'x',
        gap: optionalNumber(args, 'gap'),
      }, { targetClientId: targetOf(args), floorMs: 20_000 })
    },
  },
  {
    name: 'comfyui_align_nodes',
    description: 'Tidy a set of nodes: align edges/centers (mode=align, edge=left|right|top|bottom|hcenter|vcenter), ' +
      'distribute evenly (mode=distribute, axis=horizontal|vertical), or reflow into a grid (mode=grid, cols, gap). ' +
      'Group boxes of the moved nodes are re-fitted automatically.',
    inputSchema: {
      type: 'object',
      properties: {
        nodeIds: { type: 'array', items: { type: 'number' }, description: 'Node ids to arrange (>=2).' },
        mode: { type: 'string', enum: ['align', 'distribute', 'grid'], description: 'Arrangement mode (default align).' },
        edge: { type: 'string', enum: ['left', 'right', 'top', 'bottom', 'hcenter', 'vcenter'], description: 'Alignment edge for mode=align.' },
        axis: { type: 'string', enum: ['horizontal', 'vertical'], description: 'Distribution axis for mode=distribute.' },
        cols: { type: 'number', description: 'Column count for mode=grid (default 2).' },
        gap: { type: 'number', description: 'Gap between cells for mode=grid (default 40).' },
        targetClientId: TARGET_PARAM,
      },
      required: ['nodeIds'],
    },
    async run(args) {
      const nodeIds = optionalNumberArray(args, 'nodeIds')
      if (!nodeIds || nodeIds.length === 0) throw new ToolError('comfyui_align_nodes 需要 nodeIds 数组')
      const mode = ['align', 'distribute', 'grid'].includes(args?.mode) ? args.mode : 'align'
      return callCommand('align_nodes', {
        nodeIds,
        mode,
        edge: typeof args?.edge === 'string' ? args.edge : undefined,
        axis: typeof args?.axis === 'string' ? args.axis : undefined,
        cols: optionalNumber(args, 'cols'),
        gap: optionalNumber(args, 'gap'),
      }, { targetClientId: targetOf(args), floorMs: 8000 })
    },
  },

  // ── 工作流标签 ─────────────────────────────────────────────────────────
  {
    name: 'comfyui_open_workflow',
    description: 'Open an EXISTING workflow file from the ComfyUI library on the live canvas — the real "open" semantics: ' +
      'the tab is bound to that file, so a later save writes back to the SAME file instead of creating a copy. Accepts a ' +
      'full relative path, a filename, or a unique substring (use comfyui_list_workflows to find it).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workflow path/filename/substring, e.g. "workflows/01 ★ 文生视频.json".' },
        targetClientId: TARGET_PARAM,
      },
      required: ['path'],
    },
    async run(args) {
      return callCommand('open_workflow', { path: needString(args, 'path', '工作流路径/文件名/唯一子串') },
        { targetClientId: targetOf(args), floorMs: 25_000 })
    },
  },
  {
    name: 'comfyui_activate_workflow',
    description: 'Switch the active workflow tab (by path/filename/substring, or by its 0-based index among the open tabs). ' +
      'Needed before editing: ComfyUI holds ONE live graph, so once another tab is activated the previous tab nodes are no ' +
      'longer on the canvas and node-id edits would hit the wrong graph.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workflow path / filename / substring of an ALREADY OPEN tab.' },
        index: { type: 'number', description: '0-based index among open tabs (alternative to path).' },
        targetClientId: TARGET_PARAM,
      },
    },
    async run(args) {
      const path = typeof args?.path === 'string' && args.path ? args.path : undefined
      const index = optionalNumber(args, 'index')
      if (!path && index === undefined) {
        throw new ToolError('需要 path（已打开的标签路径/子串）或 index（标签序号，0 起）之一',
          '先用 comfyui_clients 或 comfyui_list_workflows 看清开了哪些标签。')
      }
      return callCommand('activate_workflow', { path, index },
        { targetClientId: targetOf(args), floorMs: 20_000 })
    },
  },
  {
    name: 'comfyui_new_canvas',
    description: "Start a brand-new blank workflow on the live ComfyUI canvas through the frontend's own New Blank Workflow " +
      'action instead of clearing the current graph. The previous workflow view is replaced — read/export it first if needed.',
    inputSchema: { type: 'object', properties: { targetClientId: TARGET_PARAM } },
    async run(args) {
      return callCommand('new_canvas', {}, { targetClientId: targetOf(args), floorMs: 10_000 })
    },
  },
  {
    name: 'comfyui_create_workflow',
    description: 'Create a NEW empty workflow tab with a proper name and folder in one step — e.g. "02-★ H3 七色/新实验". ' +
      'Without this you get "Unsaved Workflow" tabs cluttering the library root. The new tab becomes active. ' +
      'Add nodes afterwards, then comfyui_save_workflow.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'New workflow path, sub-folders allowed (".json" optional).' },
        targetClientId: TARGET_PARAM,
      },
      required: ['path'],
    },
    async run(args) {
      return callCommand('create_workflow', { path: needString(args, 'path', '新工作流路径，允许子目录') },
        { targetClientId: targetOf(args), floorMs: 12_000 })
    },
  },
  {
    name: 'comfyui_close_workflow',
    description: 'Close a workflow TAB on the live canvas (by path/filename/substring, or index). Only closes the tab — the ' +
      'file on disk stays. Refuses a dirty tab unless force: true. Closing the active tab mounts a successor graph.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Workflow path / filename / substring of an open tab.' },
        index: { type: 'number', description: '0-based index among open tabs (alternative to path).' },
        force: { type: 'boolean', description: 'Close even when the tab has unsaved changes.' },
        targetClientId: TARGET_PARAM,
      },
    },
    async run(args) {
      return callCommand('close_workflow', {
        path: typeof args?.path === 'string' && args.path ? args.path : undefined,
        index: optionalNumber(args, 'index'),
        force: args?.force === true,
      }, { targetClientId: targetOf(args), floorMs: 12_000 })
    },
  },
  {
    name: 'comfyui_rename_workflow',
    description: 'Name or rename the active ComfyUI workflow directly (no dialog). Without `name` it only reports the current ' +
      'workflow filename / path / persistence state. Names are capped at 50 chars and reject path and control characters.',
    inputSchema: {
      type: 'object',
      properties: { targetClientId: TARGET_PARAM, name: { type: 'string', description: 'New workflow name (omit to only query the current name/state).' } },
    },
    async run(args) {
      const name = typeof args?.name === 'string' && args.name ? args.name : undefined
      return callCommand('rename_workflow', { name }, { targetClientId: targetOf(args), floorMs: 10_000 })
    },
  },
  {
    name: 'comfyui_save_workflow',
    description: 'Persist the active ComfyUI workflow through the frontend workflow store (no dialog) — the reliable no-UI ' +
      'equivalent of Comfy.SaveWorkflow. It always writes back to the tab activePath. NOTE: this path resets ordinary node ' +
      'TITLES to their loaded value; use comfyui_save_workflow_snapshot when you renamed nodes.',
    inputSchema: { type: 'object', properties: { targetClientId: TARGET_PARAM } },
    async run(args) {
      return callCommand('save_workflow', {}, { targetClientId: targetOf(args), floorMs: 10_000 })
    },
  },
  {
    name: 'comfyui_save_workflow_as',
    description: 'Save the ACTIVE workflow under a NEW path (save-as), optionally filing it into a sub-folder — e.g. ' +
      '"01-★ 商业/文生图 - 高清". The original file is left untouched and the canvas switches to the new file. Refuses to ' +
      'overwrite an existing path. Node titles persist the same way as comfyui_save_workflow (they do not).',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'New relative path, sub-folders allowed (".json" optional).' },
        targetClientId: TARGET_PARAM,
      },
      required: ['path'],
    },
    async run(args) {
      return callCommand('save_workflow_as', { path: needString(args, 'path', '新的工作流路径') },
        { targetClientId: targetOf(args), floorMs: 15_000 })
    },
  },
  {
    name: 'comfyui_save_workflow_snapshot',
    description: 'Persist the live canvas to a workflow JSON via graph.serialize() and a direct backend write — the reliable ' +
      'path when node TITLES must survive a save. Standard save_workflow goes through the frontend changeTracker, whose ' +
      'LGraphNode serialization drops renamed titles. The tab is NOT renamed/rebound; pass path to target a file, otherwise ' +
      'the active tab path is used.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Target workflow path relative to the user root, e.g. "workflows/开场40s.json". If omitted, the active tab path is used.' },
        targetClientId: TARGET_PARAM,
      },
    },
    async run(args) {
      const path = typeof args?.path === 'string' && args.path ? args.path : undefined
      return callCommand('save_workflow_snapshot', path ? { path } : {}, { targetClientId: targetOf(args), floorMs: 20_000 })
    },
  },
  {
    name: 'comfyui_load_workflow',
    description: 'Replace the LIVE CANVAS CONTENT with a workflow JSON (UI format) — this loads nodes into the current (still ' +
      'unsaved) tab and does NOT bind to any file on disk. To OPEN an existing workflow from the library use ' +
      'comfyui_open_workflow instead — load_workflow would make a detached copy that has to be saved as a new file.',
    inputSchema: {
      type: 'object',
      properties: {
        workflow: { description: 'Workflow JSON (UI format with nodes/links). May also be the object from comfyui_read_workflow.workflow.' },
        targetClientId: TARGET_PARAM,
      },
      required: ['workflow'],
    },
    async run(args) {
      const data = args?.workflow
      if (!data || typeof data !== 'object') throw new ToolError('workflow 必须是一个对象（UI 格式，含 nodes/links）')
      // 传入整个 comfyui_read_workflow 结果时，自动解包到它的 .workflow
      const isReadResult = !Array.isArray(data) && Array.isArray(data.nodes) && data.workflow && typeof data.workflow === 'object'
      const workflow = isReadResult ? data.workflow : data
      return callCommand('load_workflow', { workflow }, { targetClientId: targetOf(args), floorMs: 15_000 })
    },
  },

  // ── 运行与取结果 ───────────────────────────────────────────────────────
  {
    name: 'comfyui_run',
    description: 'Run the current ComfyUI canvas graph (queuePrompt) and return the prompt id. Optionally pass overrides ' +
      '([{nodeId,key,value}]) to run with temporary widget values — the canvas is restored afterwards. After running, poll ' +
      'comfyui_get_outputs(promptId). IMPORTANT: a non-empty nodeErrors means the submit was rejected even if a promptId ' +
      'came back.',
    inputSchema: {
      type: 'object',
      properties: {
        overrides: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              nodeId: { type: 'number', description: 'Node id' },
              key: { type: 'string', description: 'Widget name' },
              value: { description: 'Temporary value for this run' },
            },
            required: ['nodeId', 'key'],
          },
          description: 'Optional [{nodeId, key, value}] temporary widget values for this run only.',
        },
        targetClientId: TARGET_PARAM,
      },
    },
    async run(args) {
      const overrides = Array.isArray(args?.overrides) ? args.overrides : undefined
      const result = await callCommand('run', { overrides }, { targetClientId: targetOf(args), floorMs: 20_000 })
      // nodeErrors 非空时，顺手读一次 /history 把结构化的执行错误也带出来（best effort）。
      const hasNodeErrors = result && result.nodeErrors && Object.keys(result.nodeErrors).length > 0
      if (result && result.promptId && hasNodeErrors) {
        try {
          const item = await fetchHistoryItem(String(result.promptId))
          const executionError = item ? extractExecutionError(item) : null
          if (executionError) result.executionError = executionError
        } catch {
          /* best effort —— nodeErrors 本身已经可操作 */
        }
      }
      return result
    },
  },
  {
    name: 'comfyui_batch_run',
    description: 'Batch-run the current ComfyUI graph over a parameter matrix. Two input forms (use exactly one): `runs` — a ' +
      'list of override sets, e.g. [{overrides:[{nodeId,key,value}]}], one per run; or `matrix` — a declarative sweep ' +
      '{fields:[{nodeId,key,values:[...]}], mode:"zip"|"product"}, expanded into one run per combination (zip = parallel ' +
      'slots, product = cartesian). Each run is queued as its own prompt and returns its prompt_id.',
    inputSchema: {
      type: 'object',
      properties: {
        runs: {
          type: 'array',
          items: { type: 'object' },
          description: 'Override sets, one per run. Each is {overrides:[{nodeId,key,value}]}. Use this OR matrix, not both.',
        },
        matrix: {
          type: 'object',
          description: 'Declarative parameter sweep: {fields:[{nodeId,key,values}], mode:"zip"|"product"}. Use this OR runs, not both.',
        },
        targetClientId: TARGET_PARAM,
      },
    },
    async run(args) {
      if (Array.isArray(args?.runs) && args?.matrix) {
        throw new ToolError('runs 与 matrix 只能给一个')
      }
      const runs = expandBatchMatrix(args)
      if (!Array.isArray(runs) || runs.length === 0) throw new ToolError('展开后没有任何 run 可执行，检查 runs/matrix 的内容')
      return callCommand('batch_run', { runs }, { targetClientId: targetOf(args), floorMs: 60_000 })
    },
  },
  {
    name: 'comfyui_get_outputs',
    description: 'Fetch the output files produced by a completed ComfyUI run (comfyui_run returns prompt_id): images, ' +
      'videos, gifs and audio. Reads ComfyUI /history/{promptId}, lists every output node with its files ' +
      '(kind/filename/subfolder/URL) and downloads them into downloadDir — or COMFYUI_DOWNLOAD_DIR, or ' +
      '<cwd>/comfyui-outputs. With outputStem, files are saved as <stem>.<NN>.<ext> so sweeps never overwrite each other. ' +
      'Returns ready:false while the run is still executing.',
    inputSchema: {
      type: 'object',
      properties: {
        promptId: { type: 'string', description: 'The prompt_id returned by comfyui_run / comfyui_batch_run.' },
        downloadDir: { type: 'string', description: 'Optional directory to save the files into (absolute path on the machine running this MCP server).' },
        outputStem: { type: 'string', description: 'Optional filename stem; files are saved as <stem>.<NN>.<ext> (NN auto-increments, never overwrites).' },
        targetClientId: TARGET_PARAM,
      },
      required: ['promptId'],
    },
    async run(args) {
      const promptId = needString(args, 'promptId', 'comfyui_run 返回的 prompt_id')
      const { baseUrl, downloadDir: envDir } = config()
      const item = await fetchHistoryItem(promptId)
      if (!item) {
        return {
          promptId,
          ready: false,
          error: '历史里还没有这个 prompt_id：可能还在执行，或者 id 不对。稍后再查一次。',
        }
      }

      const outputs = item.outputs ?? {}
      const FILE_KINDS = ['images', 'videos', 'gifs', 'audio']
      const KIND_LABEL = { images: 'image', videos: 'video', gifs: 'gif', audio: 'audio' }
      const files = []
      for (const [nodeId, output] of Object.entries(outputs)) {
        for (const kind of FILE_KINDS) {
          const list = Array.isArray(output?.[kind]) ? output[kind] : []
          for (const file of list) {
            const filename = file?.filename
            if (!filename) continue
            const subfolder = file?.subfolder ?? ''
            const type = file?.type ?? 'output'
            const query = `filename=${encodeURIComponent(filename)}`
              + (subfolder ? `&subfolder=${encodeURIComponent(subfolder)}` : '')
              + `&type=${encodeURIComponent(type)}`
            files.push({ nodeId, kind: KIND_LABEL[kind] ?? kind, filename, subfolder, type, url: `${baseUrl}/view?${query}` })
          }
        }
      }

      const targetDir = args?.downloadDir || envDir || nodePath.join(process.cwd(), 'comfyui-outputs')
      const downloaded = []
      const downloadErrors = []
      if (files.length > 0) {
        let ready = true
        try {
          mkdirSync(targetDir, { recursive: true })
        } catch (error) {
          ready = false
          downloadErrors.push({ dir: targetDir, error: error instanceof Error ? error.message : String(error) })
        }
        if (ready) {
          const stem = typeof args?.outputStem === 'string' ? args.outputStem.trim() : ''
          let nextNum = 1
          if (stem) {
            let existing = []
            try {
              existing = readdirSync(targetDir)
            } catch {
              /* 目录刚建或没有读权限：从 1 开始编号 */
            }
            nextNum = nextStemNumber(existing, stem)
          }
          for (const file of files) {
            try {
              // 文件名与 stem 都来自不可信输入（远端 history / 模型参数）。
              // 只接受单层 basename，任何路径分隔符 / 点段 / 控制字符都拒绝。
              const safeStem = stem && /^[A-Za-z0-9_\u4e00-\u9fff.-]+$/.test(stem) && !stem.includes('..') ? stem : ''
              if (stem && !safeStem) throw new ToolError(`outputStem 不安全，已拒绝：${stem.slice(0, 80)}`)
              const rawExt = nodePath.extname(file.filename) || '.bin'
              const safeExt = /^\.[A-Za-z0-9]{1,12}$/.test(rawExt) ? rawExt : '.bin'
              const safeFilename = nodePath.basename(String(file.filename))
              if (safeFilename !== String(file.filename) || /[\\/]|^\.\.?$/.test(safeFilename)) {
                throw new ToolError(`远端返回了不安全的输出文件名，已拒绝：${String(file.filename).slice(0, 120)}`)
              }
              const localName = safeStem
                ? `${safeStem}.${String(nextNum).padStart(2, '0')}${safeExt}`
                : safeFilename
              if (safeStem) nextNum += 1
              const localPath = nodePath.join(targetDir, localName)
              if (nodePath.dirname(nodePath.resolve(localPath)) !== nodePath.resolve(targetDir)) {
                throw new ToolError(`落盘路径越出下载目录，已拒绝：${localName}`)
              }
              const res = await fetchWithTimeout(file.url, { timeoutMs: 30_000 })
              if (!res.ok) throw new ToolError(`下载 ${file.filename} 失败：HTTP ${res.status}`)
              const buffer = Buffer.from(await res.arrayBuffer())
              writeFileSync(localPath, buffer)
              downloaded.push({ ...file, localPath, localName, bytes: buffer.length })
            } catch (error) {
              downloadErrors.push({ filename: file.filename, error: error instanceof Error ? error.message : String(error) })
            }
          }
        }
      }

      return {
        promptId,
        ready: true,
        status: item.status?.status_str ?? null,
        completed: item.status?.completed === false ? false : true,
        nodeCount: Object.keys(outputs).length,
        downloadDir: targetDir,
        outputs: files,
        downloaded,
        downloadErrors: downloadErrors.length > 0 ? downloadErrors : undefined,
        executionError: extractExecutionError(item),
      }
    },
  },

  // ── 资源上传 ───────────────────────────────────────────────────────────
  {
    name: 'comfyui_attach_file',
    description: 'Upload a local file (image/audio/video/3D/text) into ComfyUI input/ and optionally point a Load node at it. ' +
      'Uses ComfyUI native POST /upload/image (that endpoint IS the input/ upload entry for every file type), so the source ' +
      'file is read from the machine running THIS MCP server. After upload, pass nodeId (and widgetKey for non-image loads) ' +
      'to update the Load node so it takes effect immediately.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute local path to the file, on the machine running this MCP server.' },
        mediaType: { type: 'string', description: 'Optional explicit media type; defaults to a per-extension guess (e.g. video/mp4).' },
        nodeId: { type: 'number', description: 'Optional Load node id to point at the uploaded file.' },
        widgetKey: { type: 'string', description: 'Optional widget name on the Load node (default "image"; audio/video/mesh for other Loads).' },
        targetClientId: TARGET_PARAM,
      },
      required: ['path'],
    },
    async run(args) {
      const filePath = needString(args, 'path', '本地文件的绝对路径')
      let buffer
      try {
        if (!existsSync(filePath) || !statSync(filePath).isFile()) {
          throw new ToolError(`文件不存在或不是普通文件：${filePath}`)
        }
        buffer = readFileSync(filePath)
      } catch (error) {
        if (error instanceof ToolError) throw error
        throw new ToolError(`读不了这个文件：${filePath} —— ${error instanceof Error ? error.message : String(error)}`,
          '注意：路径必须是「运行本 MCP 服务的这台机器」上的绝对路径。')
      }
      const filename = nodePath.basename(filePath)
      const ext = nodePath.extname(filePath).toLowerCase().replace('.', '')
      const mediaType = typeof args?.mediaType === 'string' && args.mediaType ? args.mediaType : (mediaTypeOf(ext) || 'application/octet-stream')
      const { baseUrl } = config()

      const form = new FormData()
      form.append('image', new Blob([buffer]), filename)
      form.append('type', 'input')
      form.append('overwrite', 'false')
      const res = await fetchWithTimeout(`${baseUrl}/upload/image`, { method: 'POST', body: form, timeoutMs: 60_000 })
      const text = await res.text()
      if (!res.ok) throw httpFailure(res, text, `POST /upload/image (${filename})`)
      let data = null
      try {
        data = text ? JSON.parse(text) : null
      } catch {
        throw new ToolError(`ComfyUI 的 /upload/image 返回的不是合法 JSON（${filename}）`)
      }
      const stored = data?.subfolder ? `${data.subfolder}/${data.name}` : data?.name
      if (!stored) throw new ToolError(`上传成功但没拿到文件名：${text.slice(0, 200)}`)

      const result = {
        filename: stored,
        name: data.name,
        subfolder: data.subfolder ?? '',
        type: data.type ?? 'input',
        mediaType,
        bytes: buffer.length,
      }
      if (args?.nodeId !== undefined && args?.nodeId !== null) {
        const nodeId = needNumber(args, 'nodeId', '要指向这个文件的 Load 节点 id')
        const key = typeof args?.widgetKey === 'string' && args.widgetKey ? args.widgetKey : 'image'
        result.nodeId = nodeId
        result.widgetKey = key
        result.updated = await callCommand('set_param', { nodeId, key, value: stored },
          { targetClientId: targetOf(args) })
      }
      return result
    },
  },

  // ── 兜底 ───────────────────────────────────────────────────────────────
  {
    name: 'comfyui_raw_command',
    description: 'Escape hatch: dispatch ONE raw frontend command with an arbitrary payload (for advanced use / newer ' +
      'frontend capabilities that have no dedicated tool). Prefer the specific tools — they validate arguments and explain ' +
      'failures. 39 names exist; note that add / add_nodes / list / remove_nodes / rename are SUB-ACTIONS of `group`, so ' +
      'send them as cmd:"group" + payload.action. Names: activate_workflow, add, add_node, add_nodes, align_nodes, ' +
      'batch_run, clear, close_workflow, command, connect, create_workflow, disconnect, export_api, group, highlight, ' +
      'inject_text, inspect, layout_graph, list, list_workflows, load_workflow, move_node, new_canvas, open_workflow, ' +
      'refresh_report, remove_node, remove_nodes, rename, rename_node, rename_workflow, run, save_workflow, ' +
      'save_workflow_as, save_workflow_snapshot, set_param, space, tidy, ui_probe, validate.',
    inputSchema: {
      type: 'object',
      properties: {
        cmd: { type: 'string', description: 'One of the 39 raw command names.', enum: COMMANDS },
        payload: { type: 'object', description: 'Raw payload object handed to the frontend command (default {}).' },
        targetClientId: TARGET_PARAM,
        workflowPath: { type: 'string', description: 'Optional: deliver only to the frontend that has this workflow open.' },
        timeoutMs: { type: 'number', description: 'Optional per-call timeout in ms (500..900000). Defaults to COMFYUI_TIMEOUT_MS.' },
      },
      required: ['cmd'],
    },
    async run(args) {
      const cmd = needString(args, 'cmd', '39 条原生命令之一')
      if (!COMMANDS.includes(cmd)) {
        throw new ToolError(`未知命令：${cmd}`,
          `可用命令（39 条）：${COMMANDS.join(', ')}`)
      }
      if (GROUP_ACTIONS.includes(cmd)) {
        throw new ToolError(
          `${cmd} 不是顶层命令，它是 group 的子动作（单独发会被前端判成 unknown command）。`,
          `改成 cmd:"group" + payload:{"action":"${cmd}"}（带 title / id / nodeIds 等参数）；` +
            '或者直接用 comfyui_group 工具的 action 参数，更省事。',
        )
      }
      const payload = args?.payload && typeof args.payload === 'object' && !Array.isArray(args.payload)
        ? args.payload
        : {}
      const timeoutMs = optionalNumber(args, 'timeoutMs')
      const workflowPath = typeof args?.workflowPath === 'string' && args.workflowPath ? args.workflowPath : undefined
      return callCommand(cmd, payload, { targetClientId: targetOf(args), workflowPath, timeoutMs })
    },
  },
]

const TOOL_MAP = new Map(TOOLS.map((tool) => [tool.name, tool]))

/** tools/list 只回元数据（handler 留在本地）。 */
function listTools() {
  return TOOLS.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  }))
}

// ─────────────────────────────── 结果渲染 ───────────────────────────────

/**
 * 工具结果 → 一段文本。小对象缩进好看，大对象（workflow JSON）压成一行省 token。
 */
function renderValue(value) {
  if (typeof value === 'string') return value
  let compact
  try {
    compact = JSON.stringify(value)
  } catch {
    return String(value)
  }
  if (compact === undefined) return String(value)
  if (compact.length <= PRETTY_LIMIT) {
    try {
      return JSON.stringify(value, null, 2)
    } catch {
      return compact
    }
  }
  return compact
}

// ─────────────────────────────── JSON-RPC ───────────────────────────────
//
// stdio 传输 = 每行一个 JSON-RPC 对象。没有 Content-Length 头，没有批次要求。
// 规矩：通知（无 id）永不回包；未知请求回 -32601；解析失败回 -32700 且 id=null。

function writeMessage(message) {
  const text = JSON.stringify(message) + '\n'
  try {
    process.stdout.write(text)
  } catch {
    /* 客户端已经断了：写失败不该把进程弄崩 */
  }
}

/**
 * 结果元信息（官方 2026-07-28 schema）：
 *   - resultType 每个结果都要有，老客户端缺字段时按 complete 处理；
 *   - _meta["io.modelcontextprotocol/serverInfo"] 声明身份，SHOULD 每条都带。
 * 这两个字段对旧客户端是未知字段，JSON 解析会忽略，不会破坏旧 initialize 流程。
 */
function decorateResult(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) return result
  if (result.resultType !== undefined && result._meta !== undefined) return result
  return {
    resultType: 'complete',
    _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO, ...(result._meta || {}) },
    ...result,
    // 展开时 result 里若有自己的 resultType/_meta，以它的值为准（上面已判断缺一才进这里）。
  }
}

function respond(id, result) {
  writeMessage({ jsonrpc: '2.0', id, result: decorateResult(result) })
}

function respondError(id, code, message, data) {
  const error = { code, message }
  if (data !== undefined) error.data = data
  writeMessage({ jsonrpc: '2.0', id: id === undefined ? null : id, error })
}

function log(...parts) {
  try {
    process.stderr.write(`[comfyui-canvas] ${parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ')}\n`)
  } catch {
    /* stderr 不可用时静默 */
  }
}

/** 现代（2026-07-28）请求在 params._meta 里声明版本；未知版本必须回 -32022。 */
function checkModernVersion(params) {
  const requested = params?._meta?.['io.modelcontextprotocol/protocolVersion']
  if (typeof requested !== 'string') return null
  if (SUPPORTED_PROTOCOLS.includes(requested)) return null
  return {
    code: -32022,
    message: 'Unsupported protocol version',
    data: { supported: SUPPORTED_PROTOCOLS, requested },
  }
}

/** 握手（旧时代）保留：未知版本原本回落到最新；这里显式把最新锁到 2026-07-28。 */
async function handleInitialize(id, params) {
  const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : ''
  const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : PROTOCOL_VERSION
  respond(id, {
    protocolVersion,
    capabilities: SERVER_CAPABILITIES,
    serverInfo: SERVER_INFO,
    instructions: DISCOVERY_INSTRUCTIONS,
  })
}

/** 官方 2026-07-28 server/discover：查询版本、能力、身份。 */
async function handleDiscover(id) {
  respond(id, {
    supportedVersions: SUPPORTED_PROTOCOLS,
    capabilities: SERVER_CAPABILITIES,
    instructions: DISCOVERY_INSTRUCTIONS,
    ttlMs: 0,
    cacheScope: 'public',
  })
}

async function handleToolsCall(id, params) {
  const name = params?.name
  if (typeof name !== 'string' || !name) {
    respondError(id, -32602, 'tools/call 需要一个 name 参数')
    return
  }
  const tool = TOOL_MAP.get(name)
  if (!tool) {
    respondError(id, -32602, `未知工具：${name}。用 tools/list 看可用工具。`)
    return
  }
  const rawArgs = params?.arguments
  const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {}
  try {
    const value = await tool.run(args)
    respond(id, { content: [{ type: 'text', text: renderValue(value) }] })
  } catch (error) {
    // 工具执行失败：isError + 可读原因。异常栈只进 stderr，不甩给模型。
    log(`${name} 失败：`, error instanceof Error ? error.message : String(error))
    respond(id, { content: [{ type: 'text', text: humanizeError(error) }], isError: true })
  }
}

async function handleLine(line) {
  let message
  try {
    message = JSON.parse(line)
  } catch {
    respondError(null, -32700, 'Parse error：收到的这一行不是合法 JSON')
    return
  }
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    respondError(null, -32600, 'Invalid Request：期望一个 JSON-RPC 对象')
    return
  }
  const hasId = Object.prototype.hasOwnProperty.call(message, 'id') && message.id !== undefined && message.id !== null
  const id = hasId ? message.id : undefined
  const method = message.method

  if (typeof method !== 'string' || !method) {
    if (hasId) respondError(id, -32600, 'Invalid Request：缺少 method')
    return
  }

  // 通知：JSON-RPC 规定不回包。MCP 的 notifications/initialized、notifications/cancelled 走这里。
  if (!hasId) {
    if (method === 'notifications/initialized') return
    if (method.startsWith('notifications/')) return
    // 没有 id 的非通知方法：也当通知处理，不回包（避免污染客户端解析）
    log(`忽略无 id 的请求：${method}`)
    return
  }

  const versionError = checkModernVersion(message.params)
  if (versionError) {
    respondError(id, versionError.code, versionError.message, versionError.data)
    return
  }

  switch (method) {
    case 'initialize':
      await handleInitialize(id, message.params)
      return
    case 'server/discover':
      await handleDiscover(id)
      return
    case 'ping':
      respond(id, {})
      return
    case 'tools/list':
      respond(id, { tools: listTools(), ttlMs: 0, cacheScope: 'private' })
      return
    case 'tools/call':
      await handleToolsCall(id, message.params)
      return
    default:
      respondError(id, -32601, `Method not found：${method}`)
  }
}

// ─────────────────────────────── 入口 ───────────────────────────────

const HELP = `comfyui-canvas —— 操控本机运行中的 ComfyUI 画布的 MCP server（stdio，零依赖）

用法：
  node mcp/server.mjs            以 MCP stdio 服务器运行（客户端会这样拉起它）
  node mcp/server.mjs --version  打印版本
  node mcp/server.mjs --help     打印本帮助

环境变量：
  COMFYUI_BASE_URL        ComfyUI 地址，默认 http://127.0.0.1:8188
  COMFYUI_BRIDGE_TOKEN    桥接共享密钥；设置了就带 Authorization: Bearer <token>
  COMFYUI_TIMEOUT_MS      单条命令等待前端回报的超时，默认 30000
  COMFYUI_DOWNLOAD_DIR    comfyui_get_outputs 的默认下载目录（默认 <cwd>/comfyui-outputs）

前提：ComfyUI 必须在跑，且浏览器里那个 ComfyUI 页面必须开着 —— 桥接脚本跑在页面里。
`

function main() {
  const argv = process.argv.slice(2)
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(HELP)
    return
  }
  if (argv.includes('--version') || argv.includes('-v')) {
    process.stdout.write(`${VERSION}\n`)
    return
  }

  const { baseUrl, token, timeoutMs } = config()
  log(`v${VERSION} 启动 :: baseUrl=${baseUrl} token=${token ? '已设置' : '未设置'} timeoutMs=${timeoutMs} tools=${TOOLS.length}`)

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false })
  // 串行处理：stdin 的行按到达顺序进队，逐条 await，避免并发工具调用把轮询搅在一起。
  let chain = Promise.resolve()
  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    chain = chain.then(() => handleLine(trimmed)).catch((error) => {
      log('处理请求时出现未捕获异常：', error instanceof Error ? error.message : String(error))
    })
  })
  rl.on('close', () => {
    chain.finally(() => {
      log('stdin 已关闭，退出')
      // Let pending stdout writes and the HTTP client close naturally on Windows.
      process.exitCode = 0
    })
  })
  // 客户端直接 kill 时不要打一堆栈出来（stdout 已经关了）。
  process.stdout.on('error', () => {})
  process.on('SIGTERM', () => process.exit(0))
  process.on('SIGINT', () => process.exit(0))
}

main()
