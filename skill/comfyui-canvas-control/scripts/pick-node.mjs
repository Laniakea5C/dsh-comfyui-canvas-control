#!/usr/bin/env node
/**
 * pick-node.mjs —— 从 `comfyui_read_workflow` 的输出里按条件挑出节点 id 与可用 widget 名。
 *
 * 为什么要它：read_workflow 返回的 JSON 很大（一张 10 节点的图就有 800+ 行），
 * 而实际只需要「KSampler 的 id 是多少」「这个节点的 text widget 叫什么」。
 * 用本脚本可以从**文件**里筛出这些，避免把整份 JSON 灌进上下文。
 *
 * 用法：
 *   node pick-node.mjs <workflow.json> --type KSampler
 *   node pick-node.mjs <workflow.json> --title 保存图像
 *   node pick-node.mjs <workflow.json> --type CLIPTextEncode --widgets
 *   node pick-node.mjs <workflow.json> --list          # 只列 类型/id/标题 三列
 *   node pick-node.mjs <workflow.json> --links         # 列出连线（上游→下游）
 *
 * 输入：把 comfyui_read_workflow 的返回体整个存成 .json（里面有 workflow 字段），
 *   或者直接存 workflow 对象本身，两种都能吃。
 *
 * 输出：纯文本表格，给模型或人看都行。零依赖。
 */
import { readFileSync } from "node:fs";

const argv = process.argv.slice(2);
if (!argv.length || argv[0].startsWith("--")) {
  console.error("用法: node pick-node.mjs <workflow.json> [--type X] [--title X] [--widgets] [--list] [--links]");
  process.exit(2);
}

const file = argv[0];
const opt = (name) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : null;
};
const flag = (name) => argv.includes(`--${name}`);

const raw = JSON.parse(readFileSync(file, "utf8"));
// 兼容两种输入：read_workflow 的整个返回体（有 workflow 字段），或 workflow 本身
const wf = raw.workflow ?? raw;
const nodes = Array.isArray(wf.nodes) ? wf.nodes : [];
if (!nodes.length) {
  console.error("没找到节点。确认这个 JSON 是 comfyui_read_workflow 的输出，或 workflow 对象本身。");
  process.exit(1);
}

// ── --links：把 links 翻译成人能读的「上游 → 下游」
// 两种真实存在的序列化格式都要吃：
//   新版（6 元素）[id, 上游id, 上游槽, 下游id, 下游槽, 类型]
//   旧版（5 元素）[id, 上游id, 上游槽, 下游id, 下游槽]   ← 实测本机库里的文件是这个
// 只认 6 元素会把类型全打成 "?"，等于剪掉了最有用的那一列。
if (flag("links")) {
  const links = Array.isArray(wf.links) ? wf.links : [];
  const byId = new Map(nodes.map((n) => [String(n.id), n]));
  const label = (id) => {
    const n = byId.get(String(id));
    return n ? `${n.id}:${n.type}` : `${id}:?`;
  };
  console.log(`连线 ${links.length} 条`);
  for (const l of links) {
    // 兼容「数组形式」与某些导出器给的「对象形式」
    const arr = Array.isArray(l)
      ? l
      : [l.id, l.origin_id, l.origin_slot, l.target_id, l.target_slot, l.type];
    const [, src, srcSlot, dst, dstSlot] = arr;
    const type = arr[5] ?? "";
    // 类型字段可能是空串，也可能是字面量 "?"——实测本机工作流库里
    // ComfyUI 自己存盘写的就是 [1,3,0,9,0,"?"]，那一列等于没写。
    //
    // 而且**上游节点的 outputs[].type 也全是 "?"**（实测 CLIPLoader 的
    // outputs 是 {"name":"CLIP","type":"?"}），所以「从上游反查」也拿不到。
    // 唯一还留着真类型的地方是**下游节点的 inputs[].type**（同一个文件里
    // 节点 9 的 inputs 写着 {"name":"clip","type":"CLIP"}）。
    // 所以回退顺序是：连线自带 → 上游输出槽 → 下游输入槽。
    let shown = type;
    if (!shown || shown === "?") {
      const sn = byId.get(String(src));
      const dn = byId.get(String(dst));
      shown = sn?.outputs?.[srcSlot]?.type;
      if (!shown || shown === "?") shown = dn?.inputs?.[dstSlot]?.type;
      if (!shown || shown === "?") shown = "?";
    }
    console.log(`  ${label(src)}[${srcSlot}] --${shown}--> ${label(dst)}[${dstSlot}]`);
  }
  process.exit(0);
}

