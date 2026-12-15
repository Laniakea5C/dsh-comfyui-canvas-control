#!/usr/bin/env node
/**
 * comfyui-canvas —— 命令行入口。
 *
 * 为什么要有它：这个包的能力本来只在 DSH 里能用（标签栏画布、侧边分屏）。
 * 但还有一大批人用 Claude Code / Cursor / Trae / Kimi / ZCode / 千问 …
 * 他们要的是「一句话装上，然后在自己的客户端里就能操控 ComfyUI」。
 * 所以这个 CLI 干四件事：迁移提示、写技能、配 MCP、体检。
 *
 * 设计约束（不要改）：
 *   - 零运行时依赖，只用 node:* 内置模块。
 *   - 不联网（除了本地 ComfyUI）。不读密钥，不上报任何东西。
 *   - 任何写操作都必须先备份。用户配置文件里可能已有别人的 MCP 条目，绝不能覆盖。
 *   - 不认识的客户端就诚实说「未核实」，不要编路径 —— 编一个看起来合理的路径，
 *     用户照着配然后失败，比直接说不知道糟得多。
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import nodePath from 'node:path'
import { fileURLToPath } from 'node:url'
import { clientConfigPath, unsupportedReason } from './paths.mjs'
import { syncBundledSkill } from '../lib/skill-sync.js'
import { serverBase } from '../lib/bridge-client.js'

const HERE = nodePath.dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = nodePath.resolve(HERE, '..')
const pkg = JSON.parse(readFileSync(nodePath.join(PKG_ROOT, 'package.json'), 'utf8'))
const MCP_ENTRY = nodePath.join(PKG_ROOT, 'mcp', 'server.mjs')
const SKILL_SRC = nodePath.join(PKG_ROOT, 'skill', 'comfyui-canvas-control')

const HOME = homedir()
const PLATFORM = process.platform
const p = (...s) => nodePath.join(...s)
/**
 * 这个客户端在当前系统的配置文件路径；当前系统没有已知位置时返回 null。
 * 早先这里写的是 `process.env.APPDATA || path.join(HOME,'AppData','Roaming')`，
 * 在 macOS 上 APPDATA 为空 → 落到 ~/AppData/Roaming —— 一个谁都读不到的空目录，
 * 而 --write 还会报成功。现在按平台选根目录（见 bin/paths.mjs）。
 */
const cfg = (id) => clientConfigPath(id, { platform: PLATFORM, home: HOME, env: process.env })

