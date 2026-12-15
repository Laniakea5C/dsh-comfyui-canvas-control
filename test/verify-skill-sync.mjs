/**
 * lib/skill-sync.js 的单元验证。
 *
 * 为什么值得单独测：这段代码会往用户的 ~/.dsh/skills/ 里写文件，判错方向的两种后果
 * 都很糟 —— 该更新却没更新（用户拿到旧技能，且不知道）、不该覆盖却覆盖了（冲掉他
 * 手改的 SKILL.md）。所以这里把「安装 / 保持 / 更新 / 备份 / 附属文件同步 / 缺包」
 * 六种分支全部用真实文件系统跑一遍，而不是读代码推断。
 *
 * 全部操作在系统临时目录里进行，不碰真实的 ~/.dsh/skills。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BUNDLED_SKILL_NAME,
  readSkillVersion,
  compareSkillVersions,
  syncBundledSkill,
} from "../lib/skill-sync.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(HERE, "..");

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

// ── 临时环境 ─────────────────────────────────────────────────────────
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-skill-sync-"));
const FAKE_PLUGIN = path.join(TMP, "plugin");
const SKILLS = path.join(TMP, "skills");

function writeSkill(root, version, extraFiles = {}) {
  const dir = path.join(root, "skill", BUNDLED_SKILL_NAME);
  fs.mkdirSync(dir, { recursive: true });
  const fm = version === null
    ? "# 没有 frontmatter 的 SKILL.md\n"
    : `---\nname: ${BUNDLED_SKILL_NAME}\nversion: ${version}\ndescription: test\n---\n\n# body\n`;
  fs.writeFileSync(path.join(dir, "SKILL.md"), fm, "utf8");
  for (const [rel, content] of Object.entries(extraFiles)) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content, "utf8");
  }
  return dir;
}

function rmSkill(root) {
  fs.rmSync(path.join(root, "skill"), { recursive: true, force: true });
}

function readInstalled() {
  return fs.readFileSync(path.join(SKILLS, BUNDLED_SKILL_NAME, "SKILL.md"), "utf8");
}

// ══════════════════════════════════════════════════════════════════
console.log("=== A. readSkillVersion：只认 frontmatter ===");
{
  const p = path.join(TMP, "a.md");
  fs.writeFileSync(p, "---\nname: x\nversion: 2.3.4\n---\n\n正文 version: 9.9.9\n", "utf8");
  ok("解析出 frontmatter 版本", readSkillVersion(p) === "2.3.4", readSkillVersion(p));

  fs.writeFileSync(p, "---\nname: x\ndescription: 提到 version: 1.0.0 在描述里\n---\n", "utf8");
  ok("不把 description 里的 version 误当版本", readSkillVersion(p) === null, readSkillVersion(p));

  fs.writeFileSync(p, "# 没有 frontmatter\nversion: 1.2.3\n", "utf8");
  ok("无 frontmatter 时返回 null", readSkillVersion(p) === null, readSkillVersion(p));

  fs.writeFileSync(p, "---\nname: x\nversion: '3.1.0'\n---\n", "utf8");
  ok("支持带引号的版本", readSkillVersion(p) === "3.1.0", readSkillVersion(p));

  ok("文件不存在返回 null", readSkillVersion(path.join(TMP, "nope.md")) === null);
}

console.log("\n=== B. compareSkillVersions ===");
ok("1.0.0 > 0.1.14", compareSkillVersions("1.0.0", "0.1.14") === 1);
ok("0.1.14 < 1.0.0", compareSkillVersions("0.1.14", "1.0.0") === -1);
ok("1.0.0 == 1.0.0", compareSkillVersions("1.0.0", "1.0.0") === 0);
ok("1.0 == 1.0.0（段数补齐）", compareSkillVersions("1.0", "1.0.0") === 0, compareSkillVersions("1.0", "1.0.0"));
ok("1.0.1 > 1.0", compareSkillVersions("1.0.1", "1.0") === 1);
ok("2.0.0 > 1.99.99", compareSkillVersions("2.0.0", "1.99.99") === 1);

console.log("\n=== C. 目标不存在 → 安装 ===");
{
  rmSkill(FAKE_PLUGIN);
  writeSkill(FAKE_PLUGIN, "1.0.0", {
    "references/tool-matrix.md": "matrix\n",
    "scripts/pick-node.mjs": "// script\n",
  });
  fs.rmSync(SKILLS, { recursive: true, force: true });

  const res = syncBundledSkill(FAKE_PLUGIN, SKILLS);
  ok("ok=true", res.ok === true, res.reason);
  ok("action=installed", res.action === "installed", res.action);
  ok("报出版本", res.version === "1.0.0", res.version);
  ok("没产生备份", res.backup === null, res.backup);
  ok("SKILL.md 已落位", fs.existsSync(path.join(SKILLS, BUNDLED_SKILL_NAME, "SKILL.md")));
  ok("references 一并同步", fs.existsSync(path.join(SKILLS, BUNDLED_SKILL_NAME, "references", "tool-matrix.md")));
  ok("scripts 一并同步", fs.existsSync(path.join(SKILLS, BUNDLED_SKILL_NAME, "scripts", "pick-node.mjs")));
}

console.log("\n=== D. 同版本 → 保持不动（不覆盖用户手改内容）===");
{
  const dstSkill = path.join(SKILLS, BUNDLED_SKILL_NAME, "SKILL.md");
  fs.writeFileSync(dstSkill, "---\nversion: 1.0.0\n---\n\nUSER HAND EDIT\n", "utf8");

  const res = syncBundledSkill(FAKE_PLUGIN, SKILLS);
  ok("action=kept", res.action === "kept", res.action);
  ok("用户手改内容未被覆盖", readInstalled().includes("USER HAND EDIT"), readInstalled().slice(0, 40));
  ok("没产生备份", res.backup === null, res.backup);
}

console.log("\n=== E. 目标版本更高 → 保持不动（不回退）===");
{
  const dstSkill = path.join(SKILLS, BUNDLED_SKILL_NAME, "SKILL.md");
  fs.writeFileSync(dstSkill, "---\nversion: 2.0.0\n---\n\nNEWER LOCAL\n", "utf8");

  const res = syncBundledSkill(FAKE_PLUGIN, SKILLS);
  ok("action=kept", res.action === "kept", res.action);
  ok("更高的本地版本未被降级", readInstalled().includes("NEWER LOCAL"));
  ok("kept 时报的是本地版本", res.version === "2.0.0", res.version);
}

console.log("\n=== F. 包内版本更高 → 更新并备份旧文件 ===");
{
  const dstSkill = path.join(SKILLS, BUNDLED_SKILL_NAME, "SKILL.md");
  fs.writeFileSync(dstSkill, "---\nversion: 0.9.0\n---\n\nOLD LOCAL\n", "utf8");

  const res = syncBundledSkill(FAKE_PLUGIN, SKILLS);
  ok("ok=true", res.ok === true, res.reason);
  ok("action=updated", res.action === "updated", res.action);
  ok("SKILL.md 已换成包内版本", readInstalled().includes("version: 1.0.0"), readInstalled().slice(0, 40));
  ok("产生了备份路径", typeof res.backup === "string" && res.backup.includes(".bak-"), res.backup);
  ok("备份文件真实存在", res.backup && fs.existsSync(res.backup), res.backup);
  ok("备份内容是旧版本", res.backup && fs.readFileSync(res.backup, "utf8").includes("OLD LOCAL"));

  const backups = fs.readdirSync(path.join(SKILLS, BUNDLED_SKILL_NAME)).filter((f) => f.includes(".bak-"));
  ok("备份留在目标目录里", backups.length >= 1, backups.join(","));
}

console.log("\n=== G. 包内缺 SKILL.md → 明确报错，不写任何东西 ===");
{
  rmSkill(FAKE_PLUGIN);
  fs.mkdirSync(path.join(FAKE_PLUGIN, "lib"), { recursive: true });
  const before = fs.readdirSync(path.join(SKILLS, BUNDLED_SKILL_NAME)).length;
  const res = syncBundledSkill(FAKE_PLUGIN, SKILLS);
  ok("ok=false", res.ok === false, res.ok);
  ok("reason 指明缺文件", typeof res.reason === "string" && res.reason.includes("SKILL.md"), res.reason);
  const after = fs.readdirSync(path.join(SKILLS, BUNDLED_SKILL_NAME)).length;
  ok("目标目录未被改动", before === after, `${before} -> ${after}`);
}

console.log("\n=== H. 目标缺 version 字段 → 视为更旧，覆盖并备份 ===");
{
  rmSkill(FAKE_PLUGIN);
  writeSkill(FAKE_PLUGIN, "1.0.0");
  const dstSkill = path.join(SKILLS, BUNDLED_SKILL_NAME, "SKILL.md");
  fs.writeFileSync(dstSkill, "# 无 frontmatter 的老技能\n", "utf8");

  const res = syncBundledSkill(FAKE_PLUGIN, SKILLS);
  ok("action=updated", res.action === "updated", res.action);
  ok("无版本的旧文件被换成包内版本", readInstalled().includes("version: 1.0.0"));
  ok("旧文件有备份", res.backup && fs.existsSync(res.backup));
}

console.log("\n=== I. 真实包内技能：结构完整、版本可读 ===");
{
  const realSrc = path.join(PKG_ROOT, "skill", BUNDLED_SKILL_NAME, "SKILL.md");
  ok("包内 SKILL.md 存在", fs.existsSync(realSrc), realSrc);
  ok("包内 SKILL.md 有版本", readSkillVersion(realSrc) === "2.0.0", readSkillVersion(realSrc));
  ok("技能名与常量一致", BUNDLED_SKILL_NAME === "comfyui-canvas-control", BUNDLED_SKILL_NAME);

  const refDir = path.join(PKG_ROOT, "skill", BUNDLED_SKILL_NAME, "references");
  const refs = fs.existsSync(refDir) ? fs.readdirSync(refDir) : [];
  ok("references 至少 3 篇", refs.length >= 3, refs.join(","));
  ok(
    "scripts/pick-node.mjs 存在",
    fs.existsSync(path.join(PKG_ROOT, "skill", BUNDLED_SKILL_NAME, "scripts", "pick-node.mjs")),
  );
}

console.log("\n=== J. 用真实包做一次端到端同步 ===");
{
  const fresh = path.join(TMP, "skills-e2e");
  fs.rmSync(fresh, { recursive: true, force: true });
  const res = syncBundledSkill(PKG_ROOT, fresh);
  ok("ok=true", res.ok === true, res.reason);
  ok("action=installed", res.action === "installed", res.action);
  const installed = path.join(fresh, BUNDLED_SKILL_NAME);
  ok("SKILL.md 落位", fs.existsSync(path.join(installed, "SKILL.md")));
  ok("references 落位", fs.existsSync(path.join(installed, "references", "tool-matrix.md")));
  ok("scripts 落位", fs.existsSync(path.join(installed, "scripts", "pick-node.mjs")));
  ok("导出的技能与源版本一致", readSkillVersion(path.join(installed, "SKILL.md")) === readSkillVersion(path.join(PKG_ROOT, "skill", BUNDLED_SKILL_NAME, "SKILL.md")));

  const res2 = syncBundledSkill(PKG_ROOT, fresh);
  ok("再跑一次是 kept（幂等）", res2.action === "kept", res2.action);
}

// ── 清理 ─────────────────────────────────────────────────────────────
fs.rmSync(TMP, { recursive: true, force: true });

console.log(`\n结果: ${pass} PASS / ${fail} FAIL`);
process.exit(fail === 0 ? 0 : 1);
