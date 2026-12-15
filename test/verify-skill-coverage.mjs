/**
 * 技能覆盖测试：确认「插件有的能力」和「技能写到的能力」不脱节。
 *
 * 为什么这条测试值得单独存在：插件的能力是 41 个工具，而 AI 只会用**技能里写到过的**
 * 那些。工具加了、技能没写 ⇒ 能力等于不存在；技能写了、工具删了 ⇒ AI 会去调一个
 * 不存在的工具。两种漂移都不会报错，只会静默让 agent 走错路。所以这里做三件事：
 *
 *   A. 从 lib/index.js 提出真实注册的工具名，逐项核对技能是否记载
 *   B. 核对技能内部不自相矛盾（改名后到底该用哪个保存工具）
 *   C. 核对安装位技能与包内母版逐字节一致（同步是真的，不是「看着像」）
 *   D. frontmatter 里 AI 判断何时加载的字段
 *   E. 2.0 三条接入路径（原生 / stdio / HTTP）与工具数差异
 *   F. 单机旧假设已清除（安装、路径、技能落盘、工具名）
 *   G. 多页面目标选择与产物返回口径
 *   H. 包内母版与工作区技能副本逐字节一致（不依赖任何安装位）
 *
 * 安装位不存在时 C 段自动跳过 —— 未安装的环境里 A/B/D/E/F/G/H 全部照跑。
 */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.resolve(HERE, "..");
const SKILL_NAME = "comfyui-canvas-control";
const SRC_DIR = path.join(PKG, "skill", SKILL_NAME);
const INSTALLED_DIR = process.env.CANVAS_VERIFY_SKILL_DIR;
const WORKSPACE_DIR = path.resolve(PKG, "..", "..", "skills", SKILL_NAME);

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) {
    pass++;
    console.log(`  PASS  ${name}`);
  } else {
    fail++;
    console.log(`  FAIL  ${name}${extra !== undefined ? "  -> " + extra : ""}`);
  }
}

const readText = (p) => fs.readFileSync(p, "utf8").replaceAll('\r\n', '\n');
const sha = (p) => createHash("sha256").update(fs.readFileSync(p)).digest("hex");
const walkRel = (dir, base = dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walkRel(p, base) : [path.relative(base, p).replace(/\\/g, "/")];
  });

// ══════════════════════════════════════════════════════════════════
console.log("=== A. 工具注册 ↔ 技能记载 ===");
const idx = readText(path.join(PKG, "lib", "index.js"));
const tools = [...new Set([...idx.matchAll(/name:\s*'(comfyui_[a-z0-9_]+)'/g)].map((m) => m[1]))].sort();

ok("工具数 = 41", tools.length === 41, tools.length);

const skill = readText(path.join(SRC_DIR, "SKILL.md"));
const matrix = readText(path.join(SRC_DIR, "references", "tool-matrix.md"));

// 查阅层（matrix）要求全覆盖：少一个，AI 就不知道有这个工具
const missingInMatrix = tools.filter((t) => !matrix.includes(t));
ok(`references/tool-matrix.md 覆盖全部 ${tools.length} 个工具`, missingInMatrix.length === 0, missingInMatrix.join(", "));

// 决策层（SKILL.md）只要求「本包相对上游的增量」都在 —— 这些是不知道就会做错的那批
const DELTA = [
  "comfyui_save_workflow_snapshot",
  "comfyui_create_workflow",
  "comfyui_rename_node",
  "comfyui_save_workflow_as",
  "comfyui_close_workflow",
  "comfyui_layout_graph",
  "comfyui_tidy_nodes",
];
for (const t of DELTA) {
  ok(`本包增量能力已注册: ${t}`, tools.includes(t));
  ok(`SKILL.md 记载: ${t}`, skill.includes(t));
}

// 快照保存最容易踩坑，三条关键机制说明必须在
ok("解释为什么不走前端 changeTracker", skill.includes("changeTracker"));
ok("给出落盘后标题字段真名 _state.last_serialization", skill.includes("_state.last_serialization"));
ok("指出 graph.serialize() 是快照来源", skill.includes("graph.serialize()"));

