// 一次性脚本：在真实生产站点 https://mp.yunchengai.site 上做截图与缓存/溢出/路由实测。
//
// 流程：
//   1) CDP 打开生产首页 → 截图 prod-login-page.png（验证登录页存在 + password input）
//   2) 从 page context document.cookie 取 mp_csrf；用同 token POST /api/auth/login
//      拿到 mp_session；通过 CDP Network.setCookie 注入到浏览器
//   3) reload / 拿 SPA → 拿真实 firstSectionId，截 4 张目标图
//   4) 量化检查：304 命中 / body 横向溢出 / 资源缓存头
//
// 不写 mock。口令走进程内 const，不落盘、不打印。
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync, rmSync, statSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = join(ROOT, "docs", "screenshots");
mkdirSync(OUT_DIR, { recursive: true });

// 站点访问口令（仅进程内 const）
const PASSWORD = "metapilot123";
const ORIGIN = "https://mp.yunchengai.site";

const CHROME = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
].find((p) => existsSync(p));
if (!CHROME) throw new Error("未找到 Chrome/Edge");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const debugPort = 19233;

// ---------------- 最小 CDP 客户端 ----------------
class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map(); this.listeners = new Map();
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
    // 在 page context 中注入 ORIGIN/PASSWORD 常量。包成 async IIFE 避免与同上下文先前声明冲突
    const wrapped = `(async () => { const ORIGIN = ${JSON.stringify(ORIGIN)}; const PASSWORD = ${JSON.stringify(PASSWORD)};\nreturn await (${expr});\n})()`;
    const r = await this.send("Runtime.evaluate", { expression: wrapped, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error("eval error: " + JSON.stringify(r.exceptionDetails));
    return r.result?.value;
  }
  close() { try { this.ws.close(); } catch (_) {} }
}

const PROBE_PASSWORD_INPUT = `(() => {
  const i = document.querySelector('input[type="password"]');
  if (!i) return JSON.stringify({ found: false });
  const r = i.getBoundingClientRect();
  return JSON.stringify({ found: true, type: i.type, name: i.name || null, id: i.id || null,
    rect: [Math.round(r.left), Math.round(r.top), Math.round(r.right), Math.round(r.bottom)],
    visible: r.width > 0 && r.height > 0 });
})()`;

const PROBE_APP_SHELL = `(() => {
  const headerBtn = [...document.querySelectorAll('header button')];
  const hamburger = headerBtn.find((b) => /菜单|menu/i.test((b.getAttribute('title') || '') + ' ' + (b.getAttribute('aria-label') || ''))) || headerBtn[0];
  const hambRect = hamburger ? hamburger.getBoundingClientRect() : null;
  const libCards = [...document.querySelectorAll('main a[href]')].filter((a) => /\\/(learn|course|library|folder)/.test(a.getAttribute('href') || ''));
  const navLinks = [...document.querySelectorAll('header a[href], nav a[href]')];
  return JSON.stringify({
    shellFound: !!document.querySelector('header'),
    headerBtnCount: headerBtn.length,
    hamburger: hamburger ? { title: hamburger.getAttribute('title'),
      ariaLabel: hamburger.getAttribute('aria-label'),
      w: hambRect ? Math.round(hambRect.width) : 0,
      h: hambRect ? Math.round(hambRect.height) : 0,
      is44: hambRect && hambRect.width >= 44 && hambRect.height >= 44 } : null,
    libCardCount: libCards.length,
    navLinkCount: navLinks.length,
    title: document.title,
    h1: (document.querySelector('h1, h2')?.textContent || '').trim().slice(0, 80),
  });
})()`;

const PROBE_OVERFLOW = `(() => {
  return JSON.stringify({
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    docScrollWidth: document.documentElement.scrollWidth,
    docClientWidth: document.documentElement.clientWidth,
    bodyScrollWidth: document.body.scrollWidth,
    bodyClientWidth: document.body.clientWidth,
    bodyEqualScroll: document.body.scrollWidth === document.body.clientWidth,
    bodyHorizontalOverflow: document.body.scrollWidth > document.body.clientWidth + 1,
    htmlOverflowX: getComputedStyle(document.documentElement).overflowX,
    bodyOverflowX: getComputedStyle(document.body).overflowX,
  });
})()`;

const CLICK_HAMBURGER = `(() => {
  const btn = [...document.querySelectorAll('header button')].find((b) => {
    const t = (b.getAttribute('title') || '') + ' ' + (b.getAttribute('aria-label') || '');
    return /菜单|menu/i.test(t);
  }) || document.querySelector('header button');
  if (!btn) return 'NO_HAMBURGER';
  btn.click();
  return 'clicked:' + (btn.getAttribute('title') || btn.textContent.trim());
})()`;