// ── 筛选
// `--type` 先精确匹配、再退化为子串。实测血证：只做 includes 时
// `--type KSampler` 会返回 KSamplerSelect（名字更长但更靠前），
// 而两者的参数完全不同——照那个结果去 set_param 会改错节点。
const norm = (s) => String(s ?? "").toLowerCase();
const wantType = opt("type") ? norm(opt("type")) : null;
const wantTitle = opt("title") ? norm(opt("title")) : null;

let hit = nodes;
if (wantType) {
  const exact = hit.filter((n) => norm(n.type) === wantType);
  hit = exact.length ? exact : hit.filter((n) => norm(n.type).includes(wantType));
  // 子串匹配是**故意保留**的（用户常说「找 sampler」），但必须让人看见
  // 这不是精确命中——否则会照着 KSamplerSelect 的参数去改本该改的 KSampler。
  if (!exact.length && hit.length) {
    console.log(
      `⚠ 没有 type 完全等于 "${opt("type")}" 的节点；以下是名字里含它的（类型不同，参数也不同）：` +
      `\n  ${[...new Set(hit.map((n) => n.type))].join(", ")}`,
    );
  }
}
if (wantTitle) hit = hit.filter((n) => norm(n.title).includes(wantTitle));

if (!hit.length) {
  console.log(`无匹配。库里有这些类型：`);
  console.log([...new Set(nodes.map((n) => n.type))].sort().join(", "));
  process.exit(0);
}

// ── --list：只要三列，最省 token
if (flag("list")) {
  console.log("id\t类型\t标题");
  for (const n of hit) console.log(`${n.id}\t${n.type}\t${n.title ?? ""}`);
  process.exit(0);
}

// ── 默认：给出 id + 当前 widget 值（widgets_values_named 就是 set_param 的合法 key）
for (const n of hit) {
  console.log(`\n=== id=${n.id}  type=${n.type}  title=${n.title ?? ""} ===`);
  console.log(`  pos=[${n.pos?.[0] ?? "?"}, ${n.pos?.[1] ?? "?"}]  size=[${n.size?.[0] ?? "?"}, ${n.size?.[1] ?? "?"}]`);

  // 新版前端给的 widgets_values_named 是 {key: value}，键就是 set_param 能用的 key。
  // 老版本没有这个字段，退化到 positional 数组（只能给序号，不能给名字）。
  const named = n.widgets_values_named;
  if (named && typeof named === "object") {
    if (flag("widgets")) {
      console.log("  可用 widget（这些就是 set_param 的 key）：");
      for (const [k, v] of Object.entries(named)) {
        const shown = typeof v === "string" && v.length > 80 ? v.slice(0, 77) + "..." : v;
        console.log(`    ${k} = ${JSON.stringify(shown)}`);
      }
    }
  } else if (Array.isArray(n.widgets_values)) {
    console.log(`  位置参数（无名字，按顺序）: ${JSON.stringify(n.widgets_values)}`);
  }

  // 输入/输出槽位——connect / disconnect 要用的数字就在这
  const ins = (n.inputs ?? []).map((x, i) => `${i}:${x.name}${x.link != null ? "*" : ""}`).join(" ");
  const outs = (n.outputs ?? []).map((x, i) => `${i}:${x.name}`).join(" ");
  if (ins) console.log(`  输入槽: ${ins}   (* = 已连线)`);
  if (outs) console.log(`  输出槽: ${outs}`);
}
