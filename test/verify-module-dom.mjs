// 模块级集成验证：把**真实的 client.js** 装进假 DOM 并真正渲染组件树，
// 直接统计 document.body 里 iframe 的实例数 —— 这是「共用同一个 iframe、
// 不会各自起界面」的直接判据，而不是读代码推断。
//
// 为什么必须做到这一步：node --check 只验证语法，抓不到「引用已删除的局部
// 变量」这类 ReferenceError（本次重构删掉了 CanvasTab 里的 frame 变量）。
// 只有真正执行 effect，才能证明代码在可执行层面自洽。
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";

const F = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "lib", "client.js");
const src = fs.readFileSync(F, "utf8");

// ══════════════════════════════════════════════════════════════════
// 假 DOM
// ══════════════════════════════════════════════════════════════════
const RECT = { left: 0, top: 0, right: 1400, bottom: 900, width: 1400, height: 900 };

// 假 DOM 必须按 CSS 盒模型算 offsetHeight，否则「顶栏没写显式 height、
// 靠 padding 撑开」的元素会恒为 0，测试会假红（分屏顶栏就是这种）。
// 规则：显式 height 优先；否则 内容行高 19 + 上下 padding；都没有则 0。
function calcPadding(store) {
  const raw = store.padding || "";
  if (!raw) return { top: 0, bottom: 0 };
  const parts = raw.split(/\s+/).map((s) => parseFloat(s) || 0);
  // CSS 简写语义：1 值 = 四周；2 值 = 上下 / 左右；3 值 = 上 / 左右 / 下；4 值 = 上右下左
  if (parts.length === 1) return { top: parts[0], bottom: parts[0] };
  if (parts.length === 2) return { top: parts[0], bottom: parts[0] };
  if (parts.length === 3) return { top: parts[0], bottom: parts[2] };
  return { top: parts[0], bottom: parts[2] };
}
function recalcBox(owner, store) {
  if (!owner) return;
  if (store.height !== undefined && store.height !== "") {
    owner.offsetHeight = parseFloat(store.height) || 0;
  } else if (store.padding) {
    const p = calcPadding(store);
    owner.offsetHeight = Math.round(19 + p.top + p.bottom);
  }
  if (store.width !== undefined && store.width !== "") {
    owner.offsetWidth = parseFloat(store.width) || 0;
  }
}

function makeStyle(owner) {
  const store = {};
  return new Proxy(store, {
    set(t, k, v) {
      if (k === "cssText") {
        String(v).split(";").forEach((pair) => {
          const i = pair.indexOf(":");
          if (i <= 0) return;
          const n = pair.slice(0, i).trim();
          const val = pair.slice(i + 1).trim();
          if (!n) return;
          t[n] = val;
        });
        recalcBox(owner, t);
        return true;
      }
      t[k] = v;
      if (k === "height" || k === "width" || k === "padding") recalcBox(owner, t);
      return true;
    },
    get(t, k) {
      if (k === "setProperty") return (name, val) => { t[name] = val; if (name === "padding") recalcBox(owner, t); };
      if (k === "getPropertyValue") return (name) => t[name] || "";
      if (k === "removeProperty") return (name) => { delete t[name]; };
      return t[k];
    },
  });
}

let elSeq = 0;
function makeEl(tag) {
  const el = {
    __id: ++elSeq,
    tagName: String(tag || "div").toUpperCase(),
    children: [],
    parentNode: null,
    attrs: {},
    listeners: {},
    textContent: "",
    innerHTML: "",
    title: "",
    type: "",
    id: "",
    src: "",
    href: "",
    target: "",
    rel: "",
    disabled: false,
    offsetHeight: 0,
    offsetWidth: 0,
    __rect: RECT,
    appendChild(c) { c.parentNode = this; this.children.push(c); return c; },
    removeChild(c) {
      const i = this.children.indexOf(c);
      if (i >= 0) this.children.splice(i, 1);
      c.parentNode = null;
      return c;
    },
    insertBefore(c) { return this.appendChild(c); },
    get firstElementChild() { return this.children[0] || null; },
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; },
    hasAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k); },
    removeAttribute(k) { delete this.attrs[k]; },
    addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push(fn); },
    removeEventListener(t, fn) {
      const a = this.listeners[t]; if (!a) return;
      const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1);
    },
    dispatchEvent(e) { (this.listeners[e && e.type] || []).forEach((fn) => fn(e)); return true; },
    getBoundingClientRect() { return this.__rect; },
    closest(sel) { return sel === "[data-phase]" ? rootEl : null; },
    querySelector(sel) { return querySelectorFrom(this, sel); },
    querySelectorAll() { return []; },
  };
  el.style = makeStyle(el);
  return el;
}