// ══════════════════════════════════════════════════════════════════
console.log("\n=== B. 技能内部一致性 ===");
// 只用精确的坏句式断言。曾经试过「提到改名又提到 save_workflow 就算矛盾」的宽判据，
// 结果把两句正确表述误判成矛盾：tool-matrix 里有一句是**警告** save_workflow_as 同样受限
// （紧接着说改过标题就改用快照），另一句是**限定**只有不重命名时才可用普通保存。
// 文档的价值恰恰在于「先讲坑再说正确做法」，宽判据在文档里没有生存空间。
const BAD = [
  "改完需 `save_workflow`",
  "改完 `comfyui_save_workflow`",
  "rename_node 改中文标题 → save_workflow 落盘",
];
for (const body of [["SKILL.md", skill], ["tool-matrix.md", matrix]]) {
  const [name, text] = body;
  const hit = BAD.filter((p) => text.includes(p));
  ok(`${name} 无「改名后仍用普通保存」的坏句式`, hit.length === 0, hit.join(" | "));
}

// 反向断言：正确写法必须真的在（否则「修掉了」可能只是把内容删了）
ok("标签管理表指向快照保存", skill.includes("改完**必须**用 `comfyui_save_workflow_snapshot`"));
ok("归类决策树用快照保存", skill.includes("rename_node 改中文标题 → save_workflow_snapshot 落盘"));
ok("常见坑指向快照重存", skill.includes("改完用 `comfyui_save_workflow_snapshot` 重存"));

