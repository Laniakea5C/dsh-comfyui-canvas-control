#!/usr/bin/env node
/**
 * 发布产物体检。
 *
 * 为什么需要这个脚本：这个包曾经是 4.96 MB，其中 4.95 MB 是 6 张预览图 —— 图对
 * npm 用户毫无用处（README 在 npm 上会改成 GitHub raw 链接），却让每次 `npx` 都
 * 多下 5 MB。把图移出打包范围后降到 157 KB。这条检查就是防止有人把图又加回来。
 *
 * 同时守住「该有的文件一个都不能少」：少一个 lib/index.js 或 lib/bridge-client.js，
 * 装上去就是坏的，而 npm 不会报错。
 *
 * 优先用 `npm pack --dry-run --json` 拿真实清单；拿不到就退化成静态枚举
 * （按 package.json 的 files 字段遍历目录），并明确提示这是退化模式。
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SIZE_LIMIT = 400 * 1024 // 下载体积上限；当前约 157 KB，留一倍余量
const UNPACKED_LIMIT = 900 * 1024 // 解包体积上限；当前约 462 KB

// 少一个就装不起来的文件
const REQUIRED = [
  'package.json',
  'cordis.patch.yml',
  'lib/index.js',
  'lib/client.js',
  'lib/utils.js',
  'lib/skill-sync.js',
  'lib/bridge-client.js',
  'locale/zh.json', 'locale/en.json', 'icon.svg',
  'docs/INSTALL.zh.md', 'bin/paths.mjs',
  'mcp/server.mjs',
  'bin/cli.mjs',
  'skill/comfyui-canvas-control/SKILL.md',
  'README.md',
  'LICENSE',
]

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))

let pass = 0
let fail = 0
const ok = (name, cond, extra) => {
  if (cond) {
    pass++
    console.log(`  PASS  ${name}`)
  } else {
    fail++
    console.log(`  FAIL  ${name}${extra !== undefined ? '  -> ' + extra : ''}`)
  }
}

// ── 拿清单 ───────────────────────────────────────────────────────
let entries = null
let mode = ''
// 两个体积口径要分清：
//   packedSize   = tarball 大小 —— 用户真正下载的量，这是该限的
//   unpackedSize = 解包后总量 —— 装到磁盘占多少，单独看
// 一开始我拿「逐文件 size 之和」（等于 unpacked）去比 400 KB，判成了 FAIL，
// 而实际下载只有 157 KB。口径错了会把好包判死，所以这里明确分开。
let packedSize = null
let unpackedSize = null
const npm = spawnSync(
  process.platform === 'win32' ? 'npm.cmd' : 'npm',
  ['pack', '--dry-run', '--json', '--ignore-scripts'],
  { cwd: ROOT, encoding: 'utf8', timeout: 120000, shell: process.platform === 'win32' },
)
if (npm.status === 0 && npm.stdout) {
  try {
    const parsed = JSON.parse(npm.stdout)
    if (Array.isArray(parsed) && parsed[0]?.files) {
      entries = parsed[0].files.map((f) => ({ path: f.path, size: f.size }))
      packedSize = parsed[0].size
      unpackedSize = parsed[0].unpackedSize
      mode = 'npm pack --dry-run'
      console.log(
        `  清单来源：${mode}（${entries.length} 个文件，压缩 ${(packedSize / 1024).toFixed(1)} KB / 解包 ${(unpackedSize / 1024).toFixed(1)} KB）`,
      )
    }
  } catch {
    /* 落到静态模式 */
  }
}
if (!entries) {
  mode = '静态枚举（降级）'
  entries = []
  const walk = (rel) => {
    const abs = path.join(ROOT, rel)
    if (!fs.existsSync(abs)) return
    const st = fs.statSync(abs)
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(abs)) walk(path.posix.join(rel, name))
    } else {
      entries.push({ path: rel, size: st.size })
    }
  }
  for (const f of pkg.files ?? []) walk(f)
  for (const f of ['package.json', 'README.md', 'LICENSE']) walk(f)
  unpackedSize = entries.reduce((n, e) => n + e.size, 0)
  console.log(`  清单来源：${mode}（${entries.length} 个文件，解包 ${(unpackedSize / 1024).toFixed(1)} KB）`)
  console.log('  提示：npm pack 不可用，本结果未包含 npm 自身的 files 规则过滤，且无法测压缩体积')
}

// ── 断言 ─────────────────────────────────────────────────────────
console.log('\n=== 体积 ===')
if (packedSize !== null) {
  ok(`下载体积（tarball）≤ ${SIZE_LIMIT / 1024} KB`, packedSize <= SIZE_LIMIT,
     `${(packedSize / 1024).toFixed(1)} KB`)
} else {
  console.log('  SKIP  下载体积（静态模式测不到压缩后大小）')
}
ok(`解包体积 ≤ ${UNPACKED_LIMIT / 1024} KB`, unpackedSize <= UNPACKED_LIMIT,
   `${(unpackedSize / 1024).toFixed(1)} KB`)
