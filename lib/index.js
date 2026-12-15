/**
 * dsh-comfyui-canvas-control — host-side agent tools.
 *
 * Registers the canvas tools the agent uses to operate the live ComfyUI
 * canvas through ComfyUI-DSH-Canvas bridge (a custom_node injected into
 * ComfyUI). Reads go straight to the bridge's /dsh-bridge/workflow store;
 * writes POST a command, then poll the frontend's execution result.
 *
 * M1: read_workflow + add_node / connect / set_param / remove_node.
 * M2: load_workflow (rewrite loop) + run + debug (validate + highlight).
 * M3: settings-driven configuration — the base URL is read from the
 *     `dsh-comfyui-canvas-control` settings namespace (registration optional so an
 *     environment without the settings service still starts with defaults).
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import path from 'node:path'
import { existsSync, openSync, closeSync, writeSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import net from 'node:net'
import { mediaTypeOf, extractExecutionError, nextStemNumber, upsertRun, expandBatchMatrix } from './utils.js'
import { bundledSkill } from './skill-sync.js'
import { diagnose, dispatch, headers, listClients, selectClient, serverBase, TARGET } from './bridge-client.js'

export const name = 'dsh-comfyui-canvas-control'
export const inject = ['tools', 'settings', 'skills']

const NAMESPACE = 'dsh-comfyui-canvas-control'
/**
 * 设置命名空间 = **profile 条目 id**，不是包名（DSH 0.1.7+）。
 *
 * 核心 `settings.update(ns, …)` 用 `configEditor.entries().find(row =>
 * row.options.id === ns)` 定位条目，找不到就抛 “No configurable plugin
 * entry” —— 用包名去写会全部落到这个错误上。本包 bundle patch 声明的行 id
 * 是 `comfyui-canvas-control`；运行时优先读 ``ctx.fiber.entry`` 上报的真实 id，
 * 这样 profile 给条目改名也不会失配。
 */
const DEFAULT_ENTRY_ID = 'comfyui-canvas-control'
/**
 * @param ctx 宿主插件上下文。
 * @returns 当前挂载条目的 id（取不到时回退本包 patch 的默认 id）。
 */
function resolveEntryId(ctx) {
  try {
    const entry = ctx?.fiber?.entry
    const id = entry?.options?.id ?? entry?.id
    if (typeof id === 'string' && id) return id
  } catch { /* fiber 结构变化时回退默认值 */ }
  return DEFAULT_ENTRY_ID
}
/** 该 shell 服务能否前台跑命令（0.2.x 走 execute+result，0.1.x 走 run）。 */
function hasShellForeground(shell) {
  return Boolean(shell && (typeof shell.execute === 'function' || typeof shell.run === 'function'))
}

/**
 * 前台跑一条命令并等它结束。
 *
 * @param shell `ctx.shell`。
 * @param request `ShellExecRequest`。
 * @returns `{ exitCode, signal, timedOut, aborted, stdout, stderr }`。
 *   `stdout`/`stderr` 是 `CollectedOutput`（`{text, truncated, spillPath?}`）；
 *   调用点既有的 `result.stdout?.text || result.stdout` 兜底对新旧两代都成立。
 */
async function runForeground(shell, request) {
  if (typeof shell.execute === 'function') {
    const exec = await shell.execute(shell.resolve(request))
    return exec.result()
  }
  return shell.run(shell.resolve(request))
}

/**
 * ── 长驻服务启动器（绕开 ctx.shell）─────────────────────────────────────
 *
 * 为什么不能用 `ctx.shell.execute()` 起 ComfyUI：
 *
 * DSH 0.2.x 的 `dsh-subprocess-local` 在 Windows 上走**私有 Job 对象**做
 * 进程围栏（`windows-job.ts`：runner 唯一拥有 Job handle，退出前必须证明
 * 自己的 managed range 已空）。父侧一旦结算/释放这个 handle，Job 关闭，
 * **整棵进程树按 KILL_ON_JOB_CLOSE 被杀**。
 *
 * 实测矩阵（每格都是真机跑出来的，不是推断）：
 *
 * | 起法 | 结果 |
 * | --- | --- |
 * | `Start-Process python main.py`（pwsh 工具内） | 调用一结束 python 消失 |
 * | `shell.execute()` + `onExpiry:'none'` | 同上（handle 随调用方作用域释放） |
 * | `spawn(detached:true, stdio:'ignore')` | 短命进程能活，ComfyUI 活不过启动期 |
 * | `spawn('pwsh', ['-Command', cmd], detached, 文件 fd)` | **静默不启动**（日志只有分隔行） |
 * | `spawn(exe, argv, detached, 文件 fd)` | **跨调用存活 ✓** |
 *
 * 两条结论：
 * 1. stdio 必须接**真实文件描述符**（`'ignore'` 接 NUL，ComfyUI 启动期持续写
 *    banner + 每个 custom_node 的加载耗时，那一路没活过启动阶段）。
 * 2. **不要用 pwsh 包一层**。`spawn('pwsh', ['-Command', cmd], {detached})` 在
 *    本机实测连分隔行之后一行都没写出来、python 根本没起来；直接
 *    `spawn(python, [argv...])` 则稳定成功。所以命令串要自己分词，不能让
 *    shell 代劳。
 *
 * 所以长驻服务由**插件进程自己** spawn，不经 ctx.shell。短命令（git pull /
 * 版本检测）仍走 `runForeground`，那里的 Job 语义正好。
 */

/** 长驻启动的日志落到安装目录（或系统临时目录），便于用户直接打开排查。 */
function detachedLogPath(workdir) {
  const base = workdir && existsSync(workdir) ? workdir : process.env.TEMP || process.env.TMP || '.'
  return path.join(base, 'dsh-comfyui-launch.log')
}

/**
 * Windows 命令行分词：按双引号切分参数，引号内空格不切分。
 *
 * 只处理本场景会出现的形态（`"C:\a b\python.exe" -s "C:\a b\main.py" --port 8188`）：
 * - `"..."` 包裹的整段视为一个参数；连续两个 `""` 视为一个字面双引号；
 * - 引号外的空格/制表符是分隔符；空参数被丢弃。
 *
 * 比起交给 pwsh 解析，自己切的好处是**子进程就是目标程序本身**，
 * 不引入 shell 这一层（实测 shell 那层在 detached 下会直接失败）。
 *
 * @param line 命令串。
 * @returns 可交给 `spawn(file, argv)` 的参数数组。
 */
function splitCommandLine(line) {
  const out = []
  let cur = ''
  let inQuote = false
  let hasContent = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === '"') {
      // "" 在带引号段内表示一个字面双引号
      if (inQuote && line[i + 1] === '"') { cur += '"'; i++; hasContent = true; continue }
      inQuote = !inQuote
      hasContent = true
      continue
    }
    if (!inQuote && (ch === ' ' || ch === '\t')) {
      if (hasContent) { out.push(cur); cur = ''; hasContent = false }
      continue
    }
    cur += ch
    hasContent = true
  }
  if (hasContent) out.push(cur)
  return out
}

/**
 * 以「脱离 Job」的方式起一个长驻进程。
 *
 * @param command 与 launchCommand 同形的命令串。
 * @param options.workdir 工作目录（ComfyUI 安装根）。
 * @param options.env 追加/覆盖的环境变量（会与 process.env 合并）。
 * @returns `{ pid, logFile, argv }` —— pid 是目标程序本身（没有 shell 中转）。
 */
function launchDetached(command, options = {}) {
  const argv = splitCommandLine(command)
  if (argv.length === 0) throw new Error('launchCommand parsed to an empty argv')

  // ★★ 2026-12-11：消除「每次启动弹一个终端命令行窗口」。
  //
  //   spawn 已经带了 windowsHide:true，但那**管不住控制台子系统程序**：
  //   windowsHide 只影响 Node 自己创建窗口的行为，而一个 PE Subsystem=3
  //   （IMAGE_SUBSYSTEM_WINDOWS_CUI）的程序被启动时，Windows 一定会给它
  //   分配一个控制台 —— 这就是用户看到的黑色命令行窗口。
  //
  //   本机实测（读 PE 头 OptionalHeader.Subsystem）：
  //     python.exe   Subsystem=3  → 会弹终端
  //     pythonw.exe  Subsystem=2  → GUI 子系统，不弹终端
  //   两个都在 .venv\Scripts\ 下，文件名只差一个 w。
  //
  //   所以：win32 上若 argv[0] 是 python.exe 且同目录存在 pythonw.exe，
  //   自动换用 pythonw.exe。这一步对命令行其余部分零影响（参数原样透传），
  //   ComfyUI 的输出依旧重定向进 launch.log，不会丢日志。
  //
  //   失败安全：不满足条件（非 win32 / 非 python.exe / pythonw 不在）就原样
  //   使用 argv[0]，行为与改动前完全一致。
  if (process.platform === 'win32') {
    try {
      const exe = argv[0]
      const base = path.basename(exe).toLowerCase()
      if (base === 'python.exe') {
        const w = path.join(path.dirname(exe), 'pythonw.exe')
        if (existsSync(w)) {
          argv[0] = w
          // 日志头里记下替换后的真实命令，便于事后核对
          command = [w, ...argv.slice(1)].join(' ')
        }
      }
    } catch { /* 替换失败就按原命令跑，绝不阻断启动 */ }
  }

  const logFile = options.logFile || detachedLogPath(options.workdir)
  // 每次启动追加分隔行，避免多次启动的日志糊成一片、看不出边界。
  const header = `\n\n===== dsh-comfyui-canvas-control launch @ ${new Date().toISOString()} =====\n\n`
  const out = openSync(logFile, 'a')
  try {
    // 写分隔行必须用已 import 的 writeSync，不能 require —— 这是 ESM 模块，
    // 没有 require 可用（会抛 ReferenceError 并被下面的 catch 吞掉）。
    writeSync(out, header)
  } catch { /* 写分隔行失败不影响启动 */ }
  const child = spawn(
    argv[0],
    argv.slice(1),
    {
      cwd: options.workdir && existsSync(options.workdir) ? options.workdir : process.cwd(),
      detached: true,
      stdio: ['ignore', out, out],
      windowsHide: true,
      env: { ...process.env, ...(options.env || {}) },
    },
  )

  // ★★ 致命缺陷修复（2026-11-29，点「启动」直接闪退 DSH）：
  //   Node 的 spawn 在**异步**阶段失败时（ENOENT 可执行文件不存在 / EACCES
  //   无权限 / EPERM / 资源不足），错误**不会**同步 throw，而是以 'error'
  //   事件发给 child。若没有 'error' 监听器，Node 会把它升级成
  //   uncaughtException；Electron 主进程遇到未捕获异常会直接退出 ——
  //   用户看到的就是「点启动 → 整个应用消失」。
  //   实测复现（spawn 一个不存在的 exe、不监听 error）：
  //     退出码 42，异常 ENOENT spawn ... ENOENT，且 child.pid === undefined。
  //   ⇒ 必须挂 'error' 监听，并把它降级成**返回值里的错误**交给调用方去报，
  //     绝不能让异常继续冒泡到宿主。
  let spawnError = null
  child.on('error', (e) => {
    // 只记录：此时调用方多半已经拿到了返回值，用它判断「这次启动失败了」。
    spawnError = e
    try {
      writeSync(out, `\n[spawn error] ${e && e.code ? e.code : ''} ${e && e.message ? e.message : e}\n`)
    } catch { /* 日志写不了也不能再抛 */ }
  })
  // 子进程正常退出也要吞掉 'exit' 之后的潜在错误，保证不会漏网。
  child.on('exit', () => { /* detached 子进程退出无需父侧处理 */ })

  // 父侧不再持有句柄：unref 让事件循环能正常退出，和上面 detached 一起
  // 构成「父死子活」。closeSync 放在 spawn 之后 —— 子进程已复制 fd，
  // 父侧这份可以立刻关掉，避免句柄泄漏。
  child.unref()
  closeSync(out)

  // spawn 失败时 child.pid 是 undefined。这是**唯一**能同步判断失败的信号，
  // 调用方据此走 fail() 把原因显示在启动卡片上，而不是傻等 300 秒宽限期。
  if (typeof child.pid !== 'number') {
    const reason = spawnError
      ? `${spawnError.code || ''} ${spawnError.message || ''}`.trim()
      : 'spawn failed (pid unavailable)'
    const err = new Error(`failed to launch "${argv[0]}": ${reason}`)
    err.code = spawnError ? spawnError.code : 'ESPAWN'
    err.logFile = logFile
    throw err
  }

  return {
    pid: child.pid, logFile, argv,
    // Keep only the handle we created; never kill an unrelated listener by port.
    kill: () => child.exitCode === null && child.signalCode === null && child.kill(),
    done: new Promise(resolve => child.once('close', resolve)),
  }
}

const DEFAULT_BASE = 'http://127.0.0.1:8188'
const ENV_BASE = (process.env.COMFYUI_URL || '').replace(/\/+$/, '')