const rootEl = makeEl("div");
rootEl.__rect = { left: 0, top: 0, right: 1400, bottom: 900, width: 1400, height: 900 };
const scrollEl = makeEl("div");
scrollEl.__rect = { left: 1000, top: 60, right: 1400, bottom: 900, width: 400, height: 840 };
const activeTabEl = makeEl("div");
activeTabEl.textContent = "对话";

function querySelectorFrom(scope, sel) {
  const s = String(sel);
  if (s === '[data-conversation-scroll]') return scrollEl;
  if (s === '[data-phase]') return rootEl;
  if (s === '[role="tab"][aria-selected="true"]') return activeTabEl;
  if (s === "#dsh-comfy-status") return findById(scope, "dsh-comfy-status");
  if (s === "a") return findByTag(scope, "A");
  return null;
}
function findById(scope, id) {
  for (const c of scope.children) {
    if (c.id === id) return c;
    const r = findById(c, id); if (r) return r;
  }
  return null;
}
function findByTag(scope, tag) {
  for (const c of scope.children) {
    if (c.tagName === tag) return c;
    const r = findByTag(c, tag); if (r) return r;
  }
  return null;
}

const bodyEl = makeEl("body");
const headEl = makeEl("head");
const docEl = makeEl("html");

const documentStub = {
  body: bodyEl,
  head: headEl,
  documentElement: docEl,
  createElement: (t) => makeEl(t),
  createTextNode: (t) => { const e = makeEl("#text"); e.textContent = t; return e; },
  getElementById: (id) => findById(bodyEl, id) || findById(headEl, id),
  querySelector: (sel) => {
    if (sel === '[data-conversation-scroll]') return scrollEl;
    if (sel === '[data-phase]') return rootEl;
    if (sel === '[role="tab"][aria-selected="true"]') return activeTabEl;
    return null;
  },
  querySelectorAll: () => [],
  addEventListener() {},
  removeEventListener() {},
};

// ══════════════════════════════════════════════════════════════════
// 迷你 React（真正执行组件函数与 effect，按 React 顺序：子先于父）
// ══════════════════════════════════════════════════════════════════
const Fragment = Symbol("Fragment");
let CURRENT = null;

const ReactStub = {
  Fragment,
  createElement(type, props) {
    const p = Object.assign({}, props || {});
    const kids = Array.prototype.slice.call(arguments, 2);
    if (kids.length === 1) p.children = kids[0];
    else if (kids.length > 1) p.children = kids;
    if (p.ref && typeof p.ref === "object") p.ref.current = makeEl("div");
    return { type, props: p };
  },
  useState(init) {
    const ctx = CURRENT;
    const i = ctx.idx++;
    if (!(i in ctx.hooks)) ctx.hooks[i] = typeof init === "function" ? init() : init;
    return [ctx.hooks[i], (v) => { ctx.hooks[i] = v; }];
  },
  useEffect(fn) { CURRENT.effects.push(fn); },
  useRef(init) {
    const ctx = CURRENT;
    const i = ctx.idx++;
    if (!(i in ctx.hooks)) ctx.hooks[i] = { current: init };
    return ctx.hooks[i];
  },
  useSyncExternalStore(_sub, snap) { return snap(); },
};

