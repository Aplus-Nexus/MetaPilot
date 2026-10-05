// 一次性脚本：在真生产上跑一组可读性量化，对每一页记
//   - 可见正文比例（textContent 总高 / 总内容高）
//   - 平均字号、最小字号
//   - 正文 viewport 占比（首屏正文高度 / 视口高）
//   - 行宽（px）
//   - 是否有被遮挡（fixed 元素挡到正文）

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const SITE = "https://mp.yunchengai.site";
const PASSWORD = "metapilot123";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "docs", "screenshots");
mkdirSync(OUT, { recursive: true });

const CHROME = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
].find((p) => existsSync(p));
if (!CHROME) throw new Error("未找到 Chrome/Edge");

const PROFILE = join(ROOT, ".chrome-audit-tmp");
rmSync(PROFILE, { recursive: true, force: true });

const DEBUG_PORT = 19232;
const proc = spawn(CHROME, [
  "--headless=new",
  `--remote-debugging-port=${DEBUG_PORT}`,
  "--remote-debugging-address=127.0.0.1",
  "--disable-gpu", "--no-sandbox", "--hide-scrollbars",
  `--user-data-dir=${PROFILE}`,
  "about:blank",
], { stdio: ["ignore", "ignore", "ignore"] });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitForDebugger() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`); if (r.ok) return await r.json(); } catch {}
    await sleep(250);
  }
  throw new Error("Chrome 未就绪");
}

class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map();
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { res, rej } = this.pending.get(msg.id); this.pending.delete(msg.id);
        msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
      }
    });
  }
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => { ws.addEventListener("open", res, { once: true }); ws.addEventListener("error", rej, { once: true }); });
    return new CDP(ws);
  }
  send(method, params = {}, sessionId = null) {
    const id = ++this.id;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    this.ws.send(JSON.stringify(payload));
    return new Promise((res, rej) => this.pending.set(id, { res, rej }));
  }
  async attach(targetId) { return (await this.send("Target.attachToTarget", { targetId, flatten: true })).sessionId; }
  async close() { try { this.ws.close(); } catch {} }
}

const findings = {};
const targets = [
  { name: "mobile-library", url: "/", width: 390, height: 844 },
  { name: "mobile-learn",    url: null, width: 390, height: 844 },  // url 在脚本里取真实
  { name: "desktop-library", url: "/", width: 1440, height: 900 },
  { name: "desktop-learn",    url: null, width: 1440, height: 900 },
];

(async () => {
  const info = await waitForDebugger();
  const cdp = await CDP.connect(info.webSocketDebuggerUrl);
  const tgt = await cdp.send("Target.createTarget", { url: "about:blank" });
  const sid = await cdp.attach(tgt.targetId);
  const send = (m, p) => cdp.send(m, p, sid);

  await send("Page.enable", {});
  await send("Runtime.enable", {});
  await send("Network.enable", {});

  async function evalJs(expr) {
    const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r.result?.value;
  }
  async function nav(url) { await send("Page.navigate", { url }); await sleep(2200); }
  async function shot(name) {
    const r = await send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(OUT, name), Buffer.from(r.data, "base64"));
  }

  // ---- 登录 ----
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await nav(SITE + "/");
  let csrf = "";
  for (let i = 0; i < 30; i++) {
    csrf = await evalJs(`(document.cookie.match(/mp_csrf=([0-9a-f]+)/) || [])[1] || ""`);
    if (csrf) break;
    await sleep(200);
  }
  if (!csrf) throw new Error("no csrf");
  await evalJs(`(async () => {
    await fetch("/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json", "X-CSRF-Token": ${JSON.stringify(csrf)} }, credentials: "same-origin", body: ${JSON.stringify(JSON.stringify({ password: PASSWORD }))} });
  })()`);

  // 取真实 learn route
  const libs = await evalJs(`(async () => (await (await fetch("/api/libraries", { credentials: "same-origin" })).json()))()`);
  let learn = null;
  for (const L of libs) for (const f of L.folders || []) if (f.kind === "course" && f.firstSectionId) { learn = f; break; }
  if (!learn) for (const L of libs) for (const f of L.folders || []) if (f.firstSectionId) { learn = f; break; }
  const learnUrl = `/learn/${learn.id}/${learn.firstSectionId}`;

  for (const t of targets) {
    const url = t.url === null ? learnUrl : t.url;
    await send("Emulation.setDeviceMetricsOverride", { width: t.width, height: t.height, deviceScaleFactor: t.width > 600 ? 1 : 2, mobile: t.width <= 600 });
    await nav(SITE + url);
    // 等内容稳定
    await sleep(1200);

    // 量化分析
    const metric = await evalJs(`(() => {
      const de = document.documentElement;
      const vp = { w: window.innerWidth, h: window.innerHeight };
      const cw = de.clientWidth;
      // 主滚区（LearnPage 里 .flex-1.flex.min-h-0.flex-col 容器或 fallback 到 body）
      const mainScroll = document.querySelector('[data-slot="scroll-area-viewport"], main, body') || document.body;
      // 找出正文区：包含 markdown-body 的最近 article / main
      const article = document.querySelector('article, .markdown-body')?.closest('article') || document.querySelector('.markdown-body')?.parentElement || document.querySelector('main') || document.body;
      // 取正文文字节点（限定文章 + markdown）
      const articleText = article?.innerText || article?.textContent || "";
      // 字号统计：遍历 markdown-body 元素的 computed fontSize
      const textNodes = article?.querySelectorAll('p, li, h1, h2, h3, h4, h5, h6, blockquote, code') || [];
      const sizes = [];
      for (const n of textNodes) {
        const cs = getComputedStyle(n);
        const fs = parseFloat(cs.fontSize);
        if (fs > 0) sizes.push(fs);
      }
      const fsMin = sizes.length ? Math.min(...sizes) : null;
      const fsAvg = sizes.length ? sizes.reduce((a, b) => a + b, 0) / sizes.length : null;
      const fsMax = sizes.length ? Math.max(...sizes) : null;
      // 行宽：正文段落最大宽度
      let maxLinePx = 0;
      for (const n of textNodes) {
        const r = n.getBoundingClientRect();
        if (r.width > maxLinePx) maxLinePx = r.width;
      }
      // 正文首屏占比：article 顶到底部超过 viewport 的部分（>1.0 = 一屏放不下）
      const articleRect = article?.getBoundingClientRect();
      const articleVisible = articleRect ? Math.max(0, Math.min(articleRect.bottom, vp.h) - Math.max(articleRect.top, 0)) : 0;
      const articleVisibleRatio = articleRect ? articleVisible / Math.min(articleRect.height, vp.h) : 0;
      // 是否有 fixed 元素挡到 article
      const articleCx = articleRect ? articleRect.left + articleRect.width / 2 : cw / 2;
      const articleCy = articleRect && articleRect.top < vp.h ? articleRect.top + 40 : vp.h / 2;
      let occluder = null;
      if (document.elementFromPoint) {
        const top = document.elementFromPoint(articleCx, Math.min(vp.h - 50, articleCy));
        if (top) {
          let el = top;
          while (el && el !== document.body) {
            const cs = getComputedStyle(el);
            if (cs.position === 'fixed' && !article.contains(el)) {
              occluder = { tag: el.tagName.toLowerCase(), cls: String(el.className || '').slice(0, 80) };
              break;
            }
            el = el.parentElement;
          }
        }
      }
      return JSON.stringify({
        viewport: vp,
        scrollWidth: de.scrollWidth,
        clientWidth: cw,
        horizontalOverflow: de.scrollWidth > cw,
        article: articleRect ? {
          top: Math.round(articleRect.top),
          bottom: Math.round(articleRect.bottom),
          left: Math.round(articleRect.left),
          right: Math.round(articleRect.right),
          width: Math.round(articleRect.width),
          height: Math.round(articleRect.height),
          visibleHeight: Math.round(articleVisible),
          visibleRatio: articleVisibleRatio,
        } : null,
        fontSize: { min: fsMin, avg: fsAvg, max: fsMax, samples: sizes.length },
        maxLinePx: Math.round(maxLinePx),
        textLength: articleText.length,
        occluder,
      });
    })()`);
    const m = typeof metric === "string" ? JSON.parse(metric) : metric;
    findings[t.name] = { url, viewport: { w: t.width, h: t.height }, ...m };
    console.log("\n[" + t.name + "] " + url);
    console.log("  viewport", m.viewport, " scrollWidth/clientWidth =", m.scrollWidth + "/" + m.clientWidth);
    console.log("  article rect:", m.article);
    console.log("  fontSize min/avg/max =", m.fontSize.min, m.fontSize.avg, m.fontSize.max, "(n=" + m.fontSize.samples + ")");
    console.log("  maxLinePx:", m.maxLinePx, "  textLength:", m.textLength);
    console.log("  occluder:", m.occluder);
    await shot("audit-" + t.name + ".png");
  }

  // 关掉
  try { proc.kill(); } catch {}
  writeFileSync(join(OUT, "audit-mobile-readability.json"), JSON.stringify(findings, null, 2));
  console.log("\n  saved audit-mobile-readability.json");
  setTimeout(() => process.exit(0), 300);
})().catch((e) => { console.error("ERR", e?.stack || e); try { proc.kill(); } catch {}; process.exit(1); });