const ConfigSchema = z.object({
  /** ComfyUI HTTP server base URL. */
  baseUrl: z.string().default(DEFAULT_BASE).volatile(),
  /** Optional port shortcut; when non-empty it rewrites the base URL's port. */
  port: z.union([z.number(), z.const('')]).volatile(),
  /** loopback | lan | cloud-selfhosted | saas */
  networkMode: z.string().default('loopback').volatile(),
  /** Launch command used by the canvas Start button / agent auto-start. */
  launchCommand: z.string().default('').volatile(),
  /**
   * Absolute path to the ComfyUI install directory. Used by comfyui_upgrade
   * (git pull core + custom nodes) and by the launch button's working dir.
   * Empty falls back to the launch command's own directory / env COMfyUI_DIR.
   */
  comfyuiDir: z.string().default('').volatile(),
  /** Split-rail width in px. */
  railWidth: z.number().default(360).volatile(),
  /** Canvas scale percent (legacy UI field; kept in schema so settings don't drop it). */
  canvasScale: z.number().default(80).volatile(),
  /** Last active view across sessions (legacy echo of activeViewBySession). */
  activeView: z.string().default('chat').volatile(),
  /**
   * Project directory for outputs/export/traceability. When empty, downloads
   * and exports default to `<DSH workspace>/projects/<workflow_name>/`.
   * Users with their own organization may point it anywhere (e.g. D:\AI-Projects).
   */
  projectDir: z.string().default('').volatile(),
  /**
   * Optional shared secret for the ComfyUI bridge. When set, every agent
   * request carries `Authorization: Bearer <token>`, and the bridge only
   * answers requests that present the same token (the bridge reads it from
   * its OWN `DSH_BRIDGE_TOKEN` env var). Empty keeps the bridge open, the
   * same trust model as ComfyUI's own /prompt. Keep both sides identical.
   */
  bridgeToken: z.string().default('').volatile(),
  /**
   * One-shot launch request: the client start button sets this true, the host
   * watcher picks it up, starts ComfyUI via launchCommand, then clears it.
   */
  launchRequested: z.boolean().default(false).volatile(),
  /**
   * Last launch failure message (host writes it when the launch command exits
   * before ComfyUI comes up). The client start card shows it instead of
   * hanging on "正在启动…" forever. Cleared on the next successful launch.
   */
  launchError: z.string().default('').volatile(),
  /**
   * Per-session record of which conversation view is active in the browser
   * right now, keyed by session id: 'canvas' = the ComfyUI canvas tab is
   * selected for that session, 'chat' = the plain Chat tab is. Written by the
   * client view component on mount/unmount for ITS OWN session only, so one
   * session's canvas state never leaks into another. comfyui_config reads the
   * current session's value so the agent knows whether to focus on canvas work.
   */
  activeViewBySession: z.dict(z.union([z.const('canvas'), z.const('chat')])).default({}).volatile(),
  /** Per-session split-screen on/off (client canvas split toggle), keyed by session id. */
  splitEnabledBySession: z.dict(z.boolean()).default({}).volatile(),
  /** Per-session collapsed state of the split conversation rail, keyed by session id. */
  railClosedBySession: z.dict(z.boolean()).default({}).volatile(),
  /**
   * One-shot probe request: the client settings page / canvas tab sets this
   * true when it wants a fresh bridge-auth handshake; the host watcher runs
   * the probe (host side has no CORS problem) and writes the result into
   * `bridgeProbe`, then clears this flag. Kept out of the startup path —
   * probing is on-demand, async, and never blocks DSH boot.
   */
  probeRequested: z.boolean().default(false).volatile(),
  /** Last bridge-auth probe result, written by the host watcher. */
  bridgeProbe: z.object({
    bridgeAuthEffective: z.union([z.boolean(), z.const(null)]),
    bridgeAuthProbe: z.string(),
    checkedAt: z.number(),
  }).default({ bridgeAuthEffective: null, bridgeAuthProbe: 'not-probed', checkedAt: 0 }).volatile(),
  /**
   * Legacy version field retained for 1.x settings compatibility.
   */
  pluginVersion: z.string().default('').volatile(),
  /** 兼容旧键：控制随包技能的运行时注册，不向用户技能目录复制文件。 */
  syncSkillOnLoad: z.boolean().default(true),
  /** 兼容旧版更新请求。版本升级只交由 DSH 插件管理器处理。 */
  updateRequest: z.object({
    requested: z.boolean(),
    action: z.union([z.const('check'), z.const('update')]),
  }).default({ requested: false, action: 'check' }).volatile(),
  /** Plugin-update state, written by the host watcher for the settings page. */
  pluginUpdate: z.object({
    status: z.string(), // idle | checking | up-to-date | available | updating | done | error
    latestVersion: z.string(),
    message: z.string(),
    checkedAt: z.number(),
    updatedAt: z.number(),
  }).default({ status: 'idle', latestVersion: '', message: '', checkedAt: 0, updatedAt: 0 }).volatile(),
  /**
   * One-shot ComfyUI control request from the canvas header: the client sets
   * `{ requested: true, action: 'stop' | 'restart' }`, the host watcher kills
   * only its own child and, for 'restart', re-enters the launch path.
   */
  comfyControl: z.object({
    requested: z.boolean(),
    action: z.union([z.const('stop'), z.const('restart')]),
  }).default({ requested: false, action: 'stop' }).volatile(),
  /** Last control outcome, written by the host watcher. */
  comfyControlResult: z.object({
    status: z.string(), // idle | stopping | restarting | done | error
    message: z.string(),
    at: z.number(),
  }).default({ status: 'idle', message: '', at: 0 }).volatile(),
  // ── 控制目标（互不排斥）─────────────────────────────────────────────
  // ── 运行模式（二选一，互斥）─────────────────────────────────────────
  // 旧值迁移：上一版有 controlEmbedded / controlBrowser / allowPluginLaunch /
  // allowLauncherLaunch 四个正交开关。用户实测下来「四个开关要自己推演出该用
  // 哪种形态」，认知成本高于收益，故收敛成两个模式。四个旧键仍在 schema 里
  // 保留（见下方 legacy），但不再驱动行为——只用于老 profile 的一次性折算。
  //
  //   embedded 内嵌模式：
  //     · 画布只在本插件的画布页里显示，绝不额外开浏览器窗口
  //     · 插件拥有 ComfyUI 生命周期（启动 / 重启 / 停止）
  //     · 命令只投给内嵌前端（framed=true）
  //   external 外部模式：
  //     · 内嵌画布完全不显示也不加载（iframe 不导航，省一份 WebGL 上下文）
  //     · ComfyUI 由外部启动器/用户自己起，插件只连
  //     · 命令投给浏览器里的前端（framed=false）
  /** 运行模式：embedded（内嵌）| external（外部）。 */
  canvasMode: z.union([z.const('embedded'), z.const('external')]).default('embedded').volatile(),
  /** 外部模式：启动/重启后是否自动开浏览器。 */
  browserOpenOnRestart: z.boolean().default(true).volatile(),
  /** 外部模式：浏览器目标。system=系统默认；custom=用 browserCommand；none=不打开。 */
  browserTarget: z.union([z.const('system'), z.const('custom'), z.const('none')]).default('system').volatile(),
  /** 外部模式 + browserTarget=custom 时要执行的命令（可含 {url} 占位符）。 */
  browserCommand: z.string().default('').volatile(),
  // ── 以下四个是旧版开关，保留只为读取老 profile 做一次性折算，不再驱动行为 ──
  /** @deprecated 用 canvasMode 代替。 */
  controlEmbedded: z.boolean().default(true).volatile(),
  /** @deprecated 用 canvasMode 代替。 */
  controlBrowser: z.boolean().default(true).volatile(),
  /** @deprecated 用 canvasMode 代替。 */
  allowPluginLaunch: z.boolean().default(true).volatile(),
  /** @deprecated 用 canvasMode 代替。 */
  allowLauncherLaunch: z.boolean().default(true).volatile(),
})

/** Entry Config — profile-backed live settings (0.1.7 新核心：describe/schema 由此投影)。 */
export const Config = ConfigSchema