const PROBE_DRAWER = `(() => {
  const sel = '[role=dialog], aside.drawer, [data-drawer], .drawer-panel, nav.mobile-nav';
  const d = document.querySelector(sel);
  if (!d) return JSON.stringify({ drawer: null });
  const r = d.getBoundingClientRect();
  const items = [...d.querySelectorAll('a[href], button')].slice(0, 10).map((a) => { const b = a.getBoundingClientRect();
    return { text: (a.textContent || '').trim().slice(0, 24), w: Math.round(b.width), h: Math.round(b.height) }; });
  return JSON.stringify({ drawer: { left: Math.round(r.left), right: Math.round(r.right), w: Math.round(r.width), h: Math.round(r.height),
    visibility: getComputedStyle(d).visibility, transform: getComputedStyle(d).transform },
    itemCount: items.length, items });
})()`;

// ---------------- Cookie 工具 ----------------
async function setCookie(cdp, name, value, domain = ".yunchengai.site", path = "/") {
  await cdp.send("Network.setCookie", {
    name, value, domain, path,
    secure: true, httpOnly: true, sameSite: "Lax",
  });
}

async function capturePng(cdp, w, h, fullPage = false) {
  const params = { format: "png", captureBeyondViewport: fullPage };
  const r = await cdp.send("Page.captureScreenshot", params);
  return Buffer.from(r.data, "base64");
}

async function setViewport(cdp, w, h, mobile) {
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: !!mobile });
}

async function newPage(browserCdp) {
  const { targetId } = await browserCdp.send("Target.createTarget", { url: "about:blank" });
  const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
  const page = list.find((t) => t.id === targetId);
  const cdp = await CDP.connect(page.webSocketDebuggerUrl);
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  await cdp.send("Network.enable");
  return { cdp, targetId };
}

async function closePage(browserCdp, targetId) {
  try { await browserCdp.send("Target.closeTarget", { targetId }); } catch (_) {}
}

// ---------------- 登录（仅一次） ----------------
async function loginFlow(browserCdp, mobileViewport = true) {
  const { cdp, targetId } = await newPage(browserCdp);
  await setViewport(cdp, 390, 844, mobileViewport);

  // 1) 打开登录页
  const loaded = cdp.once("Page.loadEventFired").catch(() => null);
  await cdp.send("Page.navigate", { url: ORIGIN + "/" });
  await loaded;
  await sleep(2500); // 等登录页 JS 跑完（生成 mp_csrf cookie）

  // 2) 在浏览器 page context 中读 mp_csrf，并直接发 fetch
  //    （这样 Cookie header 会带 mp_csrf，X-CSRF-Token 头同步过去，Nginx 才能比对通过）
  const loginResult = await cdp.evaluate(`(async () => {
    const m = document.cookie.match(/(?:^|;\\s*)mp_csrf=([^;]+)/);
    if (!m) return JSON.stringify({ ok: false, error: 'no csrf cookie', cookie: document.cookie });
    const csrf = m[1];
    const r = await fetch(ORIGIN + '/api/auth/login', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'X-CSRF-Token': csrf,
      },
      body: JSON.stringify({ password: PASSWORD }),
    });
    const text = await r.text();
    return JSON.stringify({
      ok: r.ok, status: r.status,
      csrfLen: csrf.length,
      setCookie: r.headers.get('set-cookie'),
      body: text.slice(0, 400),
    });
  })()`);
  const parsed = JSON.parse(loginResult);
  if (!parsed.ok) throw new Error(`登录失败: ${parsed.status} ${parsed.body}`);

  // 3) 验证 cookie jar 已经写入（其他 target 也可共享）
  return { cdp, targetId, csrfLen: parsed.csrfLen, loginStatus: parsed.status };
}

async function ensureAuthed(cdp) {
  // 探一下当前 cookie 上下文是否仍能拿到 SPA（不是登录页）
  const probe = JSON.parse(await cdp.evaluate(`(async () => {
    const r = await fetch(ORIGIN + '/api/libraries', { credentials: 'same-origin', cache: 'no-store' });
    if (r.status === 200) { await r.text(); return { ok: true }; }
    return { ok: false, status: r.status };
  })()`));
  return probe.ok;
}

