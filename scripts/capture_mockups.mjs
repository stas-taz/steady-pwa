#!/usr/bin/env node
/**
 * Render real Retina (@2x) WebP screenshots directly from index.html (Steady v91+)
 * into assets/mockups/ for home.html iPhone Pro & 3D iPhone Duo mockups.
 *
 * Usage:
 *   node scripts/capture_mockups.mjs
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const OUT_DIR = path.join(ROOT, "assets", "mockups");

const SCENARIOS = [
  { id: "glp", demo: "combo", proTab: "today", duoRightTab: "chart", calMode: false },
  { id: "bp", demo: "bp", proTab: "today", duoRightTab: "chart", calMode: false },
  { id: "cal", demo: "combo", proTab: "log", duoRightTab: "log", calMode: true }
];
const THEMES = ["light", "dark"];
const LANGS = ["ru", "en"];

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webp": "image/webp",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon"
};

function findChromeBinary() {
  const candidates = [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser"
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error("Could not find Chrome/Chromium binary. Set CHROME_PATH env var.");
}

function startStaticServer(rootDir) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
      let rel = decodeURIComponent(reqUrl.pathname);
      if (rel === "/") rel = "/index.html";
      const filePath = path.resolve(rootDir, "." + rel);
      if (!filePath.startsWith(rootDir)) {
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }
      fs.readFile(filePath, (err, buf) => {
        if (err) {
          res.writeHead(404);
          res.end("Not found");
          return;
        }
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
        res.end(buf);
      });
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

async function waitForJson(url, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(url);
      if (r.ok) return await r.json();
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

class CDPClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.id = 0;
    this.pending = new Map();
    this.events = new Map();
  }
  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.wsUrl);
      this.ws.addEventListener("open", () => resolve());
      this.ws.addEventListener("error", (e) => reject(e));
      this.ws.addEventListener("message", (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.id && this.pending.has(msg.id)) {
          const { res, rej } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) rej(new Error(`${msg.error.code}: ${msg.error.message}`));
          else res(msg.result);
        } else if (msg.method) {
          const list = this.events.get(msg.method);
          if (list) list.forEach((fn) => fn(msg.params));
        }
      });
    });
  }
  send(method, params = {}) {
    return new Promise((res, rej) => {
      const id = ++this.id;
      this.pending.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  once(method, timeoutMs = 15000) {
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        cleanup();
        rej(new Error(`Timed out waiting for CDP event ${method}`));
      }, timeoutMs);
      const handler = (params) => {
        cleanup();
        res(params);
      };
      const cleanup = () => {
        clearTimeout(timer);
        const list = this.events.get(method);
        if (list) {
          const i = list.indexOf(handler);
          if (i >= 0) list.splice(i, 1);
        }
      };
      if (!this.events.has(method)) this.events.set(method, []);
      this.events.get(method).push(handler);
    });
  }
  async eval(expression) {
    const r = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true
    });
    if (r.exceptionDetails) {
      throw new Error(`Page eval error: ${JSON.stringify(r.exceptionDetails)}`);
    }
    return r.result ? r.result.value : undefined;
  }
  close() {
    try { this.ws.close(); } catch (_) {}
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function captureAll() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const chromeBin = findChromeBinary();
  const { server, baseUrl } = await startStaticServer(ROOT);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "steady-mockups-"));
  const debugPort = 9222 + Math.floor(Math.random() * 400);

  const chrome = spawn(
    chromeBin,
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--disable-extensions",
      "--hide-scrollbars",
      "--mute-audio",
      "--force-device-scale-factor=2",
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${profileDir}`,
      "about:blank"
    ],
    { stdio: "ignore" }
  );

  let client = null;
  const results = [];

  try {
    const targets = await waitForJson(`http://127.0.0.1:${debugPort}/json/list`);
    const pageTarget = targets.find((t) => t.type === "page") || targets[0];
    if (!pageTarget || !pageTarget.webSocketDebuggerUrl) {
      throw new Error("No debuggable Chrome page target found");
    }

    client = new CDPClient(pageTarget.webSocketDebuggerUrl);
    await client.connect();
    await client.send("Page.enable");
    await client.send("Runtime.enable");
    await client.send("DOM.enable");

    // Seed origin once so localStorage is available before demo loads
    const initLoad = client.once("Page.loadEventFired");
    await client.send("Page.navigate", { url: `${baseUrl}/index.html` });
    await initLoad;

    const jobs = [];
    for (const mode of ["pro", "duo"]) {
      for (const sc of SCENARIOS) {
        for (const theme of THEMES) {
          for (const lang of LANGS) {
            jobs.push({ mode, sc, theme, lang });
          }
        }
      }
    }

    for (const job of jobs) {
      const { mode, sc, theme, lang } = job;
      const isDuo = mode === "duo";
      const width = isDuo ? 840 : 390;
      const height = isDuo ? 620 : 844;

      await client.send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: 2,
        mobile: !isDuo,
        screenWidth: width,
        screenHeight: height
      });

      await client.send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-color-scheme", value: theme }]
      });

      // Pre-seed language, theme, themeMode, and Pro flag so applyDevDemoPreset generates localized data cleanly
      await client.eval(`(() => {
        localStorage.clear();
        localStorage.setItem("steady.proto.v4", JSON.stringify({
          lang: ${JSON.stringify(lang)},
          theme: ${JSON.stringify(theme)},
          themeMode: ${JSON.stringify(theme)},
          isPro: true,
          onboarded: true
        }));
      })()`);

      const loaded = client.once("Page.loadEventFired");
      await client.send("Page.navigate", { url: `${baseUrl}/index.html?demo=${sc.demo}` });
      await loaded;
      await sleep(200);

      // Clean UI state, switch tab/calendar mode, hide paywall/toasts/scrollbars
      await client.eval(`(async () => {
        const isDuo = ${JSON.stringify(isDuo)};
        const proTab = ${JSON.stringify(sc.proTab)};
        const duoRightTab = ${JSON.stringify(sc.duoRightTab)};
        const calMode = ${JSON.stringify(sc.calMode)};

        // Hide scrollbars, toasts, paywall, and align Split View seam at exact 50% for iPhone Duo
        let st = document.getElementById("__mockupCaptureStyle");
        if (!st) {
          st = document.createElement("style");
          st.id = "__mockupCaptureStyle";
          document.head.appendChild(st);
        }
        st.textContent = \`
          ::-webkit-scrollbar { display: none !important; width: 0 !important; height: 0 !important; }
          * { scrollbar-width: none !important; }
          #toast { display: none !important; opacity: 0 !important; }
          #proModal, #devDemoModal, #steadyErrorOverlay { display: none !important; }
          \${isDuo ? ":root.is-split-view .split-layout { grid-template-columns: 1fr 1fr !important; } :root.is-split-view .split-pane-inner { padding: 14px 16px 24px !important; }" : ".tabbar { bottom: 18px !important; }"}
        \`;

        // Ensure modals/paywall are closed
        ["proModal", "devDemoModal", "obScreen", "settingsScreen"].forEach((id) => {
          const el = document.getElementById(id);
          if (el) el.hidden = true;
        });
        const toastEl = document.getElementById("toast");
        if (toastEl) toastEl.classList.remove("show");

        // Navigate to target tab
        if (isDuo) {
          const segBtn = document.querySelector(\`[data-split-tab="\${duoRightTab}"]\`);
          if (segBtn) segBtn.click();
        } else {
          const tabBtn = document.querySelector(\`.tab[data-tab="\${proTab}"]\`);
          if (tabBtn) tabBtn.click();
        }

        await new Promise((r) => setTimeout(r, 80));

        if (calMode) {
          const calBtn = document.querySelector('[data-jmode="calendar"]');
          if (calBtn) calBtn.click();
          await new Promise((r) => setTimeout(r, 80));

          // If current month has <= 14 elapsed days, step back to the full prior month
          // so the Rhythm Ribbon showcases a full 30-day connected streak & injection beacons.
          if (new Date().getDate() <= 14) {
            const prevBtn = document.querySelector('[data-cal-nav="-1"]');
            if (prevBtn) prevBtn.click();
            await new Promise((r) => setTimeout(r, 80));
            // Select the most recent injection day in that month for a rich Day Summary card
            const shotCells = [...document.querySelectorAll('[data-cal-core="shot"]')];
            if (shotCells.length) {
              shotCells[shotCells.length - 1].click();
              await new Promise((r) => setTimeout(r, 80));
            }
          }
        }

        // Scroll panes cleanly to top
        window.scrollTo(0, 0);
        const lp = document.getElementById("splitLeftPane");
        const rb = document.getElementById("splitRightBody");
        if (lp) lp.scrollTop = 0;
        if (rb) rb.scrollTop = 0;

        if (document.fonts && document.fonts.ready) {
          await document.fonts.ready;
        }
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        await new Promise((r) => setTimeout(r, 120));
      })()`);

      const shot = await client.send("Page.captureScreenshot", {
        format: "webp",
        quality: 84,
        fromSurface: true
      });

      const filename = `${mode}_${sc.id}_${theme}_${lang}.webp`;
      const outPath = path.join(OUT_DIR, filename);
      const buf = Buffer.from(shot.data, "base64");
      fs.writeFileSync(outPath, buf);
      results.push({ filename, bytes: buf.length, width: width * 2, height: height * 2 });
      process.stdout.write(`✓ ${filename.padEnd(28)} ${(buf.length / 1024).toFixed(1).padStart(6)} KB  (${width * 2}×${height * 2})\n`);
    }

    const totalKb = results.reduce((a, r) => a + r.bytes, 0) / 1024;
    console.log(`\nGenerated ${results.length} Retina WebP mockups in assets/mockups/ (total ${totalKb.toFixed(1)} KB).`);
  } finally {
    if (client) client.close();
    try {
      const closed = new Promise((r) => chrome.once("exit", r));
      chrome.kill("SIGKILL");
      await Promise.race([closed, sleep(1500)]);
    } catch (_) {}
    server.close();
    try {
      fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
    } catch (_) {}
  }
}

captureAll().catch((err) => {
  console.error("Mockup capture failed:", err);
  process.exit(1);
});