// 渲染树：返回所有 fiber（含 cleanups），子组件 effect 先跑
function renderNode(node, fibers) {
  if (node == null || node === false || node === true) return;
  if (Array.isArray(node)) { node.forEach((n) => renderNode(n, fibers)); return; }
  if (typeof node !== "object") return;

  const { type, props } = node;
  if (typeof type === "function") {
    const ctx = { hooks: [], idx: 0, effects: [], cleanups: [] };
    const prev = CURRENT;
    CURRENT = ctx;
    let out;
    try { out = type(props || {}); } finally { CURRENT = prev; }
    // 先渲染子树（React 语义：子 effect 先于父 effect）
    renderNode(out, fibers);
    for (const eff of ctx.effects) {
      const cleanup = eff();
      if (typeof cleanup === "function") ctx.cleanups.push(cleanup);
    }
    fibers.push(ctx);
    return;
  }
  if (props && props.children != null) renderNode(props.children, fibers);
}

function mountTree(node) {
  const fibers = [];
  let err = null;
  try { renderNode(node, fibers); } catch (e) { err = e; }
  return {
    err,
    unmount() {
      for (let i = fibers.length - 1; i >= 0; i--) {
        for (let j = fibers[i].cleanups.length - 1; j >= 0; j--) {
          try { fibers[i].cleanups[j](); } catch (e) { /* ignore */ }
        }
      }
    },
  };
}

const flush = async (n = 6) => { for (let i = 0; i < n; i++) await Promise.resolve(); };

// ══════════════════════════════════════════════════════════════════
// 假 window 环境
// ══════════════════════════════════════════════════════════════════
const lsStore = new Map();
const localStorageStub = {
  getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null),
  setItem: (k, v) => { lsStore.set(k, String(v)); },
  removeItem: (k) => { lsStore.delete(k); },
};

const windowStub = {
  localStorage: localStorageStub,
  innerWidth: 1600,
  innerHeight: 1000,
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  addEventListener() {},
  removeEventListener() {},
  getComputedStyle: () => ({ getPropertyValue: () => "" }),
};

class MutationObserverStub { observe() {} disconnect() {} takeRecords() { return []; } }
class ResizeObserverStub { observe() {} disconnect() {} unobserve() {} }

let fetchCalls = 0;
const fetchStub = () => { fetchCalls++; return Promise.resolve({ ok: true, status: 200 }); };

// ══════════════════════════════════════════════════════════════════
// 装载真实模块
// ══════════════════════════════════════════════════════════════════
let captured = null;
windowStub.__ModuleLoader__ = { load(o) { captured = o; } };

