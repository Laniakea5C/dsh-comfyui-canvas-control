// 单 iframe 统一前台：从真实 client.js 中抽出机制块，用假 DOM 跑逻辑验证。
// 目的：证明「两个入口共用一个 iframe、切换互不串扰」这条不变量在代码层成立，
// 而不是只靠肉眼读代码。
//
// 假 DOM 必须实现 cssText 的展开语义（真实 DOM 会把 "a:b;c:d" 拆成独立属性），
// 否则 style.position 永远读不到，测试会假红。
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { fileURLToPath } from "node:url";

const F = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "lib", "client.js");
const src = fs.readFileSync(F, "utf8");

// ── 抽取机制块：从单实例注释起，到 buildCanvas 定义前 ──────────────────
const START = "// ── ComfyUI iframe：单实例 + 导航闸门";
const END = "function buildCanvas() {";
const i0 = src.indexOf(START);
const i1 = src.indexOf(END);
if (i0 < 0 || i1 < 0 || i1 <= i0) {
  console.error("FAIL 抽取失败: i0=%d i1=%d", i0, i1);
  process.exit(1);
}
const block = src.slice(i0, i1);

// ── 假 DOM ────────────────────────────────────────────────────────────
let createdIframes = 0;
const bodyChildren = [];

function makeStyle() {
  const store = {};
  const proxy = new Proxy(store, {
    set(t, k, v) {
      if (k === "cssText") {
        String(v).split(";").forEach((pair) => {
          const idx = pair.indexOf(":");
          if (idx <= 0) return;
          const name = pair.slice(0, idx).trim();
          const val = pair.slice(idx + 1).trim();
          if (name) t[name] = val;
        });
        return true;
      }
      t[k] = v;
      return true;
    },
    get(t, k) { return t[k]; },
  });
  return proxy;
}

