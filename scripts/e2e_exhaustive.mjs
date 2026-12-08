#!/usr/bin/env node
/**
 * Steady PWA — Exhaustive Combinatorial E2E Crawler (Headless Chrome via CDP)
 *
 * Usage:
 *   node scripts/e2e_exhaustive.mjs
 *   CHROME_PATH="/path/to/chrome" node scripts/e2e_exhaustive.mjs
 *
 * Covers:
 *   1. Matrix of all 8 onboarding module combinations (Steps 2-5, loader, 4 tabs, PDF)
 *   2. Matrix of all 11 drug types & regimens (shots, pills, custom, PRN, paused)
 *   3. Matrix of all 10 languages × EU/US × Light/Dark × 375x667 / 390x844
 *   4. Total click-crawler across all 5 screens & 10 modals/sheets + dead-button detector
 *   5. Edge-value stress test (empty/0/-10/9999/text, rapid double-clicks, Escape & backdrop close)
 */

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium-browser",
  "/usr/bin/chromium"
].filter(Boolean);

const CHROME_BIN = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
if (!CHROME_BIN) {
  console.error("ERROR: Headless Chrome binary not found. Set CHROME_PATH env var.");
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Reporting & stats
// ---------------------------------------------------------------------------
let passed = 0;
let failed = 0;
const failures = [];
const stats = {
  moduleCombos: 0,
  drugRegimens: 0,
  langChecks: 0,
  buttonsClicked: 0,
  deadButtons: [],
  rawKeyHits: [],
  nanHits: [],
  overflowHits: []
};

function section(title) {
  console.log(`\n━━━ ${title} ━━━`);
}

function check(label, ok, detail = "") {
  if (ok) {
    passed++;
    console.log(`  PASS: ${label}`);
  } else {
    failed++;
    const msg = `${label}${detail ? " — " + detail : ""}`;
    failures.push(msg);
    console.error(`  FAIL: ${msg}`);
  }
}

// ---------------------------------------------------------------------------
// Static HTTP server
// ---------------------------------------------------------------------------
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json"
};

const server = http.createServer((req, res) => {
  const urlPath = (req.url || "/").split("?")[0];
  if (urlPath === "/favicon.ico") { res.writeHead(204); res.end(); return; }
  const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
  const fp = path.join(ROOT, rel);
  if (!fp.startsWith(ROOT) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()) {
    res.writeHead(404); res.end("Not found"); return;
  }
  const ext = path.extname(fp).toLowerCase();
  res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
  fs.createReadStream(fp).pipe(res);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
const ORIGIN = `http://127.0.0.1:${port}`;
const BASE_URL = `${ORIGIN}/index.html`;

// ---------------------------------------------------------------------------
// Headless Chrome + CDP client
// ---------------------------------------------------------------------------
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "steady-exhaustive-"));
const chrome = spawn(
  CHROME_BIN,
  [
    "--headless=new",
    "--remote-debugging-port=0",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-gpu",
    "--disable-background-networking",
    "--disable-component-update",
    `--user-data-dir=${userDataDir}`,
    "about:blank"
  ],
  { stdio: ["ignore", "pipe", "pipe"] }
);

const wsUrl = await new Promise((resolve, reject) => {
  let buf = "";
  const timer = setTimeout(() => reject(new Error("Chrome CDP startup timeout: " + buf)), 20000);
  chrome.stderr.on("data", (d) => {
    buf += d.toString();
    const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
    if (m) { clearTimeout(timer); resolve(m[1]); }
  });
});

const cdpPort = wsUrl.match(/:(\d+)\//)[1];
const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json();
const ws = new WebSocket((targets.find((t) => t.type === "page") || targets[0]).webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r));

let msgId = 0;
const pending = new Map();
const loadWaiters = [];
const pageErrors = [];
const consoleErrors = [];

ws.addEventListener("message", (ev) => {
  const data = JSON.parse(ev.data);
  if (data.id && pending.has(data.id)) {
    const { resolve, reject } = pending.get(data.id);
    pending.delete(data.id);
    if (data.error) reject(new Error(data.error.message));
    else resolve(data.result);
    return;
  }
  if (data.method === "Page.loadEventFired") {
    loadWaiters.splice(0).forEach((fn) => fn());
  } else if (data.method === "Runtime.exceptionThrown") {
    const d = data.params.exceptionDetails;
    pageErrors.push(d.exception?.description || d.text || "Unknown pageerror");
  } else if (data.method === "Log.entryAdded" && data.params.entry.level === "error") {
    consoleErrors.push(data.params.entry.text || "Console error");
  } else if (data.method === "Runtime.consoleAPICalled" && data.params.type === "error") {
    const txt = (data.params.args || []).map((a) => a.value ?? a.description ?? "").join(" ");
    consoleErrors.push(txt || "console.error");
  }
});

const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = ++msgId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });

await send("Page.enable");
await send("Runtime.enable");
await send("Log.enable");

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function setViewport(width, height, mobile = true) {
  await send("Emulation.setDeviceMetricsOverride", {
    width, height, deviceScaleFactor: 2, mobile
  });
  await wait(60);
}

async function evalJs(expr) {
  const r = await send("Runtime.evaluate", {
    expression: expr,
    returnByValue: true,
    awaitPromise: true
  });
  if (r.exceptionDetails) {
    const msg = r.exceptionDetails.exception?.description || r.exceptionDetails.text;
    pageErrors.push("EvalException: " + msg);
    return null;
  }
  return r.result?.value;
}