// ── 客户端注册表 ─────────────────────────────────────────────────
// 每条都注明证据强度：official=官方文档明写；local=本机实测存在；
// unverified=只确认「支持 MCP」但落盘路径官方没公布 —— 这类不提供 --write。
const CLIENTS = {
  'claude-desktop': {
    label: 'Claude Desktop（桌面应用）',
    config: cfg('claude-desktop'),
    format: 'json',
    keyPath: ['mcpServers'],
    shape: 'stdio',
    skills: null,
    skillNote: 'Claude Desktop 没有技能目录，走 Customize → Skills 上传 ZIP（需开启 code execution）',
    restart: '必须完全退出并重启 Claude Desktop（关窗口不算）',
    evidence: 'official+local',
  },
  'claude-code': {
    label: 'Claude Code CLI',
    config: cfg('claude-code'),
    format: 'json',
    keyPath: ['mcpServers'],
    shape: 'stdio',
    skills: p(HOME, '.claude', 'skills'),
    restart: '无需重启，新会话即生效',
    evidence: 'official+local',
  },
  antigravity: {
    label: 'Antigravity（Google）',
    config: cfg('antigravity'),
    format: 'json',
    keyPath: ['mcpServers'],
    shape: 'stdio',
    skills: p(HOME, '.gemini', 'config', 'skills'),
    restart: '重启 Antigravity',
    evidence: 'official',
  },
  zcode: {
    label: 'ZCode（智谱）',
    config: cfg('zcode'),
    format: 'json',
    // ZCode 的键是 mcp.servers，不是 mcpServers —— 这是它最容易配错的地方。
    keyPath: ['mcp', 'servers'],
    shape: 'stdio',
    skills: null,
    skillNote: 'ZCode 未核实独立的技能目录',
    restart: '工作区服务器需先「信任」，新会话或 /reload 生效',
    evidence: 'official+local',
  },
  kimi: {
    label: 'Kimi Code（CLI + 桌面端共用配置）',
    config: cfg('kimi'),
    format: 'json',
    keyPath: ['mcpServers'],
    shape: 'stdio',
    skills: p(HOME, '.kimi-code', 'skills'),
    restart: '重启 Kimi Code',
    evidence: 'official',
  },
  qwen: {
    label: '千问 Qwen Code CLI',
    config: cfg('qwen'),
    format: 'json',
    keyPath: ['mcpServers'],
    shape: 'stdio',
    skills: p(HOME, '.qwen', 'skills'),
    restart: '重启 qwen',
    evidence: 'official',
  },
  trae: {
    label: 'Trae（字节，国际版）',
    config: cfg('trae'),
    format: 'json',
    keyPath: ['mcpServers'],
    shape: 'stdio',
    skills: p(HOME, '.trae', 'skills'),
    restart: '重启 Trae',
    evidence: 'official+local',
  },
  'trae-cn': {
    label: 'Trae CN（国内版）',
    config: cfg('trae-cn'),
    format: 'json',
    keyPath: ['mcpServers'],
    shape: 'stdio',
    skills: p(HOME, '.trae', 'skills'),
    restart: '重启 Trae CN',
    evidence: 'local',
  },
  minimax: {
    label: 'MiniMax Code（桌面 + mcode CLI）',
    config: cfg('minimax'),
    format: 'json',
    keyPath: ['mcpServers'],
    shape: 'stdio',
    skills: null,
    skillNote: 'MiniMax Code 未核实独立的技能目录',
    restart: '重启 MiniMax Code',
    evidence: 'official',
  },
  cursor: {
    label: 'Cursor',
    config: cfg('cursor'),
    format: 'json',
    keyPath: ['mcpServers'],
    shape: 'stdio',
    skills: null,
    skillNote: 'Cursor 用 .cursor/rules，不是技能目录',
    restart: '重启 Cursor',
    evidence: 'local',
  },
  codex: {
    label: 'Codex CLI',
    config: cfg('codex'),
    format: 'toml',
    keyPath: ['mcp_servers'],
    shape: 'stdio',
    skills: null,
    skillNote: 'Codex 用 AGENTS.md，不是技能目录',
    restart: '重启 codex',
    evidence: 'local',
  },
  'chatgpt': {
    label: 'ChatGPT（Plugins / Connectors）',
    config: null,
    format: 'remote-only',
    keyPath: null,
    shape: 'remote',
    skills: null,
    skillNote: 'ChatGPT 不接受本地 stdio，只收远程 URL 或 Secure MCP Tunnel',
    restart: '在 chatgpt.com/plugins 里添加',
    evidence: 'official',
    unverified: false,
  },
  workbuddy: {
    label: 'WorkBuddy（腾讯桌面端）',
    config: null,
    format: 'ui-only',
    keyPath: null,
    shape: 'unknown',
    skills: null,
    skillNote: '桌面端只有「连接器 → 自定义连接器」UI，落盘路径官方未公布；CLI 版 codebuddy 用 ~/.codebuddy/mcp.json',
    restart: '在界面里配置',
    evidence: 'unverified',
    unverified: true,
  },
  'workbuddy-code': {
    label: 'WorkBuddy Code CLI（codebuddy）',
    config: cfg('workbuddy-code'),
    format: 'json',
    keyPath: ['mcpServers'],
    shape: 'stdio',
    skills: null,
    skillNote: '未核实技能目录',
    restart: '重启 codebuddy',
    evidence: 'official',
  },
}

// ── 小工具 ───────────────────────────────────────────────────────
const C = process.stdout.isTTY
  ? { dim: '\x1b[2m', b: '\x1b[1m', g: '\x1b[32m', r: '\x1b[31m', y: '\x1b[33m', c: '\x1b[36m', x: '\x1b[0m' }
  : { dim: '', b: '', g: '', r: '', y: '', c: '', x: '' }

const say = (s = '') => process.stdout.write(s + '\n')
const warn = (s) => process.stderr.write(`${C.y}${s}${C.x}\n`)
const fail = (s) => process.stderr.write(`${C.r}${s}${C.x}\n`)
const okMark = () => `${C.g}✓${C.x}`
const badMark = () => `${C.r}✗${C.x}`