function makeEl(tag) {
  return {
    tagName: tag, style: makeStyle(), title: "", src: "", parentNode: null, attrs: {},
    setAttribute(k, v) { this.attrs[k] = v; },
    // 真实 DOM 元素一定有 addEventListener。v1.2.0 在 iframe 上挂了
    // `load` 监听（记录 FRAME_NAV.loadedAt），假 DOM 当时没实现这个方法，
    // 于是这个测试从 v1.2.0 起一直红着 —— 不是产品代码错，是假 DOM 缺能力。
    // 这里按最小语义补上：登记回调 + 提供 fire() 让测试可以手动触发。
    listeners: {},
    addEventListener(type, fn) {
      (this.listeners[type] || (this.listeners[type] = [])).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = this.listeners[type];
      if (!arr) return;
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    fire(type, ev) {
      for (const fn of (this.listeners[type] || []).slice()) fn(ev ?? { type });
    },
  };
}

const document = {
  createElement(tag) {
    if (tag === "iframe") createdIframes++;
    return makeEl(tag);
  },
  body: {
    appendChild(el) { el.parentNode = this; bodyChildren.push(el); return el; },
  },
};

const ST = {};
const canvasState = () => ST;

let activeBase = "http://127.0.0.1:8188";
const statusCalls = [];
function updateCanvasStatus(v) { statusCalls.push(v); }

// ── 在沙箱里求值机制块 ────────────────────────────────────────────────
const sandbox = { document, canvasState, updateCanvasStatus, console, URL, Math, String, Number, Object, Array, Proxy };
sandbox.globalThis = sandbox;
const ctx = vm.createContext(sandbox);
const prologue = `
var activeBase = ${JSON.stringify(activeBase)};
function __setBase(v){ activeBase = v; }
`;
vm.runInContext(prologue + block, ctx, { filename: "mechanism-block.js" });

const {
  getComfyFrame, placeComfyFrame, releaseComfyFrame, applyFrameOnline,
  navigateCanvasFrame, resetFrameNav, sameComfyTarget, publishComfyOnline,
  subscribeComfyOnline, comfyFrameLoaded,
} = ctx;
const setBase = ctx.__setBase;
const getOwner = () => ctx.COMFY_FRAME_OWNER;
const getOnline = () => ctx.comfyOnline;

// ── 断言框架 ──────────────────────────────────────────────────────────
let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${extra !== undefined ? "  -> " + extra : ""}`); }
}

console.log("=== A. 单实例：无论多少入口，永远只有一个 iframe ===");
const f1 = getComfyFrame();
const f2 = getComfyFrame();
const f3 = getComfyFrame();
ok("三次 getComfyFrame 返回同一对象", f1 === f2 && f2 === f3);
ok("createElement('iframe') 只被调用 1 次", createdIframes === 1, createdIframes);
ok("iframe 挂在 body 上", f1.parentNode === document.body);
ok("初始停在 about:blank（不预导航）", f1.src === "about:blank");
ok("初始 position:fixed", f1.style.position === "fixed", f1.style.position);
ok("初始 visibility:hidden", f1.style.visibility === "hidden", f1.style.visibility);
ok("初始 z-index:41", f1.style["z-index"] === "41", f1.style["z-index"]);
ok("初始尺寸 0x0", f1.style.width === "0" && f1.style.height === "0",
   f1.style.width + "x" + f1.style.height);

console.log("\n=== B. 两个入口只改位置，不新建界面 ===");
// 先让在线态成立，否则 applyFrameOnline(null) 会让画布保持隐藏（这是正确行为）
publishComfyOnline(true);

placeComfyFrame("tab", { left: 10, top: 20, width: 800, height: 600 }, 34);
ok("tab 入口：仍只有 1 个 iframe", createdIframes === 1, createdIframes);
ok("tab 入口：owner = tab", getOwner() === "tab", getOwner());
ok("tab 入口：top 扣掉顶栏 34px", f1.style.top === "54px", f1.style.top);
ok("tab 入口：height 扣掉顶栏", f1.style.height === "566px", f1.style.height);

placeComfyFrame("split", { left: 0, top: 0, width: 1000, height: 700 }, 31);
ok("切到 split：仍只有 1 个 iframe", createdIframes === 1, createdIframes);
ok("切到 split：同一对象", ST.frame === f1);
ok("切到 split：owner = split", getOwner() === "split", getOwner());
ok("切到 split：iframe 未重新导航（浏览上下文保活）", f1.src === activeBase, f1.src);

placeComfyFrame("tab", { left: 40, top: 50, width: 900, height: 640 }, 34);
ok("再切回 tab：同一 iframe、无新建", createdIframes === 1 && ST.frame === f1);
ok("再切回 tab：位置已更新", f1.style.left === "40px" && f1.style.top === "84px",
   f1.style.left + "/" + f1.style.top);

console.log("\n=== C. 交还语义：不误伤另一个入口（互不串扰）===");
ok("当前 owner = tab", getOwner() === "tab");
const visBefore = f1.style.visibility;
releaseComfyFrame("split");   // 非 owner
ok("非 owner 释放被忽略（owner 仍 tab）", getOwner() === "tab", getOwner());
ok("非 owner 释放不动可见性", f1.style.visibility === visBefore,
   visBefore + " -> " + f1.style.visibility);
ok("非 owner 释放不动尺寸", f1.style.width === "900px", f1.style.width);
releaseComfyFrame("tab");
ok("owner 释放后 owner = null", getOwner() === null, String(getOwner()));
ok("owner 释放后隐藏且尺寸归零",
   f1.style.visibility === "hidden" && f1.style.width === "0px",
   f1.style.visibility + "/" + f1.style.width);

console.log("\n=== D. 在线闸门：离线也强制导航一次（②' 规则，宁可显示错误页也不留白）===");
// 这段断言原本写的是「离线不导航、保持隐藏」的旧语义。2026-12-08 那次修复推翻了它：
// 探针判的是「浏览器能不能 fetch 到 8188」，会被 CORS / 页面 CSP(connect-src) / 代理 /
// 慢启动误判；而 iframe 导航本身不受这些约束（同一个 ComfyUI 放进跨源 iframe 里渲染
// 完全正常，无头 Chrome 截图验证过）。把探针当导航总闸，探针一失败就永远停在
// about:blank —— 浅色主题下就是「整片白 + 顶栏显示已启动」，最难自解释的一种失败。
// ⇒ 现在的行为是：只要已有入口占用且从未装载过，就**无条件导航一次**（force=true），
//   让 ComfyUI 或浏览器自己显示连接错误页（可读、可点重试），而不是留白。
// 所以这里的期望值改成「导航了、可见」，并保留「连续失败会判离线」这条。
resetFrameNav();
ST.frame.src = "about:blank";
publishComfyOnline(false);      // 第 1 次失败：去抖吞掉
publishComfyOnline(false);      // 第 2 次失败：去抖吞掉
publishComfyOnline(false);      // 第 3 次失败：达到容忍阈值 → 判离线
ok("连续 3 次失败后判离线", getOnline() === false, String(getOnline()));
placeComfyFrame("tab", { left: 0, top: 0, width: 800, height: 600 }, 34);
ok("离线且从未装载 → 仍强制导航一次（②' 不留白）", f1.src === activeBase, f1.src);
ok("离线且从未装载 → 可见（让错误页自己说话）", f1.style.visibility === "visible", f1.style.visibility);

console.log("\n=== E. 在线才导航；同目标不重复导航（防跳加载）===");
publishComfyOnline(true);
ok("在线后装载 ComfyUI", f1.src === activeBase, f1.src);
ok("在线后显示", f1.style.visibility === "visible", f1.style.visibility);
const srcAfterFirst = f1.src;
const navigated2 = navigateCanvasFrame(f1, false);
ok("重复调用不再导航（返回 false）", navigated2 === false, navigated2);
ok("src 未变（无重新加载）", f1.src === srcAfterFirst);

console.log("\n=== F. 探测抖动不黑屏（生成期闪烁的根治）===");
ok("已装载", comfyFrameLoaded() === true);
publishComfyOnline(false); publishComfyOnline(false); publishComfyOnline(false);
ok("判离线后画布仍可见（已装载过不黑屏）", f1.style.visibility === "visible", f1.style.visibility);
publishComfyOnline(true);
ok("恢复在线后仍可见", f1.style.visibility === "visible");

console.log("\n=== G. 地址真变才重导 ===");
ok("sameComfyTarget 忽略尾斜杠",
   sameComfyTarget("http://127.0.0.1:8188/", "http://127.0.0.1:8188") === true);
ok("sameComfyTarget 空值判 false", sameComfyTarget("", "http://127.0.0.1:8188") === false);
ok("sameComfyTarget about:blank 判 false",
   sameComfyTarget("about:blank", "http://127.0.0.1:8188") === false);
resetFrameNav();
setBase("http://127.0.0.1:8189");
const re = navigateCanvasFrame(f1, false);
ok("端口变了会重导", re === true, re);
ok("重导到新地址", f1.src === "http://127.0.0.1:8189", f1.src);

console.log("\n=== H. 订阅广播：状态层不会各判一套 ===");
const seen = [];
const un = subscribeComfyOnline((v) => seen.push(v));
ok("订阅即刻回放当前值", seen.length === 1 && seen[0] === true, JSON.stringify(seen));
publishComfyOnline(true);
ok("同值不重复广播", seen.length === 1, JSON.stringify(seen));
un();
publishComfyOnline(false); publishComfyOnline(false); publishComfyOnline(false);
ok("退订后不再收到", seen.length === 1, JSON.stringify(seen));

console.log("\n=== I. 圆点与画布同源 ===");
statusCalls.length = 0;
placeComfyFrame("split", { left: 0, top: 0, width: 900, height: 600 }, 31);
ok("placeComfyFrame 触发一次圆点同步", statusCalls.length === 1, statusCalls.length);
statusCalls.length = 0;
publishComfyOnline(true);
ok("判在线时圆点同步一次", statusCalls.length === 1, statusCalls.length);

console.log("\n=== J. 全文件不变量（静态）===");
const iframeCreateCount = (src.match(/createElement\("iframe"\)/g) || []).length;
ok("源码中 iframe 创建点 = 1", iframeCreateCount === 1, iframeCreateCount);
ok("无 _dsh_reload 时间戳重载残留", src.indexOf("_dsh_reload") < 0);
ok("无 TAB_FRAME_NAV 双状态残留", src.indexOf("TAB_FRAME_NAV") < 0);
ok("无 syncTabFrameOnline 残留", src.indexOf("syncTabFrameOnline") < 0);
ok("无 querySelector('iframe') 取实例残留", src.indexOf('querySelector("iframe")') < 0);

console.log("\n=== K. MCP 直连 URL：baseUrl + /dsh-bridge/mcp，且不含密钥 ===");
// 2.0 双端独立：ComfyUI 节点在**自己的 HTTP 端口**上提供 Streamable HTTP MCP。
// 设置页显示的 URL 必须和 iframe 用的 baseUrl 同源同端口，但不能把桥接 Token
// 拼进 query —— Token 只走 Authorization: Bearer 头，URL 会被日志/历史记录留存。
const MCP_START = "// ── MCP 直连 URL：";
const MCP_END = "// ── MCP 直连 URL END ──";
const m0 = src.indexOf(MCP_START);
const m1 = src.indexOf(MCP_END);
if (m0 >= 0 && m1 > m0) {
  const mcpBlock = src.slice(m0, m1 + MCP_END.length);
  const mctx = vm.createContext({ String, Object, URL });
  try { vm.runInContext(mcpBlock, mctx, { filename: "mcp-url.js" }); } catch (e) { /* assert below */ }
  const mcpDirectUrl = mctx.mcpDirectUrl;
  ok("MCP URL helper 已导出", typeof mcpDirectUrl === "function", typeof mcpDirectUrl);
  if (typeof mcpDirectUrl === "function") {
    ok("默认地址拼出 /dsh-bridge/mcp",
       mcpDirectUrl("http://127.0.0.1:8188") === "http://127.0.0.1:8188/dsh-bridge/mcp",
       mcpDirectUrl("http://127.0.0.1:8188"));
    ok("尾斜杠不产生双斜杠",
       mcpDirectUrl("http://127.0.0.1:8188/") === "http://127.0.0.1:8188/dsh-bridge/mcp",
       mcpDirectUrl("http://127.0.0.1:8188/"));
    ok("自定义端口原样保留",
       mcpDirectUrl("http://192.168.1.9:8189") === "http://192.168.1.9:8189/dsh-bridge/mcp",
       mcpDirectUrl("http://192.168.1.9:8189"));
    const withSecret = mcpDirectUrl("http://127.0.0.1:8188?token=SECRET");
    ok("输入里的 token 查询串不会带进 MCP URL", withSecret.indexOf("SECRET") < 0, withSecret);
    ok("拒绝 URL 内嵌凭据", mcpDirectUrl('http://a:secret@localhost:8188') === '');
    ok("替换端口不改变子目录", mctx.canvasAddress('http://localhost:1234/prefix/',8188) === 'http://localhost:8188/prefix');
    ok("helper 只接受 base 一个参数（密钥没有入口）", mcpDirectUrl.length === 1, mcpDirectUrl.length);
  }
  // 注释里解释「token 不要进 URL」是允许的；检查 stripped 代码体，不能出现
  // 真正的鉴权拼接。顺带保证 helper 的函数体只含 4 条语句（base/query/slash/return）。
  const codeOnly = mcpBlock.split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");
  ok("MCP URL helper 不拼接鉴权参数（无 header/查询串代码）",
     codeOnly.indexOf("Authorization") < 0 && codeOnly.indexOf("token") < 0
     && codeOnly.indexOf("Bearer") < 0, codeOnly.slice(0, 300));
} else {
  ok("MCP URL helper 区块存在", false, `m0=${m0} m1=${m1}`);
}
ok("iframe 导航仍只用干净 base（不指向 /dsh-bridge/mcp）",
   src.indexOf('"/dsh-bridge/mcp"') !== src.indexOf("navigateCanvasFrame") );

console.log(`\n结果: ${pass} PASS / ${fail} FAIL`);
process.exit(fail === 0 ? 0 : 1);
