// 一次性：对真实生产站点 https://mp.yunchengai.site 截图
// Node 22 自带 WebSocket + global fetch，零依赖
import { spawn, spawnSync } from "node:child_process";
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

const PROFILE = join(ROOT, ".chrome-prod-tmp");
rmSync(PROFILE, { recursive: true, force: true });

const DEBUG_PORT = 19228;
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
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); this.sessions = new Map();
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
  async attach(targetId) {
    const r = await this.send("Target.attachToTarget", { targetId, flatten: true });
    return r.sessionId;
  }
  async close() { try { this.ws.close(); } catch {} }
}

const log = (...a) => console.log(...a);
const findings = [];
function note(k, v) { findings.push({ k, v }); log("  ·", k, "=", typeof v === "object" ? JSON.stringify(v) : v); }

(async () => {
  const info = await waitForDebugger();
  const cdp = await CDP.connect(info.webSocketDebuggerUrl);
  const tgt = await cdp.send("Target.createTarget", { url: "about:blank" });
  const sid = await cdp.attach(tgt.targetId);
  const send = (m, p) => cdp.send(m, p, sid);

  await send("Page.enable", {});
  await send("Runtime.enable", {});
  await send("Network.enable", {});

  // 移动视口
  await send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });

  // 抓取 response body 用
  let lastResponse = { status: 0, headers: {} };
  const seen = [];
  // 抓 ETag / Cache-Control 等：每次 Network.responseReceived 都记一次
  cdp.ws.addEventListener("message", (ev) => {
    const m = JSON.parse(ev.data);
    if (m.method === "Network.responseReceived") {
      const r = m.params.response;
      seen.push({ url: r.url, status: r.status, etag: r.headers["etag"] || r.headers["ETag"], cc: r.headers["cache-control"] || r.headers["Cache-Control"] });
    }
  });

  async function evalJs(expr) {
    const r = await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r.result?.value;
  }
  async function shot(name) {
    const r = await send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(OUT, name), Buffer.from(r.data, "base64"));
    log("  saved", name);
  }
  async function nav(url) {
    await send("Page.navigate", { url });
    // 等 load 事件
    await sleep(2500);
  }

  // ---- 1. 打开登录页 ----
  log("\n[1] 打开登录页");
  await nav(SITE + "/");
  const onLogin = await evalJs(`!!document.querySelector('input[type="password"]')`);
  note("登录页出现", onLogin);
  await shot("prod-login-page.png");

  // 等登录页 JS 生成 mp_csrf cookie
  let csrf = "";
  for (let i = 0; i < 30; i++) {
    csrf = await evalJs(`(document.cookie.match(/mp_csrf=([0-9a-f]+)/) || [])[1] || ""`);
    if (csrf) break;
    await sleep(200);
  }
  note("mp_csrf 已获取", !!csrf);
  if (!csrf) throw new Error("登录页 JS 未生成 mp_csrf cookie");

  // 用 fetch 模拟登录
  const loginRes = await evalJs(`(async () => {
    const r = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": ${JSON.stringify(csrf)} },
      credentials: "same-origin",
      body: ${JSON.stringify(JSON.stringify({ password: PASSWORD }))},
    });
    return { status: r.status, body: await r.text() };
  })()`);
  note("login", `${loginRes.status} ${loginRes.body}`);

  // 重载到主界面
  await nav(SITE + "/");

  // ---- 2. mobile-library ----
  log("\n[2] mobile-library");
  const layout = await evalJs(`(() => {
    const de = document.documentElement;
    const overflows = [];
    for (const el of document.querySelectorAll('body *')) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const cs = getComputedStyle(el);
      if (cs.position === 'fixed') continue;
      if (r.right > de.clientWidth + 1) overflows.push({ tag: el.tagName.toLowerCase(), right: Math.round(r.right), cls: String(el.className || '').slice(0, 60) });
      if (overflows.length >= 5) break;
    }
    return JSON.stringify({
      scrollWidth: de.scrollWidth, clientWidth: de.clientWidth,
      hasHamburger: !!document.querySelector('header button[title*="菜单"], header button[title*="menu"]'),
      overflows,
    });
  })()`);
  const layoutObj = JSON.parse(layout);
  note("scrollWidth/clientWidth", `${layoutObj.scrollWidth}/${layoutObj.clientWidth}`);
  note("汉堡按钮存在", layoutObj.hasHamburger);
  note("越界元素数", layoutObj.overflows.length);
  await shot("prod-mobile-library.png");

  // ---- 3. mobile-drawer ----
  log("\n[3] mobile-drawer");
  await evalJs(`(() => {
    const b = document.querySelector('header button[title*="菜单"], header button[title*="menu"]') ||
               document.querySelector('header button');
    if (b) b.click();
    return !!b;
  })()`);
  await sleep(700);
  await shot("prod-mobile-drawer.png");
  // 关掉
  await evalJs(`(() => {
    const overlay = document.querySelector('[data-state="open"][role="dialog"] button[aria-label*="lose"], [data-state="open"][role="dialog"] button:last-child');
    if (overlay) overlay.click();
  })()`);
  await sleep(400);

  // ---- 4. mobile-learn ----
  log("\n[4] mobile-learn");
  const libs = await evalJs(`(async () => (await (await fetch("/api/libraries", { credentials: "same-origin" })).json()))()`);
  let learn = null;
  for (const L of libs) for (const f of L.folders || []) if (f.kind === "course" && f.firstSectionId) { learn = f; break; }
  if (!learn) for (const L of libs) for (const f of L.folders || []) if (f.firstSectionId) { learn = f; break; }
  note("learn 路由", `/learn/${learn.id}/${learn.firstSectionId}  (${learn.name})`);
  await nav(`${SITE}/learn/${learn.id}/${learn.firstSectionId}`);
  await shot("prod-mobile-learn.png");

  // ---- 5. 304 验证 ----
  log("\n[5] 304 条件请求");
  const cond = await evalJs(`(async () => {
    const r = await fetch("/api/libraries", { credentials: "same-origin" });
    const etag = r.headers.get("etag");
    const r2 = await fetch("/api/libraries", { credentials: "same-origin", headers: { "If-None-Match": etag } });
    return { etag, status: r2.status, len: (await r2.text()).length };
  })()`);
  note("ETag", cond.etag);
  note("If-None-Match 二次", `${cond.status} bodyLen=${cond.len}`);

  // ---- 6. 资源缓存头 ----
  log("\n[6] 资源缓存头");
  const cache = await evalJs(`(async () => {
    const html = await (await fetch("/")).text();
    const asset = (html.match(/\\/assets\\/[^"']+\\.js/) || [])[0];
    const rA = await fetch(asset);
    const rI = await fetch("/");
    return JSON.stringify({
      asset: asset,
      assetCC: rA.headers.get("cache-control"),
      assetType: rA.headers.get("content-type"),
      indexCC: rI.headers.get("cache-control"),
    });
  })()`);
  const cacheObj = typeof cache === "string" ? JSON.parse(cache) : cache;
  note("/assets/*.js 路径", cacheObj.asset);
  note("/assets/*.js Cache-Control", cacheObj.assetCC);
  note("/assets/*.js Content-Type", cacheObj.assetType);
  note("index.html Cache-Control", cacheObj.indexCC);

  // ---- 7. 桌面视口 ----
  log("\n[7] 桌面视口 /");
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await nav(SITE + "/");
  await shot("prod-desktop-library.png");

  log("\nDONE");
  try { proc.kill(); } catch {}
  setTimeout(() => process.exit(0), 300);
})().catch((e) => { console.error("ERR", e?.stack || e); try { proc.kill(); } catch {}; process.exit(1); });