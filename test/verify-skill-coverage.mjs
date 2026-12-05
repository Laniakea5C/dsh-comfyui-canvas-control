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
 *
 * 安装位不存在时 C 段自动跳过 —— 在未安装的环境里也能跑 A、B 两段。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = path.resolve(HERE, "..");
const SKILL_NAME = "comfyui-canvas-control";
const SRC_DIR = path.join(PKG, "skill", SKILL_NAME);
const INSTALLED_DIR = path.join(os.homedir(), ".dsh", "skills", SKILL_NAME);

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

const readText = (p) => fs.readFileSync(p, "utf8");
const sha = (p) => createHash("sha256").update(fs.readFileSync(p)).digest("hex");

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
if (!fs.existsSync(INSTALLED_DIR)) {
  console.log(`  SKIP  安装位不存在（${INSTALLED_DIR}），跳过同步一致性检查`);
} else {
  const walk = (dir, base = dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const p = path.join(dir, e.name);
      return e.isDirectory() ? walk(p, base) : [path.relative(base, p).replace(/\\/g, "/")];
    });
  const rels = walk(SRC_DIR).sort();
  ok("母版文件数 = 5", rels.length === 5, rels.join(", "));
  for (const rel of rels) {
    const a = path.join(SRC_DIR, rel.replace(/\//g, path.sep));
    const b = path.join(INSTALLED_DIR, rel.replace(/\//g, path.sep));
    ok(`安装位 ${rel} 逐字节一致`, fs.existsSync(b) && sha(a) === sha(b),
       fs.existsSync(b) ? `${sha(a).slice(0, 8)} vs ${sha(b).slice(0, 8)}` : "缺失");
  }
  const ver = (t) => (t.match(/^version:\s*(\S+)/m) || [])[1];
  ok("版本一致", ver(skill) === ver(readText(path.join(INSTALLED_DIR, "SKILL.md"))) && ver(skill) === "1.0.0",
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
  ok("description 提到工具数量", head.includes("41"));
}

console.log(`\n结果: ${pass} PASS / ${fail} FAIL`);
process.exit(fail === 0 ? 0 : 1);