function stamp() {
  const d = new Date()
  const z = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`
}

/** 备份到同目录 <name>.bak-comfyui-canvas-<时间戳>，返回备份路径（文件不存在则 null）。 */
function backup(file) {
  if (!existsSync(file)) return null
  const dest = `${file}.bak-comfyui-canvas-${stamp()}`
  copyFileSync(file, dest)
  return dest
}

/**
 * 带超时的 fetch。
 *
 * 为什么不能直接用 AbortSignal.timeout()：它挂的定时器会一直活到超时时刻，
 * 而 doctor 跑完就立刻 process.exit —— 在 Windows 上这会让 libuv 的 async 句柄
 * 在关闭过程中被再次触发，直接 abort 掉进程（实测 exit=-1073740791，
 * 报 "Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), async.c line 76"）。
 * 显式 controller + clearTimeout 能保证请求结束后不留任何定时器。
 */
async function fetchT(url, opts = {}, ms = 8000) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), ms)
  try {
    return await fetch(url, {
      ...opts,
      redirect: 'error',
      signal: ac.signal,
      // 加上 Connection: close，避免 undici 的连接池留下 keep-alive 套接字把进程吊住。
      headers: { Connection: 'close', ...(opts.headers ?? {}) },
    })
  } finally {
    clearTimeout(timer)
  }
}

/** 按 keyPath 逐层取/建对象。 */
function ensurePath(obj, path) {
  let cur = obj
  for (const k of path) {
    if (cur[k] === undefined || cur[k] === null || typeof cur[k] !== 'object') cur[k] = {}
    cur = cur[k]
  }
  return cur
}

function readJsonLenient(file) {
  if (!existsSync(file)) return {}
  const raw = readFileSync(file, 'utf8').trim()
  if (!raw) return {}
  try {
    return JSON.parse(raw)
  } catch (e) {
    throw new Error(`${file} 不是合法 JSON（${e.message}）。请先手动修好，我不会覆盖它。`)
  }
}

/** 生成 stdio 条目。形态 A：node + 绝对路径（今天就能用，不依赖 bin）。 */
function mcpEntry(extraEnv = {}) {
  const env = { COMFYUI_BASE_URL: serverBase(process.env.COMFYUI_BASE_URL || 'http://127.0.0.1:8188'), ...extraEnv }
  return { command: 'node', args: [toPosix(MCP_ENTRY)], env }
}

const toPosix = (s) => s.replace(/\\/g, '/')

function tomlEscape(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

function mcpSnippetToml(name) {
  const e = mcpEntry()
  const envInline = Object.entries(e.env)
    .map(([k, v]) => `${k} = "${tomlEscape(v)}"`)
    .join(', ')
  return [
    `[mcp_servers.${name}]`,
    `command = "${tomlEscape(e.command)}"`,
    `args = [${e.args.map((a) => `"${tomlEscape(a)}"`).join(', ')}]`,
    `env = { ${envInline} }`,
    '',
  ].join('\n')
}

const SERVER_NAME = 'comfyui-canvas'

// ── 子命令：install（已退役） ─────────────────────────────────────
/**
 * 双端拆包后，桥接节点不再随 DSH 包分发；CLI 也不再复制节点。
 * 这条命令保留为可发现、可执行的迁移提示：不写文件、不重启、不猜用户路径。
 */
function cmdInstall() {
  say(`${C.y}comfyui-canvas install 已退役${C.x}`)
  say('')
  say('桥接节点与stdio/HTTP MCP 已拆成 ComfyUI 侧独立包。这个命令不再复制节点、')
  say('不写 custom_nodes/，也不会重启 ComfyUI —— 迁移由用户在 ComfyUI 侧执行一次。')
  say('')
  say(`${C.b}迁移步骤${C.x}`)
  say(`  1) 取得 ComfyUI 侧独立 ZIP（节点包），解压后把 ComfyUI-DSH-Canvas 放到 <ComfyUI> 的 custom_nodes/ 下`)
  say(`  2) ComfyUI 侧升级完成后再打开 ComfyUI 页面，然后用 doctor 确认`)
  say(`  3) ${C.c}comfyui-canvas doctor${C.x} 将分别报告 2.0 信息 / 旧桥 / 缺桥 / token / 无前端`)
  say('')
  say(`${C.dim}本包只保留：技能写入、MCP 配置生成、体检与迁移指引。${C.x}`)
  return 0
}

// ── 子命令：skill ────────────────────────────────────────────────
function cmdSkill(args) {
  const target = args['--target']
  const explicit = args['--dir']
  if (!target && !explicit) { fail('请显式指定 skill --dir <技能根目录> 或 --target <客户端>'); return 1 }
  if (!existsSync(SKILL_SRC)) {
    fail(`包内缺技能目录：${SKILL_SRC}`)
    return 1
  }

  const write = (dir, label) => {
    const dest = p(dir, 'comfyui-canvas-control')
    const result = syncBundledSkill(PKG_ROOT, dir)
    if (!result.ok) throw new Error(result.reason)
    say(`  ${okMark()} ${label} (${result.action}) → ${C.dim}${dest}${C.x}`)
    return true
  }

  if (explicit) {
    say(`${C.b}写入技能${C.x}`)
    return write(explicit, '自定义目录') ? 0 : 1
  }

  const names = target === 'all' ? Object.keys(CLIENTS) : [target]
  const unknown = names.filter((n) => !CLIENTS[n])
  if (unknown.length) {
    fail(`未知客户端：${unknown.join(', ')}`)
    say(`可用：${Object.keys(CLIENTS).join(', ')}, all`)
    return 1
  }

  say(`${C.b}写入技能${C.x}`)
  let n = 0
  let skipped = 0
  for (const name of names) {
    const c = CLIENTS[name]
    if (!c.skills) {
      say(`  ${C.dim}-${C.x} ${c.label}：无技能目录${c.skillNote ? `（${c.skillNote}）` : ''}`)
      skipped++
      continue
    }
    if (write(c.skills, c.label)) n++
  }
  say('')
  say(`${n} 个客户端已写入${skipped ? `，${skipped} 个无技能目录已跳过` : ''}。`)
  return n > 0 ? 0 : 1
}

// ── 子命令：mcp ──────────────────────────────────────────────────
function cmdMcp(args) {
  const target = args['--target']
  const doWrite = Boolean(args['--write'])
  if (!target) {
    fail('请指定 --target <客户端名>')
    say(`可用：${Object.keys(CLIENTS).join(', ')}`)
    return 1
  }
  const c = CLIENTS[target]
  if (!c) {
    fail(`未知客户端：${target}`)
    say(`可用：${Object.keys(CLIENTS).join(', ')}`)
    return 1
  }

  say(`${C.b}${c.label}${C.x}`)
  say(`配置位置：${c.config ?? '（无本地配置文件）'}`)
  say(`证据强度：${c.evidence}${c.unverified ? `  ${C.y}← 未核实，请以客户端界面为准${C.x}` : ''}`)
  say('')

  if (!c.config) {
    const why = unsupportedReason(target, PLATFORM)
    fail(why ? `这个客户端在当前系统上没有可用的配置文件位置：${why}` : '这个客户端不接受本地 MCP 配置文件。')
    if (c.skillNote) say(c.skillNote)
    return 1
  }

  // ZCode 是嵌套键，代码片段要能直接粘对
  if (c.format === 'toml') {
    say(`${C.b}配置片段${C.x}（追加到 ${c.config}）：`)
    say('')
    say(mcpSnippetToml(SERVER_NAME))
  } else {
    const entry = mcpEntry()
    const snippet =
      c.keyPath.length === 1
        ? { [c.keyPath[0]]: { [SERVER_NAME]: entry } }
        : (() => {
            const o = {}
            ensurePath(o, c.keyPath)[SERVER_NAME] = entry
            return o
          })()
    say(`${C.b}配置片段${C.x}（插入到 ${c.config}）：`)
    say('')
    say(JSON.stringify(snippet, null, 2))

    if (doWrite) {
      say('')
      const obj = readJsonLenient(c.config)
      const slot = ensurePath(obj, c.keyPath)
      if (slot[SERVER_NAME]) {
        say(`${C.dim}该条目已存在，将更新（其余条目保持不动）${C.x}`)
      }
      slot[SERVER_NAME] = entry
      mkdirSync(nodePath.dirname(c.config), { recursive: true })
      const bk = backup(c.config)
      if (bk) say(`${okMark()} 已备份原配置 → ${C.dim}${nodePath.basename(bk)}${C.x}`)
      writeFileSync(c.config, JSON.stringify(obj, null, 2) + '\n', 'utf8')
      say(`${okMark()} 已写入 ${C.dim}${c.config}${C.x}`)
    }
  }

  say('')
  say(`${C.y}重启要求${C.x}：${c.restart}`)
  return 0
}

// ── 子命令：doctor ───────────────────────────────────────────────
async function cmdDoctor() {
  const base = serverBase(process.env.COMFYUI_BASE_URL || 'http://127.0.0.1:8188')
  const token = process.env.COMFYUI_BRIDGE_TOKEN || ''
  const h = token ? { Authorization: `Bearer ${token}` } : {}
  let bad = 0
  const row = (label, pass, detail) => {
    if (!pass) bad++
    say(`  ${pass ? okMark() : badMark()} ${label}${detail ? `  ${C.dim}${detail}${C.x}` : ''}`)
  }

  say(`${C.b}comfyui-canvas doctor${C.x}   ${C.dim}${base}  ·  ${PLATFORM}${C.x}`)
  say('')

  // 1. ComfyUI 在不在
  let stats = null
  try {
    const r = await fetchT(`${base}/system_stats`, {}, 5000)
    if (r.ok) stats = await r.json()
  } catch {
    /* 落到下面的失败分支 */
  }
  row('ComfyUI 可访问', Boolean(stats), stats?.system?.comfyui_version ? `版本 ${stats.system.comfyui_version}` : '')
  if (!stats) {
    say('')
    fail('ComfyUI 没在跑，或地址不对。后面几项检查全部跳过。')
    say(`  确认 ComfyUI 已启动，或设 ${C.c}COMFYUI_BASE_URL${C.x} 指向正确端口。`)
    return 1
  }

  // 2. 桥接身份：新版由 GET /dsh-bridge/info 提供版本/协议/页面/mcpPath。
  //    旧桥没有 info 路由，但 /dsh-bridge/workflow 还在 —— 靠这个区分「旧桥」与「缺桥」。
  let info = null
  let infoStatus = null
  let tokenRejected = false
  try {
    const r = await fetchT(`${base}/dsh-bridge/info`, { headers: h }, 8000)
    infoStatus = r.status
    const text = await r.text()
    if (r.ok) {
      try { info = JSON.parse(text) } catch { info = null }
    } else if (r.status === 401 || r.status === 403) {
      tokenRejected = true
    }
  } catch {
    infoStatus = null
  }

  if (tokenRejected) {
    if (infoStatus === 403) { fail('HTTP 403：请检查回环地址和 Origin，节点不开放远程访问。'); return 1 }
    row('桥接令牌', false, `HTTP ${infoStatus}`)
    say('')
    fail('令牌不一致：桥接接受了连接但拒绝了本端令牌（HTTP 401/403）。')
    say(`  把 ${C.c}COMFYUI_BRIDGE_TOKEN${C.x} 设成 ComfyUI 侧 DSH_BRIDGE_TOKEN 一致的值；两边都没设时本端也留空。`)
    return 1
  }

  let snap = null
  let workflowAlive = false
  if (info && typeof info.version === 'string') {
    const protocol = Number(info.protocol)
    row('ComfyUI 侧独立桥接包', true, `version ${info.version} · 协议 ${Number.isFinite(protocol) ? protocol : '?'} · mcpPath ${info.mcpPath ?? '未声明'}`)
    if (protocol === 2 && info.mcpPath === '/dsh-bridge/mcp') {
      say(`  ${C.g}✓${C.x} 新版桥接：可用 ${C.c}${info.mcpPath || '/dsh-bridge/mcp'}${C.x} 走原生 HTTP MCP`)
    } else {
      row('节点协议兼容', false, '请升级到 2.0 独立包')
    }
  } else {
    // 没有 info：再探旧路由。有 workflow = 旧桥需要迁移；两个都没有 = 没装。
    try {
      const r = await fetchT(`${base}/dsh-bridge/workflow`, { headers: h }, 8000)
      workflowAlive = r.ok
      if (r.ok) snap = await r.json()
    } catch {
      workflowAlive = false
    }
    if (workflowAlive) {
      row('桥接节点已安装', false, '旧版桥接（无 /dsh-bridge/info）')
      say('')
      warn('检测到旧版桥接：画布命令仍能跑，但没有 2.0 的 HTTP MCP 与在线页面清单。')
      say(`  请改用 ComfyUI 侧独立 ZIP 包升级；本 CLI 只给迁移指引，不复制节点、不重启。`)
    } else {
      row('桥接节点已安装', false, 'info/workflow 均不可用')
      say('')
      fail('ComfyUI 里没有 2.0 桥接，也没有旧桥接。')
      say(`  取 ComfyUI 侧独立 ZIP，把 ComfyUI-DSH-Canvas 放进 <ComfyUI>/custom_nodes/ 后重启 ComfyUI。`)
      return 1
    }
  }

  // 3. 在线页面数（2.0 用 info.clients；旧桥用 workflow.clients）
  const clients = Array.isArray(info?.clients) ? info.clients
    : Array.isArray(snap?.clients) ? snap.clients : []
  row('有 ComfyUI 页面连着', clients.length > 0, `${clients.length} 个前端`)
  if (clients.length === 0) {
    say('')
    warn('页面没开。桥接脚本跑在页面里，页面不开「画布操控」全部无效。')
    say(`  打开 ${base} 后重跑本命令。`)
  } else if (clients.length > 1) {
    say('')
    warn(`同时有 ${clients.length} 个页面开着。非幂等操作（切标签、关标签）请显式传 targetClientId，`)
    say('  否则命令可能落到你没在看的那一页。')
  }

  // 4. MCP 入口（stdio 由本包提供；远程 HTTP MCP 由 ComfyUI 侧提供）
  row('MCP server 存在', existsSync(MCP_ENTRY), nodePath.relative(PKG_ROOT, MCP_ENTRY))
  row('已通过 bin 暴露', Boolean(pkg.bin?.['comfyui-canvas-mcp']), pkg.bin?.['comfyui-canvas-mcp'] ?? '未声明')

  // 5. 技能装到哪了
  say('')
  say(`${C.dim}技能安装情况（决定 AI 知不知道这些工具怎么用）${C.x}`)
  let anySkill = false
  for (const [name, c] of Object.entries(CLIENTS)) {
    if (!c.skills) continue
    const dest = p(c.skills, 'comfyui-canvas-control', 'SKILL.md')
    if (existsSync(dest)) {
      anySkill = true
      say(`  ${okMark()} ${name}`)
    }
  }
  if (!anySkill) {
    say(`  ${C.y}·${C.x} 一个都没装。跑 ${C.c}comfyui-canvas skill --target all${C.x}`)
  }

  // 旧桥不是 healthy：必须让 doctor 以失败码退出，避免把「该迁移」误报成全绿。
  if (!info) bad++
  say('')
  if (bad === 0) say(`${C.g}体检通过${C.x}`)
  else say(`${C.r}${bad} 项未通过${C.x}`)
  return bad === 0 ? 0 : 1
}

// ── 子命令：list ─────────────────────────────────────────────────
function cmdList() {
  say(`${C.b}支持的客户端${C.x}   ${C.dim}当前系统 ${PLATFORM}${C.x}`)
  say(`${C.dim}标「本系统无」的客户端不提供 --write：它们没有这个系统的构建，写进去也没人读。${C.x}`)
  say('')
  for (const [name, c] of Object.entries(CLIENTS)) {
    const why = unsupportedReason(name, PLATFORM)
  const mark = why
    ? `${C.y}本系统无${C.x}`
    : c.unverified ? `${C.y}未核实${C.x}` : c.config ? `${C.g}可写${C.x}` : `${C.y}仅界面${C.x}`
    say(`  ${C.c}${name.padEnd(15)}${C.x} ${mark.padEnd(20)} ${c.label}`)
    if (c.config) say(`  ${' '.repeat(15)} ${C.dim}${c.config}${C.x}`)
    if (c.skills) say(`  ${' '.repeat(15)} ${C.dim}skills: ${c.skills}${C.x}`)
  }
  say('')
  say(`${C.dim}注意：云端不能访问本机回环地址。接入条件及替代方式见 docs/INSTALL.zh.md。${C.x}`)
  return 0
}

// ── main ─────────────────────────────────────────────────────────
function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) out[a] = true
      else {
        out[a] = next
        i++
      }
    }
  }
  return out
}

function help() {
  say(`${C.b}comfyui-canvas${C.x} v${pkg.version} —— 操控你眼前那个 ComfyUI 画布`)
  say('')
  say(`${C.b}用法${C.x}`)
  say(`  comfyui-canvas install                         已退役：只输出迁移到 ComfyUI 侧独立包的说明（不写/不重启）`)
  say(`  comfyui-canvas skill  [--target <名|all>] [--dir <路径>]   把技能写进各 agent 客户端的技能目录`)
  say(`  comfyui-canvas mcp    --target <名> [--write]   打印/写入该客户端的 MCP 配置`)
  say(`  comfyui-canvas doctor                          体检：ComfyUI、桥接、页面、MCP、技能`)
  say(`  comfyui-canvas list                            列出支持的客户端与配置文件位置`)
  say('')
  say(`${C.b}典型流程${C.x}`)
  say(`  1) 取得 ComfyUI 侧独立 ZIP，把节点放进 <ComfyUI>/custom_nodes/ 并重启 ComfyUI`)
  say(`  2) 打开 ComfyUI 页面                # 桥接跑在页面里，页面不开就不工作`)
  say(`  3) comfyui-canvas mcp --target claude-code  # 预览配置；也可直接使用 HTTP MCP 地址`)
  say(`  4) comfyui-canvas skill --dir <技能根目录>  # 可选，原生插件不需要此步`)
  say(`  5) comfyui-canvas doctor           # 识别 2.0 info / 旧桥 / 缺桥 / token / 无前端`)
  say('')
  say(`${C.b}MCP 客户端（在别人的 agent 里用）${C.x}`)
  say(`  comfyui-canvas-mcp                # stdio server，配置里 command 指它即可`)
  say(`  ${C.dim}或直接用：node "${MCP_ENTRY}"${C.x}`)
  say('')
  say(`${C.dim}配置路径按系统自动选：Windows 用 %APPDATA%，macOS 用 ~/Library/Application Support，Linux 用 $XDG_CONFIG_HOME。${C.x}`)
  say('')
  say(`${C.b}环境变量${C.x}`)
  say(`  COMFYUI_BASE_URL      默认 http://127.0.0.1:8188`)
  say(`  COMFYUI_BRIDGE_TOKEN  桥接共享密钥（配了才需要）`)
  say(`  COMFYUI_TIMEOUT_MS    命令结果等待上限，默认 30000`)
  say(`  COMFYUI_DIR           ComfyUI 安装目录提示（仅诊断参考，不再用于复制节点）`)
  say('')
  say(`${C.dim}本工具不联网（除本地 ComfyUI），不读密钥，不上报任何数据。${C.x}`)
  return 0
}