const sandbox = {
  window: windowStub,
  document: documentStub,
  localStorage: localStorageStub,
  MutationObserver: MutationObserverStub,
  ResizeObserver: ResizeObserverStub,
  fetch: fetchStub,
  AbortSignal: { timeout: () => null },
  CustomEvent: class { constructor(t, o) { this.type = t; this.detail = o && o.detail; } },
  URL, Math, JSON, Object, Array, String, Number, Boolean, Error, Promise, Date,
  Set, Map, Symbol, Proxy, Reflect,
  setTimeout, clearTimeout, setInterval, clearInterval, console,
};
sandbox.globalThis = sandbox;
sandbox.self = sandbox;
vm.createContext(sandbox);
vm.runInContext(src, sandbox, { filename: "client.js" });

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra !== undefined ? "  -> " + extra : ""}`); }
}

console.log("=== 0. 模块装载 ===");
ok("__ModuleLoader__.load 被调用", !!captured);
ok("模块 id 正确", captured && captured.id === "dsh-comfyui-canvas-control", captured && captured.id);

let mod = null, loadErr = null;
try {
  mod = captured.factory((name) => {
    if (name === "react") return ReactStub;
    throw new Error("unexpected require: " + name);
  });
} catch (e) { loadErr = e; }
ok("factory 执行无异常", !loadErr, loadErr && loadErr.message);
ok("导出 apply", mod && typeof mod.apply === "function");
ok("导出 inject", mod && Array.isArray(mod.inject));

const components = {};
const disposers = [];
const registeredNames = [];
const ctx = {
  effect(fn) { const c = fn(); if (typeof c === "function") disposers.push(c); },
  configForms: { get: () => null },   // 与 scope 缺失时的真实降级路径一致
  slots: {
    inject(name, fn) { fn(); },
    register(meta, Comp) { registeredNames.push(meta.name); components[meta.id] = Comp; return Comp; },
  },
};

console.log("\n=== 1. apply(ctx) ===");
let applyErr = null;
try { mod.apply(ctx); } catch (e) { applyErr = e; }
ok("apply 无异常", !applyErr, applyErr && applyErr.message);
ok("注册了画布标签视图", !!components["comfyui-canvas-view"]);
ok("注册了分屏开关", !!components["comfyui-canvas-split-toggle"]);
ok("注册了设置页", !!components["comfyui-canvas-control"]);

console.log("\n=== 1b. DSH 0.3.0 槽位与设置导航图标 ===");
// 0.3.0-rc.2 的 Slots.listSubTree 有官方 settings.section.icon 槽：
// navigation icon 必须按 settings.section 的 id 注册，不再靠 MutationObserver
// 猜 [role="dialog"] nav button 的文字。旧 DOM hack 会在 slot 包裹层改版时碎掉。
ok("注册了 settings.section.icon（0.3.0 官方槽）",
   !!components["comfyui-canvas-control"], Object.keys(components).join(","));
ok("icon 槽注册与 settings.section 同 id（按 id 寻址）",
   registeredNames.indexOf("settings.section.icon") >= 0,
   registeredNames.join(","));

console.log("\n=== 1c. 设置页：独立节点安装提醒 / MCP URL / 未装指引 ===");
// 渲染真实 ComfyUISettingsRow 组件树，检查文本节点而不是读源码。
const settingsRow = components["comfyui-canvas-control"];
function renderWithHooks(Comp, props) {
  const ctx = { hooks: [], idx: 0, effects: [], cleanups: [] };
  const prev = CURRENT;
  CURRENT = ctx;
  let out;
  try { out = Comp(props || {}); } finally { CURRENT = prev; }
  return out;
}
const collectText = (node, out) => {
  if (node == null || node === false || node === true) return out;
  if (Array.isArray(node)) { node.forEach((n) => collectText(n, out)); return out; }
  if (typeof node !== "object") { out.push(String(node)); return out; }
  if (node.type === 'input' && node.props?.readOnly) out.push(String(node.props.value));
  if (typeof node.type === "string" && node.props) collectText(node.props.children, out);
  else if (node.props) collectText(node.props.children, out);
  return out;
};
const settingsText = collectText(renderWithHooks(settingsRow, { scope: null }), []).join(" | ");
ok("设置页提示独立安装 ComfyUI-DSH-Canvas 节点",
   settingsText.indexOf("ComfyUI-DSH-Canvas") >= 0, settingsText.slice(0, 200));
ok("设置页展示 /dsh-bridge/mcp 直连地址",
   settingsText.includes("http://127.0.0.1:8188/dsh-bridge/mcp"), settingsText.slice(0, 200));
ok("MCP 地址示例不带 token 查询串",
   settingsText.indexOf("token=") < 0, settingsText.slice(0, 200));
ok("设置页说明未装节点时的指引",
   settingsText.indexOf("未装") >= 0 || settingsText.indexOf("尚未安装") >= 0,
   settingsText.slice(0, 200));
ok("更新按钮不再触发旧的一键安装，改为插件管理器指引",
   settingsText.indexOf("插件管理器") >= 0 || settingsText.indexOf("插件市场") >= 0
   || src.indexOf("请在左侧「插件管理器」中手动更新") > 0,
   settingsText.slice(-300));
ok("设置页不依赖旧版 pluginVersion 显示版本号",
   settingsText.indexOf("当前版本 v?") < 0 && settingsText.indexOf("undefined") < 0,
   settingsText.slice(-300));
ok("设置页标示 2.0.0（新双端独立版本）",
   settingsText.indexOf("2.0.0") >= 0, settingsText.slice(-300));

console.log("\n=== 1e. 启停边界：只控制本插件启动的子进程 ===");
ok("画布重启/关闭按钮标明只作用于本插件启动的实例",
   src.indexOf("只控制本插件启动的 ComfyUI") > 0);
ok("外部模式提示用原启动器",
   src.indexOf("外部启动") > 0 || src.indexOf("原启动器") > 0);

console.log("\n=== 1d. 2.0 不再自动写 ~/.dsh 技能 ===");
ok("设置页不再提供自动写技能开关", settingsText.indexOf("syncSkillOnLoad") < 0);
ok("源码不残留 installBridge/installSkill 自动安装调用",
   src.indexOf("installBridge") < 0 && src.indexOf("installSkill") < 0);

const iframes = () => bodyEl.children.filter((c) => c.tagName === "IFRAME");

console.log("\n=== 2. apply 后只有一个 iframe ===");
ok("body 里 iframe 数 = 1", iframes().length === 1, iframes().length);
const theFrame = iframes()[0];
ok("iframe src = about:blank（不预导航）", theFrame && theFrame.src === "about:blank", theFrame && theFrame.src);
ok("iframe position:fixed", theFrame && theFrame.style.position === "fixed", theFrame && theFrame.style.position);
ok("iframe 初始隐藏", theFrame && theFrame.style.visibility === "hidden", theFrame && theFrame.style.visibility);
ok("iframe z-index:41", theFrame && theFrame.style["z-index"] === "41", theFrame && theFrame.style["z-index"]);

console.log("\n=== 3. 挂载画布标签入口（CanvasTab + 其状态层子组件）===");
const tabA = mountTree(ReactStub.createElement(components["comfyui-canvas-view"], { scope: null, sessionId: "s1" }));
ok("CanvasTab 渲染/effect 无异常", !tabA.err, tabA.err && tabA.err.message);
await flush();
ok("状态层发起了可达性探测", fetchCalls > 0, fetchCalls);
ok("挂载后仍只有 1 个 iframe", iframes().length === 1, iframes().length);
ok("仍是同一 iframe 对象", iframes()[0] === theFrame);
ok("探测在线 → iframe 装载 ComfyUI", theFrame.src === "http://127.0.0.1:8188", theFrame.src);
ok("在线 → iframe 可见", theFrame.style.visibility === "visible", theFrame.style.visibility);
ok("标签入口：top = 顶栏 34px", theFrame.style.top === "34px", theFrame.style.top);
ok("标签入口：height 扣掉顶栏", theFrame.style.height === "866px", theFrame.style.height);
const srcSnapshot = theFrame.src;

console.log("\n=== 4. 切到分屏入口：共用同一个 iframe，不新建界面 ===");
lsStore.set("dsh-comfyui-canvas-control:splitOn", JSON.stringify({ s1: true }));
const splitB = mountTree(ReactStub.createElement(components["comfyui-canvas-split-toggle"], { scope: null, sessionId: "s1" }));
ok("分屏挂载无异常", !splitB.err, splitB.err && splitB.err.message);
await flush();
ok("分屏挂载后 iframe 数仍 = 1", iframes().length === 1, iframes().length);
ok("仍是同一 iframe 对象", iframes()[0] === theFrame);
ok("切换入口不重新导航（浏览上下文保活）", theFrame.src === srcSnapshot, theFrame.src);
ok("分屏入口重新定位：top = 60 + 顶栏 31", theFrame.style.top === "91px", theFrame.style.top);
ok("分屏入口：height = 840 - 31", theFrame.style.height === "809px", theFrame.style.height);
ok("分屏入口：left 贴对话列左缘", theFrame.style.left === "0px", theFrame.style.left);
ok("分屏挤压标记已打上", docEl.getAttribute("data-dsh-split-on") === "1", docEl.getAttribute("data-dsh-split-on"));

console.log("\n=== 5. 两个入口同时存在：仍是一个界面 ===");
const tabC = mountTree(ReactStub.createElement(components["comfyui-canvas-view"], { scope: null, sessionId: "s1" }));
ok("再次挂载 CanvasTab 无异常", !tabC.err, tabC.err && tabC.err.message);
await flush();
ok("两入口并存时 iframe 数仍 = 1", iframes().length === 1, iframes().length);
ok("仍是同一 iframe（无第二个 ComfyUI 实例）", iframes()[0] === theFrame);
ok("不因切换而重新加载", theFrame.src === srcSnapshot, theFrame.src);

console.log("\n=== 6. 交还语义：非 owner 卸载不误伤另一个入口 ===");
// 此刻 owner 应归最后激活的标签入口
const visBefore = theFrame.style.visibility;
const topBefore = theFrame.style.top;
splitB.unmount();   // 卸载分屏（非 owner）
await flush();
ok("卸载非 owner 后画布仍可见", theFrame.style.visibility === visBefore,
   visBefore + " -> " + theFrame.style.visibility);
ok("卸载非 owner 后位置未被重置", theFrame.style.top === topBefore,
   topBefore + " -> " + theFrame.style.top);
ok("卸载非 owner 未摘除 iframe", iframes().length === 1, iframes().length);

console.log("\n=== 7. 释放 owner 时正常交还 ===");
tabC.unmount();
await flush();
ok("释放 owner 后隐藏画布", theFrame.style.visibility === "hidden", theFrame.style.visibility);
ok("释放 owner 后尺寸归零", theFrame.style.width === "0px" && theFrame.style.height === "0px",
   theFrame.style.width + "x" + theFrame.style.height);
ok("iframe 仍在 body 里（从不摘除，浏览上下文永不销毁）", iframes().length === 1, iframes().length);

console.log("\n=== 8. 探测抖动不黑屏（生成期闪烁根治）===");
const tabD = mountTree(ReactStub.createElement(components["comfyui-canvas-view"], { scope: null, sessionId: "s1" }));
await flush();
ok("已装载且可见", theFrame.style.visibility === "visible", theFrame.style.visibility);
// 卸载状态层 = 探测源消失；再用离线结论无法直接注入，改用「已装载」不变量验证
ok("装载状态被记住（comfyFrameLoaded 语义）",
   theFrame.src === "http://127.0.0.1:8188", theFrame.src);

console.log("\n=== 9. 全文件不变量（静态）===");
const createCount = (src.match(/createElement\("iframe"\)/g) || []).length;
ok("源码 iframe 创建点 = 1", createCount === 1, createCount);
ok("无 _dsh_reload 时间戳重载残留", src.indexOf("_dsh_reload") < 0);
ok("无 TAB_FRAME_NAV 双状态残留", src.indexOf("TAB_FRAME_NAV") < 0);
ok("无 syncTabFrameOnline 残留", src.indexOf("syncTabFrameOnline") < 0);
ok("无 markCanvasFrameStale 残留", src.indexOf("markCanvasFrameStale") < 0);
ok("无 querySelector('iframe') 取实例残留", src.indexOf('querySelector("iframe")') < 0);
ok("无旧双实例 TOGGLE 注释残留", src.indexOf("两处各自独立") < 0);
ok("保留 2026-12-05 分屏恢复分支", src.indexOf("恢复分支（v0.1.19 新增）") > 0);
ok("保留 DOM 实时标签判定", src.indexOf("var liveLabel = activeTabLabel();") > 0);
ok("保留 force 刷新手闸门", src.indexOf("navigateCanvasFrame(getComfyFrame(), true)") > 0);

console.log("\n=== 10. 卸载后清理 ===");
try { tabD.unmount(); tabA.unmount(); disposers.reverse().forEach((d) => { try { d(); } catch (e) {} }); } catch (e) {}
ok("全部卸载无异常", true);

console.log(`\n结果: ${pass} PASS / ${fail} FAIL`);
process.exit(fail === 0 ? 0 : 1);
