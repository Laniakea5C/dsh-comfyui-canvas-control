/**
 * Bundled-skill sync for dsh-comfyui-canvas-control.
 *
 * 从 lib/index.js 抽出来的理由有两个：
 *   ① 可测 —— index.js 依赖 `@deepseek-ai/dsh-tools` 等宿主包，无法在纯 Node 里
 *      单独 import；技能同步逻辑本身只碰文件系统，抽出来就能直接对它做单元断言。
 *   ② 单一职责 —— 「插件做什么」和「怎么把技能装到用户机器上」是两件事。
 *
 * 覆盖策略（技能是用户资产，不能无脑盖掉他手改的内容）：
 *   · 目标不存在            → 安装（installed）
 *   · 目标版本低于包内版本  → 备份旧 SKILL.md 后覆盖（updated）
 *   · 目标版本 >= 包内版本  → 保持不动（kept）
 * 附属文件（references/、scripts/）随 SKILL.md 一起同步，否则会出现「SKILL.md 是新版、
 * 它引用的 references 还是旧的」这种半新半旧状态 —— 那比不更新更糟。
 */
import path from 'node:path'
import {
  readFileSync,
  existsSync,
  mkdirSync,
  copyFileSync,
  readdirSync,
  statSync,
} from 'node:fs'

/** 包内技能目录名。DSH 技能名语法 `^[a-z0-9]+(?:-[a-z0-9]+)*$`。 */
export const BUNDLED_SKILL_NAME = 'comfyui-canvas-control'

// DSH 0.3 keeps this registration scoped to the plugin's lifetime. Only the
// explicit CLI export path needs the copy helpers below, never plugin startup.
export function bundledSkill(pluginRoot) {
  const dir = path.join(pluginRoot, 'skill', BUNDLED_SKILL_NAME)
  const file = path.join(dir, 'SKILL.md')
  const text = readFileSync(file, 'utf8')
  const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text)
  const description = fm && /^description:[ \t]*(.+)$/m.exec(fm[1])?.[1]?.trim()
  if (!description || !/^name:\s*comfyui-canvas-control\s*$/m.test(fm[1])) throw new Error('Invalid bundled SKILL.md')
  return { name: BUNDLED_SKILL_NAME, description, content: text.slice(fm[0].length).trim(),
    source: 'bundled', path: file, resourceBase: { kind: 'directory', path: dir } }
}

/**
 * 读 SKILL.md frontmatter 的 `version:` 字段；缺失或读不到返回 null。
 * 只认 frontmatter（首个 `---` 块），避免正文里出现的 version 字样误命中。
 * @param {string} file
 * @returns {string|null}
 */
export function readSkillVersion(file) {
  try {
    const text = readFileSync(file, 'utf8')
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
    if (!fm) return null
    const hit = /^\s*version\s*:\s*['"]?([0-9][^'"\s]*)/m.exec(fm[1])
    return hit ? hit[1] : null
  } catch {
    return null
  }
}

/**
 * 简易版本比较：a 比 b 新返回 1，相等 0，更旧 -1。
 * 只服务于「要不要覆盖技能」这一个判断，不承担通用 semver 语义 —— 段数不同按 0 补齐。
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function compareSkillVersions(a, b) {
  const pa = String(a || '0').split('.').map((x) => parseInt(x, 10) || 0)
  const pb = String(b || '0').split('.').map((x) => parseInt(x, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0
    const y = pb[i] || 0
    if (x > y) return 1
    if (x < y) return -1
  }
  return 0
}

/**
 * 把随包技能同步到 `<skillsRoot>/<BUNDLED_SKILL_NAME>/`。
 *
 * @param {string} pluginRoot 插件根目录（含 skill/ 的那一层）。
 * @param {string} skillsRoot DSH 技能根目录（通常是 ~/.dsh/skills）。
 * @returns {{ok: boolean, action?: 'installed'|'updated'|'kept', version?: string|null,
 *            backup?: string|null, reason?: string}}
 */
export function syncBundledSkill(pluginRoot, skillsRoot) {
  const srcDir = path.join(pluginRoot, 'skill', BUNDLED_SKILL_NAME)
  const srcSkill = path.join(srcDir, 'SKILL.md')
  if (!existsSync(srcSkill)) {
    return { ok: false, reason: `bundle 内没有 skill/${BUNDLED_SKILL_NAME}/SKILL.md` }
  }

  const dstDir = path.join(skillsRoot, BUNDLED_SKILL_NAME)
  const dstSkill = path.join(dstDir, 'SKILL.md')
  const srcVer = readSkillVersion(srcSkill)
  const hadDst = existsSync(dstSkill)
  const dstVer = hadDst ? readSkillVersion(dstSkill) : null

  if (hadDst && srcVer && dstVer && compareSkillVersions(srcVer, dstVer) <= 0) {
    return { ok: true, action: 'kept', version: dstVer, backup: null }
  }

  try {
    mkdirSync(dstDir, { recursive: true })
    let backup = null
    if (hadDst) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      backup = dstSkill + '.bak-' + stamp
      try {
        copyFileSync(dstSkill, backup)
      } catch {
        return { ok: false, reason: '无法备份原技能，未覆盖目标目录' }
      }
    }
    copyTree(srcDir, dstDir)
    return { ok: true, action: hadDst ? 'updated' : 'installed', version: srcVer, backup }
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) }
  }
}

/**
 * 递归复制目录内容（不复制目录本身）。子目录自动创建。
 * @param {string} from
 * @param {string} to
 */
function copyTree(from, to) {
  for (const entry of readdirSync(from)) {
    const s = path.join(from, entry)
    const d = path.join(to, entry)
    if (statSync(s).isDirectory()) {
      mkdirSync(d, { recursive: true })
      copyTree(s, d)
    } else {
      copyFileSync(s, d)
    }
  }
}
