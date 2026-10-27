// 一次性脚本：手机版响应式改造的真实渲染验证（截图 + 横向溢出/触达面积诊断）
// 用法：node scripts/capture-mobile-audit.mjs [--port 18099] [--chrome "C:\...\chrome.exe"]
// 产出：core/docs/screenshots/{mobile-library,mobile-drawer,mobile-learn,desktop-library}.png
//
// 说明：
//  - 真实后端（源码 python run.py，cwd=backend → DATA_DIR=./data 即 backend/data 真实课程数据）；
//    课程/小节 id 全部取自 GET /api/libraries，未造假。
//  - 本仓库 electron/node_modules/electron/dist 是 Linux 构建（无 electron.exe），Windows 下
//    无法跑 screenshot.mjs；因此这里改用本机 Chromium（与 Electron 同内核）经 CDP 驱动：
//    视口用 Emulation.setDeviceMetricsOverride 精确设定，并可在页内真实点击汉堡菜单。
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync, rmSync, statSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(n); return i !== -1 && args[i + 1] ? args[i + 1] : d; };
const port = Number(flag("--port", 18099));
const debugPort = Number(flag("--debug-port", 19222));
const only = flag("--only", "");
// 可指向任意构建产物（例如用旧 commit 重建的 dist）以做修复前/后对照
const DIST = flag("--dist", "");
const SUFFIX = flag("--suffix", "");
const shotName = (n) => n + (SUFFIX ? SUFFIX : "");
const CHROME = flag("--chrome", [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
].find((p) => existsSync(p)));
const OUT_DIR = join(ROOT, "docs", "screenshots");
mkdirSync(OUT_DIR, { recursive: true });
if (!CHROME) throw new Error("未找到 Chrome/Edge 可执行文件");

// ---------------- 后端（真实数据） ----------------
const python = process.platform === "win32" ? "python" : "python3";
const proc = spawn(python, [join(ROOT, "backend", "run.py")], {
  cwd: join(ROOT, "backend"),
  env: {
    ...process.env,
    BACKEND_HOST: "127.0.0.1",
    BACKEND_PORT: String(port),
    METAPILOT_FRONTEND_DIST: DIST ? resolve(DIST) : join(ROOT, "client", "dist"),
    METAPILOT_PLUGINS_DIR: join(ROOT, "backend", "plugins"),
    METAPILOT_SCRIPTS_DIR: join(ROOT, "backend", "scripts"),
  },
  stdio: "pipe",
});
let bootLog = "";
proc.stdout.on("data", (d) => (bootLog += d.toString()));
proc.stderr.on("data", (d) => (bootLog += d.toString()));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitHealth(retries = 60) {
  for (let i = 0; i < retries; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) return; } catch (_) {}
    await sleep(500);
  }
  throw new Error(`后端未就绪（${port}）:\n${bootLog}`);
}

/** 从 /api/libraries 取真实课程 + 小节 id */
async function pickLearnRoute() {
  const libs = await (await fetch(`http://127.0.0.1:${port}/api/libraries`)).json();
  const list = Array.isArray(libs) ? libs : libs.libraries || [];
  for (const lib of list) {
    for (const f of lib.folders || []) {
      if (f.kind === "course" && f.firstSectionId) {
        return { libId: lib.id, libName: lib.name, courseId: f.id, courseName: f.name, sectionId: f.firstSectionId, route: `/learn/${f.id}/${f.firstSectionId}` };
      }
    }
  }
  throw new Error("/api/libraries 无可用课程小节");
}

// ---------------- 最小 CDP 客户端（Node 22 内置 WebSocket，零依赖） ----------------
class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.listeners = new Map();
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { res, rej } = this.pending.get(msg.id); this.pending.delete(msg.id);
        msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
      } else if (msg.method) (this.listeners.get(msg.method) || []).forEach((f) => f(msg.params));
    });
  }
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => { ws.addEventListener("open", res, { once: true }); ws.addEventListener("error", rej, { once: true }); });
    return new CDP(ws);
  }
  send(method, params = {}) {
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res, rej) => this.pending.set(id, { res, rej }));
  }
  once(method, timeout = 30000) {
    return new Promise((res, rej) => {
      const arr = this.listeners.get(method) || [];
      const t = setTimeout(() => rej(new Error("等待事件超时: " + method)), timeout);
      const fn = (p) => { clearTimeout(t); this.listeners.set(method, (this.listeners.get(method) || []).filter((x) => x !== fn)); res(p); };
      arr.push(fn); this.listeners.set(method, arr);
    });
  }
  async evaluate(expr) {
    const r = await this.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
    return r.result?.value;
  }
  close() { try { this.ws.close(); } catch (_) {} }
}