// ══════════════════════════════════════════════════════════════════
console.log("\n=== C. 安装位 == 包内母版 ===");
if (!INSTALLED_DIR) {
  console.log('  SKIP  未指定技能比对目录，默认不访问用户安装位');
} else {
  const rels = walkRel(SRC_DIR).sort();
  ok("母版文件数 = 5", rels.length === 5, rels.join(", "));
  for (const rel of rels) {
    const a = path.join(SRC_DIR, rel.replace(/\//g, path.sep));
    const b = path.join(INSTALLED_DIR, rel.replace(/\//g, path.sep));
    ok(`安装位 ${rel} 逐字节一致`, fs.existsSync(b) && sha(a) === sha(b),
       fs.existsSync(b) ? `${sha(a).slice(0, 8)} vs ${sha(b).slice(0, 8)}` : "缺失");
  }
  const ver = (t) => (t.match(/^version:\s*(\S+)/m) || [])[1];
  ok("版本一致", ver(skill) === ver(readText(path.join(INSTALLED_DIR, "SKILL.md"))) && ver(skill) === "2.0.0",
     `${ver(skill)} vs ${ver(readText(path.join(INSTALLED_DIR, "SKILL.md")))}`);
}

// ══════════════════════════════════════════════════════════════════
console.log("\n=== D. frontmatter（AI 侧靠它判断何时加载）===");
const fm = /^---\n([\s\S]*?)\n---/.exec(skill);
ok("有 frontmatter", fm !== null);
if (fm) {
  const head = fm[1];
  for (const key of ["name", "description", "version"]) {
    ok(`frontmatter 有 ${key}`, new RegExp("^" + key + ":", "m").test(head));
  }
  ok("name 与目录名一致", /^name:\s*comfyui-canvas-control\s*$/m.test(head));
  ok("description 提到本包新名", head.includes("dsh-comfyui-canvas-control"));
  ok("description 提到三条路径的工具数", ["41", "36", "34"].every((n) => head.includes(n)), head.slice(0, 260));
}

// ══════════════════════════════════════════════════════════════════
console.log("\n=== E. 三条接入路径（2.0 双端独立）===");
ok("SKILL.md 给出节点端 HTTP MCP 地址", skill.includes("http://127.0.0.1:8188/dsh-bridge/mcp"));
ok("SKILL.md 给出诊断端点 GET /dsh-bridge/info", skill.includes("GET /dsh-bridge/info"));
ok("诊断端点写明 protocol: 2", skill.includes("protocol: 2"));
ok("诊断端点写明 mcpPath", skill.includes("mcpPath"));
ok("SKILL.md 写明 stdio 36 个工具", /stdio[^\n]*36/.test(skill), "缺 stdio 36");
ok("SKILL.md 写明 HTTP 34 个工具", /34[^\n]*(工具|个)/.test(skill), "缺 HTTP 34");
ok("SKILL.md 写明 HTTP 少了 attach_file 与 raw_command",
   skill.includes("attach_file") && skill.includes("raw_command") && /不含[^\n]*attach_file|去掉[^\n]*attach_file|少了[^\n]*attach_file/.test(skill));
ok("SKILL.md 写明客户端按实际前缀发现，不硬编码",
   skill.includes("前缀") && /实际前缀|配置的前缀|baseUrl/.test(skill));
ok("tool-matrix.md 标题是 41 个工具（不是旧的 37）",
   /41 个工具/.test(matrix) && !/37 个工具/.test(matrix));

// ══════════════════════════════════════════════════════════════════
console.log("\n=== F. 单机旧假设已清除 ===");
const allText = walkRel(SRC_DIR)
  .map((rel) => readText(path.join(SRC_DIR, rel.replace(/\//g, path.sep))))
  .join("\n");
const FORBIDDEN = [
  ["comfyui_status（准确名是 comfyui_config）", "comfyui_status"],
  ["G:\\aigc\\output 单机路径", "G:\\aigc\\output"],
  ["NTFS Junction 单机假设", "NTFS Junction"],
  ["runs.json 本地台账假设", "runs.json"],
];
for (const [label, needle] of FORBIDDEN) {
  ok(`技能里没有旧假设：${label}`, !allText.includes(needle));
}
ok("comfyui_config / setup_bridge 明确为只读体检、不复制不重启",
   /comfyui_config[^\n]*comfyui_setup_bridge[^\n]*只读体检/.test(skill) &&
   /不复制|绝不复制/.test(skill) && /不重启|绝不重启/.test(skill));
ok("写明 2.0 随包技能走 DSH 原生 provider", skill.includes("原生 provider") || skill.includes("原生技能"));
ok("写明不默认写 ~/.dsh/skills", /不默认写[^\n]*~\/\.dsh\/skills/.test(skill));
ok("写明 2.0.0 桥接版本", skill.includes("2.0.0"));
ok("comfyui_config 用 hasLaunchCommand，不回显启动命令",
   allText.includes("hasLaunchCommand") && /不回显|不再回显/.test(allText));
ok("comfyui_reload 只重启本插件子进程、不按端口杀进程",
   /子进程/.test(allText) && /不按端口|不再按端口/.test(allText) && /原启动器|原启动命令/.test(allText));

// ══════════════════════════════════════════════════════════════════
console.log("\n=== G. 多页面目标选择与产物口径 ===");
for (const key of ["clientId", "kind", "activePath", "tabs"]) {
  ok(`SKILL.md 用 ${key} 识别目标页面`, skill.includes(key));
}
ok("写明目标不确定时先问用户，不许猜/重试",
   /目标|页面[^\n]*(不明|多个|不确定)/.test(skill) && /先问|询问用户/.test(skill) && /不要重试|不许重试|不要猜/.test(skill));
ok("写明 run / batch_run 等非幂等操作要 targetClientId",
   /run\s*\/\s*batch_run/.test(skill) && skill.includes("targetClientId"));
ok("写明 HTTP get_outputs 返回 /view 相对链接、不是本地下载",
   skill.includes("/view") && /相对链接|相对路径/.test(skill) && /不是本地下载|不落本地/.test(skill));

// ══════════════════════════════════════════════════════════════════
console.log("\n=== H. 包内母版 == 工作区技能副本（不依赖安装位）===");
if (!fs.existsSync(WORKSPACE_DIR)) console.log('  SKIP  独立仓库检出，没有工作区技能副本；发行脚本将检查解包副本');
if (fs.existsSync(WORKSPACE_DIR)) {
  const a = walkRel(SRC_DIR).sort();
  const b = walkRel(WORKSPACE_DIR).sort();
  ok("两边文件树一致", a.join("\n") === b.join("\n"), `${a.length} vs ${b.length}`);
  ok("母版文件数 = 5", a.length === 5, a.join(", "));
  for (const rel of a) {
    const src = path.join(SRC_DIR, rel.replace(/\//g, path.sep));
    const dst = path.join(WORKSPACE_DIR, rel.replace(/\//g, path.sep));
    ok(`工作区副本 ${rel} 逐字节一致`, fs.existsSync(dst) && sha(src) === sha(dst),
       fs.existsSync(dst) ? `${sha(src).slice(0, 8)} vs ${sha(dst).slice(0, 8)}` : "缺失");
  }
  const wSkill = readText(path.join(WORKSPACE_DIR, "SKILL.md"));
  ok("工作区副本版本 2.0.0", /^version:\s*2\.0\.0\s*$/m.test(wSkill));
}

console.log(`\n结果: ${pass} PASS / ${fail} FAIL`);
process.exit(fail === 0 ? 0 : 1);