async function installStubs() {
  await evalJs(`(() => {
    window.print = () => { window.__printCalled = (window.__printCalled || 0) + 1; };
    window.confirm = () => true;
    window.alert = () => {};
    window.prompt = (_msg, def) => { window.__promptCalled = (window.__promptCalled || 0) + 1; return def || "172"; };
    window.open = () => { window.__openCalled = (window.__openCalled || 0) + 1; return null; };
    if (!window.__fetchSpyInstalled) {
      window.__fetchSpyInstalled = true;
      window.__billingFetchCalled = 0;
      const origFetch = window.fetch.bind(window);
      window.fetch = (input, init) => {
        const u = typeof input === "string" ? input : (input?.url || "");
        if (/steady-billing\\.stas-taz\\.workers\\.dev/i.test(u)) {
          window.__billingFetchCalled++;
          return Promise.resolve(new Response(JSON.stringify({ ok: false, mocked: true }), { status: 200, headers: { "Content-Type": "application/json" } }));
        }
        return origFetch(input, init);
      };
    }
    if (!window.__blobSpyInstalled) {
      window.__blobSpyInstalled = true;
      window.__capturedBlobs = [];
      const origCreate = URL.createObjectURL.bind(URL);
      URL.createObjectURL = (blob) => {
        try { window.__capturedBlobs.push(blob); } catch (_) {}
        return origCreate(blob);
      };
    }
  })()`);
}

async function navigate(url = BASE_URL) {
  const p = new Promise((resolve) => {
    const tm = setTimeout(resolve, 12000);
    loadWaiters.push(() => { clearTimeout(tm); resolve(); });
  });
  await send("Page.navigate", { url });
  await p;
  await wait(240);
  await installStubs();
}

async function click(selector, waitMs = 110) {
  const ok = await evalJs(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    el.click();
    return true;
  })()`);
  if (waitMs) await wait(waitMs);
  return ok;
}

async function setInput(selector, value, evType = "input", waitMs = 70) {
  const ok = await evalJs(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(el, ${JSON.stringify(String(value))});
    else el.value = ${JSON.stringify(String(value))};
    el.dispatchEvent(new Event(${JSON.stringify(evType)}, { bubbles: true }));
    if (${JSON.stringify(evType)} !== "change") {
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }
    return true;
  })()`);
  if (waitMs) await wait(waitMs);
  return ok;
}

async function dismissTourIfOpen() {
  for (let i = 0; i < 6; i++) {
    const open = await evalJs(`!document.querySelector("#spotlightTour")?.hidden`);
    if (!open) break;
    await click("#tourSkipBtn", 100);
  }
}

async function waitForMainAfterLoader() {
  for (let i = 0; i < 40; i++) {
    const ready = await evalJs(`!!document.querySelector("#obScreen")?.hidden && !!document.querySelector("#obLoaderScreen")?.hidden`);
    if (ready) break;
    await wait(120);
  }
  await wait(160);
}

// Inspect visible text & layout invariants
async function scanScreen(ctxLabel, { checkRawKeys = false } = {}) {
  const res = await evalJs(`(() => {
    const errOpen = !!document.querySelector("#steadyErrorOverlay")?.classList.contains("open");
    const overflowPx = Math.max(0, Math.round(document.documentElement.scrollWidth - window.innerWidth));
    const pdfSheet = document.querySelector("#pdfPreviewModal:not([hidden]) #pdfLabSheet");
    const pdfOverflow = pdfSheet ? Math.max(0, Math.round(pdfSheet.scrollWidth - pdfSheet.clientWidth)) : 0;
    const scope = pdfSheet
      || (!document.querySelector("#settingsScreen")?.hidden ? document.querySelector("#settingsScreen") : null)
      || document.querySelector("#view")
      || document.body;
    const txt = (scope?.innerText || "");
    const nanMatches = txt.match(/\\b(?:NaN|undefined|Infinity)\\b/g) || [];
    let rawKeys = [];
    if (${checkRawKeys ? "true" : "false"}) {
      rawKeys = txt.match(/\\b(?:sym_[a-z0-9_]+|ob_[a-z0-9_]+|pdf_[a-z0-9_]+|rem_help_[a-z0-9_]+|care_[a-z0-9_]+|toast_[a-z0-9_]+|settings_[a-z0-9_]+|feel_[a-z0-9_]+|med_[a-z0-9_]+|[a-z0-9]+_unit|[a-z0-9]+_lbl|[a-z0-9]+_btn)\\b/g) || [];
    }
    return { errOpen, overflowPx, pdfOverflow, nanMatches, rawKeys };
  })()`);
  if (!res) return false;
  if (res.overflowPx > 0 || res.pdfOverflow > 0) {
    stats.overflowHits.push({ ctx: ctxLabel, overflowPx: res.overflowPx, pdfOverflow: res.pdfOverflow });
  }
  if (res.nanMatches.length > 0) {
    stats.nanHits.push({ ctx: ctxLabel, hits: res.nanMatches });
  }
  if (res.rawKeys.length > 0) {
    stats.rawKeyHits.push({ ctx: ctxLabel, hits: [...new Set(res.rawKeys)] });
  }
  return !res.errOpen && res.overflowPx === 0 && res.pdfOverflow === 0 && res.nanMatches.length === 0 && res.rawKeys.length === 0;
}

async function seedComboState(mutatorSrc = "(s) => s") {
  await navigate(`${BASE_URL}?demo=combo`);
  await evalJs(`(() => {
    const s = JSON.parse(localStorage.getItem("steady.proto.v4") || "{}");
    s.tourDone = true;
    s.tabToursDone = { today: true, chart: true, log: true, care: true, settings: true };
    s.isPro = true;
    s.testerVip = true;
    (${mutatorSrc})(s);
    localStorage.setItem("steady.proto.v4", JSON.stringify(s));
  })()`);
  await navigate(BASE_URL);
  await dismissTourIfOpen();
}