const argv = process.argv.slice(2)
const cmd = argv[0]
const flags = parseArgs(argv.slice(1))

let code = 0
try {
  switch (cmd) {
    case 'install':
      code = await cmdInstall(flags)
      break
    case 'skill':
      code = cmdSkill(flags)
      break
    case 'mcp':
      code = cmdMcp(flags)
      break
    case 'doctor':
      code = await cmdDoctor()
      break
    case 'list':
      code = cmdList()
      break
    case '--version':
    case '-v':
      say(pkg.version)
      break
    case '--help':
    case '-h':
    case 'help':
    case undefined:
      code = help()
      break
    default:
      fail(`未知子命令：${cmd}`)
      say('')
      code = help() || 1
      break
  }
} catch (e) {
  fail(`出错了：${e.message}`)
  code = 1
}

// 用 exitCode 而不是 process.exit()。
// process.exit() 会在还有句柄开着时立刻终止，Windows 上实测会让 libuv 在关闭
// async 句柄的过程中再次被唤醒 → "Assertion failed: !(handle->flags &
// UV_HANDLE_CLOSING)" → 进程直接 abort（exit=-1073740791），把本来通过的结果
// 变成崩溃。配合 fetchT 里的清定时器与 Connection: close，事件循环能自然排空。
process.exitCode = code