// ---------------- 页内诊断 ----------------
const DIAG = `(() => {
  const de = document.documentElement;
  const vw = window.innerWidth;              // 含经典滚动条宽度
  const lw = de.clientWidth;                 // 布局视口宽（真实内容宽度）
  const over = [];
  for (const el of document.querySelectorAll('body *')) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    if (r.right > lw + 1 || r.left < -1) {
      const cs = getComputedStyle(el);
      if (cs.position === 'fixed') continue;           // 抽屉/浮层等 fixed 元素按设计可溢出
      over.push({ tag: el.tagName.toLowerCase(), cls: String(el.className || '').slice(0,80),
        left: Math.round(r.left), right: Math.round(r.right), w: Math.round(r.width),
        text: (el.textContent||'').trim().slice(0,40) });
    }
    if (over.length > 20) break;
  }
  const small = [];
  for (const el of document.querySelectorAll('button, a[href], [role=button], input, select')) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    if (r.height < 32 || r.width < 32) small.push({ tag: el.tagName.toLowerCase(),
      w: Math.round(r.width), h: Math.round(r.height), text: (el.textContent||'').trim().slice(0,24) });
    if (small.length > 15) break;
  }
  const header = document.querySelector('header');
  return JSON.stringify({
    innerWidth: vw, innerHeight: window.innerHeight, layoutWidth: lw,
    scrollbarPx: vw - lw,
    docScrollWidth: de.scrollWidth, docClientWidth: de.clientWidth,
    horizontalOverflow: over.length > 0,
    headerHeight: header ? Math.round(header.getBoundingClientRect().height) : null,
    hamburger: (() => { const b = [...document.querySelectorAll('header button')]
        .find((x) => /菜单|menu/i.test(x.getAttribute('title')||''));
      if (!b) return null; const r = b.getBoundingClientRect();
      return { title: b.getAttribute('title'), w: Math.round(r.width), h: Math.round(r.height), visible: r.width > 0 }; })(),
    desktopNavVisible: (() => { const n = document.querySelector('header nav');
      return n ? getComputedStyle(n).display !== 'none' : null; })(),
    overflowing: over, smallTargets: small,
  });
})()`;

const CLICK_HAMBURGER = `(() => {
  const b = [...document.querySelectorAll('header button')].find((x) => /菜单|menu/i.test(x.getAttribute('title')||''));
  if (!b) return 'NO_HAMBURGER';
  b.click();
  return 'clicked:' + b.getAttribute('title');
})()`;

const DRAWER_PROBE = `(() => {
  const d = document.querySelector('[role=dialog]');
  if (!d) return JSON.stringify({ drawer: null });
  const r = d.getBoundingClientRect();
  const items = [...d.querySelectorAll('a[href]')].map((a) => { const b = a.getBoundingClientRect();
    return { text: (a.textContent||'').trim().slice(0,16), w: Math.round(b.width), h: Math.round(b.height) }; });
  return JSON.stringify({ drawer: { left: Math.round(r.left), right: Math.round(r.right), w: Math.round(r.width), h: Math.round(r.height) },
    itemCount: items.length, minItemH: items.length ? Math.min(...items.map((i)=>i.h)) : null, items: items.slice(0,12) });
})()`;

const VIEWPORT_PROBE = `(() => {
  const before = window.scrollX;
  window.scrollTo(50, window.scrollY);
  const canScrollX = window.scrollX;
  const htmlScrollLeft = document.documentElement.scrollLeft;
  const bodyScrollLeft = document.body.scrollLeft;
  const maxHtmlScroll = document.documentElement.scrollWidth - document.documentElement.clientWidth;
  window.scrollTo(before, window.scrollY);
  const r = (el) => { const b = el.getBoundingClientRect(); return [Math.round(b.left), Math.round(b.top), Math.round(b.right), Math.round(b.bottom)]; };
  return JSON.stringify({
    innerWidth: window.innerWidth, innerHeight: window.innerHeight,
    visualViewport: window.visualViewport ? [window.visualViewport.width, window.visualViewport.height, window.visualViewport.scale] : null,
    documentElement: { clientWidth: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth, rect: r(document.documentElement) },
    body: { clientWidth: document.body.clientWidth, scrollWidth: document.body.scrollWidth, rect: r(document.body) },
    dpr: window.devicePixelRatio, canScrollX, htmlScrollLeft, bodyScrollLeft,
    maxHtmlScrollX: maxHtmlScroll,
    // 横向溢出却无法横向滚动 => 被裁掉且触达不到的内容
    clippedButUnreachable: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1
      && Math.max(canScrollX, htmlScrollLeft, bodyScrollLeft) === 0,
  });
})()`;