// ---------------- 主流程 ----------------
async function main() {
  const profile = join(tmpdir(), "mp-prod-chrome-" + Date.now());
  const chrome = spawn(CHROME, [
    "--headless=new", `--remote-debugging-port=${debugPort}`, `--user-data-dir=${profile}`,
    "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--disable-extensions",
    "--force-device-scale-factor=1", "--hide-scrollbars=false", "--mute-audio", "--lang=zh-CN",
    "--window-size=1440,900",
    "about:blank",
  ], { stdio: "pipe" });
  let chromeLog = ""; chrome.stderr.on("data", (d) => (chromeLog += d.toString()));

  const checks = {};
  const findings = [];

  try {
    let ver = null;
    for (let i = 0; i < 60; i++) {
      try { ver = await (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).json(); break; } catch (_) { await sleep(300); }
    }
    if (!ver) throw new Error("Chrome DevTools 端口未就绪:\n" + chromeLog.slice(-800));
    console.log("浏览器:", ver["Browser"]);
    const browser = await CDP.connect(ver.webSocketDebuggerUrl);

    // ============ 1) 登录页截图 ============
    console.log("\n[1/5] 登录页（首次访问）");
    {
      const { cdp, targetId } = await newPage(browser);
      await setViewport(cdp, 390, 844, true);
      const loaded = cdp.once("Page.loadEventFired").catch(() => null);
      await cdp.send("Page.navigate", { url: ORIGIN + "/" });
      await loaded;
      await sleep(2500);

      const probe = JSON.parse(await cdp.evaluate(PROBE_PASSWORD_INPUT));
      checks.loginPagePasswordInput = probe;
      console.log("  password input:", JSON.stringify(probe));

      const loginMeta = await cdp.evaluate(`(() => {
        const btn = document.querySelector('#submit, button[type=submit]');
        return JSON.stringify({ title: document.title,
          h1: (document.querySelector('h1, h2')?.textContent || '').trim(),
          btnText: btn ? btn.textContent.trim() : null });
      })()`);
      console.log("  login meta:", loginMeta);

      const png = await capturePng(cdp, 390, 844);
      const f = join(OUT_DIR, "prod-login-page.png");
      writeFileSync(f, png);
      console.log(`  → ${f} (${png.length} bytes)`);

      cdp.close();
      await closePage(browser, targetId);
    }

    // ============ 2) 登录 ============
    console.log("\n[2/5] 登录 + 拿真实路由 + 检查资源缓存 + 304");
    const { cdp: authCdp, targetId: authTid } = await loginFlow(browser, true);

    // 验证 authed：reload 后看 SPA
    const loaded2 = authCdp.once("Page.loadEventFired").catch(() => null);
    await authCdp.send("Page.navigate", { url: ORIGIN + "/" });
    await loaded2;
    await sleep(3000);

    // 检查 app-shell / 汉堡 / 库卡片
    const appShell = JSON.parse(await authCdp.evaluate(PROBE_APP_SHELL));
    checks.afterLoginAppShell = appShell;
    console.log("  app-shell:", JSON.stringify(appShell));

    // 资源缓存头
    const assetHeaders = await authCdp.evaluate(`(async () => {
      const r = await fetch(ORIGIN + '/', { credentials: 'same-origin', cache: 'no-store' });
      const html = await r.text();
      const scripts = [...html.matchAll(/src="\\/(assets\\/[^"]+\\.js)"/g)].map(m => m[1]);
      const css = [...html.matchAll(/href="\\/(assets\\/[^"]+\\.css)"/g)].map(m => m[1]);
      const fetchHead = async (u) => {
        const rr = await fetch(ORIGIN + '/' + u, { credentials: 'same-origin', cache: 'no-store' });
        return { url: u, status: rr.status,
          cacheControl: rr.headers.get('cache-control'),
          etag: rr.headers.get('etag'),
          contentType: rr.headers.get('content-type') };
      };
      return JSON.stringify({
        indexHtml: { status: r.status, cacheControl: r.headers.get('cache-control'),
          etag: r.headers.get('etag'), contentType: r.headers.get('content-type'),
          hasAppRoot: /id="(root|app)"/.test(html) },
        scripts: await Promise.all(scripts.map(fetchHead)),
        styles: await Promise.all(css.map(fetchHead)),
      });
    })()`);
    checks.cacheHeaders = JSON.parse(assetHeaders);
    console.log("  index.html cc:", checks.cacheHeaders.indexHtml.cacheControl);
    console.log("  scripts sample:", JSON.stringify(checks.cacheHeaders.scripts.slice(0, 2)));

    // 真实路由（首次课程 firstSectionId）
    const routeInfo = JSON.parse(await authCdp.evaluate(`(async () => {
      const r = await fetch(ORIGIN + '/api/libraries', { credentials: 'same-origin', cache: 'no-store' });
      if (!r.ok) return JSON.stringify({ status: r.status });
      const libs = await r.json();
      for (const lib of libs) {
        for (const f of (lib.folders || [])) {
          if (f.kind === 'course' && f.firstSectionId) {
            return JSON.stringify({ libId: lib.id, libName: lib.name, courseId: f.id, courseName: f.name,
              sectionId: f.firstSectionId, route: '/learn/' + f.id + '/' + f.firstSectionId });
          }
        }
      }
      return JSON.stringify({ error: 'no course folder' });
    })()`));
    checks.learnRoute = routeInfo;
    console.log("  真实路由:", JSON.stringify(routeInfo));

    // 304 命中
    const cache304 = JSON.parse(await authCdp.evaluate(`(async () => {
      const r1 = await fetch(ORIGIN + '/api/libraries', { credentials: 'same-origin', cache: 'no-store' });
      const etag = r1.headers.get('etag');
      const bodyLen1 = (await r1.text()).length;
      const r2 = await fetch(ORIGIN + '/api/libraries', {
        credentials: 'same-origin',
        headers: etag ? { 'If-None-Match': etag } : {},
      });
      const text2 = await r2.text();
      return JSON.stringify({
        r1: { status: r1.status, etag, bodyLen: bodyLen1, contentLength: r1.headers.get('content-length') },
        r2: { status: r2.status, bodyLen: text2.length, hasEtag: !!r2.headers.get('etag'),
          cacheControl: r2.headers.get('cache-control') },
        is304: r2.status === 304 && text2 === '',
      });
    })()`));
    checks.cache304 = cache304;
    console.log("  304 检查:", JSON.stringify(cache304));

    authCdp.close();
    await closePage(browser, authTid);

    // ============ 3) prod-mobile-library.png ============
    console.log("\n[3/5] prod-mobile-library (390x844)");
    {
      const { cdp, targetId } = await newPage(browser);
      await setViewport(cdp, 390, 844, true);
      const loaded = cdp.once("Page.loadEventFired").catch(() => null);
      await cdp.send("Page.navigate", { url: ORIGIN + "/" });
      await loaded;
      await sleep(3500);

      const overflow = JSON.parse(await cdp.evaluate(PROBE_OVERFLOW));
      checks.mobileLibraryOverflow = overflow;
      console.log("  overflow:", JSON.stringify(overflow));

      const png = await capturePng(cdp, 390, 844);
      const f = join(OUT_DIR, "prod-mobile-library.png");
      writeFileSync(f, png);
      console.log(`  → ${f} (${png.length} bytes)`);

      if (overflow.bodyHorizontalOverflow) {
        findings.push(`mobile-library: body.scrollWidth=${overflow.bodyScrollWidth} > clientWidth=${overflow.bodyClientWidth}`);
      }

      cdp.close();
      await closePage(browser, targetId);
    }

    // ============ 4) prod-mobile-drawer.png ============
    console.log("\n[4/5] prod-mobile-drawer (390x844)");
    {
      const { cdp, targetId } = await newPage(browser);
      await setViewport(cdp, 390, 844, true);
      const loaded = cdp.once("Page.loadEventFired").catch(() => null);
      await cdp.send("Page.navigate", { url: ORIGIN + "/" });
      await loaded;
      await sleep(3500);

      const clicked = await cdp.evaluate(CLICK_HAMBURGER);
      console.log("  点击:", clicked);
      await sleep(1200);

      const drawer = JSON.parse(await cdp.evaluate(PROBE_DRAWER));
      console.log("  drawer:", JSON.stringify(drawer));
      checks.drawerProbe = drawer;

      const png = await capturePng(cdp, 390, 844);
      const f = join(OUT_DIR, "prod-mobile-drawer.png");
      writeFileSync(f, png);
      console.log(`  → ${f} (${png.length} bytes)`);

      cdp.close();
      await closePage(browser, targetId);
    }

    // ============ 5) prod-mobile-learn.png ============
    console.log("\n[5/5] prod-mobile-learn (390x844) route=" + checks.learnRoute.route);
    {
      const { cdp, targetId } = await newPage(browser);
      await setViewport(cdp, 390, 844, true);
      const loaded = cdp.once("Page.loadEventFired").catch(() => null);
      await cdp.send("Page.navigate", { url: ORIGIN + checks.learnRoute.route });
      await loaded;
      await sleep(5000);

      const learnProbe = JSON.parse(await cdp.evaluate(`(() => {
        const main = document.querySelector('main');
        const article = document.querySelector('article, main article, main section');
        return JSON.stringify({
          title: document.title,
          h1: (document.querySelector('main h1, main h2')?.textContent || '').trim(),
          hasMain: !!main,
          hasArticle: !!article,
          mainTextStart: main ? main.innerText.slice(0, 200).replace(/\\s+/g, ' ').trim() : null,
        });
      })()`));
      console.log("  learn page:", JSON.stringify(learnProbe));

      const overflow = JSON.parse(await cdp.evaluate(PROBE_OVERFLOW));
      checks.mobileLearnOverflow = overflow;
      console.log("  overflow:", JSON.stringify(overflow));

      const png = await capturePng(cdp, 390, 844);
      const f = join(OUT_DIR, "prod-mobile-learn.png");
      writeFileSync(f, png);
      console.log(`  → ${f} (${png.length} bytes)`);

      if (overflow.bodyHorizontalOverflow) {
        findings.push(`mobile-learn: body.scrollWidth=${overflow.bodyScrollWidth} > clientWidth=${overflow.bodyClientWidth}`);
      }

      cdp.close();
      await closePage(browser, targetId);
    }

    // ============ 6) prod-desktop-library.png ============
    console.log("\n[6] prod-desktop-library (1440x900)");
    {
      const { cdp, targetId } = await newPage(browser);
      await setViewport(cdp, 1440, 900, false);
      const loaded = cdp.once("Page.loadEventFired").catch(() => null);
      await cdp.send("Page.navigate", { url: ORIGIN + "/" });
      await loaded;
      await sleep(3500);

      const overflow = JSON.parse(await cdp.evaluate(PROBE_OVERFLOW));
      checks.desktopLibraryOverflow = overflow;
      console.log("  overflow:", JSON.stringify(overflow));

      const png = await capturePng(cdp, 1440, 900);
      const f = join(OUT_DIR, "prod-desktop-library.png");
      writeFileSync(f, png);
      console.log(`  → ${f} (${png.length} bytes)`);

      cdp.close();
      await closePage(browser, targetId);
    }

    browser.close();
  } finally {
    chrome.kill();
    spawnSync("taskkill", ["/pid", String(chrome.pid), "/T", "/F"], { stdio: "ignore" });
    rmSync(profile, { recursive: true, force: true });
  }

  // 落盘报告（口令相关字段不写）
  const safeChecks = {
    loginPagePasswordInput: checks.loginPagePasswordInput,
    afterLoginAppShell: checks.afterLoginAppShell,
    cacheHeaders: checks.cacheHeaders,
    cache304: checks.cache304,
    mobileLibraryOverflow: checks.mobileLibraryOverflow,
    mobileLearnOverflow: checks.mobileLearnOverflow,
    desktopLibraryOverflow: checks.desktopLibraryOverflow,
    drawerProbe: checks.drawerProbe,
    learnRoute: checks.learnRoute,
    findings,
  };
  writeFileSync(join(OUT_DIR, "prod-audit-report.json"), JSON.stringify(safeChecks, null, 2));

  const files = ["prod-login-page", "prod-mobile-library", "prod-mobile-drawer", "prod-mobile-learn", "prod-desktop-library"];
  console.log("\n=== 截图清单 ===");
  for (const n of files) {
    const f = join(OUT_DIR, n + ".png");
    console.log(existsSync(f) ? `${f} (${statSync(f).size} bytes)` : `${f} 缺失`);
  }
  console.log("\n=== 量化检查 ===");
  console.log("1) 登录页 + password input:", JSON.stringify(checks.loginPagePasswordInput));
  console.log("2) 登录后 app-shell/汉堡/库卡片:", JSON.stringify(checks.afterLoginAppShell));
  console.log("3) 304 命中:", JSON.stringify(checks.cache304));
  console.log("4) 移动端横向溢出 (library):", JSON.stringify(checks.mobileLibraryOverflow));
  console.log("5) 缓存头 index.html/scripts:", JSON.stringify({
    indexHtml: checks.cacheHeaders?.indexHtml,
    firstScript: checks.cacheHeaders?.scripts?.[0],
  }));
  if (findings.length) console.log("\n=== 新发现 ===");
  for (const f of findings) console.log("  - " + f);
}

try { await main(); }
catch (e) { console.error(e); process.exitCode = 1; }