// 一次性：验证真生产上 readerMode 进入后 chrome 是否真的消失
// 进入 readerMode 真实点击 → 量 chrome 总高度 + 问 AI 是否还浮着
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

const PROFILE = join(ROOT, ".chrome-reader-tmp");
rmSync(PROFILE, { recursive: true, force: true });
const DEBUG_PORT = 19236;
const proc = spawn(CHROME, [
  "--headless=new", `--remote-debugging-port=${DEBUG_PORT}`, "--disable-gpu",
  "--no-sandbox", "--hide-scrollbars", `--user-data-dir=${PROFILE}`, "about:blank",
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
    ws.addEventListener("message", (ev) => { const m = JSON.parse(ev.data);
      if (m.id && this.pending.has(m.id)) { const { res, rej } = this.pending.get(m.id); this.pending.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); }
    });
  }
  static async connect(url) { const ws = new WebSocket(url);
    await new Promise((res, rej) => { ws.addEventListener("open", res, { once: true }); ws.addEventListener("error", rej, { once: true }); }); return new CDP(ws);
  }
  send(method, params = {}, sid = null) {
    const id = ++this.id; const p = { id, method, params }; if (sid) p.sessionId = sid;
    this.ws.send(JSON.stringify(p));
    return new Promise((res, rej) => this.pending.set(id, { res, rej }));
  }
  async attach(t) { return (await this.send("Target.attachToTarget", { targetId: t, flatten: true })).sessionId; }
}

(async () => {
  const info = await waitForDebugger();
  const cdp = await CDP.connect(info.webSocketDebuggerUrl);
  const tgt = await cdp.send("Target.createTarget", { url: "about:blank" });
  const sid = await cdp.attach(tgt.targetId);
  const send = (m, p) => cdp.send(m, p, sid);

  await send("Page.enable", {});
  await send("Runtime.enable", {});
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });

  async function ev(e) {
    const r = await send("Runtime.evaluate", { expression: e, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r.result?.value;
  }
  async function shot(n) {
    const r = await send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(OUT, n), Buffer.from(r.data, "base64"));
  }
  async function nav(u) { await send("Page.navigate", { url: u }); await sleep(2200); }

  // login
  await nav(SITE + "/");
  let csrf = "";
  for (let i = 0; i < 30; i++) {
    csrf = await ev(`(document.cookie.match(/mp_csrf=([0-9a-f]+)/) || [])[1] || ""`);
    if (csrf) break;
    await sleep(200);
  }
  await ev(`(async () => { await fetch("/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json", "X-CSRF-Token": ${JSON.stringify(csrf)} }, credentials: "same-origin", body: ${JSON.stringify(JSON.stringify({ password: PASSWORD }))} }); })()`);

  // learn
  const libs = await ev(`(async () => (await (await fetch("/api/libraries", { credentials: "same-origin" })).json()))()`);
  let learn = null;
  for (const L of libs) for (const f of L.folders || []) if (f.kind === "course" && f.firstSectionId) { learn = f; break; }
  await nav(`${SITE}/learn/${learn.id}/${learn.firstSectionId}`);
  await sleep(1500);

  // 基线：量 chrome
  const baseline = await ev(`(() => {
    const h = document.querySelector('header')?.getBoundingClientRect();
    const sub = [...document.querySelectorAll('div.flex.items-center.justify-between.gap-1.border-b')].pop()?.getBoundingClientRect();
    const ask = [...document.querySelectorAll('button')].find(b => /问 AI/.test(b.textContent))?.getBoundingClientRect();
    const bottom = document.querySelector('main > div > div > div:last-child')?.getBoundingClientRect();
    return JSON.stringify({ header: h && { top: Math.round(h.top), bottom: Math.round(h.bottom), height: Math.round(h.height) },
      sub: sub && { top: Math.round(sub.top), bottom: Math.round(sub.bottom), height: Math.round(sub.height) },
      askAi: ask && { top: Math.round(ask.top), bottom: Math.round(ask.bottom), left: Math.round(ask.left), right: Math.round(ask.right), w: Math.round(ask.width), h: Math.round(ask.height) },
      vp: { w: window.innerWidth, h: window.innerHeight } });
  })()`);
  console.log("baseline (无全屏):", baseline);
  await shot("reader-mode-before.png");

  // 找全屏按钮并点击（sub-header 上的 Maximize2 在 mobile）
  // 实际上 ReaderToolbar 在 sub-header 的右侧
  // 触发：查找 title 为"全屏阅读"的按钮
  const clicked = await ev(`(() => {
    const btns = [...document.querySelectorAll('button')];
    const b = btns.find(x => (x.getAttribute('title') || '').includes('全屏阅读'));
    if (!b) return 'NOT_FOUND';
    b.click();
    return 'CLICKED';
  })()`);
  console.log("点击全屏:", clicked);
  await sleep(800);

  const readerMode = await ev(`(() => {
    const root = document.documentElement;
    const htmlClasses = root.className;
    const htmlAttrs = [...root.attributes].map(a => a.name + '=' + a.value).join(' ');
    const h = document.querySelector('header')?.getBoundingClientRect();
    const sub = [...document.querySelectorAll('div.flex.items-center.justify-between.gap-1.border-b')].pop()?.getBoundingClientRect();
    const ask = [...document.querySelectorAll('button')].find(b => /问 AI/.test(b.textContent))?.getBoundingClientRect();
    const bottom = document.querySelector('main > div > div > div:last-child')?.getBoundingClientRect();
    const exitBtn = [...document.querySelectorAll('button[data-reader-show]')].map(b => {
      const r = b.getBoundingClientRect();
      return { title: b.title, x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), display: r.width > 0 ? 'visible' : 'hidden' };
    });
    const exitBtnCount = document.querySelectorAll('button[data-reader-show]').length;
    const articleRect = document.querySelector('article')?.getBoundingClientRect();
    return JSON.stringify({ htmlClasses, htmlAttrs,
      header: h && { display: h.width > 0 ? 'visible' : 'hidden', height: Math.round(h.height) },
      sub: sub && { display: sub.width > 0 ? 'visible' : 'hidden', height: Math.round(sub.height) },
      askAi: ask && { w: Math.round(ask.width), h: Math.round(ask.height) },
      bottom: bottom && { display: bottom.width > 0 ? 'visible' : 'hidden', height: Math.round(bottom.height) },
      exitBtn, exitBtnCount,
      article: articleRect && { top: Math.round(articleRect.top), bottom: Math.round(articleRect.bottom), width: Math.round(articleRect.width), height: Math.round(articleRect.height) } });
  })()`);
  console.log("进入 readerMode 后:", readerMode);
  await shot("reader-mode-after.png");

  try { proc.kill(); } catch {}
  setTimeout(() => process.exit(0), 200);
})().catch((e) => { console.error("ERR", e?.stack || e); try { proc.kill(); } catch {}; process.exit(1); });