const OVERFLOW_CHAIN = `(() => {
  const lw = document.documentElement.clientWidth;
  let worst = null;
  for (const el of document.querySelectorAll('body *')) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    if (!worst || r.right > worst.right) worst = { right: r.right, el };
  }
  if (!worst) return JSON.stringify({ none: true });
  const chain = [];
  let e = worst.el;
  while (e && e !== document.documentElement) {
    const r = e.getBoundingClientRect();
    const cs = getComputedStyle(e);
    chain.push({ tag: e.tagName.toLowerCase(), cls: String(e.className||'').slice(0,110),
      w: Math.round(r.width), left: Math.round(r.left), right: Math.round(r.right),
      display: cs.display, flex: cs.flex, minWidth: cs.minWidth, width: cs.width, overflowX: cs.overflowX,
      scrollW: e.scrollWidth, text: (e.textContent||'').trim().slice(0,30) });
    e = e.parentElement;
  }
  return JSON.stringify({ layoutWidth: lw,
    htmlOverflowX: getComputedStyle(document.documentElement).overflowX,
    bodyOverflowX: getComputedStyle(document.body).overflowX,
    bodyScrollWidth: document.body.scrollWidth, chain });
})()`;

// 找出真正“探出”布局视口的最深层元素（逐层下钻到无子元素再越界者）
const DEEPEST_OVERFLOW = `(() => {
  const lw = document.documentElement.clientWidth;
  const bad = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.right > lw + 1; };
  const out = [];
  for (const el of document.querySelectorAll('body *')) {
    if (!bad(el)) continue;
    let cur = el;
    while ([...cur.children].some(bad)) cur = [...cur.children].find(bad);
    const r = cur.getBoundingClientRect();
    const cs = getComputedStyle(cur);
    out.push({ tag: cur.tagName.toLowerCase(), cls: String(cur.className||'').slice(0,110),
      rect: [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)],
      width: cs.width, minWidth: cs.minWidth, whiteSpace: cs.whiteSpace, display: cs.display,
      text: (cur.textContent||'').trim().slice(0,50) });
    if (out.length > 8) break;
  }
  return JSON.stringify({ layoutWidth: lw, count: out.length, elements: out });
})()`;

const OVERLAP = `(() => {
  const sel = 'main p, main li, main h1, main h2, main h3, main h4, main span, main td, main th, main blockquote, main code, main pre, main img, main button, main a';
  const nodes = [...document.querySelectorAll(sel)].filter((el) => {
    const cs = getComputedStyle(el);
    if (cs.position === 'fixed' || cs.position === 'absolute' || cs.visibility === 'hidden' || cs.display === 'none') return false;
    if (cs.opacity === '0') return false;
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) return false;
    // 只取叶子文本节点，避免父子自身相交造成噪声
    return ![...el.children].some((c) => { const cr = c.getBoundingClientRect();
      return cr.width > 4 && cr.height > 4 && (c.textContent || '').trim().length > 0; });
  });
  const hits = [];
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const a = nodes[i].getBoundingClientRect(), b = nodes[j].getBoundingClientRect();
      const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (w <= 1 || h <= 1) continue;
      const area = w * h;
      const small = Math.min(a.width * a.height, b.width * b.height);
      if (area / small > 0.25) {
        hits.push({ overlapPct: Math.round((area / small) * 100),
          a: { tag: nodes[i].tagName.toLowerCase(), cls: String(nodes[i].className||'').slice(0,70), rect: [Math.round(a.left),Math.round(a.top),Math.round(a.right),Math.round(a.bottom)], text: (nodes[i].textContent||'').trim().slice(0,30) },
          b: { tag: nodes[j].tagName.toLowerCase(), cls: String(nodes[j].className||'').slice(0,70), rect: [Math.round(b.left),Math.round(b.top),Math.round(b.right),Math.round(b.bottom)], text: (nodes[j].textContent||'').trim().slice(0,30) } });
      }
      if (hits.length > 8) return JSON.stringify(hits);
    }
  }
  return JSON.stringify(hits);
})()`;

// 底部固定条是否遮挡内容：正文最后一个可见元素底边 vs 底栏顶边
const BOTTOM_BAR = `(() => {
  const vh = window.innerHeight;
  const bars = [...document.querySelectorAll('body *')].filter((el) => {
    const cs = getComputedStyle(el);
    if (cs.position !== 'fixed' && cs.position !== 'sticky') return false;
    const r = el.getBoundingClientRect();
    return r.width > 100 && r.height > 20 && r.bottom > vh - 80 && r.top < vh;
  });
  return JSON.stringify(bars.map((el) => { const r = el.getBoundingClientRect();
    return { tag: el.tagName.toLowerCase(), cls: String(el.className||'').slice(0,80), position: getComputedStyle(el).position,
      rect: [Math.round(r.left),Math.round(r.top),Math.round(r.right),Math.round(r.bottom)], text: (el.textContent||'').trim().slice(0,30) }; }));
})()`;

// ===== P1 专项：div.safe-bottom.fixed 悬浮容器是否被注释文本撑爆、与正文/重做按钮重叠 =====
// 直接按类名定位，避免依赖 i18n 文案
const P1_PROBE = `(() => {
  const panel = document.querySelector('div.safe-bottom.fixed');
  const txt = (el) => (el ? (el.textContent || '').trim() : '');
  const rectOf = (el) => { if (!el) return null; const b = el.getBoundingClientRect();
    return [Math.round(b.left), Math.round(b.top), Math.round(b.right), Math.round(b.bottom),
            Math.round(b.width), Math.round(b.height)]; };
  const inter = (a, b) => { if (!a || !b) return null;
    const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
    const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    if (w <= 0 || h <= 0) return { w: 0, h: 0, area: 0, pctOfA: 0, pctOfB: 0 };
    const area = w * h;
    return { w: Math.round(w), h: Math.round(h), area: Math.round(area),
      pctOfA: Math.round((area / (a.width * a.height)) * 100),
      pctOfB: Math.round((area / (b.width * b.height)) * 100) }; };

  const out = { found: !!panel };
  if (!panel) return JSON.stringify(out);
  const pr = panel.getBoundingClientRect();
  out.rect = rectOf(panel);
  out.panelText = txt(panel).slice(0, 160);
  // 注释泄漏特征：容器内出现 /* ... */ 字面量，或直接子文本节点非空
  out.hasBareComment = /\\/\\*[\\s\\S]*\\*\\//.test(txt(panel));
  out.ownTextNodes = [...panel.childNodes].filter((n) => n.nodeType === 3 && n.textContent.trim())
    .map((n) => n.textContent.trim().slice(0, 120));
  // 子元素（预期只有 Button：图标 + 文案）
  out.children = [...panel.children].map((c) => ({ tag: c.tagName.toLowerCase(),
    cls: String(c.className || '').slice(0, 60), rect: rectOf(c), text: txt(c).slice(0, 20) }));
  out.panelButtonCount = panel.querySelectorAll('button').length;

  // 「重做本章节/重做本节」按钮（可能在正文里，也可能在悬浮容器里）
  const redo = [...document.querySelectorAll('button')].find((b) => /重做/.test(b.textContent || ''));
  out.redoButton = { rect: rectOf(redo), text: txt(redo).slice(0, 24),
    insidePanel: !!(redo && panel.contains(redo)) };
  out.panelVsRedo = inter(pr, redo ? redo.getBoundingClientRect() : null);

  // 正文可见列表项 / 段落：统计被悬浮容器覆盖的面积占比
  const content = [...document.querySelectorAll('main li, main p, main blockquote, main table')]
    .filter((el) => { const r = el.getBoundingClientRect();
      return r.width > 4 && r.height > 4 && r.bottom > 0 && r.top < window.innerHeight; });
  let totalArea = 0, covered = 0, hits = [];
  for (const el of content) {
    const r = el.getBoundingClientRect();
    const it = inter(pr, r);
    if (!it) continue;
    totalArea += r.width * r.height;
    covered += it.area;
    if (it.area > 0 && it.pctOfB > 5) hits.push({ tag: el.tagName.toLowerCase(),
      text: txt(el).slice(0, 30), rect: rectOf(el), overlapPctOfEl: it.pctOfB, area: it.area });
  }
  out.contentCoveredPct = totalArea ? Math.round((covered / totalArea) * 1000) / 10 : 0;
  out.coveredSamples = hits.slice(0, 5);

  // 可点性：面板所在矩形四角 + 中心、以及「重做」按钮中心，命中栈最上层是谁
  const pts = [];
  const push = (x, y, label) => { if (!(x >= 0 && y >= 0 && x <= innerWidth && y <= innerHeight)) return;
    const hit = document.elementFromPoint(x, y);
    const stack = document.elementsFromPoint(x, y).slice(0, 3).map((e) => {
      const cs = getComputedStyle(e);
      return { tag: e.tagName.toLowerCase(), cls: String(e.className || '').slice(0, 70),
        pos: cs.position, z: cs.zIndex, text: txt(e).slice(0, 28) }; });
    pts.push({ label, x: Math.round(x), y: Math.round(y), topIsPanel: !!(hit && panel.contains(hit)), stack }); };
  push(pr.left + 8, pr.top + 6, 'panel左上内');
  push(pr.left + 8, pr.bottom - 6, 'panel左下内');
  push((pr.left + pr.right) / 2, (pr.top + pr.bottom) / 2, 'panel中心');
  push(pr.right - 8, pr.top + 8, 'panel右上内');
  if (redo) { const rr = redo.getBoundingClientRect(); push((rr.left + rr.right) / 2, (rr.top + rr.bottom) / 2, '重做按钮中心'); }
  out.hitTests = pts;
  return JSON.stringify(out);
})()`;

// ===== P3 实测（只测不改）：顶栏品牌链接、阅读页包屑链接的实际可点高度 =====
const P3_PROBE = `(() => {
  const rectOf = (el) => { const b = el.getBoundingClientRect();
    return { w: Math.round(b.width), h: Math.round(b.height), rect: [Math.round(b.left), Math.round(b.top), Math.round(b.right), Math.round(b.bottom)] }; };
  const brand = [...document.querySelectorAll('header a[href]')].find((a) => /MetaPilot/.test(a.textContent || ''));
  const crumb = [...document.querySelectorAll('main a[href]')].find((a) => {
    const r = a.getBoundingClientRect(); return r.top < 200 && (a.textContent || '').trim().length > 0; });
  const cs = brand ? getComputedStyle(brand) : null;
  return JSON.stringify({
    brandLink: brand ? { text: brand.textContent.trim(), ...rectOf(brand),
      paddingTop: cs.paddingTop, paddingBottom: cs.paddingBottom, lineHeight: cs.lineHeight } : null,
    breadcrumbLink: crumb ? { text: crumb.textContent.trim().slice(0, 24), ...rectOf(crumb),
      cls: String(crumb.className || '').slice(0, 60) } : null,
    allMainLinksTop200: [...document.querySelectorAll('main a[href]')].filter((a) => a.getBoundingClientRect().top < 200)
      .map((a) => ({ text: a.textContent.trim().slice(0, 20), ...rectOf(a) })).slice(0, 6),
  });
})()`;

// ===== 桌面端回归：两栏布局 / 统计卡 / 课程网格 =====
const DESKTOP_PROBE = `(() => {
  const r = (el) => { const b = el.getBoundingClientRect(); return [Math.round(b.left), Math.round(b.top), Math.round(b.right), Math.round(b.bottom)]; };
  const cols = (el) => el ? getComputedStyle(el).gridTemplateColumns : null;
  const grids = [...document.querySelectorAll('main div')].filter((e) => {
    const cs = getComputedStyle(e); return cs.display === 'grid' && e.children.length > 1; })
    .slice(0, 6).map((e) => ({ cls: String(e.className || '').slice(0, 70), cols: cols(e),
      childCount: e.children.length, rect: r(e) }));
  const cards = [...document.querySelectorAll('main a[href^="/course"], main a[href]')]
    .filter((a) => /^\\d+\\s*\\/\\s*\\d+/.test((a.textContent || '').replace(/\\s+/g, ' ')))
    .slice(0, 8).map((a) => ({ text: (a.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 24), rect: r(a), w: Math.round(a.getBoundingClientRect().width) }));
  // 两栏：主区里并排的两个大块（目录列 + 内容列）
  const twoCol = (() => {
    const cands = [...document.querySelectorAll('main > * , main > * > *')].filter((e) => {
      const b = e.getBoundingClientRect(); return b.width > 200 && b.height > 300; });
    let best = null;
    for (const c of cands) { for (const d of c.children) {
      const db = d.getBoundingClientRect(), cb = c.getBoundingClientRect();
      if (db.width < 120 || db.height < 200) continue;
      if (db.top < cb.top + 20 || db.bottom > cb.bottom + 20) continue;
      const vOverlap = Math.min(db.right, cb.right) - Math.max(db.left, cb.left);
      if (vOverlap < Math.min(db.width, cb.width) * 0.5) continue; // 垂直堆叠
      if (!best || cb.width < best.parentW) best = { parentCls: String(c.className || '').slice(0, 60), parentW: Math.round(cb.width),
        parentRect: r(c), kids: [...c.children].map((k) => ({ tag: k.tagName.toLowerCase(), cls: String(k.className || '').slice(0, 60), rect: r(k) })) };
    } }
    return best; })();
  return JSON.stringify({ grids, courseCards: cards, twoColumn: twoCol,
    docScrollWidth: document.documentElement.scrollWidth, docClientWidth: document.documentElement.clientWidth });
})()`;

async function main() {
  // 前端 bundle 名带 hash 会变，不做写死断言：动态取出实际 bundle 并核对注释字面量是否已被摇掉
  const distAssets = join(resolve(DIST || join(ROOT, "client", "dist")), "assets");
  const distRoot = resolve(DIST || join(ROOT, "client", "dist"));
  const indexHtml = join(distRoot, "index.html");
  const referenced = existsSync(indexHtml)
    ? readFileSync(indexHtml, "utf8").match(/assets\/(index-[^"']+\.js)/)?.[1]
    : null;
  const bundles = existsSync(distAssets)
    ? readdirSync(distAssets).filter((f) => /^index-.*\.js$/.test(f)) : [];
  // dist/assets 可能保留旧 hash 文件；优先读取 index.html 当前实际引用的 bundle，
  // 避免审计脚本误读旧构建而给出过时结论。
  const auditBundles = referenced && bundles.includes(referenced) ? [referenced] : bundles;
  if (auditBundles.length) {
    const src = readFileSync(join(distAssets, auditBundles[0]), "utf8");
    const leaked = /悬浮按钮：窄屏|左下角按钮/.test(src);
    console.log(`前端 bundle: ${auditBundles.join(", ")} | AskAiPanel 注释字面量残留: ${leaked ? "⚠ 有" : "无 ✅"}`);
  } else {
    console.log("⚠ 未找到 client/dist/assets/index-*.js，请先构建前端");
  }
  await waitHealth();
  const health = await (await fetch(`http://127.0.0.1:${port}/api/health`)).json();
  const learn = await pickLearnRoute();
  console.log("后端 dataDir:", health.dataDir, "| 真实课程:", learn.libName, "/", learn.courseName, "→", learn.route);

  const profile = join(tmpdir(), "mp-audit-chrome-" + Date.now());
  const chrome = spawn(CHROME, [
    "--headless=new", `--remote-debugging-port=${debugPort}`, `--user-data-dir=${profile}`,
    "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--disable-extensions",
    "--force-device-scale-factor=1", "--hide-scrollbars=false", "--mute-audio", "--lang=zh-CN",
    "about:blank",
  ], { stdio: "pipe" });
  let chromeLog = ""; chrome.stderr.on("data", (d) => (chromeLog += d.toString()));

  try {
    // 等待 devtools 端口
    let ver = null;
    for (let i = 0; i < 60; i++) {
      try { ver = await (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).json(); break; } catch (_) { await sleep(300); }
    }
    if (!ver) throw new Error("Chrome DevTools 端口未就绪:\n" + chromeLog.slice(-800));
    console.log("浏览器:", ver["Browser"]);

    const browser = await CDP.connect(ver.webSocketDebuggerUrl);
    const shots = [
      { name: "mobile-library", w: 390, h: 844, path: "/", wait: 5000, probe: VIEWPORT_PROBE, chain: OVERFLOW_CHAIN, p3: true },
      { name: "mobile-drawer", w: 390, h: 844, path: "/", wait: 5000, click: CLICK_HAMBURGER, after: 1500, probe: DRAWER_PROBE, p3: true },
      { name: "mobile-learn", w: 390, h: 844, path: learn.route, wait: 7000, p1: true, p3: true,
        focus: { file: "evidence-mobile-learn-focus.png", y0: 540, y1: 780,
          points: [{ x: 195, y: 640 }, { x: 195, y: 660 }, { x: 195, y: 680 }, { x: 195, y: 700 }] } },
      // 附加证据：滚到「最近学习」卡片区，暴露横向溢出
      { name: "mobile-library-scrolled", w: 390, h: 844, path: "/", wait: 5000,
        scrollTo: "document.querySelector('section.min-w-0')?.scrollIntoView({block:'start'})" },
      { name: "desktop-library", w: 1440, h: 900, path: "/", wait: 5000, p3: true, desktop: true },
      // 附加证据：桌面下的阅读页（用于定位 AskAiPanel 泄漏注释是否与视口无关）
      { name: "desktop-learn", w: 1440, h: 900, path: learn.route, wait: 7000, p1: true,
        focus: { file: "evidence-desktop-learn-focus.png", y0: 300, y1: 560,
          points: [{ x: 720, y: 420 }] } },
    ];
    const report = {};

    for (const s of shots) {
      if (only && !s.name.includes(only)) continue;
      const { targetId } = await browser.send("Target.createTarget", { url: "about:blank" });
      const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
      const page = list.find((t) => t.id === targetId);
      const cdp = await CDP.connect(page.webSocketDebuggerUrl);
      await cdp.send("Page.enable");
      await cdp.send("Runtime.enable");
      await cdp.send("Emulation.setDeviceMetricsOverride", { width: s.w, height: s.h, deviceScaleFactor: 1, mobile: s.w < 700 });
      const loaded = cdp.once("Page.loadEventFired").catch(() => null);
      await cdp.send("Page.navigate", { url: `http://127.0.0.1:${port}${s.path}` });
      await loaded;
      await sleep(s.wait);
      if (s.click) { console.log(`[${s.name}] ${await cdp.evaluate(s.click)}`); await sleep(s.after); }
      if (s.scrollTo) { await cdp.evaluate(s.scrollTo); await sleep(800); }
      else { await cdp.evaluate("window.scrollTo(0,0)"); await sleep(300); }
      const diag = JSON.parse(await cdp.evaluate(DIAG));
      if (s.probe) diag.pageProbe = JSON.parse(await cdp.evaluate(s.probe));
      if (s.chain) { diag.overflowChain = JSON.parse(await cdp.evaluate(s.chain));
        diag.deepestOverflow = JSON.parse(await cdp.evaluate(DEEPEST_OVERFLOW)); }
      diag.overlaps = JSON.parse(await cdp.evaluate(OVERLAP));
      diag.bottomBars = JSON.parse(await cdp.evaluate(BOTTOM_BAR));
      if (s.p1) diag.p1Panel = JSON.parse(await cdp.evaluate(P1_PROBE));
      if (s.p3) diag.p3Targets = JSON.parse(await cdp.evaluate(P3_PROBE));
      if (s.desktop) diag.desktopLayout = JSON.parse(await cdp.evaluate(DESKTOP_PROBE));
      // 溢出判定修正：经典滚动条会占布局宽度，比较元素右缘须用 clientWidth（布局视口宽）
      diag.realHorizontalOverflow = diag.overflowing.length > 0;
      const png = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
      const file = join(OUT_DIR, shotName(s.name) + ".png");
      writeFileSync(file, Buffer.from(png.data, "base64"));
      // 证据放大图：把首个重叠区域按 2 倍放大单独截一张
      if (diag.overlaps.length) {
        const o = diag.overlaps[0];
        const rect = o.a.rect, brect = o.b.rect;
        const clip = { x: Math.max(0, Math.min(rect[0], brect[0]) - 8), y: Math.max(0, Math.min(rect[1], brect[1]) - 8),
          width: 0, height: 0, scale: 2 };
        clip.width = Math.min(390 - clip.x, Math.max(rect[2], brect[2]) - clip.x + 8);
        clip.height = Math.min(s.h, Math.max(rect[3], brect[3]) - clip.y + 8);
        const z = await cdp.send("Page.captureScreenshot", { format: "png", clip });
        writeFileSync(join(OUT_DIR, `evidence-${shotName(s.name)}-overlap.png`), Buffer.from(z.data, "base64"));
      }
      report[s.name] = { file, path: s.path, ...diag };
      // 定点证据：指定区域的放大截图 + 该点命中的元素栈
      if (s.focus) {
        const f = s.focus;
        const z = await cdp.send("Page.captureScreenshot", { format: "png",
          clip: { x: 0, y: f.y0, width: s.w, height: f.y1 - f.y0, scale: 2 } });
        writeFileSync(join(OUT_DIR, shotName(f.file)), Buffer.from(z.data, "base64"));
        for (const pt of (f.points || [f.point])) {
          diag.focusPoints = diag.focusPoints || {};
          diag.focusPoints[`${pt.x},${pt.y}`] = JSON.parse(await cdp.evaluate(`JSON.stringify(document.elementsFromPoint(${pt.x}, ${pt.y}).slice(0,8).map((e) => {
            const r = e.getBoundingClientRect();
            return { tag: e.tagName.toLowerCase(), cls: String(e.className||'').slice(0,90),
              pos: getComputedStyle(e).position, z: getComputedStyle(e).zIndex,
              rect: [Math.round(r.left),Math.round(r.top),Math.round(r.right),Math.round(r.bottom)],
              text: (e.textContent||'').trim().slice(0,60) };
          }))`));
          console.log(`  定点(${pt.x},${pt.y})元素栈:`);
          for (const e of diag.focusPoints[`${pt.x},${pt.y}`]) console.log("    ", e.pos, "z=" + e.z, e.tag, e.cls, e.rect, JSON.stringify(e.text));
        }
        report[s.name] = { file, path: s.path, ...diag };
      }
      cdp.close();
      await browser.send("Target.closeTarget", { targetId });
    }
    browser.close();
    writeFileSync(join(OUT_DIR, (SUFFIX ? "audit-report" + SUFFIX : "audit-report") + ".json"), JSON.stringify(report, null, 2));
    console.log("\n=== 诊断 ===");
    for (const [k, v] of Object.entries(report)) {
      console.log(`\n[${k}] ${v.path}  视口 ${v.innerWidth}x${v.innerHeight}  docScrollWidth=${v.docScrollWidth} clientWidth=${v.docClientWidth} 横向溢出=${v.horizontalOverflow}`);
      console.log("  汉堡:", JSON.stringify(v.hamburger), " 桌面横向导航可见:", v.desktopNavVisible, " 顶栏高:", v.headerHeight);
      if (v.overflowing.length) console.log("  溢出元素:", JSON.stringify(v.overflowing));
      if (v.overlaps?.length) console.log("  ⚠ 元素重叠:", JSON.stringify(v.overlaps, null, 1));
      if (v.bottomBars?.length) console.log("  底部固定/吸底元素:", JSON.stringify(v.bottomBars));
      if (v.smallTargets?.length) console.log("  小于32px触达:", JSON.stringify(v.smallTargets));
      if (v.pageProbe) console.log("  视口探针:", JSON.stringify(v.pageProbe));
      if (v.overflowChain) { console.log("  最宽元素链:"); for (const l of v.overflowChain.chain) console.log("    ", JSON.stringify(l));
        console.log("  越界最深层元素:"); for (const e of v.deepestOverflow.elements) console.log("    ", JSON.stringify(e)); }
      if (v.drawerProbe) console.log("  抽屉:", JSON.stringify(v.drawerProbe));
      if (v.p1Panel) { const p = v.p1Panel;
        console.log("  [P1] 悬浮容器:", p.found ? JSON.stringify(p.rect) : "未找到");
        if (p.found) {
          console.log("      含裸注释:", p.hasBareComment, "| 直接文本节点:", JSON.stringify(p.ownTextNodes));
          console.log("      容器文本:", JSON.stringify(p.panelText));
          console.log("      子元素:", JSON.stringify(p.children));
          console.log("      重做按钮:", JSON.stringify(p.redoButton), "| 与容器交集:", JSON.stringify(p.panelVsRedo));
          console.log("      正文被覆盖面积占比:", p.contentCoveredPct + "%", JSON.stringify(p.coveredSamples));
          for (const h of (p.hitTests || [])) console.log(`      命中(${h.x},${h.y}) ${h.label}: topIsPanel=${h.topIsPanel} →`, JSON.stringify(h.stack[0]));
        } }
      if (v.p3Targets) console.log("  [P3] 品牌链接:", JSON.stringify(v.p3Targets.brandLink), " 包屑链接:", JSON.stringify(v.p3Targets.breadcrumbLink));
      if (v.desktopLayout) console.log("  [桌面] 两栏:", JSON.stringify(v.desktopLayout.twoColumn), "\n      网格:", JSON.stringify(v.desktopLayout.grids), "\n      课程卡:", JSON.stringify(v.desktopLayout.courseCards));
    }
    console.log("\n=== 产出 ===");
    for (const f of ["mobile-library", "mobile-drawer", "mobile-learn", "desktop-library", "desktop-learn", "mobile-library-scrolled"]) {
      const p = join(OUT_DIR, f + ".png");
      console.log(existsSync(p) ? `${p} (${statSync(p).size} bytes)` : `${p} 缺失`);
    }
  } finally {
    chrome.kill();
    spawnSync("taskkill", ["/pid", String(chrome.pid), "/T", "/F"], { stdio: "ignore" });
    rmSync(profile, { recursive: true, force: true });
    proc.kill();
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
  }
}

try { await main(); }
catch (e) { console.error(e); process.exitCode = 1; }
