window.__ModuleLoader__.load({ id: "dsh-comfyui-canvas-control", factory: (require) => {
var module = { exports: {} }; var exports = module.exports;
var React = require("react");

// settings 命名空间 = **profile 条目的 id**，不是包名。
// cordis.patch.yml 里声明的是 `- id: comfyui-canvas-control`，而包名是
// `dsh-comfyui-canvas-control`。用包名去 configForms.get() 会拿到 undefined，
// 于是 scope=null、所有设置写入退化成只写内存 —— 表现就是「点启动毫无反应」
// （host watcher 收不到 launchRequested，launchDetached 从未执行）以及
// 「改了设置不生效」。这里按 entry id 优先、包名兜底依次尝试，改名也不会失配。
var NAMESPACE = "comfyui-canvas-control";
var NAMESPACE_FALLBACKS = ["comfyui-canvas-control", "dsh-comfyui-canvas-control"];
var DEFAULT_BASE = "http://127.0.0.1:8188";
var DEFAULT_RAIL = 360;
// 2.0 双端独立版本的固定标识。2.0 不再在启动时写 pluginVersion 设置，
// 所以设置页不能依赖那个旧字段显示版本；固定标示 2.0.0。
var PLUGIN_VERSION_2 = "2.0.0";

// ── MCP 直连 URL：ComfyUI 节点自己的 HTTP 端口（baseUrl + /dsh-bridge/mcp）──
// 2.0 双端独立：ComfyUI-DSH-Canvas 节点在 ComfyUI 自己的端口上提供 Streamable
// HTTP MCP（POST），不另起 HTTP 服务。这里只拼展示地址；令牌绝不进 URL ——
// URL 会被浏览器历史、日志、分享链接留存，鉴权一律走 Authorization: Bearer 头。
// 只接受一个参数，本身就是「没有密钥入口」的静态保证。
function canvasAddress(base, port) {
  try {
    var url = new URL(base || "http://127.0.0.1:8188");
    if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) return "";
    if (port != null && port !== "") {
      if (!/^\d+$/.test(String(port)) || +port < 1 || +port > 65535) return "";
      url.port = String(port);
    }
    return url.href.replace(/\/+$/, "");
  } catch { return ""; }
}
function mcpDirectUrl(base) {
  var s = canvasAddress(base);
  return s ? s + "/dsh-bridge/mcp" : "";
}
// ── MCP 直连 URL END ──

// 本插件自己的标签（ComfyUI 画布视图）：这些标签下不启用「分屏」语义，
// 因为画布已经是全屏视图。用黑名单而非白名单，避免 DSH 改标签文案后失效。
var isPluginOwnTab = function (label) {
  var s = String(label || "").trim().toLowerCase();
  if (!s) return false; // 标签栏未渲染时按「对话」处理，宁可保留标记
  return s === "comfyui" || s === "comfyui 画布" || s === "comfyui canvas";
};
var STATE_KEY = "__dsh_comfyui_state__";

// 当前生效的 ComfyUI 地址（默认；设置行更改后由 scope 覆盖）。
var activeBase = DEFAULT_BASE;

// 内存回退设置（2026-09-24）：核心 #4587 移除客户端 settingsScope 服务后
// scope 缺失，分屏/rail 状态改用模块级内存态维持交互（页面会话内有效，
// 不跨重启持久化；host 侧无感知，画布专注标记等 host 联动降级）。
var MEMORY_STORE = { splitEnabledBySession: {}, railClosedBySession: {}, railWidth: DEFAULT_RAIL };

// 分屏开关的**自有持久层**（2026-12-05）：不能经过 ctx.configForms 的 ConfigForm —
// 那是配置表单（存 baseUrl / launchCommand / comfyuiDir 等），往里塞 UI 状态会
// 让校验/写入失败并把状态吞掉；为 null 时又退回模块级内存（不重渲染）⇒ 点按钮无反应。
// 这里用 localStorage + 模块内存双写，并额外发一次重渲染信号。
var LS_PREFIX = "dsh-comfyui-canvas-control:";
function lsGet(key, fallback) {
  try {
    var raw = window.localStorage.getItem(LS_PREFIX + key);
    if (raw == null) return fallback;
    var v = JSON.parse(raw);
    return v == null ? fallback : v;
  } catch (e) { return fallback; }
}
function lsSet(key, value) {
  try { window.localStorage.setItem(LS_PREFIX + key, JSON.stringify(value)); } catch (e) { /* 隐私模式静默降级 */ }
}
// 分屏开关（按会话）：唯一读写入口。
function splitOnGet(sessionId) {
  var map = lsGet("splitOn", MEMORY_STORE.splitEnabledBySession || {});
  return map && map[String(sessionId)] === true;
}
function splitOnSet(sessionId, on) {
  var map = lsGet("splitOn", null) || {};
  map[String(sessionId)] = !!on;
  lsSet("splitOn", map);
  MEMORY_STORE.splitEnabledBySession = map;
  MEMORY_SNAPSHOT = { value: MEMORY_STORE, writable: true };
  memoryNotify();
  // 强制重渲染：组件不一定订阅了 localStorage，用同一套 listener 唤醒它。
  try { bumpRenderTick(); } catch (e) { /* 定义在下方，首次调用时已就绪 */ }
}
// 全局重渲染信号：一个自增计数器，组件把它塞进 state 迫使重算。
var RENDER_TICK = 0;
var RENDER_TICK_LISTENERS = [];
function bumpRenderTick() {
  RENDER_TICK++;
  var copy = RENDER_TICK_LISTENERS.slice();
  for (var i = 0; i < copy.length; i++) { try { copy[i](); } catch (e) {} }
}
function renderTickSubscribe(cb) {
  RENDER_TICK_LISTENERS.push(cb);
  return function () {
    var idx = RENDER_TICK_LISTENERS.indexOf(cb);
    if (idx >= 0) RENDER_TICK_LISTENERS.splice(idx, 1);
  };
}
function renderTickSnapshot() { return RENDER_TICK; }
var MEMORY_SNAPSHOT = { value: MEMORY_STORE, writable: true };
var MEMORY_LISTENERS = [];
function memoryNotify() {
  var copy = MEMORY_LISTENERS.slice();
  for (var i = 0; i < copy.length; i++) { try { copy[i](); } catch (e) { /* listener error ignored */ } }
}
function memorySubscribe(cb) {
  MEMORY_LISTENERS.push(cb);
  return function () {
    var idx = MEMORY_LISTENERS.indexOf(cb);
    if (idx >= 0) MEMORY_LISTENERS.splice(idx, 1);
  };
}
function memorySnapshot() { return MEMORY_SNAPSHOT; }
function memorySetPath(key, value) {
  MEMORY_STORE[key] = value;
  // 换新引用（useSyncExternalStore 用 Object.is 判定变更），仅真实变更时更新。
  MEMORY_SNAPSHOT = { value: MEMORY_STORE, writable: true };
  memoryNotify();
}

// 画布 iframe 永久挂载在 body 上，从不动它：标签切换只改显隐。
// 激活时用 fixed 定位对齐视图区（含顶栏），卸载时 visibility:hidden，
// iframe 文档保持存活，切换标签/插件重载都不会重新加载 ComfyUI。
function canvasState() {
  var state = window[STATE_KEY];
  if (!state) {
    state = {};
    Object.defineProperty(window, STATE_KEY, { value: state, enumerable: false, configurable: true, writable: true });
  }
  return state;
}

// 按会话更新 activeViewBySession 映射（读-改-写整张 map，settings 写入串行安全）。
// 只改自己 sessionId 的键，其它会话不受影响 → 画布模式感知是会话隔离的。
// 上限 MAX_SESSION_VIEWS：会话销毁时不会自动清理，若不封顶 map 会无限增长
// （WKB review 实测已 7 条）。写时裁剪到「当前会话 + 最近的 N-1 条」。
var MAX_SESSION_VIEWS = 50;
function setSessionView(sc, sessionId, mode) {
  var snap = sc.getSnapshot ? sc.getSnapshot() : null;
  var value = snap && snap.value ? snap.value : {};
  var map = {};
  var current = value.activeViewBySession;
  if (current && typeof current === "object") {
    for (var k in current) map[k] = current[k];
  }
  map[String(sessionId)] = mode;
  var keys = Object.keys(map);
  if (keys.length > MAX_SESSION_VIEWS) {
    // Drop oldest keys (object string-key order = insertion order), always
    // keeping the current session.
    var keep = {};
    var currentKey = String(sessionId);
    var kept = 0;
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (k === currentKey || kept < MAX_SESSION_VIEWS - 1) {
        keep[k] = map[k];
        kept++;
      }
    }
    map = keep;
  }
  sc.set("activeViewBySession", map).catch(function () {});
}

// 注意：本插件不再注册 conversation.view 条目——会话标签栏没有 ComfyUI 标签，
// 画布只在 header 的「ComfyUI」按钮打开分屏时出现（见 ComfyUISplitToggle）。
// 这样避免标签高亮落在「对话」的困惑：分屏形态完全由 SplitToggle + 覆盖层承担。

// ── ComfyUI iframe：单实例 + 导航闸门（2026-12-05 恢复统一前台）──────────
// 缺陷 A·双实例：本插件有两个画布入口 ——
//   · 顶部标签栏 → conversation.view → CanvasTab
//   · 右上角分屏按钮 → session.header.utilities → ComfyUISplitToggle → buildCanvas
// 两处各 new 一个 iframe 指向 8188，于是同时存在两个 ComfyUI 前端：两套
// WebSocket、两个 bridge client_id 互相抢 /dsh-bridge/command 的 target，
// 操作互相干扰（用户实测）。2026-11-25 曾改为单实例后又回退，现恢复：
// 全插件只持有一个 iframe，挂在 body 上 fixed 定位；两个入口只把「矩形」交给
// 它，谁最后激活谁的位置生效。切换入口不重载文档 —— iframe 一旦从 DOM 摘除，
// 浏览上下文即销毁，所以只能固定挂 body。
// 缺陷 B·白屏/永远加载中：iframe 必须**只在确认在线时**才导航，否则 ComfyUI
// 没起时会留下浏览器连接失败页，且服务起来后没有任何人重新导航它。
// 缺陷 C·生成期闪烁：探测失败 ≠ iframe 内容失效。生成期 GPU 满载会让
// /system_stats 超过 2.5s 超时，若据此隐藏/重载画布就是「反复跳加载」。
// 修法：探测失败去抖 + 已装载过的 iframe 绝不因探测失败而隐藏。
var FRAME_NAV = { srcSet: false, base: null, loadedAt: 0 };
// 当前由哪个入口控制 iframe 的位置：null（都不显示）/ "split" / "tab"。
var COMFY_FRAME_OWNER = null;
// 设置里的 controlEmbedded 投影：false 时不再把 iframe 当画布用（见图注释）。
var canvasEmbeddedEnabled = true;

// ComfyUI 可达性：模块级单一数据源。
// 分屏层与标签层可能各有一个 CanvasStatusOverlay 同时挂载，两个探测源的结果
// 统一经过 publishComfyOnline 广播，任何消费者看到的都是同一份结论。
var comfyOnline = null;           // null=检测中 / true=在线 / false=离线
var comfyOnlineSubs = [];
// 探测失败去抖：连续 N 次失败才改判离线；成功立即生效（不引入延迟）。
var PROBE_FAIL_TOLERANCE = 3;
var probeFailStreak = 0;
function subscribeComfyOnline(cb) {
  comfyOnlineSubs.push(cb);
  // 立即回放当前结论：新挂载的状态层（分屏层 / 标签层切换时）要能马上拿到
  // 已有结论，否则会停在「检测中」直到下一次广播（而同值广播会被去重跳过）。
  try { cb(comfyOnline); } catch (e) { /* 单订阅者出错不影响其它 */ }
  return function () {
    var i = comfyOnlineSubs.indexOf(cb);
    if (i >= 0) comfyOnlineSubs.splice(i, 1);
  };
}

// 唯一广播点：探测结果先过一层去抖，再统一影响圆点、iframe 与所有订阅者。
function publishComfyOnline(v) {
  if (v === true) {
    probeFailStreak = 0;
  } else if (v === false) {
    probeFailStreak++;
    // 还没到容忍阈值就当作「抖动」，维持上一次的在线结论不动。
    if (probeFailStreak < PROBE_FAIL_TOLERANCE) return;
  }
  if (comfyOnline === v) return;   // 同值不广播，避免每 4 秒无谓重渲染
  comfyOnline = v;
  updateCanvasStatus(v);           // 顶栏圆点颜色
  applyFrameOnline(v);             // 唯一 iframe 的显隐与导航
  for (var i = 0; i < comfyOnlineSubs.length; i++) {
    try { comfyOnlineSubs[i](v); } catch (e) { /* 单订阅者出错不影响其它 */ }
  }
}

// 取唯一的 ComfyUI iframe（首次调用时创建，挂 body、fixed 定位）。
function getComfyFrame() {
  var st = canvasState();
  if (st.frame && st.frame.parentNode) return st.frame;
  var f = document.createElement("iframe");
  f.title = "ComfyUI 画布";
  f.setAttribute("allow", "clipboard-read; clipboard-write; fullscreen");
  // 不设 referrerpolicy：iframe 内请求的 Referer 本来就是 ComfyUI 自己的
  // URL（127.0.0.1:8188），不会泄漏 DSH 的 URL；显式 no-referrer 反而会
  // 让节点预览图（/view）与原生标签页行为不一致，导致预览不显示。
  f.style.cssText = [
    "position:fixed", "border:0", "display:block", "z-index:41",
    "left:0", "top:0", "width:0", "height:0",
    "background:var(--dsw-alias-bg-layer-1,#232324)",
    "visibility:hidden",
  ].join(";");
  // 真实 load 事件：用于区分「iframe 里是 ComfyUI 还是错误页」，只在调试
  // 与状态文案里用，不参与任何导航决策。
  f.addEventListener("load", function () {
    FRAME_NAV.loadedAt = Date.now();
  });
  // 先停在 about:blank：此刻 ComfyUI 多半还没起，直接导航会留下连接失败页。
  f.src = "about:blank";
  document.body.appendChild(f);
  st.frame = f;
  return f;
}

// 由激活的入口把矩形交给唯一 iframe。barH = 该入口顶栏高度（iframe 落在其下）。
// rect 为 null 表示该入口当前占不到空间（布局未就绪），此时只隐藏不移动。
// 可见性不在这里直接拍板，统一交 applyFrameOnline —— 否则「已装载的画布」
// 会被一次布局重算或一次探测抖动误隐藏，表现为闪烁。
function placeComfyFrame(owner, rect, barH) {
  var f = getComfyFrame();
  COMFY_FRAME_OWNER = owner;
  if (rect) {
    var h = Math.max(0, Number(barH) || 0);
    f.style.left = rect.left + "px";
    f.style.top = (rect.top + h) + "px";
    f.style.width = Math.max(0, rect.width) + "px";
    f.style.height = Math.max(0, rect.height - h) + "px";
  }
  // 恢复/接管时同步圆点：同值广播会被去重，若不在这里补一次，
  // 「先开标签、再开分屏」时顶栏圆点会一直停在「检测中」（无新广播触发）。
  updateCanvasStatus(comfyOnline);
  applyFrameOnline(comfyOnline);
}

// 入口卸载时交还 iframe。若已被另一入口接管则不动它（避免关分屏把画布标签也弄黑）。
function releaseComfyFrame(owner) {
  if (COMFY_FRAME_OWNER !== owner) return;
  COMFY_FRAME_OWNER = null;
  var st = canvasState();
  if (st.frame) {
    st.frame.style.visibility = "hidden";
    st.frame.style.width = "0px";
    st.frame.style.height = "0px";
  }
}

// 两个 ComfyUI URL 是否指向同一目标。空值/空白必须判 false：
// new URL("", base) 会解析成 base 本身，若不加这道闸门，about:blank 与
// 未导航状态会被判成「已指向 base」而永不导航（旧版白屏成因之一）。
function sameComfyTarget(url, base) {
  var a = String(url == null ? "" : url).trim();
  var b = String(base == null ? "" : base).trim();
  if (!a || !b) return false;
  if (a === "about:blank" || b === "about:blank") return false;
  try {
    var ua = new URL(a, b);
    var ub = new URL(b);
    return ua.origin === ub.origin
      && String(ua.pathname).replace(/\/+$/, "") === String(ub.pathname).replace(/\/+$/, "");
  } catch (e) {
    return false;
  }
}

// iframe 导航闸门：只有「目标变了 / 从未导航过 / 用户手点刷新（force）」才重设 src。
// 三者都不成立时**绝不重复导航** —— syncConfig 在启动流程里一次能触发 6+ 次，
// 无条件导航就等于画面来回跳加载。
function navigateCanvasFrame(frame, force) {
  if (!frame) return false;
  // 离线一律不导航 —— 这是「白屏 / 永远加载中」的总闸门。
  // 例外：用户手点「刷新」（force=true）时可以强制重导，即使探测刚判离线
  //（探测本身可能因超时失真，用户意图优先）。
  if (comfyOnline !== true && force !== true) return false;
  var need = force === true
    || FRAME_NAV.srcSet !== true
    || FRAME_NAV.base !== activeBase
    || !sameComfyTarget(frame.src, activeBase);
  if (!need) return false;
  FRAME_NAV.srcSet = true;
  FRAME_NAV.base = activeBase;
  frame.src = activeBase;
  return true;
}

// iframe 是否已经成功装上过 ComfyUI（导航过至少一次）。
// 决定「探测失败时要不要把画面黑掉」：装好过就绝不黑屏（见 applyFrameOnline）。
function comfyFrameLoaded() {
  return FRAME_NAV.srcSet === true;
}

// 地址真的变了（设置了新的 baseUrl / 端口）时，作废导航状态，等下次在线重导。
function resetFrameNav() {
  FRAME_NAV.srcSet = false;
  FRAME_NAV.base = null;
}

// 唯一决定 iframe 可见性的地方。被 publishComfyOnline 与 placeComfyFrame 共用，
// 保证「圆点颜色」与「画布内容」永远出自同一判据。
// 三条规则：
//   ① 没有入口在用 → 隐藏（生命周期事实，与在线状态无关）；
//   ② 在线 → 导航（幂等）并显示；
//   ③ 离线/检测中 → **只在从未成功装载时才隐藏**。
// 规则 ③ 是「生成时闪烁式跳加载」的根治：iframe 里已经装好 ComfyUI 之后，
// 一次 /system_stats 超时只该影响状态圆点颜色，绝不该把用户正在看的画布
// 黑掉再亮起来。ComfyUI 前端自己会重连 WebSocket，不需要插件替它重载或遮挡。
function applyFrameOnline(online) {
  var f = getComfyFrame();
  if (!f) return;
  // 设置里关掉「操控 DSH 内嵌画布」时，这里直接不接管：iframe 保持隐藏，
  // 画布入口由上层显示说明文案。此时仍可操控浏览器里的那份（controlBrowser）。
  if (canvasEmbeddedEnabled === false) {
    f.style.visibility = "hidden";
    return;
  }
  if (!COMFY_FRAME_OWNER) {          // ① 没有任何入口占用
    f.style.visibility = "hidden";
    return;
  }
  if (online === true) {             // ② 在线
    navigateCanvasFrame(f, false);
    f.style.visibility = "visible";
    return;
  }
  if (comfyFrameLoaded()) {          // ③ 装载过 → 不黑屏
    f.style.visibility = "visible";
    return;
  }
  // ②' 从未装载过、但已有入口占用 → **无条件导航一次**，不再等探针点头。
  // 原因（2026-12-08 实证）：探针是「浏览器能不能 fetch 到 8188」，它会被
  // CORS、页面 CSP（connect-src）、代理、以及慢启动影响；而 iframe 导航本身
  // 不受这些约束 —— 同一个 ComfyUI 放进跨源 iframe 里渲染完全正常（无头
  // Chrome 截图验证过）。把探针当导航总闸，探针一失败就永远停在 about:blank，
  // 浅色主题下就是「整片白 + 状态显示已启动」，是最难自解释的一种失败。
  // 宁可让 ComfyUI/浏览器自己显示连接错误页（可读、可点重试），也不要留白。
  navigateCanvasFrame(f, true);
  f.style.visibility = "visible";
}

function buildCanvas() {
  var outer = document.createElement("div");
  // 画布背景与对话顶栏同色（bg-layer-1），避免加载/未启动时灰一块。
  outer.style.cssText = "position:fixed;display:none;z-index:40;flex-direction:column;overflow:hidden;background:var(--dsw-alias-bg-layer-1,#232324);";

  var bar = document.createElement("div");
  bar.style.cssText = "flex:none;display:flex;align-items:center;gap:10px;padding:6px 12px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.25));font-size:13px;color:var(--dsw-alias-label-primary,#e8e8e8);background:var(--dsw-alias-bg-layer-1,#232324);";
  var title = document.createElement("strong");
  title.textContent = "ComfyUI";

  // 顶栏右侧动作组（只显示图标，hover 用 title 浮现文字，垂直居中）：
  // 状态圆点 + 「刷新画布」按钮 + 「在新标签页打开」外链图标，与标题分居两端。
  var actions = document.createElement("div");
  actions.style.cssText = "margin-left:auto;display:flex;align-items:center;gap:12px;";

  // 重启 / 关闭 ComfyUI 控制按钮（放在状态圆点前面）：点击派发自定义事件，
  // apply 里的监听器把它写进 settings（comfyControl），host watcher 执行
  // kill / restart；结果由画布的可达性探测自动反映到状态圆点。
  var controlButton = function (title, inner, action) {
    var btn = document.createElement("button");
    btn.type = "button";
    btn.title = title;
    btn.setAttribute("aria-label", title);
    btn.innerHTML = inner;
    btn.style.cssText = "background:transparent;border:none;padding:0;color:var(--dsw-alias-state-business-primary,#8ab4f8);cursor:pointer;display:inline-flex;align-items:center;";
    btn.addEventListener("click", function () {
      document.dispatchEvent(new CustomEvent("dsh-comfyui-control", { bubbles: true, detail: { action: action } }));
    });
    return btn;
  };
  var restartBtn = controlButton(
    "重启 ComfyUI（只控制本插件启动的 ComfyUI 实例；外部启动请用原启动器）",
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 2v6h-6"/><path d="M21 13a9 9 0 1 1-3-7.7L21 8"/></svg>',
    "restart"
  );
  var stopBtn = controlButton(
    "关闭 ComfyUI（只控制本插件启动的 ComfyUI 实例；外部启动请用原启动器）",
    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2v10"/><path d="M18.4 6.6a9 9 0 1 1-12.77.04"/></svg>',
    "stop"
  );

  var status = document.createElement("span");
  status.id = "dsh-comfy-status";
  status.title = "检测中…";
  status.style.cssText = "width:8px;height:8px;border-radius:50%;background:var(--dsw-alias-label-secondary,#9a9aa2);display:inline-block;flex:none;";

  // 刷新画布：强制重载唯一 iframe 一次。跨域 iframe 不能直接调
  // contentWindow.location.reload，只能重设 src；这里走 force 闸门，
  // 语义是「立即重设一次 src」，URL 保持干净的 activeBase（不带时间戳），
  // 因此不会与 syncConfig 的「同目标比较」互相打架。
  var refresh = document.createElement("button");
  refresh.type = "button";
  refresh.title = "刷新画布";
  refresh.setAttribute("aria-label", "刷新画布");
  refresh.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>';
  refresh.style.cssText = "background:transparent;border:none;padding:0;color:var(--dsw-alias-state-business-primary,#8ab4f8);cursor:pointer;display:inline-flex;align-items:center;";
  refresh.addEventListener("click", function () {
    // 2026-12-05：iframe 已改为全插件单实例。
    // 用户主动点刷新 → 允许越过「离线不导航」闸门（force=true）。
    resetFrameNav();
    navigateCanvasFrame(getComfyFrame(), true);
  });

  var link = document.createElement("a");
  link.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>';
  link.href = activeBase;
  link.target = "_blank";
  link.rel = "noreferrer";
  link.title = "在新标签页打开";
  link.style.cssText = "color:var(--dsw-alias-state-business-primary,#8ab4f8);text-decoration:none;display:inline-flex;align-items:center;";

  // 对话 rail 折叠/展开常驻图标（顶栏「在新标签页打开」后面）。
  // 点击派发自定义事件，SplitToggle 监听后切换 railClosedBySession；
  // 字形（›/‹）与 title 由 updateRailToggleIcon 随状态同步。
  // 对话 rail 折叠/展开常驻图标（顶栏「在新标签页打开」后面）。
  // 用 SVG（与刷新/外链同风格，stroke 线条、无字符基线偏移），flex 居中保证
  // 与前面 14px 图标同一水平线；字形（›/‹）由 updateRailToggleIcon 随状态切换。
  var railToggle = document.createElement("button");
  railToggle.type = "button";
  railToggle.id = "dsh-comfy-rail-toggle";
  railToggle.title = "折叠对话栏";
  railToggle.innerHTML = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>';
  railToggle.style.cssText = "background:transparent;border:none;padding:0;color:var(--dsw-alias-state-business-primary,#8ab4f8);cursor:pointer;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;";
  railToggle.addEventListener("click", function () {
    document.dispatchEvent(new CustomEvent("dsh-comfyui-toggle-rail", { bubbles: true }));
  });

  actions.appendChild(restartBtn);
  actions.appendChild(stopBtn);
  actions.appendChild(status);
  actions.appendChild(refresh);
  actions.appendChild(link);
  actions.appendChild(railToggle);
  bar.appendChild(title);
  bar.appendChild(actions);

  // 2026-12-05：容器不再持有 iframe —— 全插件只有一个 ComfyUI iframe
  // （getComfyFrame 里创建、挂 body、fixed 定位）。这里只建顶栏，位置由
  // positionSplit() → placeComfyFrame("split", rect, barH) 交给那个唯一 iframe。
  // 这样「标签栏入口 + 侧边画布按钮」不会各开一个 ComfyUI 实例互相抢 target。
  outer.appendChild(bar);
  document.body.appendChild(outer);
  return outer;
}

// 同步顶栏状态圆点（颜色 + hover 文案）。
// 2026-12-05：iframe 的显隐与导航统一交给 applyFrameOnline()，这里**只**改圆点 ——
// 圆点颜色与画布内容因此永远出自同一份在线判据（publishComfyOnline 同时调两者）。
function updateCanvasStatus(online) {
  var state = canvasState();
  var dot = state.canvas ? state.canvas.querySelector("#dsh-comfy-status") : null;
  if (!dot) return;
  if (online === true) {
    dot.style.background = "var(--dsw-alias-state-success-primary,#22c55e)";
    dot.title = "ComfyUI 运行中";
  } else if (online === false) {
    dot.style.background = "var(--dsw-alias-state-error-primary,#ef4444)";
    dot.title = "ComfyUI 未启动";
  } else {
    dot.style.background = "var(--dsw-alias-label-secondary,#9a9aa2)";
    dot.title = "检测中…";
  }
}

// 同步顶栏 rail 折叠图标字形（›=折叠对话栏 / ‹=展开）与 hover 文案。
function updateRailToggleIcon(closed) {
  var state = canvasState();
  if (!state.canvas) return;
  var btn = state.canvas.querySelector("#dsh-comfy-rail-toggle");
  if (!btn) return;
  btn.innerHTML = closed
    ? '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 18 9 12 15 6"/></svg>'
    : '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>';
  btn.title = closed ? "展开对话栏" : "折叠对话栏";
}

// 把 rail 宽度实时发布为 CSS 变量，供插件注入的 [data-*] 挤压样式引用。
// 零核心依赖：不碰任何 hash 类名，只写 html[data-dsh-split] 作用域下的变量。
function applyRailWidth(width) {
  var w = Number(width);
  if (!(w >= 120 && w <= 1200)) w = DEFAULT_RAIL;
  document.documentElement.style.setProperty("--dsh-comfyui-rail-width", w + "px");
}

// 设置导航图标（非侵入式，不改 DSH 核心）：
// DSH 0.1.x 的 settings.section 只投影 id/order/label，图标由设置壳从内置 id
// 列表里选（外部 section 落到通用齿轮）。这里仿 dsh-better-sidebar 的做法：
// 用 MutationObserver 找到「文字 == 本插件 section label」的导航按钮，打上
// 标记，再用本插件 CSS 的 SVG mask 把那个齿轮替换成 ComfyUI 方形 C 图标。
// 不碰 DSH 核心文件；dispose 时移除标记与 observer，HMR 安全。
const SETTINGS_NAV_MARKER = "data-dsh-comfyui-canvas-control-settings-nav";

// ComfyUI 方形 C 图标（两个斜切圆角块），单色 currentColor。
// URL 编码的 SVG path（viewBox 30 28 122 126），供 CSS mask 使用。
const COMFYUI_NAV_MASK = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='30 28 122 126'%3E%3Cpath fill='black' d='M88.218 35.663C83.809 37.836 81.579 41.233 79.462 49C76.672 59.236 76.92 59 68.933 59C61.118 59 56.643 60.502 53.141 64.301C50.092 67.61 36.74 113.081 37.595 117.249C38.465 121.495 41.516 123 49.254 123C57.436 123 57.918 123.669 55.621 131.853C53.473 139.511 53.541 144.274 55.829 146.345C57.426 147.791 60.77 148 82.252 148H106.847L109.959 145.381C113.987 141.991 115.125 139.591 118.435 127.5C121.512 116.26 121.09 112.745 116.453 110.982C115.032 110.442 105.847 110 96.042 110C81.448 110 78.114 109.739 77.661 108.56C77.065 107.006 85.703 75.314 87.286 73.25C87.995 72.325 93.352 71.999 107.872 71.996C134.256 71.991 134.414 71.897 139.945 52.769C145.339 34.114 145.174 33.992 114.527 34.023C95.367 34.042 90.949 34.317 88.218 35.663Z'/%3E%3C/svg%3E";

/** 注入替换设置导航图标的 CSS（隐藏核心齿轮、用 mask 画 C）。 */
function injectSettingsNavIconStyles() {
  var styleId = "dsh-comfyui-canvas-control-settings-nav-css";
  if (document.getElementById(styleId)) return;
  var style = document.createElement("style");
  style.id = styleId;
  style.textContent = [
    "[" + SETTINGS_NAV_MARKER + "] > svg:first-child { display: none; }",
    "[" + SETTINGS_NAV_MARKER + "]::before {",
    "  content: '';",
    "  flex: none;",
    "  width: 16px;",
    "  height: 16px;",
    "  background: currentColor;",
    "  -webkit-mask: url(\"" + COMFYUI_NAV_MASK + "\") center / contain no-repeat;",
    "  mask: url(\"" + COMFYUI_NAV_MASK + "\") center / contain no-repeat;",
    "}",
  ].join("\n");
  document.head.appendChild(style);
}

/**
 * 标记本插件在设置导航中的那一行（按 label 文字匹配），配合上面的 CSS
 * 把该行的核心齿轮替换成 ComfyUI C 图标。
 * @param label - locale-aware section label 解析函数。
 * @returns disposer：断开观察并移除本插件打下的所有标记。
 */
function registerSettingsNavIcon(label) {
  var disposed = false;
  var sync = function () {
    if (disposed) return;
    var current = String(label() || "").trim();
    var buttons = document.querySelectorAll('[role="dialog"] nav button');
    for (var i = 0; i < buttons.length; i++) {
      var text = (buttons[i].textContent || "").trim();
      if (current.length > 0 && text === current) {
        buttons[i].setAttribute(SETTINGS_NAV_MARKER, "");
      } else {
        buttons[i].removeAttribute(SETTINGS_NAV_MARKER);
      }
    }
  };
  sync();
  var observer = new MutationObserver(sync);
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  return function () {
    disposed = true;
    observer.disconnect();
    var marked = document.querySelectorAll("[" + SETTINGS_NAV_MARKER + "]");
    for (var i = 0; i < marked.length; i++) marked[i].removeAttribute(SETTINGS_NAV_MARKER);
  };
}

// ComfyUI 控制条：
// - 在线：不渲染任何覆盖层——状态由顶栏右侧圆点图标呈现（hover 显示
//   「ComfyUI 运行中」），画布完全可见。
// - 离线/检测中：居中启动卡片，仅覆盖画布视图区（绝对定位于 host 内），
//   不遮挡顶部会话标签栏，可正常切换会话标签。
function ComfyUIControl(props) {
  var online = props.online;
  // 离线/检测中的启动卡片仍需要这两个：starting 控制按钮文案/禁用态，
  // onStart 触发启动。
  var starting = props.starting === true;
  var onStart = props.onStart;
  // 上次启动失败的原因（host 写入 settings.launchError），启动卡片展示，
  // 避免用户只看到"正在启动…"卡死而不知道哪一步失败了。
  var error = typeof props.error === "string" && props.error ? props.error : "";

  // 在线：状态已并入顶栏圆点，这里不再渲染任何遮挡层。
  if (online === true) return null;

  // 离线/检测中：启动卡片以「嵌入面板」样式呈现——不再用深色遮罩浮在
  // 背景上，卡片直接嵌在画布区（露出外层同色背景），看起来是布局的一部分。
  var wrapStyle = {
    position: "absolute", left: 0, top: 0, right: 0, bottom: 0,
    zIndex: 79, display: "flex", alignItems: "center", justifyContent: "center",
    padding: "24px", boxSizing: "border-box",
  };
  var cardStyle = {
    width: "min(460px, 100%)", padding: "20px",
    background: "var(--dsw-alias-bg-layer-2, #1f1f23)", color: "var(--dsw-alias-label-primary, #e8e8e8)",
    border: "1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.25))",
    borderRadius: "12px", fontFamily: "inherit",
    // 内容纵向排列、全部居中：标题/说明/错误/按钮都在卡片中间，按钮与画布左右距离相等。
    display: "flex", flexDirection: "column", alignItems: "center", textAlign: "center",
  };
  var btnStyle = {
    border: "none", borderRadius: "8px", padding: "10px 18px", fontSize: "13px",
    fontWeight: "600", cursor: "pointer",
    // 外层（分屏状态层）pointerEvents:none 放行画布穿透；按钮自行恢复
    // 可点，否则启动卡永远按不动。
    pointerEvents: "auto",
    background: "var(--dsw-alias-state-business-primary, #3b82f6)", color: "#fff",
  };
  var errStyle = {
    fontSize: "12px", color: "var(--dsw-alias-state-error-primary,#ef4444)", lineHeight: 1.5, marginTop: "12px",
    wordBreak: "break-word", whiteSpace: "pre-wrap",
  };
  var detecting = online === null;
  return React.createElement("div", { style: wrapStyle },
    React.createElement("div", { style: cardStyle },
      React.createElement("div", { style: { fontSize: "14px", fontWeight: 600, marginBottom: "8px" } }, "ComfyUI 未启动"),
      React.createElement("div", { style: { fontSize: "13px", color: "var(--dsw-alias-label-secondary, #9a9aa2)", lineHeight: 1.6, marginBottom: "16px" } },
        "检测到 ComfyUI 服务未运行。点击下方按钮会用设置里的「启动命令」后台拉起 ComfyUI，启动完成后画布自动加载。"
      ),
      error ? React.createElement("div", { style: errStyle }, error) : null,
      React.createElement("button", {
        style: btnStyle, disabled: starting || detecting,
        onClick: function () { if (onStart) onStart(); },
      }, starting ? "正在启动…" : detecting ? "检测中…" : "启动 ComfyUI"),
    ),
  );
}

// 画布状态覆盖层：可达性探测 + 启动卡 + 桥接鉴权告警。
// 由分屏覆盖层（ComfyUISplitToggle 的 split-status 层）持有并渲染——
// 分屏覆盖层的 iframe 是插件直接持有的，必须自带这套状态层。
// 渲染为 absolute 填满父容器（父须 relative/fixed），在线时返回 null。
function CanvasStatusOverlay(props) {
  var scope = props.scope;
  var sessionId = props.sessionId;
  // ComfyUI 可达性检测：每隔几秒探一下。优先用正常 CORS 请求并检查 res.ok
  // （能区分"在线"和"500 报错"）；若 DSH 页面 (127.0.0.1:3080) 跨域探测
  // ComfyUI (127.0.0.1:8188) 被 CORS 拦截（抛 TypeError），回退到 mode:'no-cors'
  // 的 opaque 可达性探测——服务可达即 resolve，不可达才 reject。
  // 2026-12-05：显示值来自**共享可达性真源**，本层只负责探测与展示。
  // 分屏层与标签层可能同时挂载，两个探测源都经 publishComfyOnline 去抖 +
  // 去重后广播，因此两处看到的状态永远一致，也不会各判一套。
  var onlineState = React.useState(comfyOnline); // null=检测中, true=在线, false=离线
  var online = onlineState[0];
  var setOnline = onlineState[1];
  React.useEffect(function () {
    var stopped = false;
    var timer = null;
    var unsub = subscribeComfyOnline(function (v) { setOnline(v); });
    var probe = function () {
      fetch(activeBase + "/system_stats", { method: "GET", signal: AbortSignal.timeout(2500) })
        .then(function (res) {
          if (stopped) return;
          setStarting(false);
          publishComfyOnline(res.ok); // 200-299 → 在线；4xx/5xx → 离线（服务在但报错）
        })
        .catch(function () {
          if (stopped) return;
          // CORS 拦截（TypeError）或网络错误 → 用 no-cors 回退判断端口是否可达
          fetch(activeBase + "/system_stats", { method: "GET", mode: "no-cors", signal: AbortSignal.timeout(2500) })
            .then(function () {
              if (stopped) return;
              setStarting(false);
              publishComfyOnline(true);
            })
            .catch(function () {
              if (stopped) return;
              publishComfyOnline(false);
            });
        });
    };
    probe();
    timer = setInterval(probe, 4000);
    return function () {
      stopped = true;
      if (timer) clearInterval(timer);
      if (typeof unsub === "function") unsub();
    };
  }, []);

  // 请求 host 启动 ComfyUI（写 launchRequested=true，host watcher 负责拉起）。
  var startState = React.useState(false);
  var isStarting = startState[0];
  var setStarting = startState[1];
  // 上次启动失败的原因（host 写入 settings.launchError）。随 scope 订阅更新，
  // 启动卡片据此展示具体失败原因，而不是让用户一直停在"正在启动…"。
  var errorState = React.useState("");
  var launchError = errorState[0];
  var setLaunchError = errorState[1];
  React.useEffect(function () {
    var sc = scope;
    if (!sc || typeof sc.subscribe !== "function" || typeof sc.getSnapshot !== "function") return;
    var sync = function () {
      var snap = sc.getSnapshot();
      var v = snap && snap.value ? snap.value : {};
      setLaunchError(typeof v.launchError === "string" ? v.launchError : "");
    };
    sync();
    var unsub = sc.subscribe(sync);
    return function () { if (typeof unsub === "function") unsub(); };
  }, []);
  var requestLaunch = function () {
    var sc = scope;
    if (!sc || typeof sc.set !== "function") return;
    setStarting(true);
    sc.set("launchRequested", true).catch(function () {
      setStarting(false);
    });
  };

  // 桥接鉴权握手（画布激活时按需触发，非启动路径）：浏览器跨域读不到
  // ComfyUI 状态码（CORS），所以向 host 请求一次代理探测——写
  // probeRequested=true，host watcher 后台探测并把结果写回 bridgeProbe。
  // 这里只负责发起 + 订阅展示，全程异步，不影响任何启动流程。
  var probeState = React.useState(null); // {bridgeAuthEffective, bridgeAuthProbe, checkedAt}
  var bridgeProbe = probeState[0];
  var setBridgeProbe = probeState[1];
  var tokenSetState = React.useState(false);
  var tokenSet = tokenSetState[0];
  var setTokenSet = tokenSetState[1];
  React.useEffect(function () {
    var sc = scope;
    if (!sc) return;
    if (typeof sc.set === "function") {
      sc.set("probeRequested", true).catch(function () {});
    }
    if (typeof sc.subscribe !== "function" || typeof sc.getSnapshot !== "function") return;
    var sync = function () {
      var snap = sc.getSnapshot();
      var v = snap && snap.value ? snap.value : {};
      setBridgeProbe(v.bridgeProbe || null);
      setTokenSet(!!(v.bridgeToken));
    };
    sync();
    var unsub = sc.subscribe(sync);
    return function () { if (typeof unsub === "function") unsub(); };
  }, [sessionId]);

  // 启动超时：host 用 launchCommand 拉起 ComfyUI 通常几十秒内完成；超过
  // 45 秒仍未探测到在线就复位"正在启动…"，允许用户重试，避免永久卡死。
  React.useEffect(function () {
    if (!isStarting) return;
    var timer = setTimeout(function () {
      setStarting(false);
    }, 45000);
    return function () { clearTimeout(timer); };
  }, [isStarting]);

  // 控制条常驻：离线显示启动卡片、在线显示右上角状态提示。
  // 渲染在父容器内部（父须 position:relative/fixed），absolute 只覆盖画布区。
  var control = React.createElement(ComfyUIControl, {
    online: online, starting: isStarting, onStart: requestLaunch, error: launchError,
  });
  var children = [control];
  // 桥接鉴权告警：只有当 DSH 侧配了 token、但桥接握手显示"错误 token 也能
  // 通过"时才亮红字——真正的配置错位（ComfyUI 端没设 DSH_BRIDGE_TOKEN）。
  if (bridgeProbe && bridgeProbe.bridgeAuthEffective === false && tokenSet) {
    children.push(React.createElement("div", {
      style: {
        position: "absolute", top: "8px", left: "50%", transform: "translateX(-50%)",
        zIndex: 45, maxWidth: "86%",
        background: "color-mix(in srgb, var(--dsw-alias-state-error-primary,#f85149) 12%, transparent)",
        color: "var(--dsw-alias-state-error-primary,#f85149)",
        border: "1px solid color-mix(in srgb, var(--dsw-alias-state-error-primary,#f85149) 40%, transparent)",
        borderRadius: "6px",
        padding: "6px 12px", fontSize: "12px", lineHeight: "1.5", textAlign: "center",
      },
    }, "⚠️ 桥接鉴权未生效：ComfyUI 端可能没设 DSH_BRIDGE_TOKEN。打开设置页 → ComfyUI 画布 查看详情。"));
  }
  return React.createElement("div", { style: { position: "absolute", inset: 0 } }, children);
}

// 分屏覆盖层定位：画布 fixed 贴对话区左侧，宽 = 对话列左缘到右侧 rail 左缘，
// 高 = rail 区高度。不依赖任何核心 hash 类名，只认 data-* 锚点。
// 返回覆盖层 rect（供 React 状态层复用定位），画布不可用时返回 null。
function positionSplit(outer) {
  var scroll = document.querySelector('[data-conversation-scroll]');
  var root = scroll ? scroll.closest('[data-phase]') : null;
  if (!root || !scroll) { outer.style.display = "none"; releaseComfyFrame("split"); return null; }
  var r = root.getBoundingClientRect();
  var s = scroll.getBoundingClientRect();
  if (r.width < 8 || r.height < 8) { outer.style.display = "none"; releaseComfyFrame("split"); return null; }
  var rect = {
    left: r.left,
    top: s.top,
    width: Math.max(0, s.left - r.left),
    height: Math.max(0, s.bottom - s.top),
  };
  // 折叠对话 rail 时画布铺满整个对话列（不受右侧 rail 宽度钳制）。
  if (document.documentElement.getAttribute("data-dsh-rail-closed") === "1") {
    rect.width = Math.max(0, r.right - r.left);
  }
  outer.style.left = rect.left + "px";
  outer.style.top = rect.top + "px";
  outer.style.width = rect.width + "px";
  outer.style.height = rect.height + "px";
  outer.style.display = "flex";
  // 顶栏高度：iframe 要落在 bar 下方（bar 是 outer 的首个子元素）。
  var barEl = outer.firstElementChild;
  var barH = barEl ? barEl.offsetHeight : 31;
  placeComfyFrame("split", rect, barH);
  return rect;
}

// 分屏开关：会话标头右侧 utilities 里的按钮。开 → 画布覆盖层贴左 +
// html[data-dsh-split-on] 启用挤压样式（对话收窄为 rail 靠右）；
// 关 → 隐藏覆盖层并移除开关。状态按会话隔离存 settingsScope。
function ComfyUISplitToggle(props) {
  var sessionId = String(props.sessionId ?? "root");
  var scope = props.scope;
  var useScopeStore = scope && typeof scope.subscribe === "function" && typeof scope.getSnapshot === "function";
  var snapshot = React.useSyncExternalStore(
    function (cb) { return useScopeStore ? scope.subscribe(cb) : memorySubscribe(cb); },
    function () { return useScopeStore ? scope.getSnapshot() : memorySnapshot(); },
    function () { return useScopeStore ? scope.getSnapshot() : memorySnapshot(); },
  );
  var value = (snapshot && snapshot.value) || {};
  // 分屏开关状态来自插件自有持久层（不走 configForms）。
  var renderTick = React.useSyncExternalStore(renderTickSubscribe, renderTickSnapshot, renderTickSnapshot);
  var enabled = splitOnGet(sessionId);
  var map = lsGet("splitOn", {}) || {};   // 供 toggle() 整表写回
  var railWidth = value.railWidth != null ? Number(value.railWidth) : DEFAULT_RAIL;
  // 折叠状态（按会话隔离）：折叠时对话 rail 隐藏、画布铺满整个对话列。
  var railClosedMap = lsGet("railClosed", {}) || {};
  var railClosed = railClosedMap[String(sessionId)] === true;
  // 对话 rail 顶部横条高度：量取画布覆盖层顶栏（buildCanvas 的 bar）的真实
  // 渲染高度，保证左右两条顶栏像素级对齐。画布未建时回退 31px。
  var railHeaderHeight = 31;
  var canvasForBar = canvasState().canvas;
  if (canvasForBar && canvasForBar.firstElementChild) {
    var barH = canvasForBar.firstElementChild.offsetHeight;
    if (barH > 0) railHeaderHeight = barH;
  }
  // 分屏只在「对话」标签下生效：读核心 header 里 aria-selected 的 tab 文本
  // （中文「对话」/ 英文 Chat）。轨迹 / DeepSeek Flow / ComfyUI 标签下
  // chatTabActive=false → 分屏自动禁用（用户方案：其他标签下禁用分屏）。
  // 用 MutationObserver 跟随 tab 切换，不依赖 settings 快照时序。
  var chatTabState = React.useState(false);
  var chatTabActive = chatTabState[0];
  var setChatTabActive = chatTabState[1];
  React.useEffect(function () {
    var check = function () {
      var active = document.querySelector('[role="tab"][aria-selected="true"]');
      var label = active ? (active.textContent || "").trim() : "";
      // 对话标签判定（放宽）：只要选中标签不是本插件自己的 ComfyUI 标签，
      // 就视为对话上下文。DSH 可能改标签文案（对话/Chat/会话…），逐字匹配
      // 会让 splitActive 恒 false —— 表现为「点开关毫无反应」。
      setChatTabActive(!isPluginOwnTab(label));
    };
    check();
    var observer = typeof MutationObserver === "function"
      ? new MutationObserver(check)
      : null;
    if (observer) observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-selected"] });
    return function () { if (observer) observer.disconnect(); };
  }, []);
  // 分屏开关生效条件（2026-12-05 修正）：**只看 enabled**。
  // 本按钮注册在 conversation.session.header.utilities 槽，只在「对话」标签下渲染 —
  // 按钮可见 ⇒ 必然在对话标签下，无需再用 aria-selected 文本做二次判定。
  // 旧写法 splitActive = enabled && chatTabActive 会在标签文案变化 / 标签栏未就绪时
  // 恒为 false，表现为「点开关毫无反应」。
  var splitActive = enabled === true;
  // 画布覆盖层 rect，供 fixed 状态层（启动卡/探测/鉴权告警）定位。
  var rectState = React.useState(null);
  var rect = rectState[0];
  var setRect = rectState[1];
  // 拖拽调宽状态：rail 左缘把手按下时记录起始 X 与起始宽度。
  var dragRef = React.useRef(null);
  var startRailResize = function (e) {
    e.preventDefault();
    dragRef.current = {
      startX: e.clientX,
      startW: railWidth,
    };
    var el = e.currentTarget;
    if (el.setPointerCapture) {
      try { el.setPointerCapture(e.pointerId); } catch (err) { /* capture failed: fall back to window move */ }
    }
  };
  var moveRailResize = function (e) {
    var drag = dragRef.current;
    if (!drag) return;
    var w = drag.startW + (drag.startX - e.clientX);
    w = Math.max(120, Math.min(1200, Math.round(w)));
    if (w === drag.lastW) return;
    drag.lastW = w;
    // 即时生效（CSS 变量驱动挤压样式），并持久化 railWidth。
    applyRailWidth(w);
    if (scope && typeof scope.set === "function") {
      scope.set("railWidth", w).catch(function () { /* recover handled by scope */ });
    } else {
      memorySetPath("railWidth", w);
    }
    // 拖动中实时重算画布覆盖层与把手位置（rail 左缘随宽度变化），
    // 否则把手会停在起点，脱离 rail 边界。
    var st = canvasState();
    if (st.canvas && document.documentElement.getAttribute("data-dsh-split-on") === "1") {
      setRect(positionSplit(st.canvas));
    }
  };
  var endRailResize = function (e) {
    if (!dragRef.current) return;
    dragRef.current = null;
    var el = e.currentTarget;
    if (el.releasePointerCapture) {
      try { el.releasePointerCapture(e.pointerId); } catch (err) { /* already released */ }
    }
  };

  // 把组件的判断结果登记为全局运行时真源，供 apply() 的看门狗读取。
  // 看门狗与组件曾各读一份 settings 视图而分裂（2026-11-28 事故），
  // 现在两者共用这一个对象，从结构上消除分歧。
  globalThis.__dshComfySplitSession = sessionId;
  globalThis.__dshComfySplitRuntime = {
    enabled: enabled === true,
    chatTabActive: chatTabActive === true,
    sessionId: sessionId,
  };

  React.useEffect(function () {
    if (splitActive) {
      var state = canvasState();
      if (!state.canvas) state.canvas = buildCanvas();
      var outer = state.canvas;
      document.documentElement.setAttribute("data-dsh-split-on", "1");
      // 折叠对话 rail（画布铺满整列）。
      if (railClosed) {
        document.documentElement.setAttribute("data-dsh-rail-closed", "1");
      } else {
        document.documentElement.removeAttribute("data-dsh-rail-closed");
      }
      setRect(positionSplit(outer));
      // 画布专注模式：写入 activeViewBySession（host 端 comfyui_config 工具
      // 据此感知当前会话在画布分屏，agent 专注画布操作；按会话隔离）。
      if (scope && typeof scope.set === "function") setSessionView(scope, sessionId, "canvas");
      var observer = null;
      var onResize = function () {
        if (document.documentElement.getAttribute("data-dsh-split-on") === "1") {
          setRect(positionSplit(outer));
        }
      };
      if (typeof ResizeObserver === "function") {
        observer = new ResizeObserver(onResize);
        // 观察对话列 root 与 scrollBody：侧边栏折叠/展开会改变 root 的
        // left/宽度（scroll 尺寸可能不变，只看 scroll 会漏掉），必须两者
        // 都观察 + window resize 兜底，画布才能随主界面布局自适应。
        var root = document.querySelector('[data-phase]');
        if (root) observer.observe(root);
        var scroll = document.querySelector('[data-conversation-scroll]');
        if (scroll) observer.observe(scroll);
        window.addEventListener("resize", onResize);
      }
      return function () {
        if (observer) observer.disconnect();
        window.removeEventListener("resize", onResize);
        document.documentElement.removeAttribute("data-dsh-split-on");
        document.documentElement.removeAttribute("data-dsh-rail-closed");
        setRect(null);
        // 关闭分屏：隐藏容器顶栏 + 交还唯一 iframe。
        // 2026-12-05：iframe 已不挂在容器里（单实例、挂 body、fixed 定位），
        // 所以隐藏 outer 不会连带隐藏它，必须显式 releaseComfyFrame("split")；
        // 若此时标签入口已接管，releaseComfyFrame 会拒绝，不会误伤。
        var cv = canvasState();
        if (cv.canvas) cv.canvas.style.display = "none";
        releaseComfyFrame("split");
        if (scope && typeof scope.set === "function") setSessionView(scope, sessionId, "chat");
      };
    }
    // 非分屏态（开关关了，或不在对话标签）：确保不残留挤压样式与覆盖层，
    // 并隐藏画布容器、交还唯一 iframe（标签入口若在用它则不受影响）。
    document.documentElement.removeAttribute("data-dsh-split-on");
    document.documentElement.removeAttribute("data-dsh-rail-closed");
    setRect(null);
    var canvas = canvasState();
    if (canvas.canvas) canvas.canvas.style.display = "none";
    releaseComfyFrame("split");
  }, [enabled, railWidth, sessionId, railClosed, renderTick]);

  var toggle = function () {
    // 直接写插件自有持久层并强制重渲染；不碰 configForms（那是配置表单，
    // 塞 UI 状态会失败或静默丢弃）。
    splitOnSet(sessionId, !enabled);
  };

  var toggleRail = function () {
    var next = {};
    for (var k in railClosedMap) next[k] = railClosedMap[k];
    next[String(sessionId)] = !railClosed;
    lsSet("railClosed", next);
    MEMORY_STORE.railClosedBySession = next;
    MEMORY_SNAPSHOT = { value: MEMORY_STORE, writable: true };
    memoryNotify();
    bumpRenderTick();
  };

  // 顶栏折叠图标（buildCanvas 里 #dsh-comfy-rail-toggle）的点击事件 →
  // 切换本会话 rail 折叠状态；railClosed 变化时同步图标字形。
  React.useEffect(function () {
    updateRailToggleIcon(railClosed);
    var onToggleEvent = function () { toggleRail(); };
    document.addEventListener("dsh-comfyui-toggle-rail", onToggleEvent);
    return function () {
      document.removeEventListener("dsh-comfyui-toggle-rail", onToggleEvent);
    };
  }, [railClosed, sessionId]);

  return React.createElement(React.Fragment, null,
    React.createElement("button", {
      type: "button",
      onClick: toggle,
      title: splitActive
        ? "关闭分屏（画布 + 右侧对话）"
        : !chatTabActive
          ? "分屏仅在对话标签下可用"
          : "开启分屏（画布 + 右侧对话）",
      "aria-pressed": splitActive || undefined,
      style: {
        display: "inline-flex", alignItems: "center", gap: "6px",
        border: "none", borderRadius: "8px", padding: "4px 10px",
        fontSize: "12px", cursor: "pointer", lineHeight: "1.6",
        background: splitActive ? "var(--dsw-alias-state-business-primary,#3b82f6)" : "transparent",
        color: splitActive ? "#fff" : "var(--dsw-alias-label-secondary,#9a9aa2)",
      },
    }, React.createElement("span", {
      style: {
        width: 8, height: 8, borderRadius: "50%", flex: "none",
        background: splitActive ? "#fff" : "var(--dsw-alias-state-warn-primary,#d29922)",
      },
    }), "ComfyUI"),
    // 分屏开启：叠状态层 + 顶部横条 + 折叠/展开把手。
    // 把手始终渲染：展开态贴画布右缘（= rail 左缘）显示 ›，折叠态贴整列右缘
    // 显示 ‹——绝不能让用户找不到展开入口（此前 !railClosed 条件导致折叠后
    // 把手整体消失的死锁）。positionSplit 在折叠态已把 rect 铺满整列。
    ...(splitActive && rect
      ? [React.createElement("div", {
        key: "split-status",
        style: {
          position: "fixed",
          left: rect.left, top: rect.top,
          width: rect.width, height: rect.height,
          zIndex: 60, pointerEvents: "none",
        },
      }, React.createElement(CanvasStatusOverlay, {
        scope: scope, sessionId: sessionId,
      })),
      // 对话 rail 顶部横条（仅展开态）：贴画布右缘，与画布顶栏同高同顶。
      railClosed ? null : React.createElement("div", {
        key: "split-rail-header",
        style: {
          position: "fixed",
          left: (rect.left + rect.width) + "px",
          top: rect.top + "px",
          width: railWidth + "px",
          height: Math.max(28, railHeaderHeight) + "px",
          zIndex: 55,
          display: "flex", alignItems: "center",
          padding: "0 12px", boxSizing: "border-box",
          fontSize: 13, fontWeight: 600,
          color: "var(--dsw-alias-label-primary,#e8e8e8)",
          background: "var(--dsw-alias-bg-layer-1,#232324)",
          borderBottom: "1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.25))",
        },
      }, "对话"),
      // 拖拽调宽把手（仅展开态）：rail 左缘一条可拖竖线，按住左右拖实时改宽度。
      railClosed ? null : React.createElement("div", {
        key: "split-rail-resize",
        title: "拖拽调整对话栏宽度",
        onPointerDown: startRailResize,
        onPointerMove: moveRailResize,
        onPointerUp: endRailResize,
        onPointerCancel: endRailResize,
        style: {
          position: "fixed",
          left: (rect.left + rect.width - 4) + "px",
          top: rect.top + "px",
          width: 8, height: rect.height,
          zIndex: 72, cursor: "col-resize",
          touchAction: "none",
          background: "transparent",
          border: "none", padding: 0, margin: 0,
        },
      }),
      ]
      : []),
  );
}

// ------- M3: Settings section —— 左侧导航独立页 “ComfyUI 画布” -------

function ComfyUISettingsRow(props) {
  var scope = props.scope;
  var useScopeStore = scope && typeof scope.subscribe === "function" && typeof scope.getSnapshot === "function";
  var snapshot = React.useSyncExternalStore(
    function (cb) { return useScopeStore ? scope.subscribe(cb) : memorySubscribe(cb); },
    function () { return useScopeStore ? scope.getSnapshot() : memorySnapshot(); },
    function () { return useScopeStore ? scope.getSnapshot() : memorySnapshot(); },
  );
  var value = (snapshot && snapshot.value) || {};
  var baseUrl = typeof value.baseUrl === "string" && value.baseUrl ? value.baseUrl : DEFAULT_BASE;
  var port = value.port != null ? String(value.port) : "";
  var resolvedUrl = canvasAddress(baseUrl, port);
  var networkMode = typeof value.networkMode === "string" && value.networkMode ? value.networkMode : "loopback";
  var bridgeToken = typeof value.bridgeToken === "string" ? value.bridgeToken : "";
  var launchCommand = typeof value.launchCommand === "string" ? value.launchCommand : "";
  var comfyuiDir = typeof value.comfyuiDir === "string" ? value.comfyuiDir : "";
  var railWidth = value.railWidth != null ? Number(value.railWidth) : DEFAULT_RAIL;
  var projectDir = typeof value.projectDir === "string" ? value.projectDir : "";
  var writable = !snapshot || snapshot.writable !== false;

  var inputStyle = {
    width: "100%", boxSizing: "border-box",
    background: "var(--dsw-alias-bg-layer-2,#1f1f23)",
    color: "var(--dsw-alias-label-primary,#e8e8e8)",
    border: "1px solid var(--dsw-alias-border-l2,#3a3a40)",
    borderRadius: "6px", padding: "6px 8px",
    fontSize: "13px", fontFamily: "inherit", marginTop: "4px",
  };
  var labelStyle = { fontSize: "12px", color: "var(--dsw-alias-label-secondary,#9a9aa2)", marginTop: "10px", display: "block" };
  var rowStyle = { padding: "12px", display: "flex", flexDirection: "column", gap: "2px" };
  var titleStyle = { fontSize: "13px", fontWeight: "600", color: "var(--dsw-alias-label-primary,#e8e8e8)" };

  function setField(field, raw) {
    if (!writable) return;
    var next = raw === "" ? null : raw;
    if (scope && typeof scope.set === "function") {
      scope.set(field, next).catch(function () { /* recover handled by scope */ });
    } else {
      memorySetPath(field, next);
    }
  }

  // 插件更新按钮（2.0）：只提示到插件管理器手动更新，不再写 updateRequest
  // 触发旧的一键安装；下面只读旧 pluginUpdate 状态用来展示检查结果。
  function requestUpdate(action) {
    // 2.0：升级按钮**不再**触发旧的一键安装/覆盖写盘（那会把用户已独立安装的
    // 节点/技能一并覆盖）。统一改为提示在插件管理器里手动更新，两端各自独立。
    setMarketNote("请在左侧「插件管理器」中手动更新本插件；ComfyUI 侧的 ComfyUI-DSH-Canvas 节点与技能请分别独立更新，本按钮不会替你安装或覆盖它们。");
  }
  var upStatus = value.pluginUpdate || {};
  // 运行模式（2026-12-09）：四开关收敛成二选一。老 profile 没有 canvasMode 键时
  // 走与宿主 resolveCanvasMode 相同的折算，保证两端判断一致。
  var canvasMode = (function () {
    if (value.canvasMode === "external" || value.canvasMode === "embedded") return value.canvasMode;
    if (value.allowPluginLaunch === false) return "external";
    if (value.allowLauncherLaunch === true && value.controlEmbedded === false) return "external";
    return "embedded";
  })();
  var browserAutostart = value.browserOpenOnRestart === false ? "0" : "1";
  var browserTarget = typeof value.browserTarget === "string" ? value.browserTarget : "system";
  var browserCommand = typeof value.browserCommand === "string" ? value.browserCommand : "";
  var modeRowStyle = {
    display: "flex", alignItems: "flex-start", gap: "8px",
    fontSize: "13px", lineHeight: 1.6, cursor: writable ? "pointer" : "default",
    marginBottom: "8px", color: "var(--dsw-alias-label-primary,#e8e8e8)",
  };
  var modeDescStyle = {
    display: "block", fontSize: "12px", lineHeight: 1.5, marginTop: "2px",
    color: "var(--dsw-alias-label-secondary,#9a9aa2)",
  };
  var noteState = React.useState("");
  var marketNote = noteState[0];
  var setMarketNote = noteState[1];
  var btnRowStyle = {
    border: "1px solid var(--dsw-alias-border-l2,#3a3a40)",
    borderRadius: "6px", padding: "6px 12px",
    fontSize: "12px", cursor: "pointer",
    background: "transparent",
    color: "var(--dsw-alias-label-primary,#e8e8e8)",
  };

  // 桥接鉴权握手（非启动路径）：设置页打开 / token 变化时向 host 请求一次
  // 探测（probeRequested=true → host 后台探测 → 结果写回 bridgeProbe）。
  // host 代理是因为浏览器跨域读不到 ComfyUI 的状态码（CORS），而 host 端
  // fetch 没有此限制。这里只负责"发起请求 + 展示结果"，不阻塞任何启动流程。
  // 输入 token 时防抖 600ms，避免每个字符触发一次探测。
  React.useEffect(function () {
    if (!bridgeToken) return;
    var timer = setTimeout(function () {
      if (scope && typeof scope.set === "function") {
        scope.set("probeRequested", true).catch(function () {});
      }
    }, 600);
    return function () { clearTimeout(timer); };
  }, [bridgeToken]);
  var probe = value.bridgeProbe || {};
  var probeText = "";
  var probeColor = "var(--dsw-alias-label-secondary,#9a9aa2)";
  if (probe.bridgeAuthEffective === true) {
    probeText = "✅ 桥接鉴权已生效（错误 Token 会被拒绝）";
    probeColor = "var(--dsw-alias-state-success-primary,#3fb950)";
  } else if (probe.bridgeAuthEffective === false) {
    probeText = bridgeToken
      ? "⚠️ 桥接鉴权未生效：ComfyUI 端可能没设 DSH_BRIDGE_TOKEN（检查启动器）"
      : "ℹ️ 未配置桥接 Token —— 桥接不鉴权（ComfyUI 默认信任模型）";
    probeColor = bridgeToken
      ? "var(--dsw-alias-state-error-primary,#f85149)"
      : "var(--dsw-alias-state-warn-primary,#d29922)";
  }

  return React.createElement("div", { style: rowStyle },
    React.createElement("div", { style: titleStyle }, "ComfyUI 画布"),
    React.createElement("label", { style: labelStyle }, "ComfyUI 地址"),
    React.createElement("input", {
      style: inputStyle, value: baseUrl, disabled: !writable,
      spellCheck: false, placeholder: DEFAULT_BASE,
      onChange: function (e) { setField("baseUrl", e.target.value); },
    }),
    // MCP 直连地址（2.0）：ComfyUI-DSH-Canvas 节点在 ComfyUI 自己的端口上提供
    // Streamable HTTP MCP。只读展示，适用于可访问本机回环地址的客户端。
    React.createElement("label", { style: labelStyle }, "MCP 直连 URL（ComfyUI 节点提供，只读；密钥不要写进 URL）"),
    React.createElement("input", {
      style: inputStyle, value: resolvedUrl ? mcpDirectUrl(resolvedUrl) : "请检查地址和端口", readOnly: true,
      spellCheck: false, onFocus: function (e) { if (e && e.target && e.target.select) e.target.select(); },
    }),
    React.createElement("div", { style: { fontSize: "12px", color: "var(--dsw-alias-label-secondary,#9a9aa2)", lineHeight: 1.5, marginTop: "4px" } },
      "若节点设置了 DSH_BRIDGE_TOKEN，请在客户端的鉴权头里填 Authorization: Bearer <token>；不要把 token 拼在地址后面。"
    ),
    React.createElement("label", { style: labelStyle }, "端口（可选，留空用地址里的）"),
    React.createElement("input", {
      style: inputStyle, value: port, disabled: !writable,
      spellCheck: false, placeholder: "8188",
      onChange: function (e) { setField("port", e.target.value === "" ? "" : Number(e.target.value)); },
    }),
    React.createElement("label", { style: labelStyle }, "网络模式（2.0 节点仅接受本机回环；不开放局域网或公网端口）"),
    React.createElement("select", {
      style: inputStyle, value: networkMode, disabled: !writable,
      onChange: function (e) { setField("networkMode", e.target.value); },
    },
      React.createElement("option", { value: "loopback" }, "本地回环 (127.0.0.1)"),
      React.createElement("option", { value: "lan" }, "局域网"),
      React.createElement("option", { value: "cloud-selfhosted" }, "云端自部署"),
      React.createElement("option", { value: "saas" }, "托管 SaaS"),
    ),
    React.createElement("label", { style: labelStyle }, "桥接 Token（可选，与 ComfyUI 端 DSH_BRIDGE_TOKEN 一致，留空不鉴权）"),
    React.createElement("input", {
      style: inputStyle, value: bridgeToken, disabled: !writable,
      type: "password", spellCheck: false, autoComplete: "off",
      placeholder: "留空 = 关闭鉴权（同 ComfyUI 默认信任模型）",
      onChange: function (e) { setField("bridgeToken", e.target.value); },
    }),
    React.createElement("label", { style: labelStyle }, "启动命令（启动按钮 / agent 自启）"),
    React.createElement("input", {
      style: inputStyle, value: launchCommand, disabled: !writable,
      spellCheck: false, placeholder: "例如 ComfyUI启动器.bat",
      onChange: function (e) { setField("launchCommand", e.target.value); },
    }),
    React.createElement("label", { style: labelStyle }, "ComfyUI 安装目录（升级 / 启动用，留空则用环境变量）"),
    React.createElement("input", {
      style: inputStyle, value: comfyuiDir, disabled: !writable,
      spellCheck: false, placeholder: "例如 C:\\path\\to\\ComfyUI",
      onChange: function (e) { setField("comfyuiDir", e.target.value); },
    }),
    React.createElement("label", { style: labelStyle }, "项目目录（输出/导出/溯源默认落此；留空用 <工作区>/projects）"),
    React.createElement("input", {
      style: inputStyle, value: projectDir, disabled: !writable,
      spellCheck: false, placeholder: "例如 D:\\AI-Projects（留空 = 工作区 projects/）",
      onChange: function (e) { setField("projectDir", e.target.value); },
    }),
    React.createElement("label", { style: labelStyle }, "右侧面板宽度 (px)（画布宽度 = 总宽 − 右侧面板）"),
    React.createElement("input", {
      style: inputStyle, value: String(railWidth), disabled: !writable,
      type: "number", min: 120, max: 1200, step: 10,
      onChange: function (e) { setField("railWidth", Number(e.target.value)); },
    }),
    React.createElement("div", {
      style: {
        marginTop: "14px", paddingTop: "12px",
        borderTop: "1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.25))",
      },
    },
      React.createElement("div", { style: { fontSize: "13px", fontWeight: "600", marginBottom: "6px",
        color: "var(--dsw-alias-label-primary,#e8e8e8)" } }, "运行模式"),
      React.createElement("label", { style: modeRowStyle },
        React.createElement("input", {
          type: "radio", name: "comfyui-canvas-mode", checked: canvasMode === "embedded",
          disabled: !writable,
          onChange: function () { setField("canvasMode", "embedded"); },
        }),
        React.createElement("span", null,
          React.createElement("b", null, "内嵌模式"),
          React.createElement("span", { style: modeDescStyle },
            "画布只在本插件的画布页里显示，不会额外打开浏览器窗口。插件负责启动 / 重启 ComfyUI。")
        )
      ),
      React.createElement("label", { style: modeRowStyle },
        React.createElement("input", {
          type: "radio", name: "comfyui-canvas-mode", checked: canvasMode === "external",
          disabled: !writable,
          onChange: function () { setField("canvasMode", "external"); },
        }),
        React.createElement("span", null,
          React.createElement("b", null, "外部模式"),
          React.createElement("span", { style: modeDescStyle },
            "内嵌画布不显示也不加载；ComfyUI 用外部启动器或浏览器自己起，插件只连接并操控那份。")
        )
      ),
    ),
    // 独立节点安装提醒（2.0）：两端分开安装，DSH 插件不再代装 ComfyUI 节点。
    // 给出可执行的安装位置 + 重启步骤 + 未装时的体检办法，纯静态文本，
    // 不触发任何安装/写盘动作。
    React.createElement("div", {
      style: {
        marginTop: "14px", paddingTop: "12px",
        borderTop: "1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.25))",
      },
    },
      React.createElement("div", { style: { fontSize: "13px", fontWeight: "600", marginBottom: "6px",
        color: "var(--dsw-alias-label-primary,#e8e8e8)" } }, "独立节点（ComfyUI-DSH-Canvas）"),
      React.createElement("div", { style: { fontSize: "12px", color: "var(--dsw-alias-label-secondary,#9a9aa2)", lineHeight: 1.6 } },
        "MCP 直连与活画布操控由 ComfyUI 侧的独立节点提供，需单独安装：把包里的 ComfyUI-DSH-Canvas 目录放进 ComfyUI 的 custom_nodes/，重启 ComfyUI，并打开一次 ComfyUI 页面。两端互不代装。"
      ),
      React.createElement("div", { style: { fontSize: "12px", color: "var(--dsw-alias-label-secondary,#9a9aa2)", lineHeight: 1.6, marginTop: "4px" } },
        "未装指引：若访问 " + (resolvedUrl || DEFAULT_BASE) + "/dsh-bridge/info 返回 404，请检查 custom_nodes/ComfyUI-DSH-Canvas 是否存在并重启 ComfyUI（GET /dsh-bridge/info 可作体检）。"
      )
    ),
    canvasMode === "external" ? React.createElement("div", {
      style: { marginTop: "8px", paddingLeft: "22px" },
    },
      React.createElement("label", { style: labelStyle }, "重启 / 启动后自动打开浏览器"),
      React.createElement("select", {
        style: inputStyle, value: browserAutostart, disabled: !writable,
        onChange: function (e) { setField("browserOpenOnRestart", e.target.value === "1"); },
      },
        React.createElement("option", { value: "1" }, "是"),
        React.createElement("option", { value: "0" }, "否（只起服务，不弹窗口）"),
      ),
      React.createElement("label", { style: labelStyle }, "用哪个浏览器打开"),
      React.createElement("select", {
        style: inputStyle, value: browserTarget, disabled: !writable || browserAutostart === "0",
        onChange: function (e) { setField("browserTarget", e.target.value); },
      },
        React.createElement("option", { value: "system" }, "系统默认浏览器"),
        React.createElement("option", { value: "custom" }, "自定义命令"),
        React.createElement("option", { value: "none" }, "不打开"),
      ),
      browserTarget === "custom" && browserAutostart !== "0" ? React.createElement("div", null,
        React.createElement("label", { style: labelStyle }, "自定义命令（可用 {url} 占位符，留空则把地址追加到末尾）"),
        React.createElement("input", {
          style: inputStyle, value: browserCommand, disabled: !writable,
          spellCheck: false,
          placeholder: '例如 "C:\\Program Files\\Mozilla Firefox\\firefox.exe" -new-window {url}',
          onChange: function (e) { setField("browserCommand", e.target.value); },
        })
      ) : null,
    ) : null,
    probeText ? React.createElement("div", {
      style: { fontSize: "12px", color: probeColor, marginTop: "10px", lineHeight: "1.5" },
    }, probeText) : null,
    React.createElement("div", {
      style: {
        marginTop: "14px", paddingTop: "12px",
        borderTop: "1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.25))",
        display: "flex", flexDirection: "column", gap: "8px", alignItems: "flex-start",
      },
    },
      React.createElement("div", { style: { fontSize: "13px", fontWeight: "600", color: "var(--dsw-alias-label-primary,#e8e8e8)" } }, "插件版本与更新"),
      React.createElement("div", { style: { fontSize: "12px", color: "var(--dsw-alias-label-secondary,#9a9aa2)", lineHeight: 1.5 } },
        "当前版本 v" + PLUGIN_VERSION_2 + "（双端独立版；2.0 不再写入旧版 pluginVersion 设置）" +
        (upStatus.latestVersion ? " · 最新 v" + upStatus.latestVersion : "")
      ),
      upStatus.status && upStatus.status !== "idle" ? React.createElement("div", {
        style: {
          fontSize: "12px", lineHeight: 1.5, whiteSpace: "pre-wrap",
          color: upStatus.status === "error"
            ? "var(--dsw-alias-state-error-primary,#f85149)"
            : upStatus.status === "available"
              ? "var(--dsw-alias-state-warn-primary,#d29922)"
              : "var(--dsw-alias-label-secondary,#9a9aa2)",
        },
      }, upStatus.message || "") : null,
      upStatus.status === "done" ? React.createElement("div", {
        style: { fontSize: "12px", color: "var(--dsw-alias-state-warn-primary,#d29922)", lineHeight: 1.5 },
      }, "⚠️ 重启 DSH 后更新才会生效") : null,
      React.createElement("button", {
        type: "button",
        disabled: !writable || upStatus.status === "checking" || upStatus.status === "updating",
        onClick: function () { requestUpdate("check"); },
        style: btnRowStyle,
      }, upStatus.status === "checking" ? "检测中…" : "检查更新"),
      upStatus.status === "available" ? React.createElement("button", {
        type: "button",
        disabled: !writable || upStatus.status === "updating",
        // 2.0：只提示去插件管理器手动更新，不再写 updateRequest 触发旧的一键安装。
        onClick: function () { requestUpdate("update"); },
        style: Object.assign({}, btnRowStyle, {
          background: "var(--dsw-alias-state-business-primary,#3b82f6)", color: "#fff",
        }),
      }, "前往插件管理器更新") : null,
      marketNote ? React.createElement("div", {
        style: { fontSize: "12px", color: "var(--dsw-alias-state-warn-primary,#d29922)", lineHeight: 1.5, whiteSpace: "pre-wrap" },
      }, marketNote) : null,
    ),
  );
}

// ComfyUI 独立标签视图：conversation.view 里的画布入口。
// 2026-12-05 重构：本组件**不再自建 iframe**。全插件只有 getComfyFrame() 那
// 一个 iframe（挂 body、fixed 定位），标签入口与侧边画布入口共享它 ——
// 这正是修掉「两个入口各开一个 ComfyUI 实例、互相抢 bridge target」的关键。
// 容器（outer）只剩顶栏，负责把自身矩形通过 placeComfyFrame("tab", …) 交给
// 那个唯一 iframe；切入/切出只改位置与显隐，浏览上下文永不销毁。
var TAB_CANVAS = null;

function CanvasTab(props) {
  var scope = props.scope;
  var hostRef = React.useRef(null);
  React.useEffect(function () {
    var host = hostRef.current;
    if (!host) return;
    var bar, outer;
    if (!TAB_CANVAS) {
      outer = document.createElement("div");
      outer.style.cssText = "position:fixed;display:none;z-index:40;flex-direction:column;overflow:hidden;background:var(--dsw-alias-bg-layer-1,#232324);";
      bar = document.createElement("div");
      bar.style.cssText = "flex:none;display:flex;align-items:center;gap:12px;padding:0 12px;height:34px;background:var(--dsw-alias-bg-layer-1,#232324);border-bottom:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.25));font-size:13px;";
      var title = document.createElement("strong");
      title.textContent = "ComfyUI";
      bar.appendChild(title);
      var actionBtn = function (label, action) {
        var btn = document.createElement("button");
        btn.type = "button";
        btn.textContent = label;
        btn.title = label;
        btn.setAttribute("aria-label", label);
        btn.style.cssText = "background:transparent;border:none;color:var(--dsw-alias-state-business-primary,#8ab4f8);cursor:pointer;font-size:12px;padding:2px 6px;";
        btn.addEventListener("click", function () {
          document.dispatchEvent(new CustomEvent("dsh-comfyui-control", { bubbles: true, detail: { action: action } }));
        });
        return btn;
      };
      var refreshBtn = document.createElement("button");
      refreshBtn.type = "button";
      refreshBtn.textContent = "刷新";
      refreshBtn.title = "刷新画布";
      refreshBtn.setAttribute("aria-label", "刷新画布");
      refreshBtn.style.cssText = "background:transparent;border:none;color:var(--dsw-alias-state-business-primary,#8ab4f8);cursor:pointer;font-size:12px;padding:2px 6px;";
      refreshBtn.addEventListener("click", function () {
        // 用户主动刷新 → 越过「离线不导航」闸门强导一次（URL 仍是干净的 base）。
        resetFrameNav();
        navigateCanvasFrame(getComfyFrame(), true);
      });
      var right = document.createElement("div");
      right.style.cssText = "margin-left:auto;display:flex;align-items:center;gap:8px;";
      right.appendChild(refreshBtn);
      right.appendChild(actionBtn("重启", "restart"));
      right.appendChild(actionBtn("关闭", "stop"));
      bar.appendChild(right);
      outer.appendChild(bar);
      document.body.appendChild(outer);
      TAB_CANVAS = { outer: outer, bar: bar };
    } else {
      outer = TAB_CANVAS.outer;
      bar = TAB_CANVAS.bar;
    }
    var fit = function () {
      var h = hostRef.current;
      if (!h) return;
      var r = h.getBoundingClientRect();
      outer.style.left = r.left + "px";
      outer.style.top = r.top + "px";
      outer.style.width = r.width + "px";
      outer.style.height = r.height + "px";
      var barH = bar ? bar.offsetHeight : 34;
      placeComfyFrame("tab", { left: r.left, top: r.top, width: r.width, height: r.height }, barH);
    };
    outer.style.display = "flex";
    fit();
    // 打开画布标签时立刻对齐一次在线态（不等下一次定时探测）：
    // 在线则装载并显示，离线则保持隐藏（iframe 里仍是 about:blank，不是错误页）。
    // 复用 hash 时它可能正被分屏入口占用 —— placeComfyFrame 会改归属为 "tab"，
    // 因此这里必须先 fit() 定位再对齐在线态。
    applyFrameOnline(comfyOnline);
    // 画布专注模式：告知 host 本会话正在画布标签（comfyui_config 按会话读取，
    // agent 据此知道你在画布开工；按会话隔离，卸载时写回 chat）。
    if (scope && typeof scope.set === "function" && props.sessionId) {
      setSessionView(scope, String(props.sessionId), "canvas");
    }
    // settings 变更（含 baseUrl/端口改动）只做一件事：地址真变了就作废导航
    // 状态，把「是否需要导航」交回统一的在线闸门。**这里绝不直接写 src** ——
    // 那正是旧版「白屏 / 反复加载」的成因（离线时把 about:blank 顶成 8188）。
    var sync = function () {
      var cur = getComfyFrame();
      if (!sameComfyTarget(cur.src, activeBase)) {
        resetFrameNav();
        if (comfyOnline === true) navigateCanvasFrame(cur, false);
      }
    };
    var unsub = scope && typeof scope.subscribe === "function" ? scope.subscribe(sync) : memorySubscribe(sync);
    // 画布标签全屏：隐藏常驻 composer（见 data-dsh-comfyui-fullscreen CSS）。
    document.documentElement.setAttribute("data-dsh-comfyui-fullscreen", "1");
    var ro = typeof ResizeObserver === "function" ? new ResizeObserver(fit) : null;
    if (ro) ro.observe(host);
    window.addEventListener("resize", fit);
    return function () {
      if (typeof unsub === "function") unsub();
      if (ro) ro.disconnect();
      window.removeEventListener("resize", fit);
      document.documentElement.removeAttribute("data-dsh-comfyui-fullscreen");
      if (scope && typeof scope.set === "function" && props.sessionId) {
        setSessionView(scope, String(props.sessionId), "chat");
      }
      // 仅隐藏容器，不摘除：容器只是顶栏，唯一 iframe 挂在 body 上不受影响。
      outer.style.display = "none";
      // 交还 iframe；若此刻分屏入口已接管，releaseComfyFrame 内部会拒绝动它。
      releaseComfyFrame("tab");
    };
  }, []);
  return React.createElement("div", {
    ref: hostRef,
    style: { position: "relative", width: "100%", height: "100%", background: "var(--dsw-alias-bg-layer-1,#232324)", overflow: "hidden" },
  }, React.createElement(CanvasStatusOverlay, { scope: scope, sessionId: props.sessionId || "root" }));
}

var inject = ["slots", "configForms"];

function apply(ctx) {
  // 2026-09-25: DSH 0.1.7 新核心 — 配置经 entry Config（profile 支撑）的
  // ConfigForm 读写（ctx.configForms.get(NAMESPACE)，接口与旧 scope 一致）；
  // 缺失时回退到模块级内存存储（会话内有效）。旧 settingsScope 服务已移除。
  var configForm = null;
  if (ctx.configForms && typeof ctx.configForms.get === "function") {
    for (var ni = 0; ni < NAMESPACE_FALLBACKS.length; ni++) {
      try {
        var cand = ctx.configForms.get(NAMESPACE_FALLBACKS[ni]);
        if (cand && typeof cand.set === "function") { configForm = cand; break; }
        if (cand && !configForm) configForm = cand;
      } catch (e) { /* 该命名空间不存在，试下一个 */ }
    }
  }
  var scope = configForm && typeof configForm.subscribe === "function"
    && typeof configForm.getSnapshot === "function" ? configForm : null;
  // 画布顶栏「重启 / 关闭 ComfyUI」按钮 → 写 settings.comfyControl，
  // host watcher 执行 kill / restart（结果由可达性探测反映到状态圆点）。
  document.addEventListener("dsh-comfyui-control", function (e) {
    var action = e && e.detail && e.detail.action === "restart" ? "restart" : "stop";
    if (scope && typeof scope.set === "function") {
      scope.set("comfyControl", { requested: true, action: action }).catch(function () { /* recover handled by scope */ });
    }
  });
  // 让画布 iframe 使用设置里的地址（并跟随变更）。
  var syncConfig = function () {
    var snap = scope ? scope.getSnapshot() : memorySnapshot();
    var v = snap && snap.value;
    var base = v && typeof v.baseUrl === "string" && v.baseUrl
      ? v.baseUrl : DEFAULT_BASE;
    base = canvasAddress(base, v && v.port);
    if (!base) { resetFrameNav(); return; }
    activeBase = base;
    // 外部模式下内嵌画布**不加载**（不只是不显示）：iframe 干脆不导航，
    // 省掉一份完整的 ComfyUI 前端 + WebGL 上下文 —— 那份画布用户根本看不到，
    // 加载它纯属浪费内存和一条 WebSocket。
    canvasEmbeddedEnabled = ((function () {
      if (v && (v.canvasMode === "external" || v.canvasMode === "embedded")) return v.canvasMode;
      if (v && v.allowPluginLaunch === false) return "external";
      if (v && v.allowLauncherLaunch === true && v.controlEmbedded === false) return "external";
      return "embedded";
    })()) === "embedded";
    if (!canvasEmbeddedEnabled) resetFrameNav();
    // 2026-12-05：iframe 已是全插件单实例，统一从 getComfyFrame() 取。
    // settings 变更的唯一职责是「地址真变了就作废导航状态」，
    // 绝不在这里无条件写 src —— 那正是「白屏 / 反复加载」的成因。
    // syncConfig 在启动流程里一次能触发 6+ 次，只有 base 真变时才需要重导。
    var cf = getComfyFrame();
    if (cf && !sameComfyTarget(cf.src, base)) {
      resetFrameNav();
      if (comfyOnline === true) navigateCanvasFrame(cf, false);
    }
    var state = canvasState();
    if (state.canvas) {
      var link = state.canvas.querySelector("a");
      if (link) link.href = base;
    }
    // 实时应用右侧面板宽度（发布 CSS 变量，分屏挤压样式引用）。
    applyRailWidth(v?.railWidth != null ? v.railWidth : DEFAULT_RAIL);
  };
  if (scope) scope.subscribe(syncConfig);
  else memorySubscribe(syncConfig);

  // 全局看门狗：保证分屏标记与真实分屏态一致，杜绝 data-dsh-split-on 残留。
  // 挤压规则只在 html[data-dsh-split-on="1"] 时生效；一旦残留打上该属性，
  // 普通对话（未开分屏）也会被压成 rail 宽靠右——"左右距离变了"的根因。
  // 看门狗订阅 settings + 标签切换：只有「存在已开分屏的会话」且「当前在
  // 对话标签」才保留标记；任何其他状态一律移除（组件 effect 清理漏跑也被兜底），
  // 同时强制隐藏画布覆盖层——不隐藏的话 fixed 覆盖层会盖住对话区，
  // 表现为"关分屏后中间还是画布黑底、对话列只剩一条细线"。
  var activeTabLabel = function () {
    var tab = document.querySelector('[role="tab"][aria-selected="true"]');
    return tab ? (tab.textContent || "").trim() : "";
  };

  var enforceSplitMarker = function () {
    // 真源优先级：①组件 ComfyUISplitToggle 在其 effect 里登记的运行时真相
    // __dshComfySplitRuntime（enabled/chatTabActive/sessionId 三者合一）；
    // ②回退到 settings 快照里的「当前会话」键（旧版 anyEnabled 读「任一会话」
    // 与组件读「当前会话」分裂，是 2026-11-28 那次「只出对话条、画布空白」的
    // 根因：组件判 true、看门狗判 false，看门狗 77ms 内抹标记并隐藏画布）。
    // ── v0.1.19 修复（2026-12-05 用户可见现象）──────────────────────────
    // 现象：从 ComfyUI 标签页切回「对话」时，已开启的侧边画布不再显示，
    //       必须点右上角开关关掉、再点一次才出来。
    // 根因两条，缺一不可：
    //   ① 旧判定 `shouldSplit = rt.enabled && rt.chatTabActive` —— rt 由组件
    //      在 effect 里发布，而组件挂在「对话」标签的 slot 上、随标签挂载/卸载。
    //      切回对话的瞬间看门狗可能先跑，读到的是**上一次发布**的
    //      chatTabActive=false，于是误判「不该分屏」。
    //   ② `!shouldSplit` 分支只隐藏（display:none），**没有恢复分支**；
    //      而组件 effect 的依赖是 [enabled, railWidth, sessionId, railClosed,
    //      renderTick]，不含标签状态 —— 切回对话若组件未重挂或依赖未变，
    //      effect 不重跑，画布就一直停在 none。
    // 修法：标签判定一律以 DOM 实时选中项为准（不信可能过期的 rt.chatTabActive），
    // 并补上 shouldSplit 时的恢复分支（重打标记 + positionSplit 重新定位显示）。
    var rt = globalThis.__dshComfySplitRuntime;
    var liveLabel = activeTabLabel();
    var onPluginTab = isPluginOwnTab(liveLabel);
    var curEnabled;
    if (rt && Object.prototype.hasOwnProperty.call(rt, "enabled")) {
      curEnabled = rt.enabled === true;
    } else {
      var snap = scope ? scope.getSnapshot() : memorySnapshot();
      var v = snap && snap.value ? snap.value : {};
      var map = v.splitEnabledBySession || {};
      var probeSession = globalThis.__dshComfySplitSession || "";
      curEnabled = probeSession
        ? map[probeSession] === true
        : Object.keys(map).some(function (k) { return map[k] === true; });
    }
    var shouldSplit = curEnabled && !onPluginTab;
    // 核心对话列宽度手柄（.widthHandle / data-width-handle）在分屏下必须
    // 强制隐藏：它按对话列宽度计算绝对位置，分屏挤压后位置乱跳，可能落到
    // 画布上或输入框上。JS 直接改内联样式，不依赖 CSS 注入时序；分屏关闭
    // 时恢复空值（CSS module 控制其平时显隐），普通对话不受影响。
    var handles = document.querySelectorAll('[data-width-handle]');
    for (var i = 0; i < handles.length; i++) {
      if (shouldSplit) {
        handles[i].style.display = "none";
      } else {
        handles[i].style.display = "";
      }
    }
    if (shouldSplit) {
      // 恢复分支（v0.1.19 新增）：画布存在但被隐藏时，重新打标记并定位显示。
      // 这是「从 ComfyUI 标签页切回对话」的主恢复路径 —— 上一步在插件标签页
      // 把它 display:none 了，而组件 effect 未必重跑，只能由这里兜回来。
      var live = canvasState();
      if (live.canvas && live.canvas.style.display === "none") {
        if (document.documentElement.getAttribute("data-dsh-split-on") !== "1") {
          document.documentElement.setAttribute("data-dsh-split-on", "1");
        }
        // rail 折叠态从插件自有持久层恢复：positionSplit 依赖它决定画布宽度
        // （折叠时铺满整个对话列）。只按当前会话取，避免串会话。
        var railSid = String(globalThis.__dshComfySplitSession || "");
        if (railSid) {
          var railMap = lsGet("railClosed", {}) || {};
          if (railMap[railSid] === true) {
            document.documentElement.setAttribute("data-dsh-rail-closed", "1");
          }
        }
        positionSplit(live.canvas);
      }
    } else {
      document.documentElement.removeAttribute("data-dsh-split-on");
      document.documentElement.removeAttribute("data-dsh-rail-closed");
      var canvas = canvasState();
      // display:none 只隐藏容器顶栏；唯一 iframe 挂在 body 上，必须显式交还，
      // 否则关分屏后 ComfyUI 画面会残留在对话区上方（fixed 覆盖）。
      if (canvas.canvas) canvas.canvas.style.display = "none";
      releaseComfyFrame("split");
    }
  };
  var splitWatchdog = null;
  if (scope) scope.subscribe(enforceSplitMarker);
  else memorySubscribe(enforceSplitMarker);
  if (typeof MutationObserver === "function") {
    splitWatchdog = new MutationObserver(enforceSplitMarker);
    splitWatchdog.observe(
      document.body,
      { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-selected"] },
    );
  }
  // 首次立即执行一次（页面刚加载时若 settings 里残留了分屏开关，标签栏
  // 还没渲染 aria-selected，anyEnabled=true 时按保守逻辑暂不清理；真正打开
  // 对话视图后由上方订阅再次触发，两相覆盖）。
  enforceSplitMarker();
  syncConfig();

  // 窄视口自动退出分屏（验收第 6 条）：视口 < 1200px 时若存在已开分屏的
  // 会话则全部强制关闭——rail 占 360px 后画布剩余空间太小，对话被挤死。
  // 只在「宽→窄」跳变瞬间动作一次（narrowWas 记状态），拉宽后用户可再
  // 手动开；settings 写入异步，先同步清理 DOM 标记与画布，避免残留。
  var narrowQuery = typeof window.matchMedia === "function"
    ? window.matchMedia("(max-width: 1199px)")
    : null;
  var narrowWas = false;
  var onNarrow = function () {
    var now = narrowQuery ? narrowQuery.matches : (window.innerWidth < 1200);
    if (now && !narrowWas) {
      // 窄视口自动退出：状态同样写插件自有持久层（不碰 configForms）。
      var map = lsGet("splitOn", {}) || {};
      var anyEnabled = Object.keys(map).some(function (k) { return map[k] === true; });
      if (anyEnabled) {
        var cleared = {};
        for (var k in map) cleared[k] = false;
        lsSet("splitOn", cleared);
        MEMORY_STORE.splitEnabledBySession = cleared;
        MEMORY_SNAPSHOT = { value: MEMORY_STORE, writable: true };
        memoryNotify();
        bumpRenderTick();
        // 同步清理 DOM，避免 settings 异步落地前挤压样式/画布残留。
        document.documentElement.removeAttribute("data-dsh-split-on");
        document.documentElement.removeAttribute("data-dsh-rail-closed");
        var canvas = canvasState();
        if (canvas.canvas) canvas.canvas.style.display = "none";
        releaseComfyFrame("split");
        var handles = document.querySelectorAll('[data-width-handle]');
        for (var i = 0; i < handles.length; i++) handles[i].style.display = "";
      }
    }
    narrowWas = now;
  };
  if (narrowQuery && typeof narrowQuery.addEventListener === "function") {
    narrowQuery.addEventListener("change", onNarrow);
    onNarrow();
  } else {
    window.addEventListener("resize", onNarrow);
    onNarrow();
  }

  // 分屏挤压样式 + ComfyUI 画布标签全屏样式（注入一次，用 html 属性开关）：
  // 只认核心的 data-* 锚点与插件自己的 CSS 变量，不碰 hash 类名。
  // - data-dsh-split-on：scrollBody 被压成 rail 宽并靠右，composerSeat 跟随其内
  // - data-dsh-comfyui-fullscreen：ComfyUI 画布标签全屏，隐藏常驻 composer
  //   （ConversationRoot 的 composerSeat 不随视图切换消失，需插件隐藏）
  var splitStyleId = "dsh-comfyui-canvas-control-split-layout";
  if (!document.getElementById(splitStyleId)) {
    var splitStyle = document.createElement("style");
    splitStyle.id = splitStyleId;
    splitStyle.textContent = [
      'html[data-dsh-split-on="1"] [data-conversation-scroll] {',
      '  width: var(--dsh-comfyui-rail-width, 360px) !important;',
      '  margin-left: auto !important;',
      // 核心消息列/输入框宽度都读 --dsh-chat-content-width（ConversationRoot
      // 按整列计算，最低 680px）；分屏压窄后必须覆盖为 rail 宽减留白，
      // 否则 680px+ 的内容塞进窄 rail 会横向溢出出滚动条。
      '  --dsh-chat-content-width: calc(var(--dsh-comfyui-rail-width, 360px) - 32px) !important;',
      // 兜底：极端内容（超宽代码块/表格）也横向隐藏而非撑出滚动条。
      '  overflow-x: hidden !important;',
      '}',
      'html[data-dsh-split-on="1"] [data-composer-seat] {',
      '  width: var(--dsh-comfyui-rail-width, 360px) !important;',
      '  margin-left: auto !important;',
      '}',
      // 分屏 rail 收窄后隐藏 token 统计栏（StatsLine，注册在
      // conversation.composer.dock 槽）——窄 rail 里它挤占空间且难读。
      'html[data-dsh-split-on="1"] [data-slot="conversation.composer.dock"] {',
      '  display: none !important;',
      '}',
      // 分屏时隐藏核心对话列宽度调节手柄（data-width-handle，平时透明、
      // hover 高亮）——分屏 rail 宽度由插件的 railWidth 控制，核心手柄
      // 反而会落在 rail 内贴近输入框，挡交互且无意义。
      'html[data-dsh-split-on="1"] [data-width-handle] {',
      '  display: none !important;',
      '}',
      // 折叠对话 rail：整个对话滚动区 + 输入框隐藏（display:none 让 scrollBody
      // 宽度归零，positionSplit 据此把画布覆盖层铺满整个对话列）。
      'html[data-dsh-split-on="1"][data-dsh-rail-closed="1"] [data-conversation-scroll],',
      'html[data-dsh-split-on="1"][data-dsh-rail-closed="1"] [data-composer-seat] {',
      '  width: 0 !important;',
      '  margin-left: auto !important;',
      '  overflow: hidden !important;',
      '}',
      // ComfyUI 画布标签全屏：隐藏常驻 composer（ConversationRoot 的
      // composerSeat 不随视图切换消失，需插件隐藏，否则画布被输入框占底）。
      'html[data-dsh-comfyui-fullscreen="1"] [data-composer-seat] {',
      '  display: none !important;',
      '}',
    ].join("\n");
    document.head.appendChild(splitStyle);
  }

  // 设置导航图标：0.3.0-rc.2 用官方 settings.section.icon 槽（list，按
  // settings.section 的 id 寻址，组件收 size/active），不再靠 MutationObserver
  // 猜 [role="dialog"] nav button 的文字——那是硬编码 DOM 契约，改版会碎。
  // 老核心没有该槽时才回退到原 CSS mask + DOM 标记方案。
  var settingsLabel = function () { return "ComfyUI 画布"; };
  var settingsIconId = "comfyui-canvas-control";
  function ComfyUISettingsIcon(props) {
    var size = props && props.size ? Number(props.size) : 16;
    return React.createElement("span", {
      title: "ComfyUI 画布",
      style: {
        display: "inline-flex", alignItems: "center", justifyContent: "center",
        width: size + "px", height: size + "px", flex: "none", color: "currentColor",
      },
    }, React.createElement("span", {
      style: {
        display: "block", width: size + "px", height: size + "px",
        background: "currentColor",
        "-webkit-mask": "url(\"" + COMFYUI_NAV_MASK + "\") center / contain no-repeat",
        mask: "url(\"" + COMFYUI_NAV_MASK + "\") center / contain no-repeat",
      },
    }));
  }
  // 老核心的 DOM 兜底只在 inject 调用本身抛错（槽不存在）时启用。0.3.0 有
  // 这个槽，注册回调即便延迟触发也不影响；老核心没有则 inject 立即抛错。
  var iconSlotAvailable = true;
  try {
    ctx.slots.inject("settings.section.icon", function () {
      return ctx.slots.register({
        name: "settings.section.icon",
        id: settingsIconId,
        label: settingsLabel,
      }, ComfyUISettingsIcon);
    });
  } catch (e) { iconSlotAvailable = false; }
  if (!iconSlotAvailable) {
    if (ctx.effect) {
      ctx.effect(function () {
        injectSettingsNavIconStyles();
        return registerSettingsNavIcon(settingsLabel);
      }, "dsh-comfyui-canvas-control: settings navigation icon (legacy)");
    } else {
      injectSettingsNavIconStyles();
      registerSettingsNavIcon(settingsLabel);
    }
  }

  // ComfyUI 独立标签（第一入口）：conversation.view 画布视图（全屏画布）。
  ctx.slots.inject("conversation.view", function () {
    return ctx.slots.register({
      name: "conversation.view",
      id: "comfyui-canvas-view",
      order: 20,
      label: function () { return "ComfyUI"; },
      inject: function (sessionId) { return { sessionId: String(sessionId), scope: scope }; }
    }, CanvasTab);
  });

  // 分屏入口（第二入口，2026-09-25 起与独立标签并存）：会话标头右侧 utilities 槽。
  // 在「对话」标签内开分屏 = 画布左 + 主对话 rail 右（可折叠），与旧版行为一致。
  ctx.slots.inject("conversation.session.header.utilities", function () {
    return ctx.slots.register({
      name: "conversation.session.header.utilities",
      id: "comfyui-canvas-split-toggle",
      order: 20,
      label: function () { return "ComfyUI"; },
      inject: function (sessionId) { return { sessionId: String(sessionId), scope: scope }; }
    }, ComfyUISplitToggle);
  });

  ctx.slots.inject("settings.section", function () {
    return ctx.slots.register({
      name: "settings.section",
      id: "comfyui-canvas-control",
      order: 40,
      label: settingsLabel,
      inject: function () { return { scope: scope }; },
    }, ComfyUISettingsRow);
  });
}

module.exports = { apply: apply, inject: inject };
return module.exports; } });