function renderJSON(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

/**
 * TCP 端口是否已被监听 —— 只用内核的 accept 队列判断，不碰 HTTP。
 *
 * 为什么要它：启动前的「已在线就不拉起」预检如果用 fetch 探活，探测本身
 * 会占住 ComfyUI 的 asyncio accept 队列（本机实测 ComfyUI 排队响应可达
 * 十几秒），而探测又有超时；超时被 catch 成「没在线」→ 又 spawn 一个
 * python 抢 8188 → 新进程 bind 失败（WinError 64 指定的网络名不再可用）
 * 自动重启 → 两个实例反复抢端口，日志里刷满 ConnectionResetError。
 * 端口探针既不会卡住别人的事件循环，也能区分「端口被占但服务还没答」
 * 与「端口根本没人占」。
 *
 * @param base - resolveBase() 的返回值，形如 http://127.0.0.1:8188。
 * @returns 端口有人监听时为 true；解析不出端口一律 false（走正常启动流程）。
 */
function isPortListening(base) {
  let host = '127.0.0.1'
  let port = 0
  try {
    const u = new URL(base)
    host = u.hostname || host
    port = Number(u.port || (u.protocol === 'https:' ? 443 : 80))
  } catch { return Promise.resolve(false) }
  if (!Number.isInteger(port) || port <= 0) return Promise.resolve(false)
  return new Promise((resolve) => {
    const socket = net.connect({ host, port })
    let settled = false
    const done = (value) => {
      if (settled) return
      settled = true
      try { socket.destroy() } catch { /* 已关 */ }
      resolve(value)
    }
    socket.setTimeout(1500)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

/**
 * 读出当前运行模式。新键 canvasMode 优先；缺失时用旧四键折算。
 * 折算规则：老配置默认四个都 true → embedded（旧默认行为就是内嵌为主）。
 * 只有用户明确表达过「外部」意图时才会落到 external。
 */
function resolveCanvasMode(value) {
  const m = value?.canvasMode
  if (m === 'external' || m === 'embedded') return m
  if (value?.allowPluginLaunch === false) return 'external'
  if (value?.allowLauncherLaunch === true && value?.controlEmbedded === false) return 'external'
  return 'embedded'
}

/**
 * 按模式加工启动命令：内嵌模式绝不打开外部浏览器。
 *
 * ★★ 2026-12-11 重要更正 —— 旧实现只删 `--auto-launch` 是**无效的**。
 *
 *   源码铁证 `comfy/cli_args.py`：
 *     L298:  if args.windows_standalone_build:
 *     L299:      args.auto_launch = True        ← 这里**强制打开**，跟命令行给没给无关
 *     L312:  if args.disable_auto_launch:
 *     L313:      args.auto_launch = False       ← 执行顺序在后，能压住上面那条
 *   消费点 `main.py`:
 *     L640:  if args.auto_launch:
 *     L641:      def startup_server(...):  webbrowser.open(...)   ← 弹浏览器的真凶
 *
 *   本机 launchCommand 带着 `--windows-standalone-build`，所以即使命令行里
 *   一个 `--auto-launch` 都没有，ComfyUI 也会自己 `auto_launch = True` ——
 *   这正是「已经删了 --auto-launch 却还是弹外部浏览器」的原因。
 *
 *   正确做法：内嵌模式追加 **`--disable-auto-launch`**（而不是删 --auto-launch）。
 *
 * 附：`--disable-auto-launch` 不影响 assets 系统（那是 L298 的另一条后果
 * `args.enable_assets = True`）。若用户命令里带 `--disable-assets` 也无需处理。
 */
function shapeLaunchCommand(cmd, mode) {
  let s = String(cmd || '')
  // 先把两个互斥开关都清干净，再按模式重新挂，避免出现
  // `--auto-launch ... --disable-auto-launch` 这种自相矛盾的组合。
  s = s.replace(/\s*--auto-launch\b/g, '').replace(/\s*--disable-auto-launch\b/g, '').trim()
  if (mode === 'embedded') {
    // 内嵌模式：显式禁止 ComfyUI 自开浏览器（能压过 --windows-standalone-build）。
    return `${s} --disable-auto-launch`
  }
  // The readiness watcher opens exactly the requested browser, or none.
  return `${s} --disable-auto-launch`
}

/**
 * 外部模式专用：按设置打开浏览器。失败只写 launchError，绝不阻断启动链路。
 *   browserTarget: system（系统默认浏览器）| custom（执行 browserCommand）| none
 * browserCommand 里可用 {url} 占位符；没有占位符则把 URL 追加在末尾。
 */
function openCanvasBrowser(ctx, value, url) {
  try {
    const target = value?.browserTarget || 'system'
    if (target === 'none') return
    if (target === 'custom') {
      const raw = String(value?.browserCommand || '').trim()
      if (!raw) return
      const full = raw.includes('{url}') ? raw.split('{url}').join(url) : `${raw} ${url}`
      // 自定义命令交给宿主 shell 跑（它本就要解析成 argv）
      const argv = splitCommandLine(full)
      if (argv.length) launchDetached(full, {})
      return
    }
    // system：Windows 走 cmd /c start（空标题位防止把 URL 当成窗口标题）
    const platform = process.platform
    if (platform === 'win32') launchDetached(`cmd /c start "" "${url}"`, {})
    else if (platform === 'darwin') launchDetached(`open "${url}"`, {})
    else launchDetached(`xdg-open "${url}"`, {})
  } catch (e) {
    console.error('[dsh-comfyui-canvas-control] open browser failed:', e && e.message)
  }
}

/**
 * 数一数正在跑的 ComfyUI 进程。用于 spawn 前的进程级去重。
 *
 * 为什么不能只靠端口探针：冷启动前 ~22 秒进程在、端口没开（本机实测
 * 0–22s 无监听、27–48s 崩溃重试、96.9s 才 Listen）。这段时间端口探针
 * 会判「没人」，于是再 spawn 一个 —— 两个 python 抢 8188，第一个 bind
 * 失败、自动重启，端口在两个实例间反复易手，正是无限弹窗的画像。
 *
 * Windows 走 tasklist（无需额外依赖）；其它平台返回 0（退化为只靠端口探针，
 * 不会比改动前更糟）。
 */
async function countComfyProcesses() {
  if (process.platform !== 'win32') return 0
  try {
    const { execFile } = await import('node:child_process')
    const out = await new Promise((resolve) => {
      execFile(
        'tasklist',
        ['/FI', 'IMAGENAME eq python.exe', '/FI', 'IMAGENAME eq pythonw.exe', '/FO', 'CSV', '/NH'],
        { timeout: 8000, windowsHide: true },
        (err, stdout) => resolve(err ? '' : String(stdout || '')),
      )
    })
    if (!out.trim()) return 0
    // tasklist 的 CSV 不含命令行，所以再用 wmic 兜一层拿 CommandLine。
    // 拿不到就返回 0 —— 宁可漏判，也不要因为工具不可用而永久拒绝启动。
    const { execFile: ef } = await import('node:child_process')
    const detail = await new Promise((resolve) => {
      ef(
        'wmic',
        ['process', 'where', "name='python.exe' or name='pythonw.exe'", 'get', 'CommandLine', '/format:list'],
        { timeout: 10000, windowsHide: true },
        (err, stdout) => resolve(err ? '' : String(stdout || '')),
      )
    })
    if (!detail) return 0
    return detail.split(/\r?\n/).filter((l) => l.includes('ComfyUI\\main.py')).length
  } catch {
    return 0
  }
}

// Unwrap schemastery Volatile wrappers: volatile Config fields validate to lazy
// Volatile objects; .get() yields the plain value (mirrors settings' plainConfig).
const plainValue = (value) => {
  if (value && typeof value === 'object' && typeof value.get === 'function' && !Array.isArray(value)) return plainValue(value.get())
  if (Array.isArray(value)) return value.map(plainValue)
  if (value && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value)) out[key] = plainValue(value[key])
    return out
  }
  return value
}

export function apply(ctx, config) {
  // Cordis 4.2 keeps validated volatile values separate from the raw input.
  const readConfig = () => plainValue(ctx.fiber?.effectiveConfig ?? config ?? ctx.fiber?.config ?? {})
  const resolveBase = () => {
    const value = readConfig()
    return serverBase(ENV_BASE || value.baseUrl || DEFAULT_BASE, value.port)
  }
  const bridgeToken = () => String(readConfig().bridgeToken || process.env.DSH_BRIDGE_TOKEN || '').trim()
  const select = (base, token, requested, signal) =>
    selectClient(base, token, resolveCanvasMode(readConfig()), requested, signal)
  async function sendCommand(base, token, cmd, payload, signal, options) {
    const targetClientId = await select(base, token, payload.targetClientId, signal)
    return dispatch(base, token, cmd, { ...payload, targetClientId }, signal, options)
  }
  // Every settings write is a promise; funnel through a wrapper so an
  // unhandled rejection can never fatal boot (installFailLoud).
  let safeUpdate = () => undefined
  // The background process handle of the ComfyUI launched by this plugin, so
  // stop/restart can kill it directly.
  let comfyProc = null

  // v0.1.3: in-memory run ledger for `.runs.json` traceability — keyed by
  // prompt_id, recording the overrides each run was started with so downloads
  // can answer "which parameters produced this image". Bounded: DSH runs are
  // long-lived and every run adds an entry, so cap it and drop the oldest
  // (Map preserves insertion order).
  const runLedger = new Map()
  const RUN_LEDGER_MAX = 500
  const recordRun = (promptId, overrides, status) => {
    runLedger.set(String(promptId), {
      overrides: Array.isArray(overrides) ? overrides : [],
      timestamp: new Date().toISOString(),
      status,
    })
    if (runLedger.size > RUN_LEDGER_MAX) {
      const oldest = runLedger.keys().next().value
      if (oldest !== undefined) runLedger.delete(oldest)
    }
  }

  // v0.1.3: resolve the project directory — explicit setting wins, otherwise
  // default to `<DSH workspace>/projects`. This is where get_outputs downloads
  // land and `.runs.json` is written, so one project's assets stay together
  // (outputs, export JSON, trace) without touching ComfyUI's own output/.
  const resolveProjectDir = () => {
    const value = readConfig()
    const explicit = (value?.projectDir || '').trim()
    if (explicit) return explicit
    return path.join(process.cwd(), 'projects')
  }

  // 0.1.7 新核心：settingsScope 服务已移除，settings.register 不再存在。
  // 用本地适配器模拟旧 scope 接口 — get() 读 ctx.fiber?.config，update() 写
  // ctx.settings.update(entryId, patch)，watch() 登记回调（由下方
  // settings/document-updated 订阅驱动）。缺失时保持默认值，不阻塞启动。
  // 写入的 key 必须是**条目 id**（不是包名），否则核心抛
  // “No configurable plugin entry” 且所有设置写操作静默失效。
  const entryId = resolveEntryId(ctx)
  if (entryId !== NAMESPACE) {
    // 确认修复生效且 profile 未改名：只打一次，便于在 host 日志里核对。
    console.log(`[dsh-comfyui-canvas-control] settings entry id = ${entryId}`)
  }
  // Lifetime = the plugin's Cordis scope. No user skill or profile file is copied.
  if (readConfig().syncSkillOnLoad !== false) {
    try { ctx.skills.register(bundledSkill(fileURLToPath(new URL('..', import.meta.url)))) }
    catch (e) { console.warn(`[${NAMESPACE}] bundled skill unavailable:`, e.message) }
  }

  const settings = ctx.settings ?? ctx.get?.('settings')
  if (settings && typeof settings.update === 'function') {
    try {
      const configWatchers = new Set()
      const scope = {
        get: readConfig,
        update: (patch) => settings.update(entryId, patch),
        watch: (fn) => { configWatchers.add(fn); return () => configWatchers.delete(fn) },
      }
      // Every queued settings write is a promise; try/catch CANNOT see its
      // rejection, and an unhandled rejection is fatal to boot (installFailLoud
      // reports it as "fatal load failure"). Funnel all writes through here.
      safeUpdate = (patch) => {
        try { void Promise.resolve(scope.update(patch)).catch(() => undefined) } catch { /* best effort */ }
      }
      // Launch watcher: the client Start button sets launchRequested=true; we
      // start ComfyUI via launchCommand (background), then clear the flag.
      // ★★ 修「点一次启动 → 无限弹命令行窗口」（2026-12-11 真机 190 次）：
      //
      //   旧守卫 `let launching` 在 finally 里**同步**置回 false，而
      //   `safeUpdate({ launchRequested: false })` 只是**排队**写入。于是出现
      //   这个窗口：launching 已 false，但配置里 launchRequested 仍是 true，
      //   此时任何一次 watch 回调（哪怕是 fail() 写的 launchError）都会让
      //   `if (!launchRequested || launching) return` 放行 → 再 spawn 一个
      //   python → finally 再排队一次写入 → 永久循环。
      //   实测：一次点击产生 190 次 launch、100+ 个 python 进程、
      //   47 个 conhost + 44 个 OpenConsole（就是用户看到的无限命令行窗口）。
      //
      //   修法：解锁条件不是「函数返回」，而是**配置里真的读到了 false**。
      //   再加 3 秒冷却，挡住排队写入落盘前的抖动。
      let launching = false
      let lastSeenRequested = false  // 上一次观察到的 launchRequested 值
      let launchArmedAt = 0          // 上次「true → false」跃变的时刻
      let launchSeq = 0              // 请求序号，进日志便于对账
      scope.watch(() => {
        const value = scope.get()
        const req = value?.launchRequested === true
        if (!req) {
          // ★ 只有真的从 true 跃到 false 才算「本次请求结束」，这时才解锁。
          //   不能写成「只要不是 true 就刷新」，否则每次 watch 回调都会重置
          //   冷却起点，用户点启动后会被永久挡在冷却里（实测 spawns=0）。
          if (lastSeenRequested) {
            launching = false
            launchArmedAt = Date.now()
            lastSeenRequested = false
            console.log('[dsh-comfyui-canvas-control] launch flag cleared, re-armed')
          }
          return
        }
        lastSeenRequested = true
        if (launching) return
        if (launchArmedAt && Date.now() - launchArmedAt < 3000) {
          // 上一个请求刚结束不到 3 秒又来一个：多半是排队写入的抖动，不是真人再点。
          console.log('[dsh-comfyui-canvas-control] launch request within cooldown, ignored')
          return
        }
        launching = true
        launchSeq += 1
        void (async () => {
          const fail = (message) => {
            console.error(`[dsh-comfyui-canvas-control] ${message}`)
            safeUpdate({ launchError: message })
          }
          try {
            const rawCmd = (value?.launchCommand || '').trim()
            if (!rawCmd) {
              fail('launch requested but launchCommand is empty')
              return
            }
            // 按模式加工：内嵌模式剥掉 --auto-launch（不许自己开浏览器），
            // 外部模式确保带上（由 ComfyUI 自己开）或由下面的 openCanvasBrowser 开。
            const launchMode = resolveCanvasMode(value)
            const cmd = shapeLaunchCommand(rawCmd, launchMode)
            // Clear any stale error from a previous attempt before launching.
            safeUpdate({ launchError: '' })
            const workdir = (value?.comfyuiDir || '').trim() || undefined
            // ★ 已在线就不再拉起：服务可能早已由上一次点击或用户手动启动，
            //   此时再 spawn 一次只会让两个 python 去抢 8188（第二个失败退出，
            //   还会往 launch.log 里灌一堆 ConnectionResetError 噪声）。
            //   先做一次短探活，通了就直接标记在线收工。
            //
            // ★ 再修「预检把服务探成离线，于是拉起重号实例，两实例互抢 8188」：
            //   本机 ComfyUI 的 asyncio accept 队列会被并发请求堵住（实测
            //   /system_stats 在队列里排队可到十几秒），旧预检 2500ms 超时 +
            //   catch 一律当「没在线」→ spawn 第二个 python → 后者 bind 失败
            //   （WinError 64）→ 自动重启 → 端口在两个实例间反复易手。
            //   现在先用 TCP 端口探针（不占别人的事件循环）判断归属：
            //   端口已有人听就当作「服务在或正在起」，不再重复拉起。
            const baseForPrecheck = resolveBase()
            if (await isPortListening(baseForPrecheck)) {
              try {
                const pre = await fetch(`${baseForPrecheck}/system_stats`, {
                  signal: AbortSignal.timeout(12000),
                })
                if (pre.ok) console.log('[dsh-comfyui-canvas-control] ComfyUI already online, skip launch')
                else console.log(`[dsh-comfyui-canvas-control] port busy but HTTP ${pre.status}; not launching a second instance`)
              } catch {
                // 端口有人听但问了没答上 —— 极可能是正在冷启动的那个实例。
                console.log('[dsh-comfyui-canvas-control] port already listening (service still warming up), skip launch')
              }
              // allowLauncherLaunch=false 的消费点：既然用户明确关掉了「外部启动器
              // 启动、插件只连」这一模式，就不能再静默地把「端口已有人听」当作
              // 正常情况一走了之 —— 那会让用户以为点启动没反应。改成给出可执行的
              // 指引：要么打开开关，要么让插件接管（顶栏重启会先停掉旧进程）。
              // 端口已被占用 = 已经有人替我们起了 ComfyUI。
              // 外部模式下这是**正常且期望**的（用户就是用启动器起的），直接算成功；
              // 内嵌模式下也算成功（插件只负责连），但要打开浏览器则不该做。
              if (launchMode === 'external' && value?.browserOpenOnRestart !== false) {
                openCanvasBrowser(ctx, value, baseForPrecheck)
              }
              return
            }
            {
              // ComfyUI lives outside the session workspace and writes
              // output/temp as a long-lived server, so the launch must run
              // unconfined — the default workspace-write sandbox would deny the
              // launcher and kill ComfyUI before it ever binds 8188.
              // Pass the same env the DSH launcher sets: custom_nodes
              // PYTHONPATH, TF isolation, venv isolation, bridge token.
              //
              // 不走 ctx.shell：0.2.x 的 Windows Job 围栏会在父侧结算 handle
              // 时按 KILL_ON_JOB_CLOSE 杀掉整棵进程树，长驻服务活不过调用。
              // 详见 launchDetached 的注释与实测表。
              // ★★ 第三道防线（2026-12-11）：即使前面两道守卫都被绕过，
              //   也绝不允许同时存在第二个 ComfyUI。
              //   端口探针只能看到「已经 Listen」的实例；冷启动前 22 秒
              //   进程在但端口没开，探针会判成「没人」→ 再 spawn 一个。
              //   所以这里按**进程**去重：扫一遍命令行含 ComfyUI\main.py
              //   的进程，只要已经有活着的就直接复用，不再 spawn。
              const existing = await countComfyProcesses()
              if (existing > 0) {
                console.log(
                  `[dsh-comfyui-canvas-control] ${existing} ComfyUI process(es) already running, skip spawn`,
                )
                return
              }
              const launched = launchDetached(cmd, {
                workdir,
                env: {
                  PYTHONPATH: [
                    workdir ? path.join(workdir, 'custom_nodes') : 'custom_nodes',
                    process.env.PYTHONPATH || '',
                  ].filter(Boolean).join(path.delimiter),
                  EINOPS_DISABLE_TF: '1',
                  COMFY_ENV_ISOLATE: 'false',
                  DSH_BRIDGE_TOKEN: String(value?.bridgeToken || process.env.DSH_BRIDGE_TOKEN || ''),
                },
              })
              comfyProc = launched
              const { pid, logFile } = launched
              console.log(`[dsh-comfyui-canvas-control] launching ComfyUI (pid ${pid}, log ${logFile})`)
              // 健康启动会让 python 活过宽限期；立刻退出（命令写错 / 目录不对 /
              // 起不来）是客户端必须看见的失败。用端口探针代替 proc.done ——
              // detached 后没有可等待的 handle，只能靠「8188 有没有起来」判。
              //
              // ★ 修复「服务已起来却报 60s 超时」：
              //   旧实现里 probe 探到 res.ok 只做 clearInterval(probe)，
              //   而 grace 到点时**无条件** fail()，两边各管一半、互不通报。
              //   本机 4077 个节点 + 大量自定义扩展，首次启动常超过 60s：
              //   probe 其实已经探成功了（服务活着），grace 随后仍把
              //   launchError 写进 settings 并持久化到 cordis.patch.yml，
              //   于是画布上出现一行红字「did not answer within 60s」，
              //   而服务其实早就能用。用 healthy 标志让 grace 认账。
              //
              // ★ 再修「60s 仍不够，界面在启动页与加载页之间反复跳」：
              //   2026-11-29 真机实测（Python 直起、冷启动）——
              //     0–22s   进程在，8188 未监听
              //     27–48s  进程**崩过一次**（WinError 64 抢占端口），自动重启
              //     54–91s  第二个进程在，仍未监听
              //     96.9s   终于开始 Listen
              //   ⇒ 冷启动实测 ~97 秒，而 grace 只有 60 秒：
              //     到点必然 fail() → 前端把画布切回启动页 →
              //     用户再点「启动」→ 又走一遍 60s → 又 fail →
              //     界面就在「启动页 ↔ 载入页」之间无限跳，永远出不来画布。
              //   修法：
              //   ① 硬上限从 60s 提到 300s（本机实测 97s，留 3 倍余量给
              //      节点更多 / 冷缓存 / 杀软扫描等更慢的情况）；
              //   ② 到硬上限仍未通也不再写 launchError 让画布退回启动页，
              //      而是把状态留在「正在启动」——由前端 probe 的真实
              //      探测结果决定是否在线，避免一次超时打断整条启动链路。
              //      只有进程确认已退出（exitCode 非空）才判定失败。
              let healthy = false
              let grace = null
              const START_GRACE_MS = 300000
              // ★ 启动期探针也要单飞：setInterval 每 2s 发一个 fetch，而 ComfyUI
              //   冷启动后期 accept 队列很紧张，未完成的请求叠在一起会让
              //   「已经能用了」迟迟探不出来。inFlight 保证同一时刻只有一发。
              let probeInFlight = false
              const probe = setInterval(() => {
                if (probeInFlight) return
                probeInFlight = true
                void (async () => {
                  try {
                    const res = await fetch(`${resolveBase()}/system_stats`, {
                      signal: AbortSignal.timeout(12000),
                    })
                    if (res.ok) {
                      healthy = true
                      clearInterval(probe)
                      if (grace) { clearTimeout(grace); grace = null }
                      // 外部模式：服务已就绪，按设置开浏览器。
                      // 内嵌模式什么都不做 —— 画布已经在 DSH 里。
                      if (launchMode === 'external' && value?.browserOpenOnRestart !== false) {
                        openCanvasBrowser(ctx, value, resolveBase())
                      }
                      // 服务确认在线 ⇒ 清掉任何陈旧错误（含上一轮残留的
                      // 60s 超时）。错误状态必须能被真实状态覆盖，
                      // 否则一次误报会永久留在画布上。
                      safeUpdate({ launchError: '' })
                    }
                  } catch { /* 还没起来，继续等 */ }
                  finally { probeInFlight = false }
    })().catch((e) => {
      // ★ 吞掉浮动 Promise 的 rejection：无 catch 时 Node 15+ 会以
      //   unhandledRejection 直接退出进程（Electron 主进程随之消失）。
      probeInFlight = false
      try { console.error("[dsh-comfyui-canvas-control] watcher rejection:", e) } catch { /* 放弃 */ }
    })
              }, 2000)
              grace = setTimeout(() => {
                grace = null
                clearInterval(probe)
                // 只在线路真的没通时才报错；probe 已成功则视为启动成功。
                // 且不再因为「等太久」就宣布失败：ComfyUI 冷启动可达 97s+，
                // 报错会让画布退回启动页、把整条启动链路打断。
                // 仅当进程确实已经退出，才把失败写出来。
                if (!healthy) {
                  // launchDetached 只返回 { pid, logFile, argv }，**没有 child 句柄**
                  // （spawn 后已 unref 脱离）。所以用 kill(pid, 0) 探活：
                  //   不抛错 = 进程还在；抛 ESRCH = 已退出。
                  // 不能用 child.exitCode —— 那是未定义引用，会抛 ReferenceError。
                  let alive = false
                  try {
                    process.kill(pid, 0)
                    alive = true
                  } catch (e) {
                    alive = e && e.code === 'EPERM' // EPERM 说明进程存在但无权信号
                  }
                  if (!alive) {
                    fail(
                      `ComfyUI (pid ${pid}) exited before answering on ${resolveBase()} — see ${logFile}`,
                    )
                  } else {
                    // 进程还在跑：只是慢。保持「启动中」，不要打断。
                    console.log(
                      `[dsh-comfyui-canvas-control] still starting after ${START_GRACE_MS / 1000}s, keep waiting — see ${logFile}`,
                    )
                  }
                }
              }, START_GRACE_MS)
            }
          } catch (e) {
            // ★★ 致命缺陷修复（2026-11-29，点「启动」整个 DSH 退出）：
            //   这个 async IIFE 原来**只有 finally、没有 catch**，外层
            //   `void (async () => {...})()` 也没有 .catch()。
            //   于是 launchDetached 抛出的任何异常（spawn 失败 ENOENT /
            //   EACCES、launchDetached 主动 throw 的 pid 缺失等）都会变成
            //   **unhandledRejection**；Node 15+ 默认让进程直接退出，
            //   Electron 主进程随之消失 = 用户看到的「点启动就闪退」。
            //   修法：把异常收敛成画布上的红字（launchError），
            //   绝不允许它冒泡到宿主事件循环。
            fail(
              `启动失败：${e instanceof Error ? e.message : String(e)}`,
            )
          } finally {
            // 注意：这里**不解锁** launching。解锁交给 watcher 在读到
            // launchRequested === false 时完成 —— 否则会开出重入窗口。
            safeUpdate({ launchRequested: false })
          }
        })().catch((e) => {
          // 双保险：即使上面 catch 内部再次抛错（例如 fail 自身出错），
          // 也要把浮动 Promise 的 rejection 吃掉，不能让它杀宿主。
          try {
            console.error('[dsh-comfyui-canvas-control] launch watcher crashed:', e)
          } catch { /* 连日志都写不了就彻底放弃，但绝不 rethrow */ }
        })
      })

      // Bridge-auth probe watcher: the client settings page / canvas tab sets
      // probeRequested=true when it wants a fresh handshake; the host probes
      // (host-side fetch has no CORS issue — the browser cannot read ComfyUI's
      // status cross-origin, which is why the client asks us to do it) and
      // writes the verdict back into `bridgeProbe`, then clears the flag.
      let probing = false
      scope.watch(() => {
        const value = scope.get()
        if (!value?.probeRequested || probing) return
        probing = true
        void (async () => {
          try {
            const { bridgeAuthProbe, bridgeAuthEffective, checkedAt } = await diagnose(resolveBase(), bridgeToken())
            const result = { bridgeAuthProbe, bridgeAuthEffective, checkedAt }
            try {
              safeUpdate({ bridgeProbe: result, probeRequested: false })
            } catch { /* best effort */ }
          } finally {
            probing = false
          }
    })().catch((e) => {
      // ★ 吞掉浮动 Promise 的 rejection：无 catch 时 Node 15+ 会以
      //   unhandledRejection 直接退出进程（Electron 主进程随之消失）。
      try { console.error("[dsh-comfyui-canvas-control] watcher rejection:", e) } catch { /* 放弃 */ }
    })
      })

      // A stale 1.x action must not run pnpm against the user's profile.
      let handledUpdate = false
      scope.watch(() => {
        const req = scope.get()?.updateRequest
        if (!req?.requested) { handledUpdate = false; return }
        if (handledUpdate) return
        handledUpdate = true
        safeUpdate({ updateRequest: { requested: false, action: 'check' },
          pluginUpdate: { status: 'idle', latestVersion: '', message: '请在 DSH 插件管理器中更新插件，节点包单独更新。', checkedAt: Date.now(), updatedAt: 0 } })
      })

      // Only processes started by this instance belong to the plugin.
      let controlling = false
      scope.watch(() => {
        const value = scope.get()
        const ctrl = value?.comfyControl
        if (!ctrl?.requested || controlling) return
        controlling = true
        void (async () => {
          const setState = (patch) => {
            safeUpdate(patch)
          }
          try {
            const action = ctrl.action === 'restart' ? 'restart' : 'stop'
            setState({
              comfyControl: { requested: false, action },
              comfyControlResult: {
                status: action === 'restart' ? 'restarting' : 'stopping',
                message: action === 'restart' ? '正在重启 ComfyUI…' : '正在关闭 ComfyUI…',
                at: Date.now(),
              },
            })
            const owned = comfyProc
            if (!owned || !owned.kill()) throw new Error('该进程不是本次插件启动的，请通过原启动器停止或重启。')
            await owned.done
            if (comfyProc === owned) comfyProc = null
            const killed = true
            console.log(`[dsh-comfyui-canvas-control] comfyControl ${action}: killed=${killed}`)
            if (action === 'restart') {
              // Give the port a moment to release, then re-enter the launch path.
              await new Promise((done) => setTimeout(done, 2500))
              setState({ launchRequested: true })
              setState({ comfyControlResult: { status: 'done', message: 'ComfyUI 已停止，正在重新启动…', at: Date.now() } })
            } else {
              setState({ comfyControlResult: { status: 'done', message: killed ? 'ComfyUI 已关闭' : '未找到运行中的 ComfyUI', at: Date.now() } })
            }
          } catch (e) {
            setState({ comfyControlResult: { status: 'error', message: `操作失败：${e instanceof Error ? e.message : String(e)}`, at: Date.now() } })
          } finally {
            controlling = false
          }
    })().catch((e) => {
      // ★ 吞掉浮动 Promise 的 rejection：无 catch 时 Node 15+ 会以
      //   unhandledRejection 直接退出进程（Electron 主进程随之消失）。
      try { console.error("[dsh-comfyui-canvas-control] watcher rejection:", e) } catch { /* 放弃 */ }
    })
      })
      // 0.1.7: drive the registered watchers once at startup, then on every
      // namespace config change (scope.watch 由该订阅驱动，等价旧 watch() 语义)。
      const runConfigWatchers = () => {
        for (const fn of configWatchers) { try { fn() } catch { /* watcher error ignored */ } }
      }
      runConfigWatchers()
      const pollTimer = setInterval(runConfigWatchers, 1500)
      if (typeof ctx.on === 'function') {
        // 事件携带的 ns 是条目 id；包名永远收不到自己写的那次通知。
        ctx.on('settings/document-updated', (ns) => { if (ns === entryId || ns === NAMESPACE) runConfigWatchers() })
      }
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => () => clearInterval(pollTimer))
      }
    } catch (adapterError) {
      // Config adapter unavailable — keep defaults.
    }
  }

  const baseUrl = () => resolveBase()

  ctx.tools.register(defineTool({
    name: 'comfyui_read_workflow',
    description: 'Read the current ComfyUI canvas state: node list summary plus the full workflow JSON. ' +
      'Use before editing the canvas so you know which node ids exist and how they are connected.',
    parameters: { targetClientId: TARGET },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args, exec) {
      const base = baseUrl(), token = bridgeToken()
      const targetClientId = await select(base, token, args?.targetClientId, exec.signal)
      await dispatch(base, token, 'refresh_report', { targetClientId }, exec.signal, { timeoutMs: 3500 })
      const res = await fetch(`${base}/dsh-bridge/workflow?targetClientId=${encodeURIComponent(targetClientId)}`, {
        headers: headers(token), redirect: 'error', signal: AbortSignal.any([exec.signal, AbortSignal.timeout(10000)]),
      })
      if (!res.ok) throw new Error(`bridge HTTP ${res.status}`)
      const data = await res.json()
      if (data.updated_at && data.client_id !== targetClientId) throw new Error('画布快照不属于目标页面，请更新节点包并刷新页面。')
      if (!data.updated_at) {
        return {
          ready: false,
          error: 'No ComfyUI frontend has reported canvas state yet — open the ComfyUI canvas page (the bridge reports on load and on every change).',
          nodes: [],
          workflow: null,
          updated_at: null,
        }
      }
      // Normalize node/link ids to numbers. The frontend reports ids as
      // strings; every write tool (connect srcId/dstId, set_param nodeId, …)
      // declares `number`, so returning strings forces the model to convert.
      // Coerce only numeric-looking ids; leave exotic ones untouched.
      const normalized = {
        ...data,
        nodes: Array.isArray(data.nodes) ? data.nodes.map((n) => {
          const id = Number(n?.id)
          return { ...n, id: Number.isFinite(id) ? id : n?.id }
        }) : data.nodes,
        workflow: data.workflow && Array.isArray(data.workflow.nodes)
          ? {
            ...data.workflow,
            nodes: data.workflow.nodes.map((n) => {
              const id = Number(n?.id)
              return { ...n, id: Number.isFinite(id) ? id : n?.id }
            }),
            links: Array.isArray(data.workflow.links) ? data.workflow.links.map((l) => {
              if (!Array.isArray(l)) return l // 1.x workflow links are records, not tuples.
              const src = Number(l?.[1])
              const dst = Number(l?.[3])
              return [
                l?.[0],
                Number.isFinite(src) ? src : l?.[1],
                l?.[2],
                Number.isFinite(dst) ? dst : l?.[3],
                ...(l?.slice ? l.slice(4) : []),
              ]
            }) : data.workflow.links,
          }
          : data.workflow,
      }
      return { ready: true, ...normalized }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'comfyui_add_node',
    description: 'Add a node to the live ComfyUI canvas. `class` is the ComfyUI node class (e.g. "KSampler", "VAEDecode"). ' +
      '`pos` is an optional [x, y] canvas position. The node appears on the canvas immediately.',
    parameters: {
      class: { type: 'string', required: true, description: 'ComfyUI node class name' },
      pos: { type: 'array', description: 'Optional [x, y] canvas position' },
      targetClientId: { type: 'string', description: 'Optional: deliver only to this ComfyUI frontend (see comfyui_clients).' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args, exec) {
      return sendCommand(baseUrl(), bridgeToken(), 'add_node',
        { class: args.class, pos: args.pos, targetClientId: args.targetClientId }, exec.signal)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'comfyui_connect',
    description: 'Connect two nodes on the live ComfyUI canvas: `srcId:srcSlot` to `dstId:dstSlot`. ' +
      'Slots are output/input indexes; use comfyui_read_workflow to see exact ids. To REPLACE an existing link, ' +
      'first comfyui_disconnect the destination input (LiteGraph refuses to overwrite an occupied input). ' +
      'If the call reports success but the canvas you see is unchanged, more than one ComfyUI page is open — ' +
      'check comfyui_clients and pass targetClientId.',
    parameters: {
      srcId: { type: 'number', required: true, description: 'Source node id' },
      srcSlot: { type: 'number', required: true, description: 'Source output slot index' },
      dstId: { type: 'number', required: true, description: 'Destination node id' },
      dstSlot: { type: 'number', required: true, description: 'Destination input slot index' },
      targetClientId: { type: 'string', description: 'Optional: deliver only to this ComfyUI frontend (see comfyui_clients).' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args, exec) {
      return sendCommand(baseUrl(), bridgeToken(), 'connect', {
        srcId: args.srcId, srcSlot: args.srcSlot, dstId: args.dstId, dstSlot: args.dstSlot,
        targetClientId: args.targetClientId,
      }, exec.signal)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'comfyui_set_param',
    description: 'Set a widget value on a node in the live ComfyUI canvas (e.g. a prompt text, seed, steps, or a ' +
      'combo such as control_after_generate = randomize|fixed|increment|decrement). ' +
      'If the call reports success but the widget you see is unchanged, more than one ComfyUI page is open — ' +
      'check comfyui_clients and pass targetClientId.',
    parameters: {
      nodeId: { type: 'number', required: true, description: 'Node id' },
      key: { type: 'string', required: true, description: 'Widget name, e.g. "text", "seed", "steps"' },
      value: { type: 'json', required: true, description: 'New widget value (string, number, or boolean)' },
      targetClientId: { type: 'string', description: 'Optional: deliver only to this ComfyUI frontend (see comfyui_clients).' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args, exec) {
      return sendCommand(baseUrl(), bridgeToken(), 'set_param',
        { nodeId: args.nodeId, key: args.key, value: args.value, targetClientId: args.targetClientId }, exec.signal)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'comfyui_remove_node',
    description: 'Remove a node (and its connections) from the live ComfyUI canvas.',
    parameters: {
      nodeId: { type: 'number', required: true, description: 'Node id to remove' },
      targetClientId: { type: 'string', description: 'Optional: deliver only to this ComfyUI frontend (see comfyui_clients).' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args, exec) {
      return sendCommand(baseUrl(), bridgeToken(), 'remove_node',
        { nodeId: args.nodeId, targetClientId: args.targetClientId }, exec.signal)
    },
  }))

  // M2: rewrite loop — swap the whole canvas for a workflow JSON.
  //
  // v0.1.14 行为变更（真机根因修复）：
  //   旧版描述鼓励用它「打开已有工作流」，但它走的是 app.loadGraphData ——
  //   只把节点灌进**当前**（临时）图，不建立文件绑定。实测：加载后
  //   activePath 仍是 "workflows/Unsaved Workflow (2).json"、isPersisted=false。
  //   用户想留住只能另存为 ⇒ 工作流目录里堆出一堆名字乱的新文件。
  //   ⇒ 打开已有工作流请改用 comfyui_open_workflow；本工具保留给「整图替换」
  //     这一原始语义（把任意 JSON 灌进当前画布，不碰库里的文件）。
  ctx.tools.register(defineTool({
    name: 'comfyui_load_workflow',
    description: 'Replace the LIVE CANVAS CONTENT with a workflow JSON (UI format) — this loads nodes into the ' +
      'current (still unsaved) tab and does NOT bind to any file on disk. ' +
      'To OPEN an existing workflow from the library (so saving writes back to that same file), use ' +
      'comfyui_open_workflow instead — load_workflow would make a detached copy that has to be saved as a new file. ' +
      'Use this only when you genuinely want to pour a JSON blob into whatever tab is open.',
    parameters: {
      workflow: { type: 'json', required: true, description: 'Workflow JSON (UI format with nodes/links). May also be the object from comfyui_read_workflow.workflow.' },
      targetClientId: { type: 'string', description: 'Optional: deliver only to this ComfyUI frontend (see comfyui_clients).' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args, exec) {
      const data = args.workflow
      // A full comfyui_read_workflow result carries `nodes`/`prompt`/`updated_at`
      // alongside the actual UI workflow under `workflow`. When the caller passes
      // that whole object (the documented usage), unwrap to its `.workflow`
      // instead of feeding the read envelope to the bridge.
      const isReadResult = data && typeof data === 'object' && !Array.isArray(data)
        && Array.isArray(data.nodes)
        && data.workflow && typeof data.workflow === 'object'
      const wf = isReadResult ? data.workflow : data
      return sendCommand(baseUrl(), bridgeToken(), 'load_workflow', { workflow: wf, targetClientId: args.targetClientId }, exec.signal, { timeoutMs: 15000 })
    },
  }))

  // ---- v0.1.14：工作流生命周期（打开 / 切换 / 列出） ----------------------
  //
  // 这三个工具解决用户报的三类问题：
  //   ①「读取已有工作流再打开，总是复制一份新文件」→ open_workflow 走 store 的
  //     openWorkflow，绑定真实文件（isPersisted=true，path 就是那个文件）；
  //   ②「标签切到另一个，之前的就改不动了」→ activate_workflow 把目标标签切回来；
  //   ③「不知道库里有啥，只好整图灌进去」→ list_workflows 先查再开。

  ctx.tools.register(defineTool({
    name: 'comfyui_open_workflow',
    description: 'Open an EXISTING workflow file from the ComfyUI library on the live canvas — the real "open" ' +
      'semantics: the tab is bound to that file, so a later save writes back to the SAME file instead of ' +
      'creating a new copy. Accepts a full relative path, a filename, or a unique substring ' +
      '(use comfyui_list_workflows to find it). If the file is already the active tab, nothing is re-opened.',
    parameters: {
      path: { type: 'string', required: true, description: 'Workflow path/filename/substring, e.g. "workflows/01 ★ 文生视频.json".' },
      targetClientId: { type: 'string', description: 'Optional: deliver only to this ComfyUI frontend (see comfyui_clients).' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args, exec) {
      return sendCommand(baseUrl(), bridgeToken(), 'open_workflow',
        { path: args.path, targetClientId: args.targetClientId }, exec.signal, { timeoutMs: 25000 })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'comfyui_activate_workflow',
    description: 'Switch the active workflow tab (by path/filename/substring, or by its 0-based index among the ' +
      'open tabs). Needed before editing: ComfyUI holds ONE live graph, so once another tab is activated the ' +
      'previous tab\'s nodes are no longer on the canvas and node-id edits would hit the wrong graph.',
    parameters: {
      path: { type: 'string', description: 'Workflow path / filename / substring of an ALREADY OPEN tab.' },
      index: { type: 'number', description: '0-based index among open tabs (alternative to path).' },
      targetClientId: { type: 'string', description: 'Optional: deliver only to this ComfyUI frontend (see comfyui_clients).' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args, exec) {
      return sendCommand(baseUrl(), bridgeToken(), 'activate_workflow',
        { path: args?.path, index: args?.index, targetClientId: args?.targetClientId }, exec.signal, { timeoutMs: 20000 })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'comfyui_list_workflows',
    description: 'List workflow files in the ComfyUI library (optionally filtered by a case-insensitive substring), ' +
      'plus which ones are currently open. Use this to find the exact path for comfyui_open_workflow instead of ' +
      'guessing — an unopened/unknown path is what pushes callers into load_workflow (which makes detached copies).',
    parameters: {
      query: { type: 'string', description: 'Case-insensitive substring filter over paths.' },
      limit: { type: 'number', description: 'Max entries returned (default 80, cap 500).' },
      targetClientId: { type: 'string', description: 'Optional: deliver only to this ComfyUI frontend (see comfyui_clients).' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args, exec) {
      return sendCommand(baseUrl(), bridgeToken(), 'list_workflows',
        { query: args?.query, limit: args?.limit, targetClientId: args?.targetClientId }, exec.signal, { timeoutMs: 15000 })
    },
  }))

  // v0.1.14：断线。「改连线」在用户那里是三种动作（加/换/删），旧版只有加。
  ctx.tools.register(defineTool({
    name: 'comfyui_disconnect',
    description: 'Remove connection(s) from a node on the live canvas. `slot` + `isInput` removes one link ' +
      '(output side by default); `all: true` removes every link on the node. To REPLACE a link: disconnect the ' +
      'target input, then comfyui_connect — LiteGraph will not silently overwrite an occupied input.',
    parameters: {
      nodeId: { type: 'number', required: true, description: 'Node id whose link(s) to remove.' },
      slot: { type: 'number', description: 'Slot index to disconnect (omit when all=true).' },
      isInput: { type: 'boolean', description: 'true = disconnect an INPUT slot; default false (output slot).' },
      all: { type: 'boolean', description: 'Remove every link on the node (inputs + outputs).' },
      targetClientId: { type: 'string', description: 'Optional: deliver only to this ComfyUI frontend (see comfyui_clients).' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args, exec) {
      return sendCommand(baseUrl(), bridgeToken(), 'disconnect', {
        nodeId: args.nodeId, slot: args.slot, isInput: args.isInput === true, all: args.all === true,
        targetClientId: args?.targetClientId,
      }, exec.signal, { timeoutMs: 8000 })
    },
  }))

  // v0.1.14：列出在线前端。
  //
  // 真机实测（两页面 A/B）：命令只落到「最后一个上报」的那一页 ——
  // B 后上报则只改 B，A 后上报则只改 A。用户同时开着原生 ComfyUI 窗口和
  // DSH 画布时，命令就会落到他没在看的那一页：返回 ok:true，画布纹丝不动。
  // 2.x 不再广播；发现多个目标时需要先查询 targetClientId。
  ctx.tools.register(defineTool({
    name: 'comfyui_clients',
    description: 'List the ComfyUI frontends currently connected to this server (each with the workflows it has ' +
      'open). Use it when an edit reports success but the canvas you are looking at does not change — that means ' +
      'more than one ComfyUI page is open and the command landed elsewhere. Then pass `targetClientId` on the ' +
      'edit tool to pin it to the right one.',
    parameters: {},
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(_args, exec) {
      const clients = await listClients(baseUrl(), bridgeToken(), exec.signal)
      return {
        count: clients.length,
        warning: clients.length > 1 ? '多个 ComfyUI 前端在线：请按模式和工作流选定 targetClientId。' : null,
        clients,
      }
    },
  }))

  // M2: run the current canvas graph and return the prompt id.
  // `overrides` temporarily sets widget values (e.g. seed/prompt) for this run
  // only — the canvas is restored afterwards, so the same graph can be swept.
  ctx.tools.register(defineTool({
    name: 'comfyui_run',
    description: 'Run the current ComfyUI canvas graph (queuePrompt) and return the prompt id. ' +
      'Optionally pass `overrides` ([{nodeId, key, value}]) to run with temporary widget values ' +
      '(e.g. seed/prompt/strength) — the canvas is restored afterwards, leaving it untouched. ' +
      'After running, poll results with comfyui_get_outputs(promptId).',
    parameters: {
      targetClientId: TARGET,
      overrides: { type: 'array', description: 'Optional [{nodeId, key, value}] temporary widget values for this run only.' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args, exec) {
      const result = await sendCommand(baseUrl(), bridgeToken(), 'run', { targetClientId: args?.targetClientId, overrides: args.overrides }, exec.signal, { timeoutMs: 20000 })
      // v0.1.3: record the run for .runs.json traceability.
      if (result && result.promptId) {
        recordRun(result.promptId, args.overrides, Object.keys(result.nodeErrors || {}).length ? 'error' : 'queued')
      }
      // P1: a submission failure (nodeErrors) often hides a concrete execution
      // error. Best-effort fetch /history right away to surface it structurally.
      const hasNodeErrors = result && result.nodeErrors && Object.keys(result.nodeErrors).length > 0
      if (result && result.promptId && hasNodeErrors) {
        try {
          const pid = encodeURIComponent(result.promptId)
          const hr = await fetch(`${baseUrl()}/history/${pid}`, {
            signal: AbortSignal.any([exec.signal, AbortSignal.timeout(8000)]),
          })
          if (hr.ok) {
            const history = await hr.json()
            const executionError = extractExecutionError(history?.[result.promptId])
            if (executionError) result.executionError = executionError
          }
        } catch { /* best effort — nodeErrors alone is still actionable */ }
      }
      return result
    },
  }))

  // M4: batch run — sweep the current graph over a parameter matrix.
  // Each run in `runs` is an override set; every run is queued as its own
  // prompt and returns a prompt_id. ComfyUI executes the queue serially.
  ctx.tools.register(defineTool({
    name: 'comfyui_batch_run',
    description: 'Batch-run the current ComfyUI graph over a parameter matrix. ' +
      'Two input forms (use exactly one): `runs` — a list of override sets, e.g. ' +
      '[{overrides: [{nodeId, key, value}]}], one per run; or `matrix` — declarative ' +
      'sweep of fields: {fields: [{nodeId, key, values: [...]}], mode: "zip"|"product"}, ' +
      'auto-expanded into one run per combination (zip = parallel slots, product = cartesian). ' +
      'Each run is queued as its own prompt (ComfyUI executes serially) and returns its prompt_id. ' +
      'The canvas is restored after every run. Collect results with comfyui_get_outputs per id.',
    parameters: {
      targetClientId: TARGET,
      runs: {
        type: 'array',
        description: 'Override sets, one per run. Each is [{nodeId, key, value}] temporary widget values. Use this OR matrix, not both.',
      },
      matrix: {
        type: 'object',
        // Required by the tool-schema compiler: object params must declare
        // additionalProperties explicitly (see packages/core/tools/src/schema.ts).
        additionalProperties: true,
        description: 'Declarative parameter sweep: {fields: [{nodeId, key, values}], mode: "zip"|"product"}. Expanded into runs. Use this OR runs, not both.',
      },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args, exec) {
      // v0.1.6: expand the matrix form into concrete runs before dispatch.
      const runs = expandBatchMatrix(args)
      const result = await sendCommand(baseUrl(), bridgeToken(), 'batch_run', { targetClientId: args?.targetClientId, runs }, exec.signal, { timeoutMs: 30000 })
      // v0.1.3: record every queued run for .runs.json traceability.
      const queued = result?.runs ?? result?.results
      if (Array.isArray(queued)) {
        for (let i = 0; i < queued.length; i++) {
          const r = queued[i]
          const overrides = Array.isArray(runs?.[i]?.overrides) ? runs[i].overrides : []
          if (r && r.promptId) {
            recordRun(r.promptId, overrides, Object.keys(r.nodeErrors || {}).length ? 'error' : 'queued')
          }
        }
      }
      return result
    },
  }))

  // M2: fetch the output files of a completed run (images, videos, gifs,
  // audio). Reads ComfyUI's own /history/{promptId} (native endpoint, same
  // trust model as /prompt) and lists every output node's files (kind /
  // filename / subfolder / type / view URL). With downloadDir, the files are
  // also saved locally. `ready:false` means the id is not in history yet.
  ctx.tools.register(defineTool({
    name: 'comfyui_get_outputs',
    description: 'Fetch the output files produced by a completed ComfyUI run (comfyui_run returns prompt_id): ' +
      'images, videos, gifs, and audio. Reads ComfyUI /history/{promptId}, lists every output node with its ' +
      'files (kind/filename/type/subfolder/URL), and downloads them into downloadDir — or the project directory ' +
      '(Settings → 项目目录, default <workspace>/projects) when downloadDir is omitted. With outputStem, files are ' +
      'saved as <stem>.<NN>.<ext> with an auto-incrementing number so sweep runs never overwrite each other; ' +
      'each download also appends the run trace (promptId/overrides/timestamp/files) to runs.json. ' +
      'Returns ready:false while the run is still executing.',
    parameters: {
      promptId: { type: 'string', required: true, description: 'The prompt_id returned by comfyui_run.' },
      downloadDir: { type: 'string', description: 'Optional absolute local directory to save the output files into. Defaults to the project directory when omitted.' },
      outputStem: { type: 'string', description: 'Optional filename stem; files are saved as <stem>.<NN>.<ext> (NN auto-increments, never overwrites).' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args, exec) {
      const base = baseUrl()
      const pid = encodeURIComponent(args.promptId)
      // Timeout the history read so a hung ComfyUI endpoint can't strand the
      // agent forever; keep exec.signal (agent cancel) in the same signal.
      const res = await fetch(`${base}/history/${pid}`, {
        signal: AbortSignal.any([exec.signal, AbortSignal.timeout(15000)]),
      })
      if (!res.ok) throw new Error(`history HTTP ${res.status}`)
      const history = await res.json()
      const item = history?.[args.promptId]
      if (!item) {
        return { promptId: args.promptId, ready: false, error: 'not in history yet — run may still be executing, or the id is wrong' }
      }
      const outputs = item.outputs ?? {}
      const files = []
      // ComfyUI history outputs carry file arrays under per-kind keys:
      // images / videos / gifs / audio (depends on the node). Scan them all so
      // a run's video/audio/3D outputs come back like images do — each entry
      // keeps its kind + a /view URL (the view endpoint serves any stored file).
      const FILE_KINDS = ['images', 'videos', 'gifs', 'audio']
      // Singular label per history key (images→image, videos→video, gifs→gif,
      // audio→audio). A naive slice(0,-1) would corrupt "audio" into "audi".
      const KIND_LABEL = { images: 'image', videos: 'video', gifs: 'gif', audio: 'audio' }
      for (const [nodeId, out] of Object.entries(outputs)) {
        for (const kind of FILE_KINDS) {
          const list = Array.isArray(out?.[kind]) ? out[kind] : []
          for (const file of list) {
            const filename = file?.filename
            if (!filename) continue
            const subfolder = file?.subfolder ?? ''
            const type = file?.type ?? 'output'
            const qs = `filename=${encodeURIComponent(filename)}` +
              (subfolder ? `&subfolder=${encodeURIComponent(subfolder)}` : '') +
              `&type=${encodeURIComponent(type)}`
            files.push({ nodeId, kind: KIND_LABEL[kind] ?? kind, filename, subfolder, type, url: `${base}/view?${qs}` })
          }
        }
      }
      // v0.1.3: downloads land in downloadDir, or the project directory
      // (explicit setting, defaulting to <workspace>/projects). outputStem
      // renames to <stem>.<NN>.<ext> so sweep runs never overwrite; the run
      // ledger (promptId/overrides/timestamp from comfyui_run/batch_run) is
      // appended to runs.json for traceability.
      let downloaded = []
      let runsFile = null
      const targetDir = args.downloadDir || resolveProjectDir()
      if (targetDir && files.length > 0) {
        const fs = await import('node:fs')
        const path = await import('node:path')
        fs.mkdirSync(targetDir, { recursive: true })
        // next NN for outputStem: scan existing <stem>.<NN>.<ext> in targetDir
        const stem = (args.outputStem || '').trim()
        let nextNum = 1
        if (stem) {
          let existing = []
          try { existing = fs.readdirSync(targetDir) } catch { /* dir may not exist yet */ }
          nextNum = nextStemNumber(existing, stem)
        }
        const savedNames = []
        for (const f of files) {
          const resp = await fetch(f.url, {
            signal: AbortSignal.any([exec.signal, AbortSignal.timeout(30000)]),
          })
          if (!resp.ok) throw new Error(`download ${f.filename} HTTP ${resp.status}`)
          const buf = Buffer.from(await resp.arrayBuffer())
          const ext = path.extname(f.filename) || '.bin'
          const localName = stem
            ? `${stem}.${String(nextNum).padStart(2, '0')}${ext}`
            : f.filename
          if (stem) nextNum++
          if (!localName || /[\\/:\0]/.test(localName) || ['.', '..'].includes(localName)) throw new Error('Invalid output filename')
          const local = path.join(targetDir, localName)
          if (fs.existsSync(local) && fs.lstatSync(local).isSymbolicLink()) throw new Error('Refusing a linked output file')
          fs.writeFileSync(local, buf)
          downloaded.push({ ...f, local, localName })
          savedNames.push(localName)
        }
        // append this run's trace to runs.json (create if missing). Upsert by
        // promptId (pure helper): re-downloading the same run updates its entry
        // instead of appending a duplicate; `run` numbers continue from max.
        const ledger = runLedger.get(String(args.promptId)) || {}
        const runsPath = path.join(targetDir, 'runs.json')
        let runs = []
        try {
          if (fs.existsSync(runsPath)) runs = JSON.parse(fs.readFileSync(runsPath, 'utf8'))
          if (!Array.isArray(runs)) runs = []
        } catch { runs = [] }
        // Prefer the run's FINAL history status ('success'/'error') over the
        // ledger's provisional 'queued' — the ledger is written at submit time,
        // history reflects what actually happened.
        const finalStatus = item.status?.status_str || ledger.status || 'success'
        const entry = {
          promptId: args.promptId,
          overrides: Array.isArray(ledger.overrides) ? ledger.overrides : [],
          timestamp: ledger.timestamp || new Date().toISOString(),
          status: finalStatus,
          files: savedNames,
        }
        runs = upsertRun(runs, entry)
        fs.writeFileSync(runsPath, JSON.stringify(runs, null, 2))
        runsFile = runsPath
      }
      return {
        promptId: args.promptId,
        ready: true,
        status: item.status?.status_str ?? null,
        completed: item.status?.completed ?? false,
        nodeCount: Object.keys(outputs).length,
        outputs: files,
        downloaded,
        runsFile,
        // P1: structured execution error when the run failed on a node, so the
        // agent can name the failing node/exception instead of reading raw JSON.
        executionError: extractExecutionError(item),
      }
    },
  }))

  // M2: debug — validate the graph and flash offending nodes.
  // Uses the bridge's validate command (local structural checks only), which
  // never submits /prompt, so debug has no side effect on a valid graph.
  // Note: validate flags nodes with unconnected REQUIRED inputs; type-mismatch
  // links cannot survive — LiteGraph's connect() rejects them at connect time.
  // Dynamic-slot nodes (switch/index, numbered inputs like image15) report as
  // `warnings` instead of errors, so debug does not false-flag expected slots.
  ctx.tools.register(defineTool({
    name: 'comfyui_debug',
    description: 'Validate the current ComfyUI canvas. Checks the live graph for structural problems ' +
      '(unconnected required inputs) without running it, flashes the offending nodes, ' +
      'and returns the error map. Dynamic-slot nodes (switch/index selectors with numbered inputs ' +
      'such as image15) are reported as warnings, not errors.',
    parameters: { targetClientId: TARGET },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args, exec) {
      return sendCommand(baseUrl(), bridgeToken(), 'validate', { targetClientId: args?.targetClientId }, exec.signal, { timeoutMs: 8000 })
        .then(async (res) => {
          const errors = res?.nodeErrors ?? {}
          const warnings = res?.warnings ?? {}
          const ids = res?.offendingIds ?? Object.keys(errors)
          if (ids.length > 0) {
            await sendCommand(baseUrl(), bridgeToken(), 'highlight', { targetClientId: args?.targetClientId, ids }, exec.signal, { timeoutMs: 5000 }).catch(() => null)
          }
          return { nodeErrors: errors, warnings, highlighted: ids }
        })
    },
  }))

  // M3: expose the active configuration to the agent (read-only convenience).
  // activeView is session-isolated: the client writes per-session values keyed
  // by session id, and this tool reads the value for the CURRENT session.
  // 'canvas' = the user has the ComfyUI split canvas tab selected for this
  // session right now; 'chat' = plain chat tab. The session id comes from the
  // stable tool-run contract (exec.agent.session), falling back to the
  // inherited initiator; when neither is available the caller is told
  // activeViewKnown=false instead of silently assuming chat.
  ctx.tools.register(defineTool({
    name: 'comfyui_config',
    description: 'Show the active ComfyUI connection configuration the canvas plugin is using, ' +
      'plus `activeView` for the CURRENT session ("canvas" when the ComfyUI split canvas tab is ' +
      'selected in the browser for this session, "chat" when the plain chat tab is). ' +
      'Read this before canvas work to confirm the user is on the canvas in THIS session.',
    parameters: {},
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(_args, exec) {
      const value = readConfig()
      let currentSessionId
      let sessionSource = 'none'
      try {
        currentSessionId = exec?.agent?.session?.id
        if (currentSessionId) sessionSource = 'exec.agent'
      } catch { /* exec contract unavailable */ }
      if (!currentSessionId) {
        try {
          currentSessionId = ctx.get?.('agents')?.currentInitiator?.()?.session?.id
          if (currentSessionId) sessionSource = 'currentInitiator'
        } catch { /* agents service unavailable */ }
      }
      let activeView = 'chat'
      let activeViewKnown = false
      if (currentSessionId && value?.activeViewBySession?.[currentSessionId] === 'canvas') {
        activeView = 'canvas'
        activeViewKnown = true
      } else if (currentSessionId && value?.activeViewBySession?.[currentSessionId] === 'chat') {
        activeView = 'chat'
        activeViewKnown = true
      }
      const token = bridgeToken()
      const probe = await diagnose(baseUrl(), token, exec?.signal)
      return {
        baseUrl: baseUrl(),
        activeView,
        activeViewKnown,
        sessionSource,
        bridgeTokenSet: Boolean(token),
        ...probe,
        canvasMode: resolveCanvasMode(value),
        comfyuiDir: value?.comfyuiDir || '',
        hasLaunchCommand: Boolean(value?.launchCommand),
        projectDir: resolveProjectDir(),
      }
    },
  }))

  // M4: one-click upgrade — git pull the ComfyUI core, then every git-backed
  // custom node under custom_nodes/. Platform-neutral via the shell service.
  ctx.tools.register(defineTool({
    name: 'comfyui_upgrade',
    description: 'Upgrade the local ComfyUI install: git pull the core, then git pull every git-backed ' +
      'custom node under custom_nodes/. Returns per-repo results. Requires the ComfyUI install directory ' +
      '(set it in Settings → ComfyUI 画布 → ComfyUI 安装目录, or env COMFYUI_DIR).',
    parameters: {
      scope: { type: 'string', enum: ['core', 'nodes', 'all'], description: 'What to upgrade: core only, nodes only, or all (default all).' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args) {
      const shell = ctx.get?.('shell')
      if (!hasShellForeground(shell)) {
        throw new Error('shell service unavailable — cannot run upgrade commands')
      }
      const value = readConfig()
      const dir = (value?.comfyuiDir || process.env.COMFYUI_DIR || '').trim()
      if (!dir) {
        throw new Error('ComfyUI install directory not set. Set comfyuiDir in Settings → ComfyUI 画布, or env COMFYUI_DIR.')
      }
      const fs = await import('node:fs')
      const path = await import('node:path')
      // WKB review: 69 sequential git pulls can take ~2.3h and hang the agent.
      // Run concurrently (4 lanes), bound the whole batch, and skip dirty
      // checkouts (locally-modified repos are exactly this plugin's own users)
      // instead of hard-pulling into conflicts.
      const CONCURRENCY = 4
      const BATCH_TIMEOUT_MS = 300000 // 5 min total
      const run = async (label, command, workdir) => {
        try {
          // 短命令：走前台（0.2.x 的 execute + result），保留 deadline。
          const result = await runForeground(shell, { command, workdir, timeoutMs: 120000 })
          const out = (result.stdout?.text || result.stdout || '').toString().trim()
          const err = (result.stderr?.text || result.stderr || '').toString().trim()
          return { label, exitCode: result.exitCode, ok: result.exitCode === 0, out, err }
        } catch (e) {
          return { label, ok: false, error: e instanceof Error ? e.message : String(e) }
        }
      }
      const results = []
      const scopeArg = args?.scope ?? 'all'
      const jobs = []
      // core: the ComfyUI root is itself a git checkout
      if (scopeArg !== 'nodes' && fs.existsSync(path.join(dir, '.git'))) {
        jobs.push({ label: 'core', workdir: dir })
      }
      // nodes: every git-backed custom node
      if (scopeArg !== 'core') {
        const nodesDir = path.join(dir, 'custom_nodes')
        if (fs.existsSync(nodesDir)) {
          const entries = fs.readdirSync(nodesDir, { withFileTypes: true })
            .filter(d => d.isDirectory())
            .map(d => d.name)
            .sort()
          for (const name of entries) {
            const nodeDir = path.join(nodesDir, name)
            if (fs.existsSync(path.join(nodeDir, '.git'))) {
              jobs.push({ label: `node:${name}`, workdir: nodeDir })
            }
          }
        }
      }
      // dirty probe: empty output = clean (pull safe); non-empty = skip + report
      const skippedDirty = []
      const pullJobs = []
      for (const job of jobs) {
        const probe = await run(job.label, 'git status --porcelain', job.workdir)
        if (probe.ok && probe.out.trim().length > 0) {
          skippedDirty.push({ label: job.label, changedFiles: probe.out.trim().split('\n').length })
        } else {
          pullJobs.push(job)
        }
      }
      // bounded concurrency over the pull queue
      const started = Date.now()
      let cursor = 0
      const worker = async () => {
        while (cursor < pullJobs.length) {
          if (Date.now() - started > BATCH_TIMEOUT_MS) {
            results.push({ label: pullJobs[cursor].label, ok: false, error: 'batch timeout exceeded' })
            cursor++
            continue
          }
          const job = pullJobs[cursor++]
          results.push(await run(job.label, 'git pull', job.workdir))
        }
      }
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, pullJobs.length) }, worker))
      results.sort((a, b) => a.label.localeCompare(b.label))
      return { upgraded: results.length, skippedDirty, results }
    },
  }))

  // Compatibility name only: in 2.x the node is a separately distributed server.
  ctx.tools.register(defineTool({
    name: 'comfyui_setup_bridge',
    description: 'Check the running ComfyUI bridge and show installation guidance. Read only: never copies files or restarts ComfyUI.',
    parameters: {
      installDir: { type: 'string', description: 'Legacy, ignored.' },
      force: { type: 'boolean', description: 'Legacy, ignored.' },
      restart: { type: 'boolean', description: 'Legacy, ignored.' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(_args, exec) {
      const report = await diagnose(baseUrl(), bridgeToken(), exec?.signal)
      return { ...report, installed: false, present: report.bridgeInstalled,
        installedVersion: report.bridgeVersion, upToDate: report.bridgeUpToDate,
        copied: [], restarted: false, manualInstall: true, guide: 'docs/INSTALL.zh.md' }
    },
  }))

  // v0.1.2: upload ANY local file (image/audio/video/3D) into ComfyUI's input/
  // and optionally point a Load node at it. Uses ComfyUI's NATIVE /upload/image
  // (the input/ directory is ComfyUI's single upload entry regardless of the
  // endpoint name — audio/video/3D land in the same place, consumable by their
  // native Load nodes). Not the bridge: the source file is on the agent's own
  // machine, so the host reads and uploads it. mediaType defaults to a
  // per-extension guess; nodeId + widgetKey let the caller point the matching
  // Load node (LoadImage→image, LoadAudio→audio, LoadVideo→video, 3D→mesh…).
  ctx.tools.register(defineTool({
    name: 'comfyui_attach_file',
    description: 'Upload a local file (image/audio/video/3D/text) into ComfyUI\'s input/ directory and optionally ' +
      'point a Load node at it. Uses ComfyUI\'s native upload endpoint (not the bridge); the source file is read ' +
      'from the agent\'s own machine. mediaType is inferred from the extension when omitted (incl. text/prompts: ' +
      'txt/md/json/csv/yaml/srt). After upload, pass nodeId (and widgetKey for non-image loads) to update the ' +
      'Load node so it takes effect immediately.',
    parameters: {
      targetClientId: TARGET,
      path: { type: 'string', required: true, description: 'Absolute local path to the file.' },
      mediaType: { type: 'string', description: 'Optional explicit media type (e.g. video/mp4, audio/wav, model/gltf-binary); defaults to a per-extension guess.' },
      nodeId: { type: 'number', description: 'Optional Load node id to point at the uploaded file.' },
      widgetKey: { type: 'string', description: 'Optional widget name on the Load node (default "image"; use audio/video/mesh for other Loads).' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args, exec) {
      const fs = await import('node:fs')
      const path = await import('node:path')
      const filePath = args.path
      if (!fs.existsSync(filePath)) throw new Error(`file not found: ${filePath}`)
      const buf = fs.readFileSync(filePath)
      const filename = path.basename(filePath)
      const ext = path.extname(filePath).toLowerCase().replace('.', '')
      const mediaType = args.mediaType || mediaTypeOf(ext) || 'application/octet-stream'
      // ComfyUI's /upload/image is the input/ upload entry; it accepts any
      // file type there. overwrite=false dedups a clashing name and returns the
      // actually-stored name.
      const form = new FormData()
      form.append('image', new Blob([buf]), filename)
      form.append('type', 'input')
      form.append('overwrite', 'false')
      const res = await fetch(`${baseUrl()}/upload/image`, {
        method: 'POST',
        body: form,
        signal: exec.signal,
      })
      if (!res.ok) throw new Error(`upload HTTP ${res.status}`)
      const data = await res.json()
      const stored = (data.subfolder ? `${data.subfolder}/${data.name}` : data.name)
      const out = { filename: stored, name: data.name, subfolder: data.subfolder ?? '', type: data.type ?? 'input', mediaType }
      if (args.nodeId != null) {
        const key = args.widgetKey || 'image'
        const r = await sendCommand(baseUrl(), bridgeToken(), 'set_param', { targetClientId: args?.targetClientId, nodeId: args.nodeId, key, value: stored }, exec.signal)
        out.nodeId = args.nodeId
        out.updated = r
      }
      return out
    },
  }))

  // v0.1.1: upload a local image into ComfyUI's input/ and optionally point a
  // LoadImage node at it. Uses ComfyUI's NATIVE /upload/image (not the bridge):
  // the source file is on the agent's own machine, so the host reads and
  // uploads it — same trust model as get_outputs' /history + /view. The bridge
  // token does not apply (native endpoint, not /dsh-bridge/*).
  // DEPRECATED (v0.1.2): superseded by comfyui_attach_file (image is a subset
  // of its media types). Kept for back-compat; removed in a future version.
  ctx.tools.register(defineTool({
    name: 'comfyui_attach_image',
    description: '[DEPRECATED — use comfyui_attach_file instead] Upload a local image into ComfyUI\'s input/ ' +
      'directory and optionally point a LoadImage node at it. Uses ComfyUI\'s native /upload/image (not the bridge), ' +
      'so the source file is read from the agent\'s own machine. After upload, pass nodeId to update a LoadImage ' +
      'node\'s image widget to the new filename so it takes effect immediately.',
    parameters: {
      targetClientId: TARGET,
      image: { type: 'string', required: true, description: 'Absolute local path to the image file (png/jpeg/webp/gif).' },
      nodeId: { type: 'number', description: 'Optional LoadImage node id to point at the uploaded file.' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args, exec) {
      const fs = await import('node:fs')
      const path = await import('node:path')
      const filePath = args.image
      if (!fs.existsSync(filePath)) throw new Error(`image not found: ${filePath}`)
      const buf = fs.readFileSync(filePath)
      const filename = path.basename(filePath)
      // Node 22: global FormData + Blob are available; fetch sends a real
      // multipart body when handed a FormData. overwrite=false lets ComfyUI
      // dedup a clashing name and return the actually-stored name.
      const form = new FormData()
      form.append('image', new Blob([buf]), filename)
      form.append('type', 'input')
      form.append('overwrite', 'false')
      const res = await fetch(`${baseUrl()}/upload/image`, {
        method: 'POST',
        body: form,
        signal: exec.signal,
      })
      if (!res.ok) throw new Error(`upload HTTP ${res.status}`)
      const data = await res.json()
      // ComfyUI returns { name, subfolder, type }; LoadImage's image widget
      // expects "subfolder/name" when a subfolder is present, else "name".
      const stored = (data.subfolder ? `${data.subfolder}/${data.name}` : data.name)
      const out = { filename: stored, name: data.name, subfolder: data.subfolder ?? '', type: data.type ?? 'input' }
      if (args.nodeId != null) {
        const r = await sendCommand(baseUrl(), bridgeToken(), 'set_param', { targetClientId: args?.targetClientId, nodeId: args.nodeId, key: 'image', value: stored }, exec.signal)
        out.nodeId = args.nodeId
        out.updated = r
      }
      return out
    },
  }))

  // v0.1.1: inject conversation text into the canvas. With nodeId: write a
  // widget directly. With newClass: create a source node, set its widget, and
  // optionally connect it to a target input — a one-step "conversation text →
  // canvas node". The bridge's inject_text branch composes add_node + set_param
  // + connect; set_param alone already covers "write an existing widget", so
  // inject_text is the convenience for "create a new source and wire it".
  ctx.tools.register(defineTool({
    name: 'comfyui_inject_text',
    description: 'Inject text into the live ComfyUI canvas. With nodeId: writes the text to that ' +
      'node\'s widget (default key "text"). With newClass: creates a new node of that class, sets its ' +
      'widget, and (if targetId given) connects it to the target input — a text source you can wire. ' +
      'A convenience wrapper over add_node + set_param + connect for one-step conversation text → canvas node.',
    parameters: {
      targetClientId: TARGET,
      text: { type: 'string', required: true, description: 'The text to inject.' },
      nodeId: { type: 'number', description: 'Target node id to write the widget directly (mode 1).' },
      widgetKey: { type: 'string', description: 'Widget name to write (default "text").' },
      newClass: { type: 'string', description: 'Create a new node of this class as the text source, e.g. "CLIPTextEncode" (mode 2).' },
      targetId: { type: 'number', description: 'Connect the new node\'s output to this target node input.' },
      targetSlot: { type: 'number', description: 'Target input slot index for the connection.' },
      sourceSlot: { type: 'number', description: 'Source output slot index, default 0.' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args, exec) {
      return sendCommand(baseUrl(), bridgeToken(), 'inject_text', {
        targetClientId: args?.targetClientId,
        text: args.text,
        nodeId: args.nodeId,
        widgetKey: args.widgetKey ?? 'text',
        newClass: args.newClass,
        targetId: args.targetId,
        targetSlot: args.targetSlot,
        sourceSlot: args.sourceSlot ?? 0,
      }, exec.signal, { timeoutMs: 10000 })
    },
  }))

  // v0.1.1: export the current canvas as API-format workflow JSON — the format
  // ComfyUI's /prompt and comfy-cli run_workflow consume. Bridges the live
  // canvas to headless/MCP batch runs: build a graph on the canvas, export it,
  // then run it at scale via comfy-cli run_workflow.
  ctx.tools.register(defineTool({
    name: 'comfyui_export_api',
    description: 'Export the current ComfyUI canvas as an API-format workflow JSON (the format ComfyUI\'s ' +
      '/prompt and comfy-cli run_workflow consume). Use to bridge the live canvas to headless/MCP batch ' +
      'runs: build a graph on the canvas, export it, then run it at scale. Run comfyui_debug first if the ' +
      'canvas has unconnected required inputs (graphToPrompt will reject them).',
    parameters: { targetClientId: TARGET },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args, exec) {
      return sendCommand(baseUrl(), bridgeToken(), 'export_api', { targetClientId: args?.targetClientId }, exec.signal, { timeoutMs: 10000 })
    },
  }))

  // v0.1.6: clear the live canvas to a blank workflow — the "new workflow"
  // semantics from the canvas ops SOP. Destructive (the current graph is
  // discarded on the canvas), so the agent should read_workflow first to
  // retain a copy when the user might want it back.
  ctx.tools.register(defineTool({
    name: 'comfyui_clear',
    description: 'Clear the live ComfyUI canvas to a blank workflow (new-workflow start). This discards ' +
      'the current graph from the canvas view; run comfyui_read_workflow first if you need a copy. ' +
      'Use when starting to build a new workflow rather than editing the existing one.',
    parameters: {
      targetClientId: TARGET,
      confirm: { type: 'boolean', description: 'Must be true to clear (guards against accidental destructive clears). Default false.' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args, exec) {
      if (args?.confirm !== true) {
        return {
          cleared: false,
          error: 'confirm: true is required to clear the canvas — this discards the current graph from the view',
        }
      }
      return sendCommand(baseUrl(), bridgeToken(), 'clear', { targetClientId: args?.targetClientId }, exec.signal, { timeoutMs: 8000 })
    },
  }))

  // v0.1.6: group nodes into named groups — organizing complex workflows into
  // logical blocks (prompt area / sampler area / output area). Delegates to
  // the bridge's LiteGraph group API; `list` also reports whether the running
  // ComfyUI frontend exposes grouping at all, so the agent can degrade
  // gracefully on custom frontends that lack it.
  ctx.tools.register(defineTool({
    name: 'comfyui_group',
    description: 'Organize nodes into named groups on the live ComfyUI canvas (LiteGraph groups). ' +
      'Actions: add (create a group, optionally with nodes), rename, add_nodes, remove_nodes, list. ' +
      'Use for complex workflows so logical blocks (prompt/sampler/output…) stay readable. ' +
      '`list` returns groupingAvailable=false on frontends without LiteGraph groups — degrade gracefully then.',
    parameters: {
      targetClientId: TARGET,
      action: { type: 'string', enum: ['add', 'rename', 'add_nodes', 'remove_nodes', 'list'], required: true, description: 'Group operation.' },
      title: { type: 'string', description: 'Group title (required for add; optional for rename).' },
      id: { type: 'number', description: 'Group index (from list) for rename/add_nodes/remove_nodes.' },
      nodeIds: { type: 'array', description: 'Node ids to add to / remove from the group.' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args, exec) {
      return sendCommand(baseUrl(), bridgeToken(), 'group', {
        targetClientId: args?.targetClientId,
        action: args.action,
        title: args.title,
        id: args.id,
        nodeIds: args.nodeIds,
      }, exec.signal, { timeoutMs: 8000 })
    },
  }))

  // v0.1.12: workflow lifecycle + node layout tools — new canvas, name/rename,
  // save, move, align — driven through the frontend's own stores (no dialog,
  // no DOM click), so they work in any view of the ComfyUI page.
  ctx.tools.register(defineTool({
    name: 'comfyui_new_canvas',
    description: 'Start a brand-new blank workflow on the live ComfyUI canvas through the frontend\'s own ' +
      '"New Blank Workflow" action (Comfy.NewBlankWorkflow) instead of clearing the current graph. ' +
      'Matches the sidebar 新建画布. The previous workflow view is replaced — read/export it first if needed.',
    parameters: { targetClientId: TARGET },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args, exec) {
      return sendCommand(baseUrl(), bridgeToken(), 'new_canvas', { targetClientId: args?.targetClientId }, exec.signal, { timeoutMs: 10000 })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'comfyui_rename_workflow',
    description: 'Name or rename the active ComfyUI workflow directly (no dialog). Without `name` it reports the ' +
      'current workflow filename / path / persistence state. Names are capped at 50 chars and reject path and ' +
      'control characters.',
    parameters: {
      targetClientId: TARGET,
      name: { type: 'string', description: 'New workflow name (omit to only query the current name/state).' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args, exec) {
      return sendCommand(baseUrl(), bridgeToken(), 'rename_workflow', { targetClientId: args?.targetClientId, name: args?.name }, exec.signal, { timeoutMs: 10000 })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'comfyui_save_workflow',
    description: 'Persist the active ComfyUI workflow through the frontend workflow store (no dialog) — the ' +
      'reliable no-UI equivalent of Comfy.SaveWorkflow. Use after building/editing so the workflow survives reload.',
    parameters: { targetClientId: TARGET },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args, exec) {
      return sendCommand(baseUrl(), bridgeToken(), 'save_workflow', { targetClientId: args?.targetClientId }, exec.signal, { timeoutMs: 10000 })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'comfyui_save_workflow_snapshot',
    description: 'Persist the live canvas to a workflow JSON via graph.serialize() and a direct backend write — ' +
      'the reliable path when custom node TITLES must survive a save. Standard comfyui_save_workflow goes through ' +
      'the frontend changeTracker, whose LGraphNode serialization drops renamed titles (only pos/mode are written). ' +
      'This snapshot path writes the complete serialized graph including every title. Use after rename_node or ' +
      'layout changes when the result must persist. The tab is NOT renamed/rebound; pass path to target a file.',
    parameters: {
      targetClientId: TARGET,
      path: { type: 'string', description: 'Target workflow path relative to the user root, e.g. "workflows/开场40s.json" or "workflows/子目录/名字.json". If omitted, the active tab path is used.' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args, exec) {
      return sendCommand(baseUrl(), bridgeToken(), 'save_workflow_snapshot',
        { path: args?.path, targetClientId: args?.targetClientId }, exec.signal, { timeoutMs: 20000 })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'comfyui_move_node',
    description: 'Move a node on the live ComfyUI canvas by absolute `pos` [x,y] or relative `offset` [dx,dy]. ' +
      'Group boxes containing the node are re-fitted automatically, so moving a group member keeps its box hugging it.',
    parameters: {
      targetClientId: TARGET,
      nodeId: { type: 'number', required: true, description: 'Node id to move.' },
      pos: { type: 'array', description: 'Absolute canvas position [x, y].' },
      offset: { type: 'array', description: 'Relative offset [dx, dy] added to the current position.' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args, exec) {
      return sendCommand(baseUrl(), bridgeToken(), 'move_node', {
        targetClientId: args?.targetClientId,
        nodeId: args?.nodeId,
        pos: args?.pos,
        offset: args?.offset,
      }, exec.signal, { timeoutMs: 8000 })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'comfyui_align_nodes',
    description: 'Tidy a set of nodes on the live ComfyUI canvas: align edges/centers (`mode=align`, ' +
      '`edge=left|right|top|bottom|hcenter|vcenter`), distribute evenly (`mode=distribute`, ' +
      '`axis=horizontal|vertical`), or reflow into a grid (`mode=grid`, `cols`, `gap`). Group boxes of the ' +
      'moved nodes are re-fitted automatically.',
    parameters: {
      targetClientId: TARGET,
      nodeIds: { type: 'array', required: true, description: 'Node ids to arrange.' },
      mode: { type: 'string', enum: ['align', 'distribute', 'grid'], description: 'Arrangement mode (default align).' },
      edge: { type: 'string', enum: ['left', 'right', 'top', 'bottom', 'hcenter', 'vcenter'], description: 'Alignment edge for mode=align.' },
      axis: { type: 'string', enum: ['horizontal', 'vertical'], description: 'Distribution axis for mode=distribute.' },
      cols: { type: 'number', description: 'Column count for mode=grid (default 2).' },
      gap: { type: 'number', description: 'Gap between cells for mode=grid (default 40).' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args, exec) {
      return sendCommand(baseUrl(), bridgeToken(), 'align_nodes', {
        targetClientId: args?.targetClientId,
        nodeIds: args?.nodeIds,
        mode: args?.mode,
        edge: args?.edge,
        axis: args?.axis,
        cols: args?.cols,
        gap: args?.gap,
      }, exec.signal, { timeoutMs: 8000 })
    },
  }))

  // v0.1.2 C: node development/debug tools — read / edit custom-node source and
  // reload ComfyUI so the change takes effect, all from the conversation. The
  // canvas doubles as the observation window: edit → reload → run a minimal
  // workflow on the canvas → see the result, without leaving the chat.
  const requireComfyUIDir = async () => {
    const value = readConfig()
    const dir = (value?.comfyuiDir || process.env.COMFYUI_DIR || '').trim()
    if (!dir) throw new Error('ComfyUI install directory not set. Set comfyuiDir in Settings → ComfyUI 画布, or env COMFYUI_DIR.')
    return dir
  }
  const resolveNodeDir = async (root, nodeName) => {
    const { join, resolve, sep } = await import('node:path')
    const nodeDir = join(root, 'custom_nodes', nodeName)
    // Anchor to the custom_nodes directory itself, not the ComfyUI root:
    // a nodeName like "../x" would otherwise resolve inside root but outside
    // custom_nodes and slip past a root-anchored prefix check.
    const nodesReal = resolve(join(root, 'custom_nodes'))
    const nodeReal = resolve(nodeDir)
    if (!nodeReal.startsWith(nodesReal + sep)) throw new Error(`invalid node path: ${nodeName}`)
    return nodeDir
  }
  // Shared helper: list source files under a node dir (top two levels, skipping
  // .git / node_modules / __pycache__ / .venv), or read one file's content.
  const inspectNodeSource = async (nodeDir, relPath) => {
    const fs = await import('node:fs')
    const path = await import('node:path')
    if (relPath) {
      const target = path.resolve(nodeDir, relPath)
      if (!target.startsWith(path.resolve(nodeDir) + path.sep)) throw new Error('path escapes node dir')
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) throw new Error(`file not found: ${relPath}`)
      return { path: relPath, content: fs.readFileSync(target, 'utf8') }
    }
    const SKIP = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv', 'dist', 'build'])
    const tree = []
    const walk = (dir, depth) => {
      if (depth > 2) return
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (SKIP.has(entry.name)) continue
        const full = path.join(dir, entry.name)
        const rel = path.relative(nodeDir, full).replace(/\\/g, '/')
        tree.push({ path: rel, type: entry.isDirectory() ? 'dir' : 'file', size: entry.isFile() ? fs.statSync(full).size : null })
        if (entry.isDirectory()) walk(full, depth + 1)
      }
    }
    walk(nodeDir, 0)
    return { node: path.basename(nodeDir), tree }
  }
  ctx.tools.register(defineTool({
    name: 'comfyui_read_source',
    description: 'Read a ComfyUI custom node\'s source under custom_nodes/<name>/. Without path: list its source tree ' +
      '(top two levels, skipping .git/node_modules/caches). With path: return that file\'s full content. ' +
      'Use during node development to inspect or debug a custom node (including this plugin\'s own bridge node).',
    parameters: {
      node: { type: 'string', required: true, description: 'Custom node directory name under ComfyUI custom_nodes/ (e.g. ComfyUI-DSH-Canvas).' },
      path: { type: 'string', description: 'Optional relative file path inside the node dir to read (omit to list the tree).' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args) {
      const fs = await import('node:fs')
      const dir = await requireComfyUIDir()
      const nodeDir = await resolveNodeDir(dir, args.node)
      if (!fs.existsSync(nodeDir)) throw new Error(`custom node not found: ${args.node}`)
      return inspectNodeSource(nodeDir, args.path)
    },
  }))
  ctx.tools.register(defineTool({
    name: 'comfyui_edit_source',
    description: 'Edit a file inside a ComfyUI custom node\'s source (custom_nodes/<name>/). Writes new content to the ' +
      'given relative path; path is confined to the node dir. Pair with comfyui_reload to apply the change: ' +
      'edit → reload → run a minimal workflow on the canvas to verify. This is how you develop/debug a custom node ' +
      'from the conversation without touching the ComfyUI UI.',
    parameters: {
      node: { type: 'string', required: true, description: 'Custom node directory name under ComfyUI custom_nodes/.' },
      path: { type: 'string', required: true, description: 'Relative file path inside the node dir to write (e.g. __init__.py or entry/bridge.js).' },
      content: { type: 'string', required: true, description: 'Full new file content (replaces the file).' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args) {
      const fs = await import('node:fs')
      const path = await import('node:path')
      const dir = await requireComfyUIDir()
      const nodeDir = await resolveNodeDir(dir, args.node)
      const target = path.resolve(nodeDir, args.path)
      if (!target.startsWith(path.resolve(nodeDir) + path.sep)) throw new Error('path escapes node dir')
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, args.content, 'utf8')
      return { node: args.node, path: args.path, bytes: Buffer.byteLength(args.content, 'utf8'), ok: true }
    },
  }))
  ctx.tools.register(defineTool({
    name: 'comfyui_reload',
    description: 'Restart only the local ComfyUI process launched by this plugin instance. Interrupts pending work. External services must be restarted manually.',
    parameters: {},
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(_args, exec) {
      const value = readConfig()
      const base = baseUrl()
      const port = new URL(base).port
      const cmd = (value?.launchCommand || '').trim()
      const workdir = (value?.comfyuiDir || process.env.COMFYUI_DIR || '').trim() || undefined
      if (!cmd || !comfyProc || !comfyProc.kill()) throw new Error('请用原启动器重启；仅可重启由本次插件启动的 ComfyUI。')
      const previous = comfyProc
      const killed = [previous.pid]
      await previous.done
      exec.signal.throwIfAborted()
      const relaunch = launchDetached(shapeLaunchCommand(cmd, resolveCanvasMode(value)), { workdir, env: { DSH_BRIDGE_TOKEN: bridgeToken() } })
      comfyProc = relaunch
      // 4. wait for /system_stats to come back —— ComfyUI 冷启动要 1~3 分钟
      //    （4000+ 节点、几十个 custom_nodes），45s 太短，给到 240s。
      const deadline = Date.now() + 240000
      let up = false
      let lastErr = ''
      while (Date.now() < deadline) {
        exec.signal.throwIfAborted()
        try {
          // 12s：本机 ComfyUI 的 accept 队列在重启后仍可能在处理积压连接，
          // 3s 会把「慢」读成「没起来」，白白多等几轮。
          const res = await fetch(`${base}/system_stats`, { signal: AbortSignal.timeout(12000) })
          if (res.ok) { up = true; break }
        } catch (e) { lastErr = e instanceof Error ? e.message : String(e) }
        await new Promise((done) => setTimeout(done, 2000))
      }
      return {
        reloaded: up,
        killed,
        port,
        launched: true,
        launchPid: relaunch.pid,
        launchLog: relaunch.logFile,
        error: up ? null : (lastErr || 'timed out waiting for ComfyUI to come back'),
      }
    },
  }))

  
  // ───────────────────────────────────────────────────────────────────────
  // v0.1.18 DIY 恢复块：工作流目录管理 + 布局引擎 + 标签页开关
  // 这些工具在官方 0.1.14 里没有，由本地 DIY 版提供；bridge.js 端命令齐全。
  // ───────────────────────────────────────────────────────────────────────

  ctx.tools.register(defineTool({
    name: 'comfyui_rename_node',
    description: 'Change a node\'s DISPLAY TITLE on the live canvas (the text above the box). Does NOT change the ' +
      'node type, its links or its widget values. Handy for making a graph readable ("★主采样器-KSampler(8步-cfg1)"). ' +
      'The title is only persisted when the workflow is saved — call comfyui_save_workflow afterwards.',
    parameters: {
      nodeId: { type: 'number', required: true, description: 'Node id to retitle.' },
      title: { type: 'string', required: true, description: 'New display title (max 120 chars).' },
      targetClientId: { type: 'string', description: 'Optional: deliver only to this ComfyUI frontend (see comfyui_clients).' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args, exec) {
      return sendCommand(baseUrl(), bridgeToken(), 'rename_node',
        { nodeId: args.nodeId, title: args.title, targetClientId: args.targetClientId }, exec.signal, { timeoutMs: 8000 })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'comfyui_save_workflow_as',
    description: 'Save the ACTIVE workflow under a NEW path (save-as), optionally filing it into a sub-folder — ' +
      'e.g. "01-★ 商业/文生图 - 高清". The original file is left untouched and the canvas switches to the new file. ' +
      'Refuses to overwrite an existing path. This is the tool to use when you want a reusable, properly-named ' +
      'copy instead of the generic "Unsaved Workflow".',
    parameters: {
      path: { type: 'string', required: true, description: 'New relative path, sub-folders allowed (".json" optional).' },
      targetClientId: { type: 'string', description: 'Optional: deliver only to this ComfyUI frontend (see comfyui_clients).' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args, exec) {
      return sendCommand(baseUrl(), bridgeToken(), 'save_workflow_as',
        { path: args.path, targetClientId: args.targetClientId }, exec.signal, { timeoutMs: 15000 })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'comfyui_create_workflow',
    description: 'Create a NEW empty workflow tab with a proper name and folder in one step — e.g. ' +
      '"02-★ H3 七色/新实验". Without this you would get "Unsaved Workflow" tabs cluttering the library root. ' +
      'The new tab becomes active. Add nodes afterwards, then comfyui_save_workflow.',
    parameters: {
      path: { type: 'string', required: true, description: 'New workflow path, sub-folders allowed (".json" optional).' },
      targetClientId: { type: 'string', description: 'Optional: deliver only to this ComfyUI frontend (see comfyui_clients).' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args, exec) {
      return sendCommand(baseUrl(), bridgeToken(), 'create_workflow',
        { path: args.path, targetClientId: args.targetClientId }, exec.signal, { timeoutMs: 12000 })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'comfyui_close_workflow',
    description: 'Close a workflow TAB on the live canvas (by path/filename/substring, or index). Only closes the ' +
      'tab — the file on disk stays. Refuses a dirty tab unless `force: true`. Use it to tidy up after the task ' +
      'instead of leaving scratch tabs open.',
    parameters: {
      path: { type: 'string', description: 'Workflow path / filename / substring of an open tab.' },
      index: { type: 'number', description: '0-based index among open tabs (alternative to path).' },
      force: { type: 'boolean', description: 'Close even when the tab has unsaved changes.' },
      targetClientId: { type: 'string', description: 'Optional: deliver only to this ComfyUI frontend (see comfyui_clients).' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args, exec) {
      return sendCommand(baseUrl(), bridgeToken(), 'close_workflow',
        { path: args?.path, index: args?.index, force: args?.force === true, targetClientId: args?.targetClientId },
        exec.signal, { timeoutMs: 12000 })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'comfyui_inspect_canvas',
    description: 'One-shot read of the live canvas state: active workflow path, node/link counts, groups, and ' +
      'per-node geometry (pos/size/title/type). Cheaper than comfyui_read_workflow when you only need to reason ' +
      'about layout rather than edit.',
    parameters: {
      targetClientId: { type: 'string', description: 'Optional: deliver only to this ComfyUI frontend (see comfyui_clients).' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args, exec) {
      return sendCommand(baseUrl(), bridgeToken(), 'inspect',
        { targetClientId: args?.targetClientId }, exec.signal, { timeoutMs: 12000 })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'comfyui_layout_graph',
    description: 'Auto-layout the WHOLE graph (or a subset) by dependency depth: nodes that feed others are ' +
      'placed in earlier columns/rows, so the reading order follows the data flow. dir "LR" (default, left→right) ' +
      'or "TB" (top→bottom). This is the structural layout, not the grid reflow — use comfyui_tidy_nodes for a grid.',
    parameters: {
      nodeIds: { type: 'array', items: { type: 'number' }, description: 'Optional node ids to restrict the scope (default: all).' },
      dir: { type: 'string', description: '"LR" (default, horizontal flow) or "TB" (vertical flow).', enum: ['LR', 'TB'] },
      gapX: { type: 'number', description: 'Horizontal gap in pixels (default 120).' },
      gapY: { type: 'number', description: 'Vertical gap in pixels (default 60).' },
      maxRowHeight: { type: 'number', description: 'Row height cap before wrapping (default 2400).' },
      targetClientId: { type: 'string', description: 'Optional: deliver only to this ComfyUI frontend (see comfyui_clients).' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args, exec) {
      return sendCommand(baseUrl(), bridgeToken(), 'layout_graph', {
        nodeIds: args?.nodeIds, dir: args?.dir || 'LR',
        gapX: args?.gapX, gapY: args?.gapY, maxRowHeight: args?.maxRowHeight,
        targetClientId: args?.targetClientId,
      }, exec.signal, { timeoutMs: 20000 })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'comfyui_tidy_nodes',
    description: 'Reflow nodes into a tidy GRID so nothing overlaps and the canvas stays readable. Preserves the ' +
      'existing reading order (sorts by row band, then x). Pass nodeIds to restrict the scope; cols to fix the ' +
      'column count (default: square-ish). For align/distribute on a handful of nodes use comfyui_align_nodes; ' +
      'for dependency-ordered layout use comfyui_layout_graph.',
    parameters: {
      nodeIds: { type: 'array', items: { type: 'number' }, description: 'Optional node ids to arrange (default: all).' },
      cols: { type: 'number', description: 'Column count (default: auto, roughly square).' },
      gap: { type: 'number', description: 'Gap in pixels (default 60).' },
      includeGroups: { type: 'boolean', description: 'Also re-fit group boxes (default true).' },
      targetClientId: { type: 'string', description: 'Optional: deliver only to this ComfyUI frontend (see comfyui_clients).' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args, exec) {
      return sendCommand(baseUrl(), bridgeToken(), 'tidy', {
        nodeIds: args?.nodeIds, cols: args?.cols, gap: args?.gap,
        includeGroups: args?.includeGroups !== false,
        targetClientId: args?.targetClientId,
      }, exec.signal, { timeoutMs: 20000 })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'comfyui_space_nodes',
    description: 'Push nodes apart along one axis so nothing covers anything else — the "untangle" step, typically ' +
      'after a batch of add_node calls. Needs at least 2 nodes. axis "x" (default, horizontal) or "y". To reflow ' +
      'into a grid use comfyui_tidy_nodes instead.',
    parameters: {
      nodeIds: { type: 'array', items: { type: 'number' }, required: true, description: 'Node ids to separate (>=2).' },
      axis: { type: 'string', description: '"x" (default) or "y".', enum: ['x', 'y'] },
      gap: { type: 'number', description: 'Minimum gap in pixels (default 80).' },
      targetClientId: { type: 'string', description: 'Optional: deliver only to this ComfyUI frontend (see comfyui_clients).' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: renderJSON },
    async execute(args, exec) {
      return sendCommand(baseUrl(), bridgeToken(), 'space', {
        nodeIds: args.nodeIds, axis: args?.axis || 'x', gap: args?.gap,
        targetClientId: args?.targetClientId,
      }, exec.signal, { timeoutMs: 20000 })
    },
  }))
  



}
