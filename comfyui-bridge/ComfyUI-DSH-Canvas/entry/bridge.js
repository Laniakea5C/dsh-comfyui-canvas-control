// ComfyUI-DSH-Canvas bridge frontend.
// Injected into the ComfyUI page via app.registerExtension. It watches the
// LiteGraph canvas and posts graph changes to the bridge backend, so the DSH
// plugin can read what is on the canvas without touching the iframe DOM.
//
// M0: passive reporting (read path).
// M1: command listener (write path) — add_node / connect / set_param /
//     remove_node executed directly on LiteGraph, results POSTed back.
// M2: load_workflow (rewrite loop) / run (queuePrompt) / highlight (debug).
// M3: validate (structural checks, no execution) + per-tab targeting.

import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";

const REPORT_URL = "/dsh-bridge/report";
const RESULT_URL = "/dsh-bridge/result";
const COMMAND_EVENT = "dsh-bridge-command";
const DEBOUNCE_MS = 300;

// ComfyUI 1.61.21 / 1.62.2 的 `api.fetchApi()` 会自动带 `Comfy-User` 头（多用户
// 现场决定 /userdata 目录归属）。本桥的 /report、/result、/save-workflow 直接用
// fetch 访问同端口路由，必须显式带同一个头，否则多用户下会落到 default 目录。
// 新前端的 user 存在 api.user；旧前端可能只把用户名存在 localStorage。
function currentUser() {
  try { if (api.user) return api.user; } catch { /* 老版本 api 无 user */ }
  try { return localStorage.getItem("comfyui_user") ?? ""; } catch { return ""; }
}
const REPORT_HEADERS = () => ({
  "Content-Type": "application/json",
  "Comfy-User": currentUser(),
});

// Stable per-tab identity: lets the backend route a command to one frontend
// even when several tabs are open (DSH canvas tab + a native ComfyUI tab).
// The backend echoes the last-reported clientId back as `target`, and only
// that tab executes; the others skip the command.
const CLIENT_ID = (crypto?.randomUUID?.() ?? String(Math.random()).slice(2));

// ------- M0: passive reporting -------

function summarize(graph) {
  const nodes = graph?.nodes ?? [];
  return nodes.map((node) => ({
    id: String(node.id),
    type: node.type ?? node.comfyClass ?? "unknown",
    title: node.title || node.type || "",
    widgets_values_named: Object.fromEntries((node.widgets ?? [])
      .filter(w => w.name && !/password|secret|api[_-]?key|token/i.test(w.name))
      .map(w => [w.name, w.value]).filter(([, v]) => ['number','string','boolean'].includes(typeof v))),
  }));
}

function serializeGraph(graph) {
  try {
    return graph?.serialize?.() ?? null;
  } catch {
    return null;
  }
}

async function report() {
  try {
    const graph = app.graph;
    if (!graph) return;
    // v0.1.14: 附带「这个前端打开了哪些工作流」。
    // 后端靠它做精确投递：多窗口/多标签现场，命令要发给真正持有目标工作流的那个前端，
    // 而不是「最后一个上报的」（旧做法，真机实测会导致改到用户没在看的那一页）。
    const tabInfo = readOpenTabs();
    // v0.1.15: 上报「我是不是跑在 iframe 里」。
    // 这是宿主区分「DSH 内嵌画布」与「浏览器/原生窗口画布」的唯一可靠判据 ——
    // 两者的 location 都是 http://127.0.0.1:8188，URL 上根本分不出来。
    // 跨域访问 window.top 会抛 SecurityError，抛了就按「内嵌」算（保守）。
    let framed = true;
    try { framed = window.self !== window.top; } catch { framed = true; }
    const body = {
      clientId: CLIENT_ID,
      framed: framed,
      nodes: summarize(graph),
      workflow: serializeGraph(graph),
      prompt: null, // API-format prompt lands with the run path (M2)
      tabCount: tabInfo.count,
      activePath: tabInfo.activePath,
      tabs: tabInfo.tabs,
    };
    const response = await fetch(REPORT_URL, {
      method: "POST",
      headers: REPORT_HEADERS(),
      body: JSON.stringify(body),
    });
    return response.ok;
  } catch {
    // Never let a reporting error break the canvas.
    return false;
  }
}

// ------- 多标签页支持（v0.1.14）-------
//
// ComfyUI 1.59 的前端把「打开的工作流」放在 pinia 的 workflow store 里：
//   ws.openWorkflows  —— 已打开的标签（数组，每项含 path/filename/isPersisted…）
//   ws.activeWorkflow —— 当前活动标签
// 注意：标签自己不持有 graph；整个页面只有 app.graph 一张图，
// 切换标签 = 把那个文件的内容装进 app.graph。所以「切到别的标签后旧图改不动」
// 不是权限问题，而是旧标签的节点根本已经不在**当前**图里了。
// 正确做法是先用 activate_workflow 把目标标签切回来，再编辑。

/** 拿到 pinia 的 workflow store（拿不到就返回 null，调用方负责降级）。 */
function workflowStore() {
  try {
    const root = document.querySelector("#vue-app") ?? document.querySelector("#app") ?? document.body;
    const pinia = root?.__vue_app__?.config?.globalProperties?.$pinia;
    return pinia?._s?.get("workflow") ?? null;
  } catch {
    return null;
  }
}

/** 读当前打开的标签清单，供上报与后端路由使用。 */
function readOpenTabs() {
  const ws = workflowStore();
  const open = ws?.openWorkflows ?? [];
  return {
    count: open.length,
    activePath: ws?.activeWorkflow?.path ?? null,
    tabs: open.map((w) => w?.path).filter(Boolean),
  };
}

/**
 * 把某个标签页的内容真正装进 LiteGraph 画布（v0.1.14 关键修复）。
 *
 * 真机实测：`ws.openWorkflow(t)` 只做了「登记 + 激活标签」——
 * activePath 变成目标文件、isPersisted=true，但 app.graph 仍是**上一张图**
 * （实测 10 节点 vs 文件 16 节点，等 10 秒也不变）。
 * 也就是说「切标签」和「装图」在 1.59 前端里是两个动作，openWorkflow 只做了前半个。
 *
 * 装图必须显式调 `app.loadGraphData(data, clean, restore_view, workflow)`：
 *   · data        = 该标签页的 content（前端缓存的是**字符串**形式的文件原文）
 *   · clean       = true  → 替换而不是合并
 *   · restore_view= false → 不覆盖用户的视图缩放/位置
 *   · workflow    = 该 workflow 对象本身 → 这才是**文件绑定**的那一环，
 *                   后续保存才会写回原文件而不是另存新副本
 * 实测：装完后画布 16 节点 / 16 连线，与磁盘文件逐项一致。
 */
async function mountWorkflowIntoCanvas(workflow) {
  if (!workflow) throw new Error("mountWorkflowIntoCanvas: no workflow");
  if (typeof app.loadGraphData !== "function") {
    throw new Error("this ComfyUI frontend lacks app.loadGraphData");
  }
  let raw = workflow.content;
  if (raw == null) {
    throw new Error(`workflow has no content loaded: ${workflow.path}`);
  }
  const data = typeof raw === "string" ? JSON.parse(raw) : raw;
  await app.loadGraphData(data, true, false, workflow);
  // 装载是异步的（内部会 await 一轮），等一拍让 app.graph 稳定再让调用方回读
  const target = Array.isArray(data.nodes) ? data.nodes.length : null;
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (target == null || app.graph?.nodes?.length === target) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  return {
    nodes: app.graph?.nodes?.length ?? null,
    links: (app.graph?.serialize()?.links ?? []).length,
  };
}

let timer = null;
function scheduleReport() {
  clearTimeout(timer);
  timer = setTimeout(report, DEBOUNCE_MS);
}

// ------- M1: write path -------

// ComfyUI 1.61.21 / 1.62.2 把 LiteGraph 打成全局（useGlobalLitegraph 注入
// window.LiteGraph），static/scripts/ 下根本没有 litegraph.js 文件 —— 旧版
// 的 `import("../../scripts/litegraph.js")` fallback 必 404（被 catch 吞掉，
// 只是噪声）。直接从官方全局取；拿不到就抛清晰错误，不再静默降级到 null。
async function resolveLiteGraph() {
  const LG = window.LiteGraph ?? window.comfyAPI?.litegraph?.LiteGraph ?? null;
  if (!LG) throw new Error("LiteGraph global unavailable: window.LiteGraph not injected by this ComfyUI frontend");
  return LG;
}

// Apply a widget value with combo validation + callback, shared by set_param
// and inject_text. Throws on an unknown combo value so it fails loudly instead
// of silently rendering empty, then lets the widget's own callback react.
//
// v0.1.14 修了两处真机上会静默失效的细节：
//  1) onWidgetChanged 的新签名是 (widget, value, prevValue, canvas)，
//     旧代码传 null 进去，ComfyUI 内部直接抛 "Cannot read properties of null
//     (reading 'options')"（已实测复现），虽然被 catch 吞掉，但控件自身的
//     联动逻辑（比如 seed 与 control_after_generate）就没跑完。
//  2) 写值之后要让 LiteGraph 真正标记为脏并触发一次重算，否则数字控件看着
//     改了、内部缓存却还是旧值。
function applyWidgetValue(node, widget, value) {
  const prev = widget.value;
  widget.value = value;
  if (widget.type === "combo" || Array.isArray(widget.options)) {
    const labels = (Array.isArray(widget.options) ? widget.options : widget.options?.values ?? [])
      .map((o) => (typeof o === "object" && o !== null ? (o.value ?? o[0]) : o));
    if (labels.length > 0 && !labels.some((l) => String(l) === String(value))) {
      throw new Error(`value ${JSON.stringify(value)} is not a valid option for ${widget.name} (${labels.join(", ")})`);
    }
  }
  try {
    widget.callback?.(widget.value, widget);
  } catch {
    // The widget value is still applied; the frontend callback may not be
    // ready (e.g. a combo's options initialize asynchronously right after the
    // node is created), so a callback hiccup must not fail the set_param.
  }
  try {
    // 新签名传 prev，避免下游读 null 抛错；不确定时就用四参数形式。
    node.onWidgetChanged?.(widget, widget.value, prev ?? null, node.graph?.canvas ?? app.canvas ?? null);
  } catch {
    /* 同上：回调异常不能让写值失败 */
  }
  node.setDirtyCanvas?.(true, true);
  try { node.graph?.setDirtyCanvas?.(true, true); } catch { /* 老版本可能没有 */ }
}

// v0.1.12: some LiteGraph builds ship LGraphGroup without addNode /
// computeBounding, so the bridge owns group membership and the bounding box
// instead of relying on those methods. `bounding` stays pos.concat(size), so
// saved workflows render the same box on load. The top edge keeps extra room
// (`titlePad`) so the group's title row never sits under a node.
function groupBounds(nodeObjs, pad = 20, titlePad = 50) {
  if (!nodeObjs.length) return null;
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (const n of nodeObjs) {
    const [x, y] = n.pos;
    const [w, h] = n.size;
    x1 = Math.min(x1, x);
    y1 = Math.min(y1, y);
    x2 = Math.max(x2, x + w);
    y2 = Math.max(y2, y + h);
  }
  return [x1 - pad, y1 - pad - titlePad, x2 - x1 + 2 * pad, y2 - y1 + 2 * pad + titlePad];
}

function groupSetNodes(group, nodeObjs, keepBounds = false) {
  // LGraphGroup.nodes is a read-only getter in some frontends, so membership
  // lives on a bridge-owned property instead of the group's own array.
  group._dshNodes = Array.isArray(nodeObjs) ? nodeObjs.slice() : [];
  if (keepBounds) return;
  const bb = groupBounds(group._dshNodes);
  if (bb) {
    group.pos = [bb[0], bb[1]];
    group.size = [bb[2], bb[3]];
  }
}

// v0.1.12: re-fit the bounding box of every group a moved node belongs to.
function refitNodeGroups(graph, node) {
  for (const g of graph?._groups ?? []) {
    if (Array.isArray(g._dshNodes) && g._dshNodes.includes(node)) {
      const bb = groupBounds(g._dshNodes);
      if (bb) {
        g.pos = [bb[0], bb[1]];
        g.size = [bb[2], bb[3]];
      }
    }
  }
}

// ================= v0.1.15：布局引擎（整洁 / 对齐 / 拉开距离） =================
//
// 用户诉求：「能不能增加或删除节点，调整节点位置，甚至还能调整节点布局，
// 对齐，拉开距离，保持整洁和干净」。
// 增删与逐点移动在 v0.1.12 就有，缺的是三件事：
//   ① 「拉开距离」——旧的 distribute 按**中心点**均分，两节点时还会把它们
//      叠在一起（正好是反向效果）；真正要的是按**边缘间隙**精确控制；
//   ② 「保持整洁」——没有依赖驱动的自动布局，几十个节点只能一个个挪；
//   ③ 「干净」没有可核对的度量 —— 得能量出重叠对数与画布包围盒。
//
// 下面这组辅助函数供 space / layout_graph / tidy / inspect 四个命令共用。

/** 取节点矩形（含 LiteGraph 画在 pos 上方的标题栏高度，用于真实视觉边界）。 */
const NODE_TITLE_H = 30;
function nodeRect(n, includeTitle = false) {
  const x = n.pos?.[0] ?? 0;
  const y = n.pos?.[1] ?? 0;
  const w = n.size?.[0] ?? 200;
  const h = n.size?.[1] ?? 100;
  // 标题不是画在 pos 内部，而是在 pos 上方 NODE_TITLE_H 处，视觉上属于节点。
  return includeTitle
    ? { x, y: y - NODE_TITLE_H, w, h: h + NODE_TITLE_H }
    : { x, y, w, h };
}

/** 两个矩形是否相交（严格重叠，仅共边不算）。 */
function rectsOverlap(a, b) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

/** 统计一组节点之间的重叠对（用于「整洁度」验收，也用于 tidy 前后对照）。 */
function countOverlaps(nodes, includeTitle = true) {
  const rects = nodes.map((n) => nodeRect(n, includeTitle));
  const pairs = [];
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      if (rectsOverlap(rects[i], rects[j])) {
        pairs.push([String(nodes[i].id), String(nodes[j].id)]);
      }
    }
  }
  return pairs;
}

/** 一组节点的整体包围盒（用于判断是否跑到无限远、也给回执做体检）。 */
function nodesBBox(nodes) {
  if (!nodes.length) return null;
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (const n of nodes) {
    const r = nodeRect(n, true);
    x1 = Math.min(x1, r.x);
    y1 = Math.min(y1, r.y);
    x2 = Math.max(x2, r.x + r.w);
    y2 = Math.max(y2, r.y + r.h);
  }
  return [Math.round(x1), Math.round(y1), Math.round(x2 - x1), Math.round(y2 - y1)];
}

/**
 * 从连线推导「上游 → 下游」有向边。
 *
 * 实测 1.59：graph.links 是以 link id 为键的对象，值为
 * { id, type, origin_id, origin_slot, target_id, target_slot }，
 * 而 serialize().links 是数组 [id, src, srcSlot, dst, dstSlot, type]。
 * 这里用 graph.links（可直接拿到节点引用，省一层查表）。
 * 只保留两端都在待布局集合内的边 —— 部分布局时不能因为外面的节点而分层错乱。
 */
function nodeDependencyEdges(graph, nodeSet) {
  const edges = [];
  const dict = graph?.links;
  if (!dict || typeof dict !== "object") return edges;
  for (const key of Object.keys(dict)) {
    const l = dict[key];
    if (!l) continue;
    const fromId = l.origin_id ?? l.originId;
    const toId = l.target_id ?? l.targetId;
    if (fromId == null || toId == null) continue;
    const a = nodeSet.get(String(fromId));
    const b = nodeSet.get(String(toId));
    if (a && b && a !== b) edges.push([a, b]);
  }
  return edges;
}

/**
 * 依赖分层：返回 Map(node → depth)。
 *
 * 用 Kahn 拓扑排序 + 最长路径，保证「下游一定比上游深一层以上」。
 * 存在环时不能死循环：把剩下（仍在环里）的节点按当前 depth 收尾追加，
 * 层级不再增长。这一步是自动布局能否稳定的关键 —— 真实工作流里的
 * 反馈回路（重绘/循环采样）很常见。
 */
function computeLayers(nodes, edges) {
  const incoming = new Map(nodes.map((n) => [n, 0]));
  const outgoing = new Map(nodes.map((n) => [n, []]));
  for (const [a, b] of edges) {
    incoming.set(b, (incoming.get(b) ?? 0) + 1);
    outgoing.get(a)?.push(b);
  }
  const depth = new Map(nodes.map((n) => [n, 0]));
  const queue = nodes.filter((n) => (incoming.get(n) ?? 0) === 0);
  const seen = new Set();
  while (queue.length) {
    const n = queue.shift();
    if (seen.has(n)) continue;
    seen.add(n);
    for (const next of outgoing.get(n) ?? []) {
      depth.set(next, Math.max(depth.get(next) ?? 0, (depth.get(n) ?? 0) + 1));
      incoming.set(next, (incoming.get(next) ?? 0) - 1);
      if ((incoming.get(next) ?? 0) <= 0) queue.push(next);
    }
  }
  // 环内节点：保持已算出的 depth，不再增长（有界、确定，不会无限松弛）
  return depth;
}

/**
 * 精确间距排列（「拉开距离」/「收紧距离」的唯一正确口径）。
 *
 * 与旧的 distribute 的关键区别：distribute 均分的是**中心点**，
 * 一旦节点宽度不同，视觉间隙就忽大忽小；而且只有 2 个节点时它会把
 * 两个中心对齐到中点 —— 等于把节点叠在一起，正好与「拉开」相反。
 * 这里直接按**边缘间隙**排：
 *   cursor = 第一个节点在该轴上的起点
 *   依次 n.pos[axis] = cursor; cursor += n.size[axis] + gap
 * gap 允许为负（收紧），但收紧后仍会按实际尺寸推进，不会翻转顺序。
 */
function spaceAlongAxis(nodes, axis, gap) {
  const sizeKey = axis === "x" ? 0 : 1;
  const posKey = axis === "x" ? 0 : 1;
  // 先在当前方向上排序，尽量保留作者原本的左右/上下关系
  const sorted = [...nodes].sort((a, b) => {
    const ca = a.pos[posKey] + (a.size[sizeKey] ?? 0) / 2;
    const cb = b.pos[posKey] + (b.size[sizeKey] ?? 0) / 2;
    if (ca !== cb) return ca - cb;
    return String(a.id).localeCompare(String(b.id));
  });
  if (!sorted.length) return [];
  let cursor = sorted[0].pos[posKey];
  const placed = [];
  for (const n of sorted) {
    n.pos[posKey] = cursor;
    cursor += (n.size[sizeKey] ?? 0) + gap;
    placed.push(String(n.id));
  }
  return placed;
}

// ── v0.1.18：工作流目录/命名规范化辅助 ──────────────────────────────────────
// 用户诉求：让 agent 建立工作流时有意识地按文件夹体系化归类、命名规范化，
// 而不是把几十个 "Unsaved Workflow (N).json" 摊在 workflows 根目录。
// 集中做路径校验，避免每个命令各写一套导致口径分叉（记忆里多次踩过这个坑）。
const WF_BASE = "workflows/";
function normalizeWorkflowRelPath(input, fallbackName) {
  // 接受："abc" / "abc.json" / "子目录/abc.json" / "workflows/子目录/abc.json"
  // 统一返回相对 workflows/ 的 "子目录/abc.json"，拒绝越界(..)与非法字符。
  let s = String(input ?? "").trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (!s && fallbackName) s = String(fallbackName);
  if (!s) throw new Error("workflow name/path is required");
  if (s.startsWith(WF_BASE)) s = s.slice(WF_BASE.length);
  if (!/\.json$/i.test(s)) s += ".json";
  const parts = s.split("/");
  for (const seg of parts) {
    if (!seg || seg === "." || seg === "..") throw new Error(`invalid workflow path segment: ${JSON.stringify(s)}`);
    if (/[\u0000-\u001f]/.test(seg)) throw new Error(`control character in workflow path: ${JSON.stringify(s)}`);
    // 目录段允许中文/空格/★ 等，只拒绝 Windows 文件名非法字符
    if (/[<>:"|?*]/.test(seg)) throw new Error(`illegal character in workflow path: ${JSON.stringify(seg)}`);
  }
  if (s.length > 200) throw new Error(`workflow path too long (>200): ${s.length}`);
  return s;
}
function workflowFullPath(rel) { return WF_BASE + rel; }
function workflowPathExists(ws, fullPath) {
  return (ws.workflows ?? []).some((w) => String(w.path) === fullPath);
}

function uniqueWorkflow(items, query) {
  const norm = s => String(s ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
  const name = norm(query);
  if (!name.trim()) throw new Error('Missing workflow path or index');
  for (const matches of [w => norm(w.path) === name,
    w => norm(w.path).endsWith('/' + name),
    w => norm(w.filename) === name || norm(w.fullFilename) === name,
    w => norm(w.path).includes(name) && /\.json$/i.test(w.path)]) {
    const found = items.filter(matches);
    if (found.length > 1) throw new Error('Ambiguous workflow name; pass the complete workflow path');
    if (found.length === 1) return found[0];
  }
  return null;
}

async function executeCommand(cmd, payload, commandId) {
  const graph = app.graph;
  const LiteGraph = await resolveLiteGraph();

  switch (cmd) {
    case "add_node": {
      const type = payload.class ?? payload.type;
      if (!type) throw new Error("add_node requires payload.class");
      const node = LiteGraph?.createNode?.(type) ?? null;
      if (!node) throw new Error(`unknown node class: ${type}`);
      if (Array.isArray(payload.pos)) node.pos = [payload.pos[0], payload.pos[1]];
      graph.add(node);
      scheduleReport();
      return { nodeId: String(node.id), type: node.type };
    }

    case "connect": {
      const { srcId, srcSlot, dstId, dstSlot } = payload;
      // v0.1.14：新版 LiteGraph 的节点 id 是**字符串**（实测 g.nodes[0].id === "9"），
      // 而 getNodeById 走 Object.hasOwn(this._nodes_by_id, key) —— 传数字会被
      // 隐式转成字符串所以还能查到，但任何 `+id` 之后再回填进 payload 都可能
      // 造成类型漂移。这里统一按字符串查找，并保留原始 id 用于回执。
      const src = graph.getNodeById(String(srcId));
      const dst = graph.getNodeById(String(dstId));
      if (!src) throw new Error(`source node not found: ${srcId}`);
      if (!dst) throw new Error(`destination node not found: ${dstId}`);
      // connect() 在 1.59 返回的是链路对象（不是布尔），旧代码用 `if (!ok)` 判定
      // 会在成功时也误报「rejected」。改成：返回 falsy 才失败，对象/true 都算成功。
      const ok = src.connect(+srcSlot, dst, +dstSlot);
      if (!ok) throw new Error("connection rejected by LiteGraph");
      // 回执带上真实的 link id 与目标输入槽状态，让调用方能立刻核对
      const linkId = ok && typeof ok === "object"
        ? (ok._state?.id ?? ok.id ?? null)
        : (dst.inputs?.[+dstSlot]?.link ?? null);
      scheduleReport();
      return {
        connected: `${srcId}:${srcSlot} -> ${dstId}:${dstSlot}`,
        linkId,
        dstInputLink: dst.inputs?.[+dstSlot]?.link ?? null,
      };
    }

    // v0.1.14：断开一条或多条连线。
    // 用户的抱怨「连线改不了」包含三种动作：加线、换线、删线。
    // 加线由 connect 负责；换线 = 先 disconnect 再 connect；
    // 删线旧版根本没有入口，这里补上。
    case "disconnect": {
      const { nodeId, slot, isInput = false, all = false } = payload ?? {};
      const node = graph.getNodeById(String(nodeId));
      if (!node) throw new Error(`node not found: ${nodeId}`);
      if (all) {
        // 断开该节点全部连线（输入 + 输出）
        const removed = [];
        for (let i = (node.inputs?.length ?? 0) - 1; i >= 0; i--) {
          if (node.inputs[i]?.link != null) {
            try { node.disconnectInput?.(i); removed.push(`in:${i}`); } catch { /* 老实现可能抛 */ }
          }
        }
        for (let i = (node.outputs?.length ?? 0) - 1; i >= 0; i--) {
          if (node.outputs[i]?.links?.length) {
            try { node.disconnectOutput?.(i); removed.push(`out:${i}`); } catch { /* 同上 */ }
          }
        }
        scheduleReport();
        return { disconnected: removed, count: removed.length };
      }
      if (slot == null) throw new Error("disconnect requires payload.slot (or all:true)");
      if (isInput) node.disconnectInput?.(+slot);
      else node.disconnectOutput?.(+slot);
      scheduleReport();
      return {
        disconnected: `${nodeId}:${isInput ? "in" : "out"}:${slot}`,
        dstInputLink: node.inputs?.[+slot]?.link ?? null,
      };
    }

    // ===== v0.1.16：关闭标签页 =====
    //
    // 用户诉求：「能关闭、打开新标签或者说工作流」。打开/新建 v0.1.14 已有，**关闭没有**。
    //
    // 三条真机实测事实决定了这里的写法（都是踩出来的，不是猜的）：
    //
    // ① 不能用命令层的 Workspace.CloseWorkflow。
    //    实测：cs.execute("Workspace.CloseWorkflow") 会弹出
    //    「保存更改？…仍然关闭 / 保存」模态框，返回的 Promise **永远 pending**，
    //    在自动化里直接挂死（探针 20 里 evaluate 60s 超时就是这个原因）。
    //
    // ② 也不能只用 ws.closeWorkflow(obj) 就完事。
    //    实测关「非激活」标签是安全的（activePath 不变、tabs 自洽）；
    //    但关「当前激活」标签时，store 把标签从 tabs 里摘掉了，
    //    **activePath 仍指向那个已关闭的文件**，画布也没换图 ⇒ 状态不一致。
    //    关最后一个标签更糟：tabs=[] 而 activePath 与画布内容都还在（幽灵状态）。
    //
    // ③ 所以关闭之后必须由桥接自己「选接替者 + 装图」，不能信任 store 留下的 activePath。
    //    接替者规则（与浏览器/编辑器的习惯一致）：
    //      优先原激活标签**右侧**的那个，没有就取左侧最后一个；
    //      一个都不剩时，新建一个空白工作流（否则画布变成无主幽灵）。
    //
    // 参数：
    //   path / filename  要关哪个（缺省 = 当前激活标签）
    //   force=true       该标签有未保存修改也照关（默认 false 时直接拒绝并说明原因）
    //   selectAfter      关掉后跳到哪个（缺省按上面的接替者规则）
    case "close_workflow": {
      const ws = workflowStore();
      if (!ws) throw new Error("workflow store not reachable — is this the ComfyUI frontend?");
      const norm = (s) => String(s ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
      const open = () => (ws.openWorkflows ?? []).slice();

      const want = payload.path ?? payload.filename ?? null;
      const tabs = open();
      if (!tabs.length) {
        return { closed: null, openCount: 0, note: "no tab is open" };
      }

      // 定位目标标签：按顺序尝试 完整路径 → 文件名 → 唯一子串
      let idx = -1;
      if (want == null && payload.index != null) {
        if (!Number.isInteger(payload.index) || payload.index < 0 || payload.index >= tabs.length) throw new Error('Invalid tab index');
        idx = payload.index;
      } else if (want == null) {
        const act = ws.activeWorkflow;
        idx = act ? tabs.findIndex((w) => w === act || norm(w.path) === norm(act.path)) : -1;
        if (idx < 0) idx = tabs.length - 1;
      } else {
        idx = tabs.indexOf(uniqueWorkflow(tabs, want));
      }
      if (idx < 0) {
        throw new Error(`tab not found: ${want ?? "(active)"} — open tabs: ${tabs.map((w) => w.path).join(" | ")}`);
      }

      const victim = tabs[idx];
      const wasActive = victim === ws.activeWorkflow
        || norm(victim.path) === norm(ws.activeWorkflow?.path);

      // 未保存修改保护：除非显式 force，否则拒绝。默认不丢用户内容。
      const dirty = !!(victim.isModified || victim._isModified);
      if (dirty && !payload.force) {
        throw new Error(
          `tab has UNSAVED changes: ${victim.path} — ` +
          `pass force:true to close anyway, or save it first (comfyui_save_workflow)`,
        );
      }

      // 先算好接替者，再关 —— 关完 tabs 就变了，算不出来
      let successor = null;
      if (wasActive) {
        const right = tabs[idx + 1] ?? null;
        const left = idx > 0 ? tabs[idx - 1] : null;
        successor = right ?? left ?? null;
      }

      const before = {
        activePath: ws.activeWorkflow?.path ?? null,
        openCount: tabs.length,
        closing: victim.path,
        wasActive,
        dirty,
      };

      // 关：store 的 closeWorkflow 不弹框（这一点比命令层可用），
      // 但如上所述它不会修 activePath，所以后面我们自己修。
      const ret = ws.closeWorkflow(victim);
      if (ret && typeof ret.then === "function") {
        // 不让 Promise 的拒绝逃逸成 unhandledRejection（那会带崩宿主进程）
        await ret.catch(() => {});
      }
      // 等 tabs 真正更新
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && open().some((w) => norm(w.path) === norm(victim.path))) {
        await new Promise((r) => setTimeout(r, 120));
      }
      await new Promise((r) => setTimeout(r, 200));

      let mounted = null;
      if (wasActive) {
        if (successor && successor.content != null) {
          // ★ 关键：openWorkflow 只登记+激活，不装图（v0.1.14 已查明），
          //   必须显式 mount 一次，否则画布仍停在已关闭那张图上。
          try { await ws.openWorkflow(successor); } catch { /* 已经开着，忽略 */ }
          const d2 = Date.now() + 6000;
          while (Date.now() < d2 && norm(ws.activeWorkflow?.path) !== norm(successor.path)) {
            await new Promise((r) => setTimeout(r, 150));
          }
          mounted = await mountWorkflowIntoCanvas(successor);
        } else {
          // 一个都不剩：新建空白，避免「无标签但有画布内容」的幽灵态
          await app.loadGraphData({ nodes: [], links: [], groups: [], config: {}, extra: {}, version: 0.4 },
            true, false, undefined);
          mounted = { nodes: app.graph?.nodes?.length ?? 0, freshBlank: true };
        }
      }

      scheduleReport();
      return {
        closed: victim.path,
        wasActive,
        dirty,
        openCount: open().length,
        activePath: ws.activeWorkflow?.path ?? null,
        successor: successor?.path ?? null,
        mounted,
        before,
      };
    }

    // v0.1.14：把「打开已有工作流」做对。
    //
    // 用户的原话：「我让他读取已经存在的工作流然后打开，结果总是复制一份内容
    // 另存成乱七八糟名字的新工作流，把目录搞复杂了」。
    // 真机实测根因：旧 load_workflow 走的是 app.loadGraphData(json) ——
    // 它只把节点灌进**当前**（临时）图，完全不碰 workflowStore 的文件绑定。
    // 实测对照（同一份工作流）：
    //   loadGraphData  → activePath 仍是 "workflows/Unsaved Workflow (2).json"，
    //                    isPersisted=false，用户想留住只能另存为 ⇒ 冗杂副本
    //   openWorkflow   → activePath === 目标文件，isPersisted=true，复用而非复制
    // 所以「打开已有工作流」必须走 store 的 openWorkflow。
    case "open_workflow": {
      const ws = workflowStore();
      if (!ws) throw new Error("workflow store not reachable — is this the ComfyUI frontend?");
      const want = payload.path ?? payload.filename;
      if (!want) throw new Error("open_workflow requires payload.path");

      const norm = (s) => String(s ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
      const target = norm(want);
      const lib = ws.workflows ?? [];
      // 支持三种写法：完整相对路径 / 文件名 / 唯一子串
      const hit = uniqueWorkflow(lib, target);
      if (!hit) {
        const sample = lib.filter((w) => /\.json$/i.test(w.path || "")).slice(0, 8)
          .map((w) => w.path);
        throw new Error(`workflow not found: ${want} — library sample: ${sample.join(" | ")}`);
      }

      const before = {
        activePath: ws.activeWorkflow?.path ?? null,
        openCount: (ws.openWorkflows ?? []).length,
      };
      // 已经开着就直接切过去，不重复打开（避免同一个文件开两个标签）
      if (ws.activeWorkflow?.path === hit.path && ws.activeWorkflow?.content != null) {
        scheduleReport();
        return { opened: false, reusedTab: true, path: hit.path, before, after: before, nodes: graph.nodes.length };
      }
      await ws.openWorkflow(hit);
      // 打开是异步装载，等一拍让 activeWorkflow 稳定
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline && ws.activeWorkflow?.path !== hit.path) {
        await new Promise((r) => setTimeout(r, 200));
      }
      // ★ 关键：openWorkflow 不会把图装进 LiteGraph（实测画布仍是旧图），
      //   必须再显式装一次，否则用户看到的还是上一张画布。
      const mounted = await mountWorkflowIntoCanvas(ws.activeWorkflow);
      scheduleReport();
      return {
        opened: true,
        reusedExistingFile: true,
        path: ws.activeWorkflow?.path ?? null,
        filename: ws.activeWorkflow?.filename ?? null,
        isPersisted: Boolean(ws.activeWorkflow?.isPersisted),
        ...mounted,
        before,
        after: {
          activePath: ws.activeWorkflow?.path ?? null,
          openCount: (ws.openWorkflows ?? []).length,
        },
      };
    }

    // v0.1.14：切换已打开的标签页。
    //
    // 用户抱怨「工作流标签切到另一个，之前的就没法操作了」。
    // 真机实测：ComfyUI 1.59 每个标签**不**各自持有 graph，全页只有 app.graph，
    // 切标签等于把那个文件装进 app.graph。所以旧标签的节点在新标签激活后
    // 已经不在当前图里 —— 想继续编辑它，必须先把它切回来。
    case "activate_workflow": {
      const ws = workflowStore();
      if (!ws) throw new Error("workflow store not reachable");
      const want = payload.path ?? payload.filename ?? payload.index;
      const open = ws.openWorkflows ?? [];
      if (!open.length) throw new Error("no open workflows");

      let target = null;
      if (typeof want === "number" || /^\d+$/.test(String(want))) {
        target = open[Number(want)] ?? null;
      } else {
        target = uniqueWorkflow(open, want);
      }
      if (!target) {
        throw new Error(`workflow is not open: ${want} — open tabs: ${open.map((w) => w.path).join(" | ")}`);
      }
      const beforePath = ws.activeWorkflow?.path ?? null;
      if (target === ws.activeWorkflow && ws.activeWorkflow?.content != null) {
        return { switched: false, alreadyActive: true, activePath: beforePath, nodes: graph.nodes.length };
      }
      await ws.openWorkflow(target);
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline && ws.activeWorkflow !== target) {
        await new Promise((r) => setTimeout(r, 200));
      }
      // ★ 同 open_workflow：切标签 ≠ 装图，必须显式装一次
      const mounted = await mountWorkflowIntoCanvas(ws.activeWorkflow);
      scheduleReport();
      return {
        switched: ws.activeWorkflow === target,
        beforePath,
        activePath: ws.activeWorkflow?.path ?? null,
        ...mounted,
      };
    }

    // v0.1.14：列出工作流库（可选按子串过滤），用于「先找再打开」，
    // 避免调用方自己拼目录导致打开失败后 fallback 成 load_workflow 复制副本。
    case "list_workflows": {
      const ws = workflowStore();
      if (!ws) throw new Error("workflow store not reachable");
      const q = typeof payload.query === "string" ? payload.query.toLowerCase() : "";
      const limit = Math.max(1, Math.min(500, Number(payload.limit) || 80));
      const all = (ws.workflows ?? []).filter((w) => /\.json$/i.test(w.path || ""));
      const hit = q
        ? all.filter((w) => String(w.path).toLowerCase().includes(q))
        : all;
      return {
        total: all.length,
        matched: hit.length,
        open: (ws.openWorkflows ?? []).map((w) => w.path),
        workflows: hit.slice(0, limit).map((w) => ({
          path: w.path,
          filename: w.filename,
          isTemporary: Boolean(w.isTemporary),
        })),
      };
    }

    case "set_param": {
      const { nodeId, key, value } = payload;
      const node = graph.getNodeById(+nodeId);
      if (!node) throw new Error(`node not found: ${nodeId}`);
      const widget = (node.widgets ?? []).find((w) => w.name === key);
      if (!widget) throw new Error(`widget not found: ${key}`);
      applyWidgetValue(node, widget, value);
      scheduleReport();
      return { key, value };
    }

    case "remove_node": {
      const { nodeId } = payload;
      const node = graph.getNodeById(+nodeId);
      if (!node) throw new Error(`node not found: ${nodeId}`);
      graph.remove(node);
      scheduleReport();
      return { removed: String(nodeId) };
    }

    // v0.1.12: move a node (absolute `pos` or relative `offset`) and re-fit
    // the bounding boxes of any groups the node belongs to.
    case "move_node": {
      const { nodeId, pos, offset } = payload;
      const node = graph.getNodeById(+nodeId);
      if (!node) throw new Error(`node not found: ${nodeId}`);
      if (Array.isArray(pos) && pos.length >= 2 && isFinite(+pos[0]) && isFinite(+pos[1])) {
        node.pos = [+pos[0], +pos[1]];
      } else if (Array.isArray(offset) && offset.length >= 2 && isFinite(+offset[0]) && isFinite(+offset[1])) {
        node.pos = [node.pos[0] + +offset[0], node.pos[1] + +offset[1]];
      } else {
        throw new Error("move_node requires payload.pos [x,y] or payload.offset [dx,dy] as numbers");
      }
      refitNodeGroups(graph, node);
      scheduleReport();
      return { nodeId: String(node.id), pos: node.pos.slice() };
    }

    // v0.1.12: tidy a set of nodes — align edges/centers, distribute evenly
    // along an axis, or reflow into a grid. Re-fits the groups the nodes
    // belong to, so aligned group members stay wrapped by their group box.
    case "align_nodes": {
      const { nodeIds, mode = "align", edge = "left", axis = "horizontal" } = payload ?? {};
      const cols = Math.max(1, Math.floor(+payload?.cols || 2));
      const gap = Math.max(0, +payload?.gap || 40);
      const nodes = (Array.isArray(nodeIds) ? nodeIds : []).map((id) => graph.getNodeById(+id)).filter(Boolean);
      if (!nodes.length) throw new Error("align_nodes requires payload.nodeIds");
      const x1 = Math.min(...nodes.map((n) => n.pos[0]));
      const x2 = Math.max(...nodes.map((n) => n.pos[0] + n.size[0]));
      const y1 = Math.min(...nodes.map((n) => n.pos[1]));
      const y2 = Math.max(...nodes.map((n) => n.pos[1] + n.size[1]));
      const cx = (x1 + x2) / 2;
      const cy = (y1 + y2) / 2;
      if (mode === "grid") {
        const colW = Math.max(...nodes.map((n) => n.size[0])) + gap;
        const rowH = Math.max(...nodes.map((n) => n.size[1])) + gap;
        nodes.forEach((n, i) => {
          n.pos = [x1 + (i % cols) * colW, y1 + Math.floor(i / cols) * rowH];
        });
      } else if (mode === "distribute") {
        // v0.1.15 修正：n=2 时按**左边界**排序，而不是中心点。
        // 中心点排序在「两个节点严重重叠」时会被宽度带偏：一个很宽的节点中心
        // 可能反而更靠右，于是「谁在左」判错，推开的反而是另一个 —— 实测间隙
        // 从 -250 变成 -450（越推越叠）。左边界是视觉上不可争辩的判据。
        // n>=3 仍用中心点排序（等距均分本来就以中心为基准）。
        const axisKey = axis === "vertical" ? 1 : 0;
        const sizeKey = axis === "vertical" ? 1 : 0;
        const two = [...nodes].sort((a, b) => {
          const la = a.pos[axisKey], lb = b.pos[axisKey];
          if (la !== lb) return la - lb;
          return String(a.id).localeCompare(String(b.id));
        });
        const sorted = two.length === 2
          ? two
          : [...nodes].sort((a, b) => axis === "vertical"
            ? (a.pos[1] + a.size[1] / 2) - (b.pos[1] + b.size[1] / 2)
            : (a.pos[0] + a.size[0] / 2) - (b.pos[0] + b.size[0] / 2));
        // n=2：旧实现在这里把两个**中心点都对齐到中点** —— 两个节点直接叠在一起。
        // 那是「均分中心」在 n=2 时的退化形式，既不是拉开也不是收紧。
        // 现在：不重叠就保持原样（不打扰用户手调的位置），重叠就按默认间隙推开。
        if (sorted.length === 2) {
          const [first, second] = sorted;
          const gapNow = axis === "vertical"
            ? second.pos[1] - (first.pos[1] + first.size[1])
            : second.pos[0] - (first.pos[0] + first.size[0]);
          if (gapNow < 0) {
            // 推开到默认间隙 40（与 grid 模式的默认值保持一致）
            const push = 40 - gapNow;
            if (axis === "vertical") second.pos[1] += push;
            else second.pos[0] += push;
          }
          void sizeKey;
        } else if (sorted.length < 2) {
          // 单个节点无可分布，保持原地（不再把它挪到包围盒中心）
          /* no-op */
        } else {
          const first = sorted[0];
          const last = sorted[sorted.length - 1];
          const from = axis === "vertical" ? first.pos[1] + first.size[1] / 2 : first.pos[0] + first.size[0] / 2;
          const to = axis === "vertical" ? last.pos[1] + last.size[1] / 2 : last.pos[0] + last.size[0] / 2;
          const step = (to - from) / (sorted.length - 1);
          sorted.forEach((n, i) => {
            const c = from + i * step;
            if (axis === "vertical") n.pos[1] = c - n.size[1] / 2;
            else n.pos[0] = c - n.size[0] / 2;
          });
        }
      } else {
        nodes.forEach((n) => {
          if (edge === "left") n.pos[0] = x1;
          else if (edge === "right") n.pos[0] = x2 - n.size[0];
          else if (edge === "top") n.pos[1] = y1;
          else if (edge === "bottom") n.pos[1] = y2 - n.size[1];
          else if (edge === "hcenter") n.pos[0] = cx - n.size[0] / 2;
          else if (edge === "vcenter") n.pos[1] = cy - n.size[1] / 2;
        });
      }
      for (const n of nodes) refitNodeGroups(graph, n);
      scheduleReport();
      return {
        moved: nodes.map((n) => String(n.id)),
        mode,
        edge: mode === "align" ? edge : null,
        axis: mode === "distribute" ? axis : null,
        cols: mode === "grid" ? cols : null,
      };
    }

    // ===== v0.1.15：布局引擎四个命令 =====
    //
    // 与 align_nodes 的分工：
    //   align_nodes  —— 「把选中的几个节点对齐/网格化」（用户已在心里选好了集合）
    //   space        —— 「精确控制间距」（拉开 / 收紧，按**边缘间隙**算，不是中心）
    //   layout_graph —— 「按依赖关系自动重排整张图」（不需要用户指定集合）
    //   inspect      —— 「量出当前干净程度」（重叠对数 / 包围盒），供收尾核对
    //   tidy         —— 「一键收拾干净」= layout_graph + 组框重排 + 去重叠

    // 按边缘间隙精确排列（拉开距离 / 收紧距离）。
    //
    // 为什么不复用 align_nodes 的 distribute：
    //   distribute 均分的是**中心点**，节点宽度不同时间隙就忽大忽小；
    //   更糟的是只有 2 个节点时它把两个中心都对齐到中点 —— 直接叠在一起，
    //   与「拉开」恰好相反。实测确认这是旧实现的行为，不是猜测。
    case "space": {
      const { nodeIds, axis = "x", gap = 80 } = payload ?? {};
      const g = Math.round(+gap);
      if (!isFinite(g)) throw new Error("space requires payload.gap as a number");
      const nodes = (Array.isArray(nodeIds) ? nodeIds : []).map((id) => graph.getNodeById(String(id))).filter(Boolean);
      if (nodes.length < 2) {
        throw new Error(`space needs at least 2 nodes, got ${nodes.length}`);
      }
      const before = countOverlaps(nodes).length;
      const order = spaceAlongAxis(nodes, axis === "y" ? "y" : "x", g);
      for (const n of nodes) refitNodeGroups(graph, n);
      scheduleReport();
      return {
        spaced: order,
        axis: axis === "y" ? "y" : "x",
        gap: g,
        overlapsBefore: before,
        overlapsAfter: countOverlaps(nodes).length,
      };
    }

    // 按依赖关系自动布局整张图（或选中的子集）。
    //
    // 算法：连线 → 有向边 → Kahn 拓扑最长路径分层 → 每层纵向堆叠、层间横向推进。
    // 层内按当前 y 排序，尽量保留作者原本的上下次序（人肉排过的顺序比 id 序更有意义）。
    case "layout_graph": {
      const { nodeIds, dir = "LR", gapX = 120, gapY = 60, maxRowHeight = 2400 } = payload ?? {};
      const ids = Array.isArray(nodeIds) ? nodeIds : null;
      const nodes = ids
        ? ids.map((id) => graph.getNodeById(String(id))).filter(Boolean)
        : (graph.nodes ?? []).slice();
      if (nodes.length === 0) throw new Error("layout_graph: no nodes on the canvas");

      const gx = Math.round(+gapX);
      const gy = Math.round(+gapY);
      const rowMax = Math.round(+maxRowHeight) || 2400;
      const horizontal = dir !== "TB";   // LR（默认）横向推进；TB 纵向推进

      const nodeSet = new Map(nodes.map((n) => [String(n.id), n]));
      const edges = nodeDependencyEdges(graph, nodeSet);
      const depth = computeLayers(nodes, edges);

      // 分层后按 depth 分桶；桶内按原 y（横向布局）或原 x（纵向布局）排序
      const buckets = new Map();
      for (const n of nodes) {
        const d = depth.get(n) ?? 0;
        if (!buckets.has(d)) buckets.set(d, []);
        buckets.get(d).push(n);
      }
      const depths = [...buckets.keys()].sort((a, b) => a - b);

      // 起点：所有节点的最小 pos，保证整体不会飞出可视区
      const originX = Math.min(...nodes.map((n) => n.pos[0]));
      const originY = Math.min(...nodes.map((n) => n.pos[1]));

      // 主轴推进位置（每层一个）
      let mainCursor = horizontal ? originX : originY;
      const overlapsBefore = countOverlaps(nodes).length;

      for (const d of depths) {
        const bucket = buckets.get(d).sort((a, b) => horizontal
          ? (a.pos[1] - b.pos[1])
          : (a.pos[0] - b.pos[0]));
        // 这一层的宽度/高度 = 该层最宽的节点（同层必须对齐才能「齐」）
        const mainSize = horizontal
          ? Math.max(...bucket.map((n) => n.size[0]))
          : Math.max(...bucket.map((n) => n.size[1]));
        let cross = horizontal ? originY : originX;
        for (const n of bucket) {
          const crossSize = horizontal ? n.size[1] : n.size[0];
          // 超长列就换行（否则一条 40 节点的链会拉成几千像素高）
          if (cross !== (horizontal ? originY : originX) && cross + crossSize > (horizontal ? originY : originX) + rowMax) {
            cross = horizontal ? originY : originX;
            mainCursor += mainSize + gx;   // 换行后这一层继续往主方向推
          }
          if (horizontal) n.pos = [mainCursor, cross];
          else n.pos = [cross, mainCursor];
          cross += crossSize + gy;
        }
        mainCursor += mainSize + gx;
      }

      for (const n of nodes) refitNodeGroups(graph, n);
      scheduleReport();
      return {
        laidOut: nodes.length,
        edges: edges.length,
        layers: depths.length,
        dir: horizontal ? "LR" : "TB",
        overlapsBefore,
        overlapsAfter: countOverlaps(nodes).length,
        bbox: nodesBBox(nodes),
      };
    }

    // 一键收拾干净：自动布局 → 组框重排 → 去重叠。
    // 与 layout_graph 的差别：tidy 不看依赖，纯按「当前阅读顺序」排成整齐网格，
    // 适合「图已经改乱了，只想快速恢复整洁」的场景。
    case "tidy": {
      const { nodeIds, cols, gap = 60, includeGroups = true } = payload ?? {};
      const ids = Array.isArray(nodeIds) ? nodeIds : null;
      const nodes = ids
        ? ids.map((id) => graph.getNodeById(String(id))).filter(Boolean)
        : (graph.nodes ?? []).slice();
      if (nodes.length === 0) throw new Error("tidy: no nodes on the canvas");
      const g = Math.round(+gap);
      const overlapsBefore = countOverlaps(nodes).length;

      // 排序：先按行（y 分带）再按列（x），保证「原来的阅读顺序」不被翻乱
      const bandH = Math.max(160, Math.round(Math.max(...nodes.map((n) => n.size[1])) * 1.6));
      const sorted = [...nodes].sort((a, b) => {
        const bandA = Math.floor(a.pos[1] / bandH);
        const bandB = Math.floor(b.pos[1] / bandH);
        if (bandA !== bandB) return bandA - bandB;
        if (a.pos[0] !== b.pos[0]) return a.pos[0] - b.pos[0];
        return String(a.id).localeCompare(String(b.id));
      });

      const n = ids && cols ? Math.max(1, Math.floor(+cols)) : Math.max(1, Math.round(Math.sqrt(sorted.length)));
      const originX = Math.min(...sorted.map((x) => x.pos[0]));
      const originY = Math.min(...sorted.map((x) => x.pos[1]));
      // 列宽按当前列最宽节点算，保持「列对齐」的视觉
      for (let i = 0; i < sorted.length; i++) {
        const r = Math.floor(i / n);
        const c = i % n;
        const rowNodes = sorted.slice(r * n, r * n + n);
        const rowColW = [];
        for (let k = 0; k < n; k++) {
          const colNodes = sorted.filter((_, j) => j % n === k);
          rowColW[k] = Math.max(200, ...colNodes.map((x) => x.size[0]));
        }
        const rowH = Math.max(...rowNodes.map((x) => x.size[1]));
        const px = originX + rowColW.slice(0, c).reduce((s, w) => s + w + g, 0);
        const py = originY + [...Array(r).keys()].reduce((acc, ri) => {
          const prevRow = sorted.slice(ri * n, ri * n + n);
          return acc + Math.max(...prevRow.map((x) => x.size[1])) + g;
        }, 0);
        void rowH;
        sorted[i].pos = [px, py];
      }

      for (const x of sorted) refitNodeGroups(graph, x);
      scheduleReport();
      return {
        tidied: sorted.length,
        cols: n,
        gap: g,
        overlapsBefore,
        overlapsAfter: countOverlaps(sorted).length,
        bbox: nodesBBox(sorted),
        includeGroups,
      };
    }

    // 体检：不改变画布，只回报「干净程度」。收尾核对用这个，别靠肉眼。
    case "inspect": {
      const nodes = (graph.nodes ?? []).slice();
      const overlaps = countOverlaps(nodes);
      const titles = nodes.map((n) => String(n.title ?? n.type ?? ""));
      const dupTitles = titles.filter((t, i) => t && titles.indexOf(t) !== i);
      return {
        nodeCount: nodes.length,
        linkCount: Object.keys(graph?.links ?? {}).length,
        groupCount: (graph?._groups ?? []).length,
        overlaps: overlaps.length,
        overlapPairs: overlaps.slice(0, 20),
        bbox: nodesBBox(nodes),
        duplicateTitles: [...new Set(dupTitles)].slice(0, 20),
      };
    }

    // M2: load a whole workflow back onto the canvas (rewrite loop).
    case "load_workflow": {
      const data = payload.workflow;
      if (!data) throw new Error("load_workflow requires payload.workflow");
      if (typeof data === "string") {
        try { payload.workflow = JSON.parse(data); } catch {
          throw new Error("payload.workflow is not valid JSON");
        }
      }
      await app.loadGraphData(payload.workflow);
      scheduleReport();
      return { loaded: true };
    }

    // M2: run the current canvas graph (queuePrompt) and report the task id.
    // `overrides` (optional) temporarily sets widget values before the graph
    // is compiled, then restores them — the canvas is left untouched, so the
    // same graph can be run repeatedly with different seeds/prompts.
    case "run": {
      if (typeof app.graphToPrompt !== "function") {
        throw new Error("this ComfyUI frontend lacks app.graphToPrompt");
      }
      const overrides = Array.isArray(payload.overrides) ? payload.overrides : [];
      // Snapshot the touched widgets so we can restore them afterwards.
      const saved = [];
      try {
        for (const o of overrides) {
          const node = graph.getNodeById(+o.nodeId);
          if (!node) throw new Error(`override node not found: ${o.nodeId}`);
          const widget = (node.widgets ?? []).find((w) => w.name === o.key);
          if (!widget) throw new Error(`override widget not found: ${o.nodeId}.${o.key}`);
          saved.push({ node, widget, prev: widget.value });
          widget.value = o.value;
        }
        const { output } = await app.graphToPrompt();
        const resp = await api.fetchApi("/prompt", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ prompt: output }),
        });
        const json = await resp.json().catch(() => null);
        if (!resp.ok) throw new Error(json?.error?.message ?? `prompt HTTP ${resp.status}`);
        return { promptId: json.prompt_id, nodeErrors: json.node_errors ?? null };
      } finally {
        // Restore regardless of outcome so the canvas is never left altered.
        for (const s of saved.reverse()) {
          s.widget.value = s.prev;
          s.node.setDirtyCanvas?.(true, true);
        }
      }
    }

    // M4: batch run — execute the graph once per override set (a parameter
    // matrix), queueing each as its own prompt. Returns the prompt ids in the
    // same order as the runs. ComfyUI executes the queue serially, so this is
    // a convenient way to sweep seeds / prompts / strengths.
    case "batch_run": {
      if (typeof app.graphToPrompt !== "function") {
        throw new Error("this ComfyUI frontend lacks app.graphToPrompt");
      }
      const runs = Array.isArray(payload.runs) ? payload.runs : [];
      if (!runs.length || runs.length > 256) throw new Error('batch_run requires 1–256 runs');
      const results = [];
      for (const run of runs ?? []) {
        if (app.graph !== graph) throw new Error(`Workflow changed during batch; already queued: ${results.length}`);
        results.push(await executeCommand('run', run));
      }
      return { queued: results.length, runs: results };
    }

    // M2: flash/highlight nodes by id (debug output).
    case "highlight": {
      const ids = Array.isArray(payload.ids) ? payload.ids : [];
      for (const id of ids) {
        const node = graph.getNodeById(+id);
        if (node && typeof node.flash === "function") node.flash();
      }
      return { highlighted: ids.map(String) };
    }

    // M3: validate — structural checks only, never submits /prompt, so a valid
    // graph is NOT queued (unlike `run`). Flags nodes with unconnected required
    // inputs so the agent can locate/fix errors without spending a generation.
    // Dynamic-slot nodes (switch / index / selector, or numbered inputs like
    // `image15`) intentionally leave trailing slots unconnected — those are
    // reported as warnings, never as errors, so debug does not false-flag them.
    case "validate": {
      const nodeErrors = {};
      const warnings = {};
      for (const node of graph?.nodes ?? []) {
        const missing = [];
        const dynamic = [];
        for (const input of node.inputs ?? []) {
          if (input.link == null && !input.optional && !input.widget) {
            const type = String(node.type ?? "");
            const isDynamicSlot = /switch|index|selector|multi/i.test(type)
              || /^(image|input|value|mask|opt|optional)\d+$/i.test(input.name);
            (isDynamicSlot ? dynamic : missing).push(
              isDynamicSlot
                ? `dynamic slot "${input.name}" unconnected (switch/index node — expected)`
                : `missing required input "${input.name}"`,
            );
          }
        }
        if (missing.length) nodeErrors[String(node.id)] = missing;
        if (dynamic.length) warnings[String(node.id)] = dynamic;
      }
      const offendingIds = Object.keys(nodeErrors);
      return { valid: offendingIds.length === 0, nodeErrors, warnings, offendingIds };
    }

    // M3: ask the frontend to re-report the current graph immediately, so
    // comfyui_read_workflow does not serve a stale cache when the page is
    // open but idle (no recent change to trigger a debounced report).
    case "refresh_report": {
      if (!await report()) throw new Error('Canvas report was not accepted. Check the bridge and graph size.');
      return { reported: true };
    }

    // v0.1.1: inject text into the canvas. Mode 2 (newClass): create a source
    // node, set its widget, optionally connect to a target input — a one-step
    // "conversation text → canvas node". Mode 1 (nodeId): write an existing
    // widget directly. Both reuse applyWidgetValue so combo validation + the
    // widget callback fire identically to set_param.
    case "inject_text": {
      const { text, nodeId, widgetKey = "text", newClass, targetId, targetSlot, sourceSlot = 0 } = payload;
      if (newClass) {
        const node = LiteGraph?.createNode?.(newClass) ?? null;
        if (!node) throw new Error(`unknown node class: ${newClass}`);
        graph.add(node);
        const widget = (node.widgets ?? []).find((w) => w.name === widgetKey);
        if (widget) applyWidgetValue(node, widget, text);
        const connected = targetId != null && targetSlot != null;
        if (connected) {
          const dst = graph.getNodeById(+targetId);
          if (!dst) throw new Error(`target node not found: ${targetId}`);
          const ok = node.connect(+sourceSlot, dst, +targetSlot);
          if (!ok) throw new Error("connection rejected by LiteGraph");
        }
        scheduleReport();
        return { nodeId: String(node.id), created: true, type: node.type, connected };
      }
      if (nodeId == null) throw new Error("inject_text requires nodeId or newClass");
      const node = graph.getNodeById(+nodeId);
      if (!node) throw new Error(`node not found: ${nodeId}`);
      const widget = (node.widgets ?? []).find((w) => w.name === widgetKey);
      if (!widget) throw new Error(`widget not found: ${widgetKey}`);
      applyWidgetValue(node, widget, text);
      scheduleReport();
      return { nodeId: String(nodeId), key: widgetKey, value: text };
    }

    // v0.1.6: clear the canvas to a blank workflow (new-workflow semantics).
    // graph.clear() is the LiteGraph-native reset; afterwards the canvas is
    // empty and ready to be built up node by node.
    case "clear": {
      graph.clear?.();
      scheduleReport();
      return { cleared: true, nodes: 0 };
    }

    // v0.1.12: probe which UI affordances exist so the agent can pick the
    // right element to drive (e.g. the New-workflow button may live in the
    // topbar, sidebar or menu depending on the frontend's current view).
    case "ui_probe": {
      const selectors = Array.isArray(payload.selectors) ? payload.selectors : [
        ".new-blank-workflow-button",
        "[aria-label*='new']",
        "[aria-label*='New']",
        "[data-testid*='workflow']",
        "[data-testid*='Workflow']",
        "button:has(> i.pi-plus)",
      ];
      const found = [];
      for (const sel of selectors) {
        try {
          const els = document.querySelectorAll(sel);
          if (els.length) {
            const first = els[0];
            found.push({
              selector: sel,
              count: els.length,
              tag: first.tagName,
              cls: String(first.className || "").slice(0, 80),
              aria: first.getAttribute("aria-label") || "",
              text: (first.textContent || "").trim().slice(0, 30),
            });
          }
        } catch {
          /* invalid selector */
        }
      }
      // Vue app chain diagnostic (which hop breaks the pinia command store).
      const rootEl = document.querySelector("#vue-app") ?? document.querySelector("#app") ?? document.body;
      const vueApp = rootEl?.__vue_app__ ?? null;
      const pinia = vueApp?.config?.globalProperties?.$pinia ?? null;
      const vue = {
        appElId: rootEl.id || rootEl.tagName,
        hasVueApp: Boolean(vueApp),
        hasPinia: Boolean(pinia),
        storeIds: pinia?._s ? Array.from(pinia._s.keys()).slice(0, 50) : null,
      };
      return { probed: selectors, found, vue };
    }

    // v0.1.12: start a brand-new workflow through the frontend's own command
    // (Comfy.NewBlankWorkflow — the sidebar/topbar "新建" action), invoked via
    // the pinia command store instead of a DOM click. Falls back to clicking
    // the topbar button when the store is unreachable.
    case "new_canvas": {
      const rootEl = document.querySelector("#vue-app") ?? document.querySelector("#app") ?? document.body;
      const pinia = rootEl.__vue_app__?.config?.globalProperties?.$pinia;
      const store = pinia?._s?.get("command");
      if (store && typeof store.execute === "function") {
        await store.execute("Comfy.NewBlankWorkflow");
        scheduleReport();
        return { triggered: true, via: "command-store" };
      }
      const btn = document.querySelector(".new-blank-workflow-button");
      if (btn && typeof btn.click === "function") {
        btn.click();
        scheduleReport();
        return { triggered: true, via: "topbar-new-button" };
      }
      throw new Error("new-blank-workflow not reachable (no command store, no button)");
    }

    // v0.1.12 (v0.1.18 增强): name / rename the active workflow directly through
    // the workflow store (no dialog). Without payload.name it reports state.
    // v0.1.18: `name` may now contain a subfolder ("01-★ 图库/我的工作流"),
    // so the agent can file workflows into a directory taxonomy instead of
    // dumping everything in the workflows root. Plain names still work.
    case "rename_workflow": {
      const rootEl = document.querySelector("#vue-app") ?? document.querySelector("#app") ?? document.body;
      const pinia = rootEl?.__vue_app__?.config?.globalProperties?.$pinia;
      const workflowStore = pinia?._s?.get("workflow");
      const workflow = workflowStore?.activeWorkflow ?? null;
      if (!workflow) throw new Error("no active workflow");
      const name = typeof payload.name === "string" ? payload.name.trim() : "";
      if (!name) {
        return {
          filename: workflow.filename ?? "",
          path: workflow.path ?? "",
          isPersisted: Boolean(workflow.isPersisted),
          isTemporary: Boolean(workflow.isTemporary),
        };
      }
      if (typeof workflowStore.renameWorkflow !== "function") {
        throw new Error("workflow store lacks renameWorkflow");
      }
      // v0.1.18: 支持相对子目录；normalizeWorkflowRelPath 统一校验越界与非法字符
      const rel = normalizeWorkflowRelPath(name, "");
      const newPath = workflowFullPath(rel);
      if (String(workflow.path) === newPath) {
        return { renamed: false, unchanged: true, filename: workflow.filename ?? "", path: newPath };
      }
      if (workflowPathExists(workflowStore, newPath)) {
        throw new Error(`workflow already exists at: ${newPath} (choose a different name/folder)`);
      }
      await workflowStore.renameWorkflow(workflow, newPath);
      scheduleReport();
      return { renamed: true, filename: rel.split("/").pop(), path: newPath, directory: rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "" };
    }

    // ── v0.1.18 新增：节点改名 ──────────────────────────────────────────────
    // 只改画布上显示的标题（node.title），不动节点类型/连线/widget，也不自动
    // 存盘（遵循插件惯例：写入类改动由 agent 显式 save_workflow 收口）。
    //
    // v0.1.19 修复（2026-12-05 真机取证）：只设 node.title 存盘会丢标题。
    // 前端序列化器（comfyui_frontend_package/static/assets/treeUtil-*.js）里有一条
    // 短路：`if (this.constructor === LGraphNode && e.lastSerialization) return
    // { ...cloneObject(e.lastSerialization), mode: t.mode, pos: t.pos }` ——
    // 普通 LGraphNode 只写回 pos 与 mode，其余字段一律从 lastSerialization
    // （加载时的原始 JSON 快照）回填。故 pos 能保存、title 被覆盖回旧值。
    // 修法：同步改写 lastSerialization.title，让反序列化基线本身就带新标题。
    case "rename_node": {
      const nodeId = payload.nodeId ?? payload.id;
      const title = typeof payload.title === "string" ? payload.title : (typeof payload.name === "string" ? payload.name : "");
      if (nodeId == null) throw new Error("rename_node requires payload.nodeId");
      if (!title.trim()) throw new Error("rename_node requires a non-empty payload.title");
      if (title.length > 120) throw new Error("node title too long (>120)");
      const node = graph.getNodeById(String(nodeId));
      if (!node) throw new Error(`node not found: ${nodeId}`);
      const before = node.title;
      node.title = title;
      // 关键：同步序列化基线，否则 save_workflow 会把 title 回退成旧值。
      // 1.61.x/1.62.x 真名是蛇形 `last_serialization`（bundle 里
      // `e.last_serialization ?? e.serialize()`），对象还可能藏在
      // `node._state.last_serialization`；旧前端用驼峰 `lastSerialization`。
      // 三处都写，兼容新旧且返回实际命中的字段清单。
      const patchedFields = [];
      const patch = (holder, key, path) => {
        try {
          const ls = holder?.[key];
          if (ls && typeof ls === "object") {
            ls.title = title;
            patchedFields.push(path);
          }
        } catch { /* 该前端没有这个字段，跳过 */ }
      };
      patch(node, "last_serialization", "last_serialization");
      patch(node._state, "last_serialization", "_state.last_serialization");
      patch(node, "lastSerialization", "lastSerialization");
      // 标记画布脏，促使前端排一次重绘（标题栏才会立刻刷成新字）。
      try { node.setDirtyCanvas?.(true, true); node.graph?.setDirtyCanvas?.(true, true); } catch { /* 可选能力 */ }
      scheduleReport();
      return {
        nodeId: String(node.id),
        before: before ?? "",
        title: node.title,
        lastSerializationPatched: patchedFields.length > 0,
        patchedFields,
      };
    }

    // ── v0.1.19 新增：快照保存（标题能真正落盘的唯一可靠路径）──────────────
    // 背景（2026-12-05 真机取证）：`save_workflow` 走前端 store 的 changeTracker，
    // 那里节点标题会被序列化器的 LGraphNode 短路覆盖回旧值（实测「布局存住了、
    // 标题丢了」）。而 `graph.serialize()` 本身是完整的 —— 它返回的 nodes[] 里
    // 就带 title（comfyui_read_workflow 的 workflow.nodes[119].title 可作铁证）。
    //
    // 所以这条命令不再借道 changeTracker：前端只负责把 graph.serialize() 的
    // 完整 JSON 交给后端，由后端直接写文件（见 __init__.py 的
    // /dsh-bridge/save-workflow）。写入目录由后端按 ComfyUI 自己的 user 规则算，
    // 前端不碰文件系统。
    case "save_workflow_snapshot": {
      const rootEl = document.querySelector("#vue-app") ?? document.querySelector("#app") ?? document.body;
      const pinia = rootEl?.__vue_app__?.config?.globalProperties?.$pinia;
      const workflowStore = pinia?._s?.get("workflow");
      const active = workflowStore?.activeWorkflow ?? null;

      const snapshot = serializeGraph(graph);
      if (!snapshot || !Array.isArray(snapshot.nodes)) {
        throw new Error("graph.serialize() returned no nodes — canvas not ready?");
      }

      // 目标路径：payload.path 优先；否则沿用当前标签的工作流路径；再否则按文件名兜底。
      let rel = typeof payload.path === "string" ? payload.path.trim() : "";
      if (!rel && active?.path) rel = String(active.path);
      if (!rel) throw new Error("save_workflow_snapshot needs payload.path (no active workflow path)");
      rel = rel.replace(/\\/g, "/");
      if (!/\.json$/i.test(rel)) rel += ".json";

      // 顶层若缺 last_node_id / last_link_id，按当前图补上，保证重开时可继续编号。
      if (snapshot.last_node_id == null) {
        snapshot.last_node_id = graph.nodes?.length ? graph.nodes[graph.nodes.length - 1].id : 0;
      }
      if (snapshot.last_link_id == null) {
        let maxLink = 0;
        for (const l of snapshot.links ?? []) if (Array.isArray(l) && l[0] > maxLink) maxLink = l[0];
        snapshot.last_link_id = maxLink;
      }

      const res = await fetch("/dsh-bridge/save-workflow", {
        method: "POST",
        headers: REPORT_HEADERS(),
        body: JSON.stringify({ path: rel, workflow: snapshot, clientId: CLIENT_ID, commandId }),
      });
      const out = await res.json().catch(() => null);
      if (!res.ok || !out?.ok) {
        throw new Error(`save-workflow failed: ${out?.error ?? res.status}`);
      }
      // 让前端知道磁盘上的内容已经更新，避免它继续显示「未保存」的脏标记。
      try { if (active?.path === rel) active.isModified = false; } catch { /* 只读属性，忽略 */ }
      scheduleReport();
      return {
        saved: true,
        path: out.path ?? rel,
        absolutePath: out.absolutePath ?? "",
        bytes: out.bytes ?? 0,
        nodeCount: out.nodeCount ?? snapshot.nodes.length,
        titlesSaved: out.titlesSaved ?? 0,
        viaSnapshot: true,
      };
    }

    // ── v0.1.18 新增：另存为新工作流（可指定子目录，体系化归类）──────────────
    // 用前端 store 的 saveAs + saveWorkflow：先把当前 activeState 新建成一个
    // 临时 workflow，再显式 save 到磁盘。与原工作流解绑（原文件不受影响）。
    case "save_workflow_as": {
      const rootEl = document.querySelector("#vue-app") ?? document.querySelector("#app") ?? document.body;
      const pinia = rootEl?.__vue_app__?.config?.globalProperties?.$pinia;
      const workflowStore = pinia?._s?.get("workflow");
      const workflow = workflowStore?.activeWorkflow ?? null;
      if (!workflow) throw new Error("no active workflow");
      if (typeof workflowStore.saveAs !== "function" || typeof workflowStore.saveWorkflow !== "function") {
        throw new Error("workflow store lacks saveAs/saveWorkflow");
      }
      const rel = normalizeWorkflowRelPath(payload.path ?? payload.name, "");
      const newPath = workflowFullPath(rel);
      if (String(workflow.path) === newPath) {
        throw new Error("save_as target equals current path — use save_workflow instead");
      }
      if (workflowPathExists(workflowStore, newPath)) {
        throw new Error(`workflow already exists at: ${newPath} (choose a different name/folder)`);
      }
      const created = workflowStore.saveAs(workflow, newPath);
      // v0.1.18 修复：saveAs 生成的对象只有 content、没有 changeTracker，
      // 直接 saveWorkflow 会报 "Cannot save a workflow before it is loaded"。
      // 前端 UI 的正道顺序是 saveAs → openWorkflow（建立 changeTracker）→ save。
      // openWorkflow 同时把新文件切成激活标签，符合「另存并切过去」的语义。
      await workflowStore.openWorkflow(created);
      await workflowStore.saveWorkflow(created);
      scheduleReport();
      return {
        saved: true,
        path: created.path ?? newPath,
        filename: created.filename ?? rel.split("/").pop(),
        directory: rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "",
        sourcePath: workflow.path ?? null,
      };
    }

    // ── v0.1.18 新增：新建命名工作流（可指定子目录，体系化归类）──────────────
    // 用 createNewTemporary(name, state) 建一个带指定路径的空白工作流并激活，
    // 保证「新建即落位」，不会先产生 Unsaved Workflow (N) 再搬。
    case "create_workflow": {
      const rootEl = document.querySelector("#vue-app") ?? document.querySelector("#app") ?? document.body;
      const pinia = rootEl?.__vue_app__?.config?.globalProperties?.$pinia;
      const workflowStore = pinia?._s?.get("workflow");
      if (!workflowStore) throw new Error("workflow store not reachable");
      if (typeof workflowStore.createNewTemporary !== "function") {
        throw new Error("workflow store lacks createNewTemporary");
      }
      const rel = normalizeWorkflowRelPath(payload.path ?? payload.name, "Unsaved Workflow.json");
      const full = workflowFullPath(rel);
      if (workflowPathExists(workflowStore, full)) {
        throw new Error(`workflow already exists at: ${full} (choose a different name/folder)`);
      }
      const created = workflowStore.createNewTemporary(rel, payload.state);
      // 激活新标签并装图，避免"建了但画布还是旧图"
      if (created && typeof workflowStore.openWorkflow === "function") {
        await workflowStore.openWorkflow(created);
      }
      const mounted = await mountWorkflowIntoCanvas(workflowStore.activeWorkflow ?? created);
      scheduleReport();
      return {
        created: true,
        path: created?.path ?? full,
        filename: created?.filename ?? rel.split("/").pop(),
        directory: rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "",
        isTemporary: Boolean(created?.isTemporary),
        ...mounted,
      };
    }

    // v0.1.12: execute any frontend command by id through the command store
    // (e.g. Comfy.SaveWorkflow / Comfy.SaveWorkflowAs), no dialog, no click.
    case "command": {
      const rootEl = document.querySelector("#vue-app") ?? document.querySelector("#app") ?? document.body;
      const pinia = rootEl?.__vue_app__?.config?.globalProperties?.$pinia;
      const store = pinia?._s?.get("command");
      const id = typeof payload.id === "string" ? payload.id : "";
      if (!id) throw new Error("command requires payload.id");
      if (!store || typeof store.execute !== "function") {
        throw new Error("command store not reachable");
      }
      await store.execute(id, payload.options);
      scheduleReport();
      return { executed: id };
    }

    // v0.1.12: persist the active workflow directly through the workflow
    // store (no dialog) — the reliable no-UI equivalent of Comfy.SaveWorkflow.
    case "save_workflow": {
      const rootEl = document.querySelector("#vue-app") ?? document.querySelector("#app") ?? document.body;
      const pinia = rootEl?.__vue_app__?.config?.globalProperties?.$pinia;
      const workflowStore = pinia?._s?.get("workflow");
      const workflow = workflowStore?.activeWorkflow ?? null;
      if (!workflow) throw new Error("no active workflow");
      if (typeof workflowStore.saveWorkflow !== "function") {
        throw new Error("workflow store lacks saveWorkflow");
      }
      await workflowStore.saveWorkflow(workflow);
      scheduleReport();
      return { saved: true, filename: workflow.filename ?? "", path: workflow.path ?? "" };
    }

    // v0.1.8: group nodes into named groups (complex-workflow organization).
    // The bridge manages membership and the bounding box itself (groupSetNodes)
    // because not every LiteGraph build ships LGraphGroup.addNode. Availability
    // varies across custom frontends, so `list` reports groupingAvailable so
    // the agent can degrade gracefully instead of hard-failing.
    case "group": {
      const { action, title, id, nodeIds } = payload ?? {};
      const groups = graph?._groups ?? null;
      if (!Array.isArray(groups)) {
        return {
          groupingAvailable: false,
          error: "this ComfyUI frontend does not expose LiteGraph groups",
        };
      }
      switch (action) {
        case "add": {
          if (!title || typeof title !== "string") throw new Error("group add requires payload.title");
          const nodeObjs = (Array.isArray(nodeIds) ? nodeIds : []).map((n) => graph.getNodeById(+n)).filter(Boolean);
          const group = new LiteGraph.LGraphGroup(title);
          if (Array.isArray(payload.bounding)) {
            group.pos = [payload.bounding[0], payload.bounding[1]];
            group.size = [payload.bounding[2], payload.bounding[3]];
          }
          groupSetNodes(group, nodeObjs, Array.isArray(payload.bounding));
          groups.push(group);
          scheduleReport();
          return { groupingAvailable: true, id: groups.indexOf(group), title: group.title, nodes: group._dshNodes.map((n) => String(n.id)) };
        }
        case "rename": {
          const g = groups[+id];
          if (!g) throw new Error(`group not found: ${id}`);
          g.title = String(title ?? g.title);
          scheduleReport();
          return { groupingAvailable: true, id: +id, title: g.title };
        }
        case "add_nodes": {
          const g = groups[+id];
          if (!g) throw new Error(`group not found: ${id}`);
          const seen = new Set((g._dshNodes ?? []).map((n) => n.id));
          const merged = (g._dshNodes ?? []).slice();
          const added = [];
          for (const n of Array.isArray(nodeIds) ? nodeIds : []) {
            const node = graph.getNodeById(+n);
            if (!node || seen.has(node.id)) continue;
            seen.add(node.id);
            merged.push(node);
            added.push(String(n));
          }
          groupSetNodes(g, merged);
          scheduleReport();
          return { groupingAvailable: true, id: +id, added };
        }
        case "remove_nodes": {
          const g = groups[+id];
          if (!g) throw new Error(`group not found: ${id}`);
          const ids = new Set((Array.isArray(nodeIds) ? nodeIds : []).map((n) => String(n)));
          const removed = [];
          groupSetNodes(g, (g._dshNodes ?? []).filter((n) => {
            if (ids.has(String(n.id))) {
              removed.push(String(n.id));
              return false;
            }
            return true;
          }));
          scheduleReport();
          return { groupingAvailable: true, id: +id, removed };
        }
        case "list": {
          return {
            groupingAvailable: true,
            groups: groups.map((g, i) => ({
              id: i,
              title: g.title ?? "",
              nodes: (g._dshNodes ?? []).map((n) => String(n.id)),
            })),
          };
        }
        default:
          throw new Error(`group action must be add|rename|add_nodes|remove_nodes|list, got ${String(action)}`);
      }
    }

    // v0.1.1: export the current canvas as API-format workflow JSON — the
    // format /prompt and comfy-cli run_workflow consume. Bridges the live
    // canvas to headless/MCP batch runs.
    case "export_api": {
      if (typeof app.graphToPrompt !== "function") {
        throw new Error("this ComfyUI frontend lacks app.graphToPrompt");
      }
      const { output } = await app.graphToPrompt();
      return { workflow: output, nodeCount: Object.keys(output || {}).length };
    }

    default:
      throw new Error(`unknown command: ${cmd}`);
  }
}

function postResult(cmdId, ok, raw) {
  const body = { id: cmdId, clientId: CLIENT_ID, ok };
  if (ok) {
    body.result = raw;
  } else {
    body.error = raw?.message ?? String(raw ?? "unknown error");
  }
  fetch(RESULT_URL, {
    method: "POST",
    headers: REPORT_HEADERS(),
    body: JSON.stringify(body),
  }).catch(() => {});
}

let initialized = false;
const watchedGraphs = new WeakSet();
const pendingGroups = new WeakMap();
app.registerExtension({
  name: "ComfyUI-DSH-Canvas",
  // 1.62 gives each workflow its own graph. Never patch the startup graph.
  beforeConfigureGraph(data, _missing, _app, context) {
    const graph = context?.graph ?? app.graph;
    if (!graph) return;
    pendingGroups.set(graph, data?.groups ?? []);
    if (!watchedGraphs.has(graph)) {
      watchedGraphs.add(graph);
      const prevOnChange = graph.onChange;
      graph.onChange = function (...args) {
        scheduleReport();
        return prevOnChange?.apply(this, args);
      };
    }
  },
  afterConfigureGraph(_missing, _app, context) {
    const graph = context?.graph ?? app.graph;
    const data = pendingGroups.get(graph);
    pendingGroups.delete(graph);
    graph?._groups?.forEach((group, i) => {
      const ids = data?.[i]?.nodes;
      if (Array.isArray(ids)) groupSetNodes(group, ids.map(id => graph.getNodeById(id)).filter(Boolean), true);
    });
    scheduleReport();
  },
  setup() {
    if (initialized) return;
    initialized = true;

    // v0.1.11: persist group membership in saved workflows — patch the group
    // serializer so member ids land in the workflow JSON next to
    // title/bounding/color, and the configure hook above restores them on load.
    resolveLiteGraph().then((LG) => {
      const proto = LG?.LGraphGroup?.prototype;
      const orig = proto?.serialize;
      if (!proto || typeof orig !== "function" || proto._dshSerializePatched) return;
      proto._dshSerializePatched = true;
      proto.serialize = function () {
        const data = orig.call(this) ?? {};
        if (Array.isArray(this._dshNodes) && this._dshNodes.length) {
          data.nodes = this._dshNodes.map((n) => n.id);
        }
        return data;
      };
    }).catch((e) => console.warn('[ComfyUI-DSH-Canvas] group serialization unavailable', e));

    // M1: listen for write commands pushed over the WebSocket.
    // Per-tab targeting (M3): when the backend names a target clientId (the
    // last one that reported), only that tab executes — several open ComfyUI
    // tabs must not each run the same command. No target = any tab may run.
    let commandQueue = Promise.resolve();
    api.addEventListener(COMMAND_EVENT, (event) => {
      const msg = event?.detail;
      if (!msg || !msg.id || !msg.cmd) return;
      if (msg.target !== CLIENT_ID) return;
      commandQueue = commandQueue.then(async () => {
        try {
          const raw = await executeCommand(msg.cmd, msg.payload ?? {}, msg.id);
          postResult(msg.id, true, raw);
        } catch (err) {
          console.error("[ComfyUI-DSH-Canvas] command failed", msg.cmd, err);
          postResult(msg.id, false, err);
        }
      });
      return commandQueue;
    });

    // v0.1.1 fix: node previews (SaveImage/PreviewImage thumbnails) sometimes
    // do not appear after a manual run inside the DSH canvas iframe, even
    // though the images land in output/. ComfyUI's own executed handler sets
    // node.imgs, but inside the nested iframe the canvas redraw (driven by
    // requestAnimationFrame) may not fire afterwards, so the preview stays
    // empty. Forcing a redraw here on every executed event closes that gap —
    // harmless when ComfyUI already redrew, and it is exactly the event the
    // README previously noted the bridge did not touch.
    api.addEventListener("executed", () => {
      try {
        app.canvas?.setDirty?.(true, true);
      } catch { /* never break the canvas over a redraw */ }
    });

    // Initial report once the canvas is ready.
    setTimeout(report, 1500);

    // ────────────────────────────────────────────────────────────────────────
    // 心跳（2026-12-02 修复：画布静止 90 秒后命令通道就断）
    //
    // 真机根因：后端 `__init__.py` L58 有 `CLIENT_TTL_SECONDS = 90`，
    // `_client_summary()` / `command()` 每次都先 `_prune_clients()`，
    // 把 `last_seen` 超过 90 秒的 clientId 从在线表里删掉。
    //
    // 而 `report()` 在此之前**只在图发生变化时**被调用（全文件 45 处
    // `scheduleReport()` 都挂在 graphChanged / 节点/连线/标签等动作上），
    // 页面打开后只 `setTimeout(report, 1500)` 报一次。
    //
    // ⇒ 只要画布静止一分半（读代码、看参数、发呆），该前端就被判为已关闭，
    //   `/dsh-bridge/command` 直接返回
    //   "no ComfyUI frontend has reported yet — open the ComfyUI page..."，
    //   所有画布工具（open_workflow / set_param / run …）全部失效。
    //   实测：updated_at 距今 404 秒，clients=0，nodes=0。
    //
    // 修法：加一个 30 秒的定时心跳，只刷新「我还活着」。30 秒 < 90 秒 TTL，
    // 留出两次容错。用 `report()` 而不是新写一个轻量请求，是为了让
    // `last_seen` 与 `_latest` 快照保持一致 —— 否则「在线但快照过期」会让
    // 另外一些判据（`isLastReporter`）读到陈旧的 client_id。
    // 页面卸载时清掉，避免 iframe 反复挂载时堆定时器。
    // ────────────────────────────────────────────────────────────────────────
    const HEARTBEAT_MS = 30000;
    let heartbeatTimer = null;
    const startHeartbeat = () => {
      if (heartbeatTimer !== null) return;
      heartbeatTimer = setInterval(() => {
        // 页面在后台时也要报，否则切走标签回来就断线
        try { report(); } catch { /* 心跳失败不能影响画布 */ }
      }, HEARTBEAT_MS);
    };
    const stopHeartbeat = () => {
      if (heartbeatTimer !== null) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    };
    startHeartbeat();
    // iframe 里桥接可能被重复 setup，先清一次再启，保证只有一个定时器
    window.addEventListener("pagehide", stopHeartbeat);
    window.addEventListener("pageshow", startHeartbeat);
    window.addEventListener("beforeunload", stopHeartbeat);
    document.addEventListener("visibilitychange", () => {
      // 从后台切回来时立刻补一次，不等下一个 30 秒
      if (!document.hidden) { try { report(); } catch { /* ignore */ } }
    });
  },
});