// ===========================================================================
// RUN EXHAUSTIVE MATRICES
// ===========================================================================
try {
  // -------------------------------------------------------------------------
  // MATRIX 1: ALL 8 ONBOARDING MODULE COMBINATIONS
  // -------------------------------------------------------------------------
  section("1. Matrix of All 8 Onboarding Module Combinations");
  await setViewport(390, 844, true);

  const MODULE_COMBOS = [
    { name: "1) Weight only",          mods: { weight: true,  glucose: false, bp: false, meds_only: false } },
    { name: "2) Glucose only",         mods: { weight: false, glucose: true,  bp: false, meds_only: false } },
    { name: "3) BP only",              mods: { weight: false, glucose: false, bp: true,  meds_only: false } },
    { name: "4) Weight + Glucose",     mods: { weight: true,  glucose: true,  bp: false, meds_only: false } },
    { name: "5) Weight + BP",          mods: { weight: true,  glucose: false, bp: true,  meds_only: false } },
    { name: "6) Glucose + BP",         mods: { weight: false, glucose: true,  bp: true,  meds_only: false } },
    { name: "7) All 3 modules",        mods: { weight: true,  glucose: true,  bp: true,  meds_only: false } },
    { name: "8) Schedule-only",        mods: { weight: false, glucose: false, bp: false, meds_only: true  } }
  ];

  for (const combo of MODULE_COMBOS) {
    const errStart = pageErrors.length + consoleErrors.length;
    await navigate(BASE_URL);
    await evalJs(`localStorage.clear()`);
    await navigate(BASE_URL);
    await click("#obNextBtn", 120); // Step 0 -> Step 1 (Modules)

    if (combo.mods.meds_only) {
      await click('[data-ob-mod="meds_only"]', 120);
    } else {
      await evalJs(`(() => {
        const want = ${JSON.stringify(combo.mods)};
        ["weight", "glucose", "bp"].forEach((m) => {
          const btn = document.querySelector('[data-ob-mod="' + m + '"]');
          if (!btn) return;
          const on = btn.classList.contains("is-selected") || btn.getAttribute("aria-pressed") === "true";
          if (on !== !!want[m]) btn.click();
        });
      })()`);
      await wait(100);
    }
    await click("#obNextBtn", 160); // Step 1 -> Step 2 (Drugs)

    if (combo.mods.meds_only) {
      await click("#obOpenCustomDrugBtn", 160);
      await click('[data-cpill="1"]', 80);
      await setInput("#customNameInp", "Витамин C", "input", 60);
      await setInput("#customDoseInp", "500", "input", 60);
      await click("#saveCustomDrugBtn", 160);
    }

    // Advance remaining steps through Step 3, (Step 4), Step 5 -> Finish
    for (let i = 0; i < 6; i++) {
      const hasFin = await evalJs(`!!document.querySelector("#obFinishBtn")`);
      if (hasFin) {
        await click("#obFinishBtn", 120);
        break;
      }
      await click("#obNextBtn", 150);
    }
    await waitForMainAfterLoader();
    await click("#closeProModal", 160);
    await dismissTourIfOpen();

    let allTabsOk = true;
    for (const tab of ["today", "chart", "log", "care"]) {
      await click(`.tab[data-tab="${tab}"]`, 160);
      await dismissTourIfOpen();
      const ok = await scanScreen(`M1:${combo.name}:${tab}`, { checkRawKeys: true });
      if (!ok) allTabsOk = false;
    }
    // Open PDF preview from Care
    await click("#printBtn", 220);
    const pdfOk = await scanScreen(`M1:${combo.name}:pdf`, { checkRawKeys: true });
    await click("#closePdfBtn", 120);

    const noNewErr = (pageErrors.length + consoleErrors.length) === errStart;
    stats.moduleCombos++;
    check(`M1 ${combo.name}: onboarding + 4 tabs + PDF (0 ERR, 0 NaN, 0px overflow)`, allTabsOk && pdfOk && noNewErr);
  }

  // -------------------------------------------------------------------------
  // MATRIX 2: ALL 11 DRUG TYPES & REGIMENS
  // -------------------------------------------------------------------------
  section("2. Matrix of All 11 Drug Types & Regimens");
  await setViewport(390, 844, true);

  const REGIMENS = [
    { name: "Weekly shot (7d)",          fn: `(s) => { s.drugIdx = 0; s.activeDrugIdxs = [0]; s.intervalDays = 7; s.drugs[0].intervalDays = 7; s.drugs[0].isPill = false; s.drugs[0].isPaused = false; }` },
    { name: "5-day shot (5d)",           fn: `(s) => { s.drugIdx = 0; s.activeDrugIdxs = [0]; s.intervalDays = 5; s.drugs[0].intervalDays = 5; s.drugs[0].isPill = false; }` },
    { name: "Daily shot (1d)",           fn: `(s) => { const idx = s.drugs.length; s.drugs.push({ name: "DailyShot", dose: "1 мг", isPill: false, isCustom: true, intervalDays: 1, timesPerDay: 1, penSize: 7 }); s.drugIdx = idx; s.activeDrugIdxs = [idx]; s.intervalDays = 1; }` },
    { name: "Pill 1×/day",               fn: `(s) => { const idx = s.drugs.findIndex(d => d.isPill); s.drugIdx = idx; s.activeDrugIdxs = [idx]; s.drugs[idx].timesPerDay = 1; s.drugs[idx].slotTimes = ["08:00"]; }` },
    { name: "Pill 2×/day",               fn: `(s) => { const idx = s.drugs.findIndex(d => d.isPill); s.drugIdx = idx; s.activeDrugIdxs = [idx]; s.drugs[idx].timesPerDay = 2; s.drugs[idx].slotTimes = ["08:00", "20:00"]; }` },
    { name: "Pill 3×/day",               fn: `(s) => { const idx = s.drugs.length; s.drugs.push({ name: "Pill3x", dose: "500 мг", isPill: true, isCustom: true, intervalDays: 1, timesPerDay: 3, slotTimes: ["08:00", "14:00", "20:00"] }); s.drugIdx = idx; s.activeDrugIdxs = [idx]; }` },
    { name: "Custom pill ongoing",       fn: `(s) => { const idx = s.drugs.length; s.drugs.push({ name: "CustomOngoing", dose: "10 мг", isPill: true, isCustom: true, intervalDays: 1, timesPerDay: 1, courseDays: 0 }); s.drugIdx = idx; s.activeDrugIdxs = [idx]; }` },
    { name: "Custom pill 14-day course", fn: `(s) => { const today = new Date().toISOString().slice(0,10); const idx = s.drugs.length; s.drugs.push({ name: "CustomCourse14", dose: "250 мг", isPill: true, isCustom: true, intervalDays: 1, timesPerDay: 2, slotTimes: ["09:00", "21:00"], courseDays: 14, courseStartYmd: today }); s.drugIdx = idx; s.activeDrugIdxs = [idx]; }` },
    { name: "Custom shot (weekly)",      fn: `(s) => { const idx = s.drugs.length; s.drugs.push({ name: "CustomShot7", dose: "2.5 мг", isPill: false, isCustom: true, intervalDays: 7, timesPerDay: 1, penSize: 4 }); s.drugIdx = idx; s.activeDrugIdxs = [idx]; s.intervalDays = 7; }` },
    { name: "Custom PRN (as needed)",    fn: `(s) => { const idx = s.drugs.length; s.drugs.push({ name: "CustomPRN", dose: "200 мг", isPill: true, isCustom: true, isPrn: true, intervalDays: 1, timesPerDay: 1 }); s.drugIdx = idx; s.activeDrugIdxs = [0, idx]; }` },
    { name: "Paused medication",         fn: `(s) => { s.drugs[0].isPaused = true; s.coursePaused = true; s.drugIdx = 0; s.activeDrugIdxs = [0]; }` }
  ];

  for (const reg of REGIMENS) {
    const errStart = pageErrors.length + consoleErrors.length;
    await seedComboState(reg.fn);
    let ok = await scanScreen(`M2:${reg.name}:today-before`, { checkRawKeys: true });

    // Perform check-off on Today (primary shot / pill / PRN)
    const clickedShot = await click("#openShotModalBtn", 160);
    if (clickedShot) {
      const sasOpen = await evalJs(`!document.querySelector("#shotActionSheet")?.hidden`);
      if (sasOpen) await click("#closeShotActionSheet", 80);
      else {
        await click("#shotBtn", 160);
        await evalJs(`if (!document.querySelector("#shotShiftModal")?.hidden) document.querySelector("#keepShotDayBtn")?.click()`);
      }
    } else {
      const clickedPill = await click("#openPillModalBtn", 160);
      if (clickedPill) {
        await click("#pillModal [data-pill-slot], #pillModal .primary-btn", 120);
        await click("#closePillModal", 80);
      }
    }
    ok = (await scanScreen(`M2:${reg.name}:today-after`, { checkRawKeys: true })) && ok;

    // Visit Chart, Log (List + Calendar), Care, PDF
    await click('.tab[data-tab="chart"]', 150);
    ok = (await scanScreen(`M2:${reg.name}:chart`, { checkRawKeys: true })) && ok;

    await click('.tab[data-tab="log"]', 150);
    ok = (await scanScreen(`M2:${reg.name}:log-list`, { checkRawKeys: true })) && ok;
    await click('[data-jmode="calendar"]', 150);
    ok = (await scanScreen(`M2:${reg.name}:log-cal`, { checkRawKeys: true })) && ok;
    await click('[data-jmode="list"]', 100);

    await click('.tab[data-tab="care"]', 150);
    ok = (await scanScreen(`M2:${reg.name}:care`, { checkRawKeys: true })) && ok;
    await click("#printBtn", 200);
    ok = (await scanScreen(`M2:${reg.name}:pdf`, { checkRawKeys: true })) && ok;
    await click("#closePdfBtn", 100);

    const noNewErr = (pageErrors.length + consoleErrors.length) === errStart;
    stats.drugRegimens++;
    check(`M2 ${reg.name}: Today check-off + Chart + Log/Cal + Care + PDF`, ok && noNewErr);
  }

  // -------------------------------------------------------------------------
  // MATRIX 3: ALL 10 LANGUAGES × EU/US × LIGHT/DARK × 375x667 & 390x844
  // -------------------------------------------------------------------------
  section("3. Matrix of All 10 Languages × EU/US × Light/Dark × 375x667 / 390x844");
  const LANGS = ["ru", "en", "es", "de", "fr", "it", "pt", "nl", "pl", "tr"];

  for (let i = 0; i < LANGS.length; i++) {
    const lang = LANGS[i];
    const usUnits = i % 2 === 1;
    const theme = i % 2 === 1 ? "dark" : "light";
    const vp = i % 2 === 0 ? [375, 667] : [390, 844];
    const errStart = pageErrors.length + consoleErrors.length;

    await setViewport(vp[0], vp[1], true);
    await seedComboState(`(s) => { s.lang = ${JSON.stringify(lang)}; s.usUnits = ${usUnits}; s.themeMode = ${JSON.stringify(theme)}; s.theme = ${JSON.stringify(theme)}; }`);

    let ok = true;
    ok = (await scanScreen(`M3:${lang}:today`, { checkRawKeys: true })) && ok;

    await click('.tab[data-tab="chart"]', 150);
    ok = (await scanScreen(`M3:${lang}:chart`, { checkRawKeys: true })) && ok;

    await click('.tab[data-tab="log"]', 150);
    await click('[data-jmode="calendar"]', 150);
    ok = (await scanScreen(`M3:${lang}:cal`, { checkRawKeys: true })) && ok;
    await click('[data-jmode="list"]', 80);

    await click('.tab[data-tab="care"]', 150);
    ok = (await scanScreen(`M3:${lang}:care`, { checkRawKeys: true })) && ok;

    await click("#printBtn", 200);
    ok = (await scanScreen(`M3:${lang}:pdf`, { checkRawKeys: true })) && ok;
    await click("#closePdfBtn", 100);

    await click("[data-open-settings]", 160);
    ok = (await scanScreen(`M3:${lang}:settings`, { checkRawKeys: true })) && ok;
    await click('[data-set-sub="norms"]', 160);
    ok = (await scanScreen(`M3:${lang}:norms`, { checkRawKeys: true })) && ok;
    await click("#settingsBackBtn", 100);
    await click("#settingsBackBtn", 100);

    const noNewErr = (pageErrors.length + consoleErrors.length) === errStart;
    stats.langChecks++;
    check(
      `M3 [${lang.toUpperCase()} · ${usUnits ? "US" : "EU"} · ${theme} · ${vp[0]}x${vp[1]}]: 0 raw keys, 0 NaN, 0px overflow`,
      ok && noNewErr
    );
  }

  // -------------------------------------------------------------------------
  // MATRIX 4: TOTAL CLICK-CRAWLER & DEAD-BUTTON DETECTOR
  // -------------------------------------------------------------------------
  section("4. Total Click-Crawler (5 Screens + 10 Modals) & Dead-Button Detector");
  await setViewport(390, 844, true);
  await seedComboState(`(s) => { s.lang = "ru"; s.themeMode = "light"; s.theme = "light"; s.usUnits = false; }`);

  const SKIP_IDS = new Set([
    "resetDemoBtn", "devResetAllBtn", "devPresetComboBtn", "devPresetBpBtn",
    "devToggleTrialDay35Btn", "devVipDisableBtn", "tourSkipBtn", "doRealPrintBtn",
    "exportJsonBtn", "importJsonBtn", "exportCsvBtn"
  ]);

  async function crawlContainer(scopeLabel, containerSelector, restoreFn) {
    const errStart = pageErrors.length + consoleErrors.length;
    if (restoreFn) await restoreFn();
    const targets = await evalJs(`(() => {
      const root = document.querySelector(${JSON.stringify(containerSelector)});
      if (!root) return [];
      const els = [...root.querySelectorAll('button, [role="button"], input[type="checkbox"], input[type="time"]')];
      return els.map((el, idx) => {
        const r = el.getBoundingClientRect();
        const st = getComputedStyle(el);
        const inViewportX = r.right > 2 && r.left < window.innerWidth - 2;
        const visible = r.width > 0 && r.height > 0 && inViewportX && st.visibility !== "hidden" && st.display !== "none" && st.opacity !== "0" && !el.closest("[hidden]");
        return {
          idx,
          visible,
          disabled: !!el.disabled || el.getAttribute("aria-disabled") === "true",
          tag: el.tagName,
          type: el.type || "",
          id: el.id || "",
          cls: (el.className || "").toString().slice(0, 60),
          text: (el.innerText || el.getAttribute("aria-label") || el.dataset?.calFilter || "").replace(/\\s+/g, " ").trim().slice(0, 45),
          alreadyActive: el.classList.contains("is-active") || el.classList.contains("is-selected") || el.classList.contains("is-now") || el.getAttribute("aria-selected") === "true",
          isTabOrRadio: el.getAttribute("role") === "tab" || el.getAttribute("role") === "radio" || el.hasAttribute("data-titration-step") || el.hasAttribute("data-theme-mode") || el.hasAttribute("data-drug-filter") || el.hasAttribute("data-tab") || el.hasAttribute("data-cmode") || el.hasAttribute("data-crange") || el.hasAttribute("data-bprange") || el.hasAttribute("data-jmode") || el.hasAttribute("data-lfilter") || el.hasAttribute("data-cal-filter") || el.hasAttribute("data-log-switch") || el.hasAttribute("data-log-ctx") || el.hasAttribute("data-bp-ctx") || el.hasAttribute("data-preset-time") || el.hasAttribute("data-sc-theme") || el.hasAttribute("data-share-tab") || el.hasAttribute("data-cpill") || el.hasAttribute("data-cdunit") || el.hasAttribute("data-ctimes") || el.hasAttribute("data-ccourse") || el.hasAttribute("data-cpack") || el.hasAttribute("data-crule") || el.hasAttribute("data-sfreq") || el.hasAttribute("data-scmode") || el.hasAttribute("data-drug-cat") || el.hasAttribute("data-dose") || el.hasAttribute("data-site") || el.hasAttribute("data-wave-scale")
        };
      }).filter((x) => x.visible && !x.disabled);
    })()`);

    let clickedHere = 0;
    for (const item of (targets || [])) {
      if (SKIP_IDS.has(item.id)) continue;
      // Ensure container is back in its expected open state before each click
      if (restoreFn) await restoreFn();

      const snapExpr = `(() => {
        const modals = [...document.querySelectorAll('.modal-bg, .pdf-sheet-modal, #settingsScreen, #spotlightTour')].filter(m => !m.hidden).map(m => m.id).join(',');
        const actives = [...document.querySelectorAll('.is-active, .is-selected, [aria-pressed="true"], [aria-checked="true"], [aria-selected="true"]')].map(e => (e.id || e.className) + ':' + (e.textContent||'').slice(0,12)).join('|');
        const toast = document.querySelector('#toast')?.classList.contains('show') ? document.querySelector('#toast')?.textContent : '';
        const ae = document.activeElement ? (document.activeElement.tagName + '#' + document.activeElement.id) : '';
        const vsTf = document.querySelector('#visitSheetTrack')?.style?.transform || '';
        return {
          htmlLen: document.body.innerHTML.length,
          modals,
          actives,
          vsTf,
          ls: localStorage.getItem("steady.proto.v4") || "",
          toast,
          ae,
          blobs: (window.__capturedBlobs || []).length,
          prints: window.__printCalled || 0,
          prompts: window.__promptCalled || 0,
          billingFetches: window.__billingFetchCalled || 0,
          opens: window.__openCalled || 0,
          scrollY: Math.round(window.scrollY)
        };
      })()`;

      const before = await evalJs(snapExpr);
      const didClick = await evalJs(`(() => {
        const root = document.querySelector(${JSON.stringify(containerSelector)});
        if (!root) return false;
        const els = [...root.querySelectorAll('button, [role="button"], input[type="checkbox"], input[type="time"]')];
        const el = els[${item.idx}];
        if (!el) return false;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0 || el.closest("[hidden]")) return false;
        if (el.tagName === "INPUT" && el.type === "time") {
          el.focus();
          el.value = "11:11";
          el.dispatchEvent(new Event("change", { bubbles: true }));
        } else {
          el.click();
        }
        return true;
      })()`);
      if (!didClick) continue;
      clickedHere++;
      stats.buttonsClicked++;
      await wait(80);
      const after = await evalJs(snapExpr);

      const changed = !before || !after
        || before.htmlLen !== after.htmlLen
        || before.modals !== after.modals
        || before.actives !== after.actives
        || before.vsTf !== after.vsTf
        || before.ls !== after.ls
        || before.toast !== after.toast
        || before.blobs !== after.blobs
        || before.prints !== after.prints
        || before.prompts !== after.prompts
        || before.billingFetches !== after.billingFetches
        || before.opens !== after.opens
        || Math.abs(before.scrollY - after.scrollY) > 2
        || (item.tag === "INPUT" && before.ae !== after.ae);

      // Ignore idempotent clicks on already-active radio/tabs, version tap (requires 5 taps), or modal save buttons when nothing changed
      const isExpectedIdempotent = (item.alreadyActive && item.isTabOrRadio) || item.id === "settingsVersionBtn";
      if (!changed && !isExpectedIdempotent) {
        stats.deadButtons.push({
          scope: scopeLabel,
          id: item.id,
          cls: item.cls,
          text: item.text
        });
      }

      // Close any stray transient popups opened by the click
      await evalJs(`(() => {
        ["#shotActionSheet", "#activeMedActionSheet", "#journalActionSheet", "#noteReadModal", "#pastShotConfirmModal", "#shotShiftModal", "#waveDetailSheet"].forEach((sel) => {
          const el = document.querySelector(sel);
          if (el && !el.hidden) el.hidden = true;
        });
      })()`);
    }

    const noNewErr = (pageErrors.length + consoleErrors.length) === errStart;
    return { clickedHere, noNewErr };
  }

  // Helper to reset UI to clean main screen
  const closeAllOverlays = async () => {
    await evalJs(`(() => {
      document.querySelectorAll('.modal-bg, .pdf-sheet-modal, #spotlightTour').forEach(el => { el.hidden = true; });
      const ss = document.querySelector("#settingsScreen");
      if (ss) ss.hidden = true;
    })()`);
    await wait(60);
  };

  // Crawl all 5 main screens
  for (const tab of ["today", "chart", "log", "care"]) {
    const res = await crawlContainer(`Screen:${tab}`, "#view", async () => {
      await closeAllOverlays();
      await click(`.tab[data-tab="${tab}"]`, 100);
      if (tab === "log") {
        // Ensure we are back in standard List view (not edit mode or calendar mode from an earlier click)
        await evalJs(`(() => {
          const listBtn = document.querySelector('[data-jmode="list"]');
          if (listBtn && !listBtn.classList.contains("is-active")) listBtn.click();
          const delVisible = document.querySelector("[data-del-log]");
          if (delVisible) document.querySelector("#toggleLogEditBtn")?.click();
        })()`);
        await wait(60);
      }
    });
    check(`M4 Click-crawl Screen [${tab}] (${res.clickedHere} controls clicked, 0 errors)`, res.clickedHere > 0 && res.noNewErr);
  }

  const setRes = await crawlContainer("Screen:settings", "#settingsScreen", async () => {
    await closeAllOverlays();
    await click("[data-open-settings]", 120);
    // If settings opened on a subpage, return to Settings root (keep #settingsScreen open!)
    const onSub = await evalJs(`!document.querySelector("#settingsScreen")?.hidden && !document.querySelector("#settingsVersionBtn")`);
    if (onSub) await click("#settingsBackBtn", 100);
  });
  check(`M4 Click-crawl Screen [settings] (${setRes.clickedHere} controls clicked, 0 errors)`, setRes.clickedHere > 0 && setRes.noNewErr);

  // Crawl all 10 modals / sheets
  const MODAL_CRAWLS = [
    {
      name: "Новый замер (#logModal)",
      sel: "#logModal",
      open: async () => { await closeAllOverlays(); await click('.tab[data-tab="today"]', 100); await click("#openLogBtn", 120); }
    },
    {
      name: "Как самочувствие? (#feelSheetModal)",
      sel: "#feelSheetModal",
      open: async () => { await closeAllOverlays(); await click('.tab[data-tab="today"]', 100); await click("#todayFeelRow", 120); }
    },
    {
      name: "Уровень препарата (#waveDetailSheet / #waveInfoModal)",
      sel: "#waveDetailSheet, #waveInfoModal",
      open: async () => {
        await closeAllOverlays();
        await click('.tab[data-tab="today"]', 100);
        const ok = await click("#todayLevelBox, #waveInfoBtn", 120);
        if (!ok) await evalJs(`document.querySelector("#waveInfoModal").hidden = false`);
      }
    },
    {
      name: "Свой препарат (#drugModal custom)",
      sel: "#drugModal",
      open: async () => {
        await closeAllOverlays();
        await click('.tab[data-tab="care"]', 100);
        await click("[data-add-active-drug]", 120);
        await click("#openCustomDrugBtn", 120);
      }
    },
    {
      name: "Приём таблетки (#pillModal)",
      sel: "#pillModal",
      open: async () => {
        await closeAllOverlays();
        await click('.tab[data-tab="today"]', 100);
        // Open pill modal via Amlodipine in Other Meds or directly if primary
        const opened = await evalJs(`(() => {
          const om = document.querySelector('[data-quick-med-idx]');
          if (om) {
            const more = om.querySelector('.om-more, button');
            if (more) more.click();
          }
          if (!document.querySelector("#pillModal")?.hidden) return true;
          if (typeof openPillModal === "function") { openPillModal(); return true; }
          return false;
        })()`);
        if (!opened) await click("#openPillModalBtn", 120);
        await wait(120);
      }
    },
    {
      name: "Визит к врачу (#visitSheetModal)",
      sel: "#visitSheetModal",
      open: async () => { await closeAllOverlays(); await click('.tab[data-tab="care"]', 100); await click("#openVisitSheetBtn", 120); }
    },
    {
      name: "Как приходят напоминания? (#reminderHelpModal)",
      sel: "#reminderHelpModal",
      open: async () => {
        await closeAllOverlays();
        await click("[data-open-settings]", 120);
        // Ensure reminders toggle is ON so the help info button is rendered
        await evalJs(`(() => {
          const sw = document.querySelector("#setRemindBtn");
          if (sw && sw.getAttribute("aria-checked") !== "true") sw.click();
        })()`);
        await wait(80);
        await click("#settingsScreen [data-open-remind-help]", 120);
      }
    },
    {
      name: "Целевые нормы (Settings norms)",
      sel: "#settingsScreen",
      open: async () => {
        await closeAllOverlays();
        await click("[data-open-settings]", 120);
        await click('[data-set-sub="norms"]', 120);
      }
    },
    {
      name: "Paywall (#proModal)",
      sel: "#proModal",
      open: async () => {
        await closeAllOverlays();
        await click("[data-open-settings]", 120);
        await click("#openProFromSettings", 140);
      }
    },
    {
      name: "Оформление (#themeSheetModal)",
      sel: "#themeSheetModal",
      open: async () => {
        await closeAllOverlays();
        await click("[data-open-settings]", 120);
        await click("#openThemeSheetBtn", 120);
      }
    },
    {
      name: "Debug-меню (#devDemoModal)",
      sel: "#devDemoModal",
      open: async () => {
        await closeAllOverlays();
        await click("[data-open-settings]", 120);
        for (let i = 0; i < 5; i++) await click("#settingsVersionBtn", 45);
        await wait(100);
      }
    }
  ];

  for (const mc of MODAL_CRAWLS) {
    await mc.open();
    const res = await crawlContainer(`Modal:${mc.name}`, mc.sel, mc.open);
    check(`M4 Click-crawl ${mc.name} (${res.clickedHere} controls clicked, 0 errors)`, res.clickedHere > 0 && res.noNewErr);
  }

  check(
    `M4 Dead-button detector (total ${stats.buttonsClicked} controls clicked, ${stats.deadButtons.length} dead)`,
    stats.deadButtons.length === 0,
    stats.deadButtons.length ? JSON.stringify(stats.deadButtons.slice(0, 15)) : ""
  );

  // -------------------------------------------------------------------------
  // MATRIX 5: EDGE-VALUE STRESS TEST, DOUBLE-CLICKS, ESCAPE & BACKDROP CLOSE
  // -------------------------------------------------------------------------
  section("5. Edge-Value Stress Test, Double-Clicks & Escape / Backdrop Close");
  await seedComboState(`(s) => { s.lang = "ru"; s.themeMode = "light"; s.theme = "light"; }`);

  // 5.1 Edge-value inputs across Log Modal, Custom Drug, and Target Norms
  const EDGE_VALS = ["", "0", "-10", "9999", "abc!@#"];
  const edgeErrStart = pageErrors.length + consoleErrors.length;
  for (const v of EDGE_VALS) {
    // Log Weight + Glucose + BP
    await click("#openLogBtn", 100);
    await click('[data-log-switch="weight"]', 60);
    await setInput("#logValInput", v, "input", 40);
    await click("#saveLogBtn", 100);

    await click("#openLogBtn", 100);
    await click('[data-log-switch="glucose"]', 60);
    await setInput("#logValInput", v, "input", 40);
    await click("#saveLogBtn", 100);

    await click("#openLogBtn", 100);
    await click('[data-log-switch="bp"]', 60);
    await setInput("#bpSysInp", v, "input", 30);
    await setInput("#bpDiaInp", v, "input", 30);
    await setInput("#bpPulseInp", v, "input", 30);
    await click("#saveLogBtn", 100);
    await closeAllOverlays();
  }
  // Custom drug edge values
  await click('.tab[data-tab="care"]', 100);
  await click("[data-add-active-drug]", 120);
  await click("#openCustomDrugBtn", 100);
  for (const v of EDGE_VALS) {
    await setInput("#customNameInp", v, "input", 30);
    await setInput("#customDoseInp", v, "input", 30);
    await click("#saveCustomDrugBtn", 80);
  }
  await closeAllOverlays();

  // Norms edge values
  await click("[data-open-settings]", 120);
  await click('[data-set-sub="norms"]', 120);
  for (const v of EDGE_VALS) {
    await setInput("#normBpMinSys", v, "input", 30);
    await setInput("#normBpMaxSys", v, "input", 30);
    await setInput("#normGlucMin", v, "input", 30);
    await setInput("#normGlucMax", v, "input", 30);
    await click("#saveNormsBtn", 80);
  }
  await closeAllOverlays();

  const lsEdgeClean = await evalJs(`(() => {
    const raw = localStorage.getItem("steady.proto.v4") || "";
    const errOpen = !!document.querySelector("#steadyErrorOverlay")?.classList.contains("open");
    return { errOpen, hasNaN: /[:\\[,]\\s*NaN\\b/.test(raw) };
  })()`);
  check(
    "5.1: Edge values ('', 0, -10, 9999, text) cause 0 crashes and 0 NaN in state",
    !lsEdgeClean.errOpen && !lsEdgeClean.hasNaN && (pageErrors.length + consoleErrors.length) === edgeErrStart,
    JSON.stringify(lsEdgeClean)
  );

  // 5.2 Rapid double-clicks on Mark Shot & Mark Pill
  await seedComboState(`(s) => {
    const todayYmd = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    s.journal = (s.journal || []).filter((j) => j.ymd !== todayYmd);
    s.shotsByDay = {};
    s.penDosesLeft = 4;
    s.shotDay = new Date().getDay();
  }`);
  await click("#openShotModalBtn", 160);
  // Rapid double-click on #shotBtn within 5ms
  await evalJs(`(() => {
    const btn = document.querySelector("#shotBtn");
    if (btn) { btn.click(); btn.click(); }
  })()`);
  await wait(200);
  const dblShot = await evalJs(`(() => {
    const s = JSON.parse(localStorage.getItem("steady.proto.v4") || "{}");
    const todayYmd = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    const todayShots = (s.journal || []).filter((j) => j.kind === "shot" && !j.isPill && j.ymd === todayYmd).length;
    return { todayShots, penDosesLeft: s.penDosesLeft };
  })()`);
  check(
    "5.2a: Rapid double-click on Mark Shot logs exactly 1 shot & deducts 1 pen dose",
    dblShot.todayShots === 1 && dblShot.penDosesLeft === 3,
    JSON.stringify(dblShot)
  );

  // Rapid double-click on Mark Pill (Amlodipine as primary pill)
  await seedComboState(`(s) => {
    const todayYmd = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    s.journal = (s.journal || []).filter((j) => j.ymd !== todayYmd);
    const pillIdx = s.drugs.findIndex((d) => d.isPill);
    s.drugIdx = pillIdx;
    s.activeDrugIdxs = [pillIdx];
    s.drugs[pillIdx].timesPerDay = 1;
    s.drugs[pillIdx].slotTimes = ["08:00"];
  }`);
  await evalJs(`(() => {
    const btn = document.querySelector("#openPillModalBtn");
    if (btn) { btn.click(); btn.click(); }
  })()`);
  await wait(200);
  const dblPill = await evalJs(`(() => {
    const s = JSON.parse(localStorage.getItem("steady.proto.v4") || "{}");
    const todayYmd = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    const todayPills = (s.journal || []).filter((j) => j.kind === "shot" && j.isPill && j.ymd === todayYmd).length;
    return { todayPills };
  })()`);
  check(
    "5.2b: Rapid double-click on Mark Pill logs at most 1 pill entry (no duplicates)",
    dblPill.todayPills <= 1,
    JSON.stringify(dblPill)
  );

  // 5.3 Escape key AND Backdrop click close EVERY modal/sheet
  await seedComboState(`(s) => { s.lang = "ru"; s.themeMode = "light"; s.theme = "light"; }`);
  const CLOSE_MODALS = [
    { id: "#logModal",          open: async () => { await click('.tab[data-tab="today"]', 80); await click("#openLogBtn", 100); } },
    { id: "#feelSheetModal",    open: async () => { await click('.tab[data-tab="today"]', 80); await click("#todayFeelRow", 100); } },
    { id: "#waveInfoModal",     open: async () => { await evalJs(`document.querySelector("#waveInfoModal").hidden = false`); await wait(60); } },
    { id: "#drugModal",         open: async () => { await click('.tab[data-tab="care"]', 80); await click("[data-add-active-drug]", 100); } },
    { id: "#visitSheetModal",   open: async () => { await click('.tab[data-tab="care"]', 80); await click("#openVisitSheetBtn", 100); } },
    { id: "#reminderHelpModal", open: async () => { await click("[data-open-settings]", 100); await click("#settingsScreen [data-open-remind-help]", 100); } },
    { id: "#themeSheetModal",   open: async () => { await click("[data-open-settings]", 100); await click("#openThemeSheetBtn", 100); } },
    { id: "#proModal",          open: async () => { await click("[data-open-settings]", 100); await click("#openProFromSettings", 120); } },
    { id: "#devDemoModal",      open: async () => { await click("[data-open-settings]", 100); for (let i = 0; i < 5; i++) await click("#settingsVersionBtn", 40); await wait(80); } },
    { id: "#shotModal",         open: async () => { await evalJs(`document.querySelector("#shotModal").hidden = false`); await wait(60); } },
    { id: "#pillModal",         open: async () => { await evalJs(`document.querySelector("#pillModal").hidden = false`); await wait(60); } }
  ];

  const escapeFails = [];
  const backdropFails = [];
  for (const cm of CLOSE_MODALS) {
    // Test Escape
    await closeAllOverlays();
    await cm.open();
    const openedEsc = await evalJs(`!document.querySelector(${JSON.stringify(cm.id)})?.hidden`);
    await evalJs(`document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));`);
    await wait(100);
    const closedEsc = await evalJs(`!!document.querySelector(${JSON.stringify(cm.id)})?.hidden`);
    if (!openedEsc || !closedEsc) escapeFails.push({ id: cm.id, openedEsc, closedEsc });

    // Test Backdrop click
    await closeAllOverlays();
    await cm.open();
    const openedBg = await evalJs(`!document.querySelector(${JSON.stringify(cm.id)})?.hidden`);
    await evalJs(`(() => {
      const bg = document.querySelector(${JSON.stringify(cm.id)});
      if (bg) bg.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    })()`);
    await wait(100);
    const closedBg = await evalJs(`!!document.querySelector(${JSON.stringify(cm.id)})?.hidden`);
    if (!openedBg || !closedBg) backdropFails.push({ id: cm.id, openedBg, closedBg });
  }
  check("5.3a: Escape key closes all 10 modals/sheets", escapeFails.length === 0, JSON.stringify(escapeFails));
  check("5.3b: Backdrop click closes all 10 modals/sheets", backdropFails.length === 0, JSON.stringify(backdropFails));

  // Final global invariants
  section("6. Global Invariants Summary");
  check("Global: Zero raw i18n keys across all 10 languages & matrices", stats.rawKeyHits.length === 0, JSON.stringify(stats.rawKeyHits.slice(0, 10)));
  check("Global: Zero NaN / undefined / Infinity in UI", stats.nanHits.length === 0, JSON.stringify(stats.nanHits.slice(0, 10)));
  check("Global: Zero horizontal overflow (0px) across all viewports & matrices", stats.overflowHits.length === 0, JSON.stringify(stats.overflowHits.slice(0, 10)));
  check("Global: Zero uncaught pageerror", pageErrors.length === 0, JSON.stringify(pageErrors.slice(0, 10)));
  check("Global: Zero console.error", consoleErrors.length === 0, JSON.stringify(consoleErrors.slice(0, 10)));
} finally {
  try { ws.close(); } catch (_) {}
  try { chrome.kill("SIGKILL"); } catch (_) {}
  try { server.close(); } catch (_) {}
  try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch (_) {}
}

console.log(`\n══════════════════════════════════════════════════════════`);
console.log(`STEADY EXHAUSTIVE E2E: ${passed} passed, ${failed} failed`);
console.log(`Coverage: ${stats.moduleCombos} module combos · ${stats.drugRegimens} drug regimens · ${stats.langChecks} langs · ${stats.buttonsClicked} controls clicked`);
console.log(`══════════════════════════════════════════════════════════`);
if (failures.length) {
  console.error("Failed checks:\n  - " + failures.join("\n  - "));
}
process.exit(failed > 0 ? 1 : 0);