ok('文件数 < 80', entries.length < 80, entries.length)

console.log('\n=== 必备文件 ===')
const paths = new Set(entries.map((e) => e.path.replace(/\\/g, '/')))
for (const r of REQUIRED) ok(`含 ${r}`, paths.has(r))
ok('只接受 npm 实际打包清单', packedSize !== null)
const unwanted = [...paths].filter(p => /^(comfyui-bridge|custom_nodes|docs\/(superpowers|history))\/|\.py[co]?$|__pycache__|\.bak[-.]|\.tmp$/.test(p))
ok('不携带节点端代码、备份或开发文件', unwanted.length === 0, unwanted)
ok('版本范围包含本次适配的 DSH', pkg.engines?.dsh === '^0.3.0-rc.2')

console.log('\n=== 不许进包的东西 ===')
const imgs = entries.filter((e) => /\.(png|jpe?g|webp|gif)$/i.test(e.path))
ok('无图片文件（预览图留在仓库不进包）', imgs.length === 0, imgs.map((e) => e.path).join(', '))
const shots = entries.filter((e) => /screenshots?\//i.test(e.path))
ok('无 screenshots 目录', shots.length === 0, shots.map((e) => e.path).join(', '))
// screenshots.json 曾经被我当孤儿删掉过 —— 判据是「在已装的市场插件代码里搜不到消费方」。
// 那个判据是错的：消费方不在客户端插件里，在市场**服务端构建**时。awesome-dsh-plugin 的
// contributing.md 明写「在 package.json 旁边放 screenshots.json，详情页会像 App Store 一样
// 展示截图，路径相对该文件」。所以这里不再断言它「不该存在」，而是断言它**存在且有效**。
const shotsPath = path.join(ROOT, 'screenshots.json')
let shotsOk = false
let shotsDetail = '缺失'
if (fs.existsSync(shotsPath)) {
  try {
    const arr = JSON.parse(fs.readFileSync(shotsPath, 'utf8'))
    const list = Array.isArray(arr) ? arr : arr.screenshots
    if (!Array.isArray(list)) {
      shotsDetail = '不是数组，也不是 {screenshots: []}'
    } else if (list.length < 1 || list.length > 8) {
      shotsDetail = `数量 ${list.length}，要求 1-8`
    } else {
      const bad = list.filter(
        (rel) => typeof rel !== 'string' || rel.startsWith('/') || rel.includes('..') || !fs.existsSync(path.join(ROOT, rel)),
      )
      if (bad.length) {
        shotsDetail = `路径无效或文件不存在: ${bad.join(', ')}`
      } else {
        shotsOk = true
        shotsDetail = `${list.length} 张`
      }
    }
  } catch (e) {
    shotsDetail = `JSON 解析失败: ${e.message}`
  }
}
ok('screenshots.json 存在且路径都指向真实文件', shotsOk, shotsDetail)
const tests = entries.filter((e) => /^tests?\//.test(e.path) || /\/test\//.test(e.path))
ok('测试不进包', tests.length === 0, tests.map((e) => e.path).join(', '))

console.log('\n=== 元数据 ===')
ok('license 已声明', Boolean(pkg.license), pkg.license)
ok('name 无 scope 冲突写法', typeof pkg.name === 'string' && pkg.name.startsWith('dsh-comfyui-canvas'),
   pkg.name)
ok('version 合法 semver', /^\d+\.\d+\.\d+/.test(pkg.version ?? ''), pkg.version)
ok('无安装期钩子脚本（市场安全审查会看）',
   !['preinstall', 'install', 'postinstall', 'prepare'].some((k) => pkg.scripts?.[k]),
   Object.keys(pkg.scripts ?? {}).join(','))
ok('声明了 comfyui-canvas-mcp 的 bin 入口', Boolean(pkg.bin?.['comfyui-canvas-mcp']),
   JSON.stringify(pkg.bin ?? {}))
ok('声明了 comfyui-canvas 的 bin 入口', Boolean(pkg.bin?.['comfyui-canvas']),
   JSON.stringify(pkg.bin ?? {}))
ok('keyword 含 dsh-plugin（GitHub 主题与市场发现用）',
   (pkg.keywords ?? []).includes('dsh-plugin'), (pkg.keywords ?? []).join(','))

console.log(`\n结果: ${pass} PASS / ${fail} FAIL   （清单来源：${mode}）`)
process.exit(fail === 0 ? 0 : 1)
