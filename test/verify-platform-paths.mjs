/**
 * Locks the per-OS config paths.
 *
 * The bug this exists to prevent: the CLI used to compute every "app config"
 * path as `%APPDATA% || ~/AppData/Roaming`, so on macOS (where APPDATA is
 * unset) `--write` created `~/AppData/Roaming/Claude/...` — a directory no
 * client ever reads — and reported success. Nothing failed loudly; the config
 * was simply written where it would never be found.
 *
 * Paths are compared after normalising separators, because this test itself
 * runs on Windows and Linux CI: `path.join` uses the host separator, while the
 * answer under test is about the TARGET platform's layout.
 */
import nodePath from 'node:path'
import {
  clientConfigPath,
  clientConfigSupported,
  comfyuiCandidates,
  configHome,
  unsupportedReason,
} from '../bin/paths.mjs'

let pass = 0
let fail = 0
const rows = []
const norm = (v) => (v === null ? 'null' : String(v).split(/[\\/]+/).filter(Boolean).join('/'))
const ok = (name, cond, detail = '') => {
  if (cond) pass++
  else fail++
  rows.push(`  ${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? `   ${detail}` : ''}`)
}

const HOME = '/Users/tester'
const WINHOME = 'C:/Users/tester'
const ctx = (platform, extra = {}) => ({ platform, home: platform === 'win32' ? WINHOME : HOME, env: {}, ...extra })

// ---- 1. macOS app-config root is Application Support, not AppData ----
const macClaude = clientConfigPath('claude-desktop', ctx('darwin'))
ok(
  'darwin claude-desktop → ~/Library/Application Support/Claude/claude_desktop_config.json',
  norm(macClaude) === 'Users/tester/Library/Application Support/Claude/claude_desktop_config.json',
  norm(macClaude),
)
ok(
  'darwin path never contains AppData (the original defect)',
  !/appdata/i.test(norm(macClaude)),
  norm(macClaude),
)

// ---- 2. Windows keeps APPDATA, and honours it when set ----
const winClaude = clientConfigPath('claude-desktop', ctx('win32'))
ok(
  'win32 claude-desktop falls back to ~/AppData/Roaming',
  norm(winClaude) === 'C:/Users/tester/AppData/Roaming/Claude/claude_desktop_config.json',
  norm(winClaude),
)
const winCustom = clientConfigPath('claude-desktop', ctx('win32', { env: { APPDATA: 'D:/Roaming' } }))
ok('win32 honours %APPDATA% when set', norm(winCustom) === 'D:/Roaming/Claude/claude_desktop_config.json', norm(winCustom))

// ---- 3. Linux: XDG, and an honest null for Windows/mac-only apps ----
ok(
  'linux claude-desktop → null (no Linux build, no invented path)',
  clientConfigPath('claude-desktop', ctx('linux')) === null,
)
ok(
  'linux XDG_CONFIG_HOME honoured for clients that do have one',
  norm(configHome('linux', HOME, { XDG_CONFIG_HOME: '/xdg' })) === 'xdg',
  norm(configHome('linux', HOME, { XDG_CONFIG_HOME: '/xdg' })),
)
ok(
  'unsupportedReason explains why a path is missing',
  /only/.test(unsupportedReason('claude-desktop', 'linux')),
  unsupportedReason('claude-desktop', 'linux'),
)

// ---- 4. $HOME-rooted clients are identical on all three OSes ----
// A drive letter is part of the Windows answer, not of the layout, so it is
// stripped before comparing — otherwise this assertion compares `C:/Users/...`
// against `/Users/...` and fails for a reason that has nothing to do with paths.
const noDrive = (v) => norm(v).replace(/^[A-Za-z]:\//, '')
for (const id of ['claude-code', 'kimi', 'qwen', 'zcode', 'cursor', 'codex', 'antigravity', 'minimax', 'workbuddy-code']) {
  const a = noDrive(clientConfigPath(id, ctx('win32')))
  const b = norm(clientConfigPath(id, ctx('darwin')))
  const c = norm(clientConfigPath(id, ctx('linux')))
  ok(
    `home-rooted "${id}" same layout on win32/darwin/linux`,
    a === b && b === c,
    `${a} | ${b} | ${c}`,
  )
}

// ---- 5. trae / trae-cn on macOS ----
ok(
  'darwin trae → Application Support/Trae/User/mcp.json',
  norm(clientConfigPath('trae', ctx('darwin'))) === 'Users/tester/Library/Application Support/Trae/User/mcp.json',
  norm(clientConfigPath('trae', ctx('darwin'))),
)
ok(
  'darwin trae-cn → Application Support/Trae CN/User/mcp.json',
  norm(clientConfigPath('trae-cn', ctx('darwin'))) === 'Users/tester/Library/Application Support/Trae CN/User/mcp.json',
  norm(clientConfigPath('trae-cn', ctx('darwin'))),
)
ok('win32 support matrix claims claude-desktop supported', clientConfigSupported('claude-desktop', 'win32'))
ok('linux support matrix denies claude-desktop', !clientConfigSupported('claude-desktop', 'linux'))

// ---- 6. ComfyUI discovery candidates are platform-scoped ----
const macC = comfyuiCandidates('darwin', HOME, {}).join(' ')
ok('darwin candidates offer the .app bundle', /ComfyUI\.app\/Contents\/Resources\/ComfyUI/.test(macC), macC)
ok('darwin candidates omit Windows drive letters', !/[A-Za-z]:[\\/]/.test(macC), macC)
const winC = comfyuiCandidates('win32', WINHOME, {}).join(' ')
ok('win32 candidates are rooted at the supplied home', winC.split(' ').every(p => norm(p).startsWith(WINHOME + '/')) && winC.includes('ComfyUI_windows_portable'), winC)
ok(
  'COMFYUI_DIR from the environment always wins',
  comfyuiCandidates('darwin', HOME, { COMFYUI_DIR: '/custom/gpu' })[0] === '/custom/gpu',
)

console.log(rows.join('\n'))
console.log(`\n结果: ${pass} PASS / ${fail} FAIL`)
process.exit(fail === 0 ? 0 : 1)
