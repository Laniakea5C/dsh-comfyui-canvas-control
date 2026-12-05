/**
 * Where each MCP client keeps its config, per operating system.
 *
 * Why this is its own module: the config path is the ONLY thing that differs
 * across operating systems, and getting it wrong fails silently — `--write`
 * happily creates a directory and drops a config file where the client never
 * looks. Splitting it out makes every platform combination testable without
 * having a machine per OS (see test/verify-platform-paths.mjs).
 *
 * The three roots:
 *   win32   %APPDATA%                        (fallback ~/AppData/Roaming)
 *   darwin  ~/Library/Application Support
 *   linux   $XDG_CONFIG_HOME                 (fallback ~/.config)
 *
 * Clients whose config sits directly under $HOME have the same shape on every
 * OS, so they are listed separately and never touch the root above.
 */
import nodePath from 'node:path'

/** Per-user application config root for the given platform. */
export function configHome(platform, home, env = {}) {
  if (platform === 'win32') return env.APPDATA || nodePath.join(home, 'AppData', 'Roaming')
  if (platform === 'darwin') return nodePath.join(home, 'Library', 'Application Support')
  return env.XDG_CONFIG_HOME || nodePath.join(home, '.config')
}

/**
 * Clients that keep config under the app-config root. The sub-path is the same
 * on Windows and macOS; neither app ships a Linux build, so `platforms` lists
 * what we are willing to write for.
 */
const APP_CONFIG_CLIENTS = {
  'claude-desktop': { sub: ['Claude', 'claude_desktop_config.json'], platforms: ['win32', 'darwin'] },
  trae: { sub: ['Trae', 'User', 'mcp.json'], platforms: ['win32', 'darwin'] },
  'trae-cn': { sub: ['Trae CN', 'User', 'mcp.json'], platforms: ['win32', 'darwin'] },
}

/** Clients that keep config directly under $HOME — identical shape on every OS. */
const HOME_ROOTED_CLIENTS = {
  'claude-code': ['.claude.json'],
  antigravity: ['.gemini', 'config', 'mcp_config.json'],
  zcode: ['.zcode', 'cli', 'config.json'],
  kimi: ['.kimi-code', 'mcp.json'],
  qwen: ['.qwen', 'settings.json'],
  minimax: ['.minimax', 'mcp.json'],
  cursor: ['.cursor', 'mcp.json'],
  codex: ['.codex', 'config.toml'],
  'workbuddy-code': ['.codebuddy', 'mcp.json'],
}

/**
 * Absolute config path for a client, or null when this platform has no known
 * location for it. `null` is a deliberate answer, not a failure: the CLI turns
 * it into "no local config file on this OS" rather than inventing a path.
 */
export function clientConfigPath(id, ctx) {
  const { platform, home, env = {} } = ctx
  const rooted = HOME_ROOTED_CLIENTS[id]
  if (rooted) return nodePath.join(home, ...rooted)

  const app = APP_CONFIG_CLIENTS[id]
  if (!app) return null
  if (!app.platforms.includes(platform)) return null
  return nodePath.join(configHome(platform, home, env), ...app.sub)
}

/** True when we know where this client keeps its config on this platform. */
export function clientConfigSupported(id, platform) {
  if (HOME_ROOTED_CLIENTS[id]) return true
  const app = APP_CONFIG_CLIENTS[id]
  return Boolean(app && app.platforms.includes(platform))
}

/** Human-readable reason a client has no path here, or '' when it does. */
export function unsupportedReason(id, platform) {
  const app = APP_CONFIG_CLIENTS[id]
  if (!app || app.platforms.includes(platform)) return ''
  return `${app.platforms.map((p) => (p === 'win32' ? 'Windows' : p === 'darwin' ? 'macOS' : p)).join(' / ')} only — no known config location on ${platform}`
}

/**
 * Places to look for a ComfyUI install, most specific first.
 *
 * Platform-scoped on purpose: probing `C:/AI/...` on macOS is noise in the
 * "tried these" list the user reads when discovery fails.
 */
export function comfyuiCandidates(platform, home, env = {}) {
  const win = ['C:/AI/ComfyUI-Installs/ComfyUI/ComfyUI', 'H:/AI/ComfyUI']
  const mac = [
    '/Applications/ComfyUI.app/Contents/Resources/ComfyUI',
    nodePath.join(home, 'Applications', 'ComfyUI.app', 'Contents', 'Resources', 'ComfyUI'),
  ]
  const linux = ['/opt/ComfyUI', '/usr/local/ComfyUI', nodePath.join(home, 'ComfyUI')]
  const common = [nodePath.join(home, 'ComfyUI'), nodePath.join(home, 'Documents', 'ComfyUI')]
  const byPlatform = platform === 'win32' ? win : platform === 'darwin' ? mac : linux
  return [env.COMFYUI_DIR, ...byPlatform, ...common].filter(Boolean)
}

export { APP_CONFIG_CLIENTS, HOME_ROOTED_CLIENTS }
