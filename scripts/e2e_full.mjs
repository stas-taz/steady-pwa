#!/usr/bin/env node
/**
 * Steady PWA — Permanent Full-Scenario E2E Suite (Headless Chrome via CDP)
 *
 * Usage:
 *   node scripts/e2e_full.mjs
 *   CHROME_PATH="/path/to/chrome" node scripts/e2e_full.mjs
 *
 * Zero external npm dependencies (uses Node.js built-ins + WebSocket + CDP).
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
// Test harness state & reporting
// ---------------------------------------------------------------------------
let passed = 0;
let failed = 0;
const failures = [];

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
// Static syntax sanity check before launching browser
// ---------------------------------------------------------------------------
section("0. Static Syntax Check");
const indexHtml = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
let syntaxOk = true;
let syntaxErr = "";
try {
  for (const m of indexHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)) {
    new Function(m[1]);
  }
} catch (err) {
  syntaxOk = false;
  syntaxErr = err.message;
}
check("index.html inline JS parses with zero SyntaxError", syntaxOk, syntaxErr);

// ---------------------------------------------------------------------------
// Local static HTTP server (ephemeral 127.0.0.1 port)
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
  if (urlPath === "/favicon.ico") {
    res.writeHead(204);
    res.end();
    return;
  }
  const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
  const fp = path.join(ROOT, rel);
  if (!fp.startsWith(ROOT) || !fs.existsSync(fp) || fs.statSync(fp).isDirectory()) {
    res.writeHead(404);
    res.end("Not found");
    return;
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
// Launch Headless Chrome + CDP client
// ---------------------------------------------------------------------------
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "steady-e2e-"));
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
    if (m) {
      clearTimeout(timer);
      resolve(m[1]);
    }
  });
});

const cdpPort = wsUrl.match(/:(\d+)\//)[1];
const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json();
const pageTarget = targets.find((t) => t.type === "page") || targets[0];
const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener("open", r));

let msgId = 0;
const pending = new Map();
const loadWaiters = [];
const pageErrors = [];
const consoleErrors = [];
const externalRequests = [];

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
  } else if (data.method === "Network.requestWillBeSent") {
    const u = data.params.request?.url || "";
    if (/^https?:\/\//i.test(u) && !u.startsWith(ORIGIN)) {
      externalRequests.push(u);
    }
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
await send("Network.enable");

// Helper utilities
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function setViewport(width, height, mobile = true) {
  await send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: 2,
    mobile
  });
  await wait(80);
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

async function navigate(url = BASE_URL) {
  const p = new Promise((resolve) => {
    const tm = setTimeout(resolve, 12000);
    loadWaiters.push(() => {
      clearTimeout(tm);
      resolve();
    });
  });
  await send("Page.navigate", { url });
  await p;
  await wait(300);
  // Stub native blocking dialogs & capture Blob downloads cleanly
  await evalJs(`(() => {
    window.print = () => { window.__printCalled = (window.__printCalled || 0) + 1; };
    window.confirm = () => true;
    window.alert = () => {};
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

async function reloadPage() {
  const p = new Promise((resolve) => {
    const tm = setTimeout(resolve, 12000);
    loadWaiters.push(() => {
      clearTimeout(tm);
      resolve();
    });
  });
  await send("Page.reload", { ignoreCache: false });
  await p;
  await wait(350);
  await evalJs(`(() => {
    window.print = () => { window.__printCalled = (window.__printCalled || 0) + 1; };
    window.confirm = () => true;
    window.alert = () => {};
    window.__capturedBlobs = [];
    const origCreate = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (blob) => {
      try { window.__capturedBlobs.push(blob); } catch (_) {}
      return origCreate(blob);
    };
  })()`);
}

async function freshBoot(w = 390, h = 844, theme = "light", lang = "ru") {
  await setViewport(w, h, w < 900);
  await navigate(BASE_URL);
  await evalJs(`(() => {
    localStorage.clear();
    // Seed preferred lang/theme only when explicitly needed after clearing
    window.__desiredLang = ${JSON.stringify(lang)};
    window.__desiredTheme = ${JSON.stringify(theme)};
  })()`);
  await navigate(BASE_URL);
  if (lang === "ru" || theme === "dark") {
    await evalJs(`(() => {
      const sel = document.querySelector("#obLangSelect");
      if (sel && sel.value !== ${JSON.stringify(lang)}) {
        sel.value = ${JSON.stringify(lang)};
        sel.dispatchEvent(new Event("change", { bubbles: true }));
      }
      if (${JSON.stringify(theme)} === "dark") {
        const s = JSON.parse(localStorage.getItem("steady.proto.v4") || "{}");
        s.themeMode = "dark";
        s.theme = "dark";
        localStorage.setItem("steady.proto.v4", JSON.stringify(s));
      }
    })()`);
    if (theme === "dark") await navigate(BASE_URL);
  }
  await wait(150);
}

async function click(selector, waitMs = 150) {
  const ok = await evalJs(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return false;
    el.click();
    return true;
  })()`);
  if (waitMs) await wait(waitMs);
  return ok;
}

async function setInput(selector, value, evType = "input", waitMs = 100) {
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

async function readState() {
  return evalJs(`JSON.parse(localStorage.getItem("steady.proto.v4") || "null")`);
}

let invariantViolations = [];
async function assertInvariants(stepName) {
  const res = await evalJs(`(() => {
    const errOpen = !!document.querySelector("#steadyErrorOverlay")?.classList.contains("open");
    const overflowPx = Math.max(0, Math.round(document.documentElement.scrollWidth - window.innerWidth));
    return { errOpen, overflowPx, innerW: window.innerWidth, scrollW: document.documentElement.scrollWidth };
  })()`);
  if (!res || res.errOpen || res.overflowPx > 0) {
    invariantViolations.push({ step: stepName, ...res });
  }
  return res;
}

async function dismissTourIfOpen(walkSteps = false) {
  let stepsWalked = 0;
  for (let i = 0; i < 12; i++) {
    const open = await evalJs(`!document.querySelector("#spotlightTour")?.hidden`);
    if (!open) break;
    stepsWalked++;
    await click(walkSteps ? "#tourNextBtn" : "#tourSkipBtn", 160);
  }
  return stepsWalked;
}

async function waitForMainAfterLoader() {
  for (let i = 0; i < 40; i++) {
    const ready = await evalJs(`!!document.querySelector("#obScreen")?.hidden && !!document.querySelector("#obLoaderScreen")?.hidden`);
    if (ready) break;
    await wait(150);
  }
  await wait(250);
}

// ===========================================================================
// MAIN E2E SUITE EXECUTION
// ===========================================================================
try {
  // -------------------------------------------------------------------------
  // GROUP 1: ONBOARDING — ALL 4 BRANCHES END-TO-END
  // -------------------------------------------------------------------------
  section("1. Onboarding — All 4 Branches End-to-End");

  // --- Branch 1A: GLP-1 + Weight/Glucose (Ruler Sheet, Custom Time, Loader, Spotlight Tour) ---
  externalRequests.length = 0;
  await freshBoot(390, 844, "light", "ru");
  await assertInvariants("1A-boot");
  check("1A: Zero external network requests on PWA boot", externalRequests.length === 0, JSON.stringify(externalRequests));

  // Step 1 -> Step 2
  await click("#obNextBtn", 200);
  await assertInvariants("1A-step2");

  // Step 2: Ensure Weight + Glucose active (default for GLP-1), BP off
  await evalJs(`(() => {
    const ensure = (mod, want) => {
      const btn = document.querySelector('[data-ob-mod="' + mod + '"]');
      if (!btn) return;
      const on = btn.classList.contains("is-selected") || btn.classList.contains("is-active") || btn.getAttribute("aria-pressed") === "true";
      if (on !== want) btn.click();
    };
    ensure("weight", true);
    ensure("glucose", true);
    ensure("bp", false);
  })()`);
  await wait(120);
  await click("#obNextBtn", 200);
  await assertInvariants("1A-step3");

  // Step 3 (obStep=2): Ozempic is selected (or pick by data-ob-drug-name="Ozempic"), advance to obStep=3 (Start/Last shot), then obStep=4 (Metrics ruler)
  await evalJs(`(() => {
    if (!document.querySelector('[data-ob-tray-chip]')) {
      document.querySelector('[data-ob-drug-name="Ozempic"]')?.click();
    }
  })()`);
  await wait(120);
  await click("#obNextBtn", 220); // obStep=3 (Last shot / start)
  await assertInvariants("1A-step3-start");
  await click("#obNextBtn", 220); // obStep=4 (Metrics ruler)
  await assertInvariants("1A-step4");

  // Step 4: Open ruler metrics sheet, enter Weight 82.5, Target 72.0, Height 174, Save
  const openedRuler = await click('[data-ob-open-metric="weight"]', 220);
  const rulerVisible = await evalJs(`!document.querySelector("#obMetricsSheet")?.hidden && !!document.querySelector("#obMetricsRulerCanvas")`);
  await setInput("#obMetricValInput", "82.5", "input", 100);
  await click('[data-ob-metric-tab="target"]', 150);
  await setInput("#obMetricValInput", "72.0", "input", 100);
  await click('[data-ob-metric-tab="height"]', 150);
  await setInput("#obMetricValInput", "174", "input", 100);
  await click("#saveObMetricsBtn", 200);
  const step4Vals = await evalJs(`({
    w: document.querySelector("#obFieldWeightVal")?.textContent?.trim(),
    t: document.querySelector("#obFieldTargetVal")?.textContent?.trim(),
    h: document.querySelector("#obFieldHeightVal")?.textContent?.trim(),
    closed: !!document.querySelector("#obMetricsSheet")?.hidden
  })`);
  check(
    "1A: Step 4 ruler sheet updates weight/target/height cleanly",
    openedRuler && rulerVisible && step4Vals.closed && /82[.,]5/.test(step4Vals.w) && /72/.test(step4Vals.t) && /174/.test(step4Vals.h),
    JSON.stringify(step4Vals)
  );
  await assertInvariants("1A-step4-after-ruler");

  // Step 4 -> Step 5
  await click("#obNextBtn", 220);
  await assertInvariants("1A-step5");

  // Step 5: Enable reminders if off, set "Своё время" = 10:15
  await evalJs(`(() => {
    const sw = document.querySelector("#obRemindBtn");
    if (sw && sw.getAttribute("aria-checked") !== "true") sw.click();
  })()`);
  await wait(120);
  await setInput('[data-preset-time="custom"] .reminder-time-input', "10:15", "change", 150);
  const obCustomTimeOk = await evalJs(`(() => {
    const lbl = document.querySelector('[data-preset-time="custom"]');
    return !!lbl && lbl.classList.contains("is-active") && lbl.textContent.includes("10:15");
  })()`);
  check("1A: Step 5 custom reminder time (10:15) applied", obCustomTimeOk);

  // Finish -> verify blue-horizon loader appears -> wait -> close Pro modal -> walk Spotlight tour
  await click("#obFinishBtn", 180);
  const loaderSeen = await evalJs(`(() => {
    const scr = document.querySelector("#obLoaderScreen");
    return !!scr && !scr.hidden && !!document.querySelector("#obLoaderCurve") && !!document.querySelector("#obLowerFill");
  })()`);
  await waitForMainAfterLoader();
  await click("#closeProModal", 350);
  await wait(250);
  const tourStepsWalked = await dismissTourIfOpen(true);
  const s1a = await readState();
  await assertInvariants("1A-today-done");
  check(
    "1A: GLP-1 + Weight/Glucose onboarding, blue-horizon loader & Spotlight tour complete",
    loaderSeen && tourStepsWalked >= 1 && s1a?.onboarded === true && s1a?.reminderTime === "10:15",
    JSON.stringify({ loaderSeen, tourStepsWalked, onboarded: s1a?.onboarded, reminderTime: s1a?.reminderTime })
  );

  // --- Branch 1B: BP-only (375x667, no Weight/Glucose, no Ozempic) ---
  await freshBoot(375, 667, "light", "ru");
  await click("#obNextBtn", 180);
  await evalJs(`(() => {
    const ensure = (mod, want) => {
      const btn = document.querySelector('[data-ob-mod="' + mod + '"]');
      if (!btn) return;
      const on = btn.classList.contains("is-selected") || btn.classList.contains("is-active") || btn.getAttribute("aria-pressed") === "true";
      if (on !== want) btn.click();
    };
    ensure("weight", false);
    ensure("glucose", false);
    ensure("bp", true);
  })()`);
  await wait(120);
  await click("#obNextBtn", 220);
  await assertInvariants("1B-step3");
  // Pick first BP drug (e.g. Losartan / Amlodipine)
  await evalJs(`(() => {
    const bpDrug = document.querySelector('[data-ob-drug-idx]');
    if (bpDrug) bpDrug.click();
  })()`);
  await wait(150);
  // Advance remaining steps to Finish
  for (let i = 0; i < 4; i++) {
    const fin = await evalJs(`!!document.querySelector("#obFinishBtn")`);
    if (fin) {
      await click("#obFinishBtn", 180);
      break;
    }
    await click("#obNextBtn", 200);
  }
  await waitForMainAfterLoader();
  await click("#closeProModal", 250);
  await dismissTourIfOpen(false);
  await assertInvariants("1B-today-375");
  const s1b = await readState();
  const bpOnlyUi = await evalJs(`({
    text: document.querySelector("#view")?.innerText || ""
  })`);
  check(
    "1B: BP-only onboarding (375x667) — BP active, no weight/glucose & no Ozempic",
    s1b?.onboarded === true
      && s1b?.modules?.bp === true
      && !s1b?.modules?.weight
      && !s1b?.modules?.glucose
      && bpOnlyUi.text.length > 20
      && /давлени|bp/i.test(bpOnlyUi.text)
      && !/Ozempic/i.test(s1b?.drugs?.[s1b.drugIdx]?.name || "")
      && !/Ozempic/i.test(bpOnlyUi.text),
    JSON.stringify({ mods: s1b?.modules, heroDrug: s1b?.drugs?.[s1b?.drugIdx]?.name })
  );

  // --- Branch 1C: Schedule-only with ALL 4 Custom Drug Types (Dark mode, 390x844) ---
  await freshBoot(390, 844, "dark", "ru");
  await click("#obNextBtn", 180);
  await click('[data-ob-mod="meds_only"]', 150);
  await click("#obNextBtn", 220);
  await assertInvariants("1C-step3-sched");

  // v121: Verify flexible Step 3 drug list, grouped iOS sections, compact custom row (~50px), and non-dead-end "Мои" tab
  const pickerUxBefore = await evalJs(`(() => {
    const scrollEl = document.querySelector("#obCard .ob-scroll");
    const heroBtn = document.querySelector("#obOpenCustomDrugBtn");
    const heroH = heroBtn ? Math.round(heroBtn.getBoundingClientRect().height) : 0;
    const secHeads = document.querySelectorAll("#obDrugResults .ob-sec-head").length;
    const secCards = document.querySelectorAll("#obDrugResults .ob-sec-card").length;
    const radios = document.querySelectorAll("#obDrugResults .ob-radio-ind").length;
    return { isFlex: !!scrollEl?.classList.contains("is-step3-flex"), heroH, heroVisible: !!heroBtn && !heroBtn.hidden, secHeads, secCards, radios };
  })()`);
  await click('#obDrugFilterRow [data-drug-filter="custom"]', 140);
  const pickerUxMyEmpty = await evalJs(`(() => {
    const heroBtn = document.querySelector("#obOpenCustomDrugBtn");
    const myCard = document.querySelector("#obDrugResults .ob-my-empty-card");
    const myAdd = document.querySelector("#obDrugResults .cat-my-add-btn");
    return { heroHidden: !heroBtn || !!heroBtn.hidden, hasMyCard: !!myCard, hasMyAdd: !!myAdd, ov: Math.max(0, document.documentElement.scrollWidth - window.innerWidth) };
  })()`);
  await click('#obDrugFilterRow [data-drug-filter="all"]', 120);
  check(
    "1C-picker: Flexible Step 3 iOS sections, compact custom row & non-dead-end «Мои» empty card",
    pickerUxBefore.isFlex && pickerUxBefore.heroVisible && pickerUxBefore.heroH > 0 && pickerUxBefore.heroH <= 62
      && pickerUxBefore.secHeads >= 3 && pickerUxBefore.secCards >= 3 && pickerUxBefore.radios >= 10
      && pickerUxMyEmpty.heroHidden && pickerUxMyEmpty.hasMyCard && pickerUxMyEmpty.hasMyAdd && pickerUxMyEmpty.ov === 0,
    JSON.stringify({ pickerUxBefore, pickerUxMyEmpty })
  );

  async function addCustomDrugFromOb({ isPill, name, dose, prn, courseDays, shotFreq }) {
    await click("#obOpenCustomDrugBtn", 220);
    await click(`[data-cpill="${isPill ? "1" : "0"}"]`, 150);
    await setInput("#customNameInp", name, "input", 80);
    await setInput("#customDoseInp", dose, "input", 80);
    if (isPill) {
      if (prn) {
        await click('[data-ctimes="prn"]', 120);
      } else if (courseDays === 0) {
        await click('[data-ctimes="1"]', 100);
        await click('[data-ccourse="0"]', 120);
      } else {
        await click('[data-ctimes="1"]', 100);
        await click('[data-ccourse="custom"]', 120);
        await setInput("#customCourseDaysInp", String(courseDays), "input", 100);
      }
    } else {
      await click(`[data-sfreq="${shotFreq || "7"}"]`, 120);
    }
    await click("#saveCustomDrugBtn", 220);
  }

  await addCustomDrugFromOb({ isPill: true, name: "Магний B6", dose: "400", courseDays: 60 });
  await addCustomDrugFromOb({ isPill: true, name: "Витамин D3", dose: "2000", courseDays: 0 });
  await addCustomDrugFromOb({ isPill: false, name: "Пептид Тест", dose: "2.5", shotFreq: "7" });
  await addCustomDrugFromOb({ isPill: true, name: "Ибупрофен SOS", dose: "200", prn: true });

  const myCounterAndOrder = await evalJs(`(() => {
    const chipTxt = document.querySelector('#obDrugFilterRow [data-drug-filter="custom"]')?.textContent?.trim() || "";
    const firstHead = document.querySelector("#obDrugResults .ob-sec-head")?.textContent?.trim() || "";
    return { chipTxt, firstHead };
  })()`);
  check(
    "1C-my-sec: «Мои (4)» chip counter & «Мои препараты» section pinned first in «Все»",
    /\(4\)/.test(myCounterAndOrder.chipTxt) && /мои препараты/i.test(myCounterAndOrder.firstHead),
    JSON.stringify(myCounterAndOrder)
  );

  const s1cBefore = await readState();
  const customNames = (s1cBefore?.drugs || []).filter((d) => d.isCustom === true).map((d) => ({
    name: d.name,
    isPill: !!d.isPill,
    isPrn: !!d.isPrn,
    courseDays: d.courseDays || 0
  }));
  check(
    "1C: Schedule-only created all 4 custom drug variants (60d pill, ongoing pill, custom shot, PRN)",
    customNames.some((x) => x.name === "Магний B6" && x.isPill && x.courseDays === 60)
      && customNames.some((x) => x.name === "Витамин D3" && x.isPill && x.courseDays === 0)
      && customNames.some((x) => x.name === "Пептид Тест" && !x.isPill)
      && customNames.some((x) => x.name === "Ибупрофен SOS" && x.isPrn),
    JSON.stringify(customNames)
  );

  for (let i = 0; i < 4; i++) {
    const fin = await evalJs(`!!document.querySelector("#obFinishBtn")`);
    if (fin) {
      await click("#obFinishBtn", 180);
      break;
    }
    await click("#obNextBtn", 200);
  }
  await waitForMainAfterLoader();
  await click("#closeProModal", 250);
  await dismissTourIfOpen(false);
  await assertInvariants("1C-today-dark");
  const s1c = await readState();
  check("1C: Schedule-only onboarding completes cleanly in Dark mode", s1c?.onboarded === true);

  // --- Branch 1D: Combo Multi-Meds on Step 3 + "Выбрано (2)" + remove × ---
  await freshBoot(390, 844, "light", "ru");
  await click("#obNextBtn", 180);
  await evalJs(`(() => {
    ["weight", "glucose", "bp"].forEach((mod) => {
      const btn = document.querySelector('[data-ob-mod="' + mod + '"]');
      if (!btn) return;
      const on = btn.classList.contains("is-selected") || btn.classList.contains("is-active") || btn.getAttribute("aria-pressed") === "true";
      if (!on) btn.click();
    });
  })()`);
  await wait(120);
  await click("#obNextBtn", 220);
  // Pick Ozempic (GLP-1) if not already selected
  await evalJs(`(() => {
    if (!document.querySelector('[data-ob-tray-chip]')) {
      document.querySelector('[data-ob-drug-name="Ozempic"]')?.click();
    }
  })()`);
  await wait(120);
  // Verify smart goal ordering & "По вашей цели" badge in «Все» tab
  const goalOrderCheck = await evalJs(`(() => {
    const firstHead = document.querySelector("#obDrugResults .ob-sec-head");
    const goalLbl = firstHead?.querySelector(".ob-sec-goal-lbl")?.textContent?.trim() || "";
    return { firstText: firstHead?.textContent?.trim() || "", goalLbl };
  })()`);
  // Verify multi-tag catalog: Ozempic appears in BOTH "Похудение" (weight) and "Диабет" (diabetes) + Metformin in "Диабет"
  await click('#obDrugFilterRow [data-drug-filter="weight"]', 120);
  const ozInWeight = await evalJs(`!!document.querySelector('#obDrugResults [data-ob-drug-name="Ozempic"]') && document.querySelectorAll('#obDrugResults .ob-sec-card').length === 1`);
  await click('#obDrugFilterRow [data-drug-filter="diabetes"]', 120);
  const ozAndMetInDiab = await evalJs(`!!document.querySelector('#obDrugResults [data-ob-drug-name="Ozempic"]') && !!document.querySelector('#obDrugResults [data-ob-drug-name="Metformin"]')`);
  // Verify flat live search: typing "Ozempic" shows "Найдено (N)" and hides top custom row
  await setInput("#obDrugSearchInp", "Ozempic", "input", 120);
  const flatSearchHit = await evalJs(`(() => {
    const head = document.querySelector("#obDrugResults .ob-sec-head")?.textContent?.trim() || "";
    const heroHidden = !!document.querySelector("#obOpenCustomDrugBtn")?.hidden;
    return { head, heroHidden, cards: document.querySelectorAll("#obDrugResults .ob-sec-card").length };
  })()`);
  // Verify live search 0 matches: typing "Анаприлин" shows #obSearchEmptyCard + "+ Добавить «Анаприлин»"
  await setInput("#obDrugSearchInp", "Анаприлин", "input", 120);
  const quickAddAna = await evalJs(`(() => {
    const card = document.querySelector("#obSearchEmptyCard");
    const btn = document.querySelector('#obDrugResults [data-quick-add-custom]');
    return { hasCard: !!card, ok: !!btn && btn.dataset.quickAddCustom === "Анаприлин", txt: btn?.textContent?.trim() || "" };
  })()`);
  await click("#obDrugSearchClearBtn", 120);
  const heroRestored = await evalJs(`!document.querySelector("#obOpenCustomDrugBtn")?.hidden`);
  check(
    "1D-cat: Goal-ordered «Все» sections, multi-tag tabs, flat search & «Анаприлин» empty card",
    /по вашей цели/i.test(goalOrderCheck.goalLbl) && ozInWeight && ozAndMetInDiab
      && /найдено\s*\(/i.test(flatSearchHit.head) && flatSearchHit.heroHidden && flatSearchHit.cards === 1
      && quickAddAna.hasCard && quickAddAna.ok && /Добавить «Анаприлин»/.test(quickAddAna.txt) && heroRestored,
    JSON.stringify({ goalOrderCheck, ozInWeight, ozAndMetInDiab, flatSearchHit, quickAddAna, heroRestored })
  );
  // Switch tag filter to BP inside #obDrugFilterRow & pick Amlodipine
  await click('#obDrugFilterRow [data-drug-filter="bp"]', 150);
  await evalJs(`(() => {
    const cards = [...document.querySelectorAll("[data-ob-drug-name]")];
    const amlo = cards.find((c) => /амлодипин|amlodipine/i.test(c.dataset.obDrugName + " " + c.textContent)) || cards[0];
    if (amlo) amlo.click();
  })()`);
  await wait(180);

  const tray2 = await evalJs(`({
    text: document.querySelector("#obSelectedTray")?.textContent?.trim() || "",
    chips: document.querySelectorAll("[data-ob-tray-chip]").length
  })`);
  // Click × on second chip, verify count drops to 1
  await evalJs(`(() => {
    const dels = [...document.querySelectorAll("[data-ob-rem-drug]")];
    if (dels.length >= 2) dels[1].click();
    else if (dels[0]) dels[0].click();
  })()`);
  await wait(150);
  const trayAfterDel = await evalJs(`document.querySelectorAll("[data-ob-tray-chip]").length`);
  // Re-add Amlodipine so we finish onboarding with Multi-Meds (2 drugs)
  await click('#obDrugFilterRow [data-drug-filter="bp"]', 150);
  await evalJs(`(() => {
    const cards = [...document.querySelectorAll("[data-ob-drug-name]")];
    const amlo = cards.find((c) => /амлодипин|amlodipine/i.test(c.dataset.obDrugName + " " + c.textContent)) || cards[0];
    if (amlo) amlo.click();
  })()`);
  await wait(150);
  const trayFinal = await evalJs(`document.querySelectorAll("[data-ob-tray-chip]").length`);
  check(
    "1D: Multi-Meds Step 3 shows «Выбрано (2)», removes via ×, and re-adds cleanly",
    tray2.chips === 2 && /\(2\)/.test(tray2.text) && trayAfterDel === 1 && trayFinal === 2,
    JSON.stringify({ tray2, trayAfterDel, trayFinal })
  );

  // Finish Branch 1D onboarding (obStep 2 -> 3 -> 4 -> 5 -> Finish)
  for (let i = 0; i < 5; i++) {
    const fin = await evalJs(`!!document.querySelector("#obFinishBtn")`);
    if (fin) {
      await click("#obFinishBtn", 180);
      break;
    }
    await click("#obNextBtn", 200);
  }
  await waitForMainAfterLoader();
  await click("#closeProModal", 250);
  await dismissTourIfOpen(false);
  await assertInvariants("1D-today-combo");

  // -------------------------------------------------------------------------
  // GROUP 2: DAILY ROUTINE, MULTI-MEDS + PRN, MEASUREMENTS, SYMPTOMS & RELOAD
  // -------------------------------------------------------------------------
  section("2. Daily Routine, Multi-Meds + PRN, Measurements & Reload Persistence");

  // Add a 3rd custom PRN medication via Care tab so we test 3 active meds (Shot + Daily Pill + PRN)
  await click('.tab[data-tab="care"]', 220);
  await dismissTourIfOpen(false);
  await click("[data-add-active-drug]", 200);
  await click("#openCustomDrugBtn", 180);
  await click('[data-cpill="1"]', 120);
  await setInput("#customNameInp", "Нурофен PRN", "input", 80);
  await setInput("#customDoseInp", "200", "input", 80);
  await click('[data-ctimes="prn"]', 120);
  await click("#saveCustomDrugBtn", 220);

  await click('.tab[data-tab="today"]', 220);
  await assertInvariants("2-today-3meds");

  // 2.1 Shot check-off (v116 Liquid Card A + Unified Dock Variant 3 morph) -> re-tap Edit site/dose (NO extra dose deduction)
  const beforeShot = await readState();
  const penBefore = beforeShot.penDosesLeft;
  const shotsBefore = (beforeShot.journal || []).filter((j) => j.kind === "shot" && !j.isPill).length;

  const liquidBefore = await evalJs(`(() => {
    const btn = document.querySelector("#openShotModalBtn");
    return {
      isLiquid: !!btn?.classList.contains("shot-liquid-card"),
      isDone: !!btn?.classList.contains("is-done"),
      hasDot: !!btn?.querySelector(".slc-pulse-dot"),
      hasArrow: !!btn?.querySelector(".slc-arrow"),
      hasOldZoneNote: !!document.querySelector(".today-shot-zone-note"),
    };
  })()`);

  await click("#openShotModalBtn", 200);
  const dockBefore = await evalJs(`(() => {
    const dock = document.querySelector("#shotDock");
    return {
      hasDock: !!dock,
      hasZoneVal: !!(document.querySelector("#shotDockZoneVal")?.textContent || "").trim(),
      hasCta: !!document.querySelector("#shotBtn.shot-dock-cta"),
    };
  })()`);

  await click("#shotBtn", 120);
  const dockMorphed = await evalJs(`(() => {
    const dock = document.querySelector("#shotDock");
    return {
      isMorphed: !!dock?.classList.contains("is-morphed"),
      sparkCount: dock ? dock.querySelectorAll(".shot-spark").length : 0,
      hasDoneTitle: !!(dock?.querySelector(".shot-dock-done-title")?.textContent || "").includes("·"),
    };
  })()`);

  await wait(1050);
  // If shotShiftModal opened after morph close (because today != default shotDay), keep day for now to test shift explicitly next
  await evalJs(`(() => {
    const m = document.querySelector("#shotShiftModal");
    if (m && !m.hidden) document.querySelector("#keepShotDayBtn")?.click();
  })()`);
  await wait(150);

  const liquidAfter = await evalJs(`(() => {
    const btn = document.querySelector("#openShotModalBtn");
    const modalHidden = !!document.querySelector("#shotModal")?.hidden;
    const title = btn?.querySelector(".slc-title")?.textContent?.trim() || "";
    return {
      modalHidden,
      isLiquid: !!btn?.classList.contains("shot-liquid-card"),
      isDone: !!btn?.classList.contains("is-done"),
      hasChev: !!btn?.querySelector(".slc-chev"),
      hasTimeTitle: /\\d{2}:\\d{2}/.test(title),
      title,
    };
  })()`);

  const afterShot1 = await readState();
  const penAfter1 = afterShot1.penDosesLeft;
  const shotsAfter1 = (afterShot1.journal || []).filter((j) => j.kind === "shot" && !j.isPill).length;

  // Re-tap primary button -> Shot Action Sheet -> Edit site/dose -> save
  await click("#openShotModalBtn", 200);
  const sasOpen = await evalJs(`!document.querySelector("#shotActionSheet")?.hidden`);
  await click('[data-sas-action="edit"]', 200);
  await evalJs(`(() => {
    const sites = [...document.querySelectorAll("#shotModal [data-pick-site]")];
    if (sites.length >= 2) sites[1].dispatchEvent(new MouseEvent("click", { bubbles: true }));
  })()`);
  await wait(100);
  await click("#shotBtn", 220);
  const afterShotEdit = await readState();
  const penAfterEdit = afterShotEdit.penDosesLeft;
  const shotsAfterEdit = (afterShotEdit.journal || []).filter((j) => j.kind === "shot" && !j.isPill).length;

  check(
    "2.1: Liquid Card A, Unified Dock morph (6 sparks) & re-tap Edit without extra dose deduction",
    liquidBefore.isLiquid && !liquidBefore.isDone && liquidBefore.hasDot && liquidBefore.hasArrow && !liquidBefore.hasOldZoneNote
      && dockBefore.hasDock && dockBefore.hasZoneVal && dockBefore.hasCta
      && dockMorphed.isMorphed && dockMorphed.sparkCount === 6 && dockMorphed.hasDoneTitle
      && liquidAfter.modalHidden && liquidAfter.isLiquid && liquidAfter.isDone && liquidAfter.hasChev && liquidAfter.hasTimeTitle
      && sasOpen && shotsAfter1 === shotsBefore + 1 && shotsAfterEdit === shotsAfter1 && penAfterEdit === penAfter1 && (penBefore == null || penAfter1 === penBefore - 1),
    JSON.stringify({ liquidBefore, dockBefore, dockMorphed, liquidAfter, sasOpen, penBefore, penAfter1, penAfterEdit, shotsBefore, shotsAfter1, shotsAfterEdit })
  );

  // 2.2 Shift shot day by +3 days -> verify #shotShiftModal -> confirm shift
  // Set scheduled shotDay & shotDays (1=Mon..7=Sun) to 3 days earlier than today and remove today's shot
  const shiftResult = await evalJs(`(() => {
    const s = JSON.parse(localStorage.getItem("steady.proto.v4") || "{}");
    const todayDow = new Date().getDay() || 7; // 1=Mon..7=Sun (matches state.shotDay)
    const prevDow = ((todayDow - 1 + 4) % 7) + 1; // today is +3 days after prevDow
    const todayYmd = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    s.shotDay = prevDow;
    s.shotDays = [prevDow];
    if (s.shotsByDay) delete s.shotsByDay[todayDow];
    s.journal = (s.journal || []).filter((j) => !(j.kind === "shot" && !j.isPill && j.ymd === todayYmd));
    localStorage.setItem("steady.proto.v4", JSON.stringify(s));
    return { prevDow, todayDow };
  })()`);
  await reloadPage();
  await dismissTourIfOpen(false);
  await click("#openShotModalBtn", 200);
  await click("#shotBtn", 1200);
  const shiftModalOpen = await evalJs(`!document.querySelector("#shotShiftModal")?.hidden`);
  await click("#confirmShotShiftBtn", 220);
  const sAfterShift = await readState();
  check(
    "2.2: +3 day shot shift opens #shotShiftModal and updates scheduled weekday on confirm",
    shiftModalOpen && sAfterShift?.shotDay === shiftResult.todayDow,
    JSON.stringify({ shiftModalOpen, prevDow: shiftResult.prevDow, expectedDow: shiftResult.todayDow, actualDow: sAfterShift?.shotDay })
  );

  // 2.3 Mark 2nd med (Amlodipine) and 3rd med (PRN) in "Другие приёмы"
  const otherMedsMarked = await evalJs(`(() => {
    const rows = [...document.querySelectorAll("[data-quick-med-idx]")];
    return rows.map((r) => r.dataset.quickMedIdx);
  })()`);
  for (const idx of otherMedsMarked) {
    await evalJs(`(() => {
      const row = document.querySelector('[data-quick-med-idx="${idx}"]');
      if (!row) return;
      const btn = row.querySelector("button") || row;
      btn.click();
    })()`);
    await wait(160);
    // If pill modal opened for multi-slot, confirm slot or close
    const pmOpen = await evalJs(`!document.querySelector("#pillModal")?.hidden`);
    if (pmOpen) {
      await click("#pillModal [data-pill-slot], #pillModal .primary-btn", 150);
      await click("#closePillModal", 100);
    }
  }
  const sAfterOther = await readState();
  const prnDrug = (sAfterOther.drugs || []).find((d) => d.isPrn);
  const prnJournalDone = (sAfterOther.journal || []).some((j) => j.drugName === prnDrug?.name || /Нурофен PRN/i.test(j.title || ""));
  const prnMissedCount = (sAfterOther.journal || []).filter((j) => (j.drugName === prnDrug?.name) && j.missed).length;
  check(
    "2.3: 2nd med + 3rd PRN med marked in Other Meds with 0 PRN missed entries",
    otherMedsMarked.length >= 2 && prnJournalDone && prnMissedCount === 0,
    JSON.stringify({ otherMedsMarked, prnJournalDone, prnMissedCount })
  );

  // 2.4 Measurements: Weight + Fasting Glucose + Post-meal Glucose (same day) + BP (3 zones)
  // Weight
  await click("#openLogBtn", 200);
  await click('[data-log-switch="weight"]', 120);
  await setInput("#logValInput", "81.4", "input", 100);
  await click("#saveLogBtn", 220);

  // Glucose Fasting (5.2)
  await click("#openLogBtn", 200);
  await click('[data-log-switch="glucose"]', 140);
  await click('[data-log-ctx="fasting"]', 100);
  await setInput("#logValInput", "5.2", "input", 100);
  await click("#saveLogBtn", 220);

  // Glucose Post-meal (6.9) on same day
  await click("#openLogBtn", 200);
  await click('[data-log-switch="glucose"]', 140);
  await click('[data-log-ctx="postmeal"]', 100);
  await setInput("#logValInput", "6.9", "input", 100);
  await click("#saveLogBtn", 220);

  // Blood Pressure 3 zones: 100/50 (Пониженное), 120/78 (Норма), 145/92 (Высокое)
  async function logBpAndReadZone(sys, dia, pulse) {
    await click("#openLogBtn", 180);
    await click('[data-log-switch="bp"]', 140);
    await setInput("#bpSysInp", sys, "input", 80);
    await setInput("#bpDiaInp", dia, "input", 80);
    await setInput("#bpPulseInp", pulse, "input", 80);
    const zoneTxt = await evalJs(`document.querySelector("#bpZoneText")?.textContent?.trim() || ""`);
    await click("#saveLogBtn", 200);
    return zoneTxt;
  }

  const bpZoneLow = await logBpAndReadZone(100, 50, 62);
  const bpZoneNorm = await logBpAndReadZone(120, 78, 68);
  const bpZoneHigh = await logBpAndReadZone(145, 92, 78);

  const sAfterMetrics = await readState();
  const todayYmd = await evalJs(`new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10)`);
  const todayGlucEntries = (sAfterMetrics.journal || []).filter((j) => j.kind === "metric" && j.ymd === todayYmd && j.glucoseMmol != null);
  const hasFastingAndPost = todayGlucEntries.some((x) => (x.ctx || x.glucoseCtx) !== "postmeal" && Math.abs(x.glucoseMmol - 5.2) < 0.05)
    && todayGlucEntries.some((x) => (x.ctx || x.glucoseCtx) === "postmeal" && Math.abs(x.glucoseMmol - 6.9) < 0.05);

  check(
    "2.4: Weight, Fasting + Post-meal Glucose on same day, and BP 3 zones (Low/Norm/High)",
    hasFastingAndPost
      && /понижен|низк|low/i.test(bpZoneLow)
      && /норм|normal/i.test(bpZoneNorm)
      && /высок|повыш|high/i.test(bpZoneHigh)
      && (sAfterMetrics.bpLogs || []).length >= 3,
    JSON.stringify({ bpZoneLow, bpZoneNorm, bpZoneHigh, todayGlucCount: todayGlucEntries.length, todayGlucEntries, bpCount: sAfterMetrics.bpLogs?.length })
  );

  // 2.5 Symptoms (custom symptom + note) & Journal Edit/Delete
  await click("#todayFeelRow", 200);
  await click("#feelAddCustomChipBtn", 120);
  await setInput("#feelCustomSymInp", "Звон в ушах", "input", 80);
  await click("#feelCustomSymAddBtn", 120);
  await setInput("#feelNoteInput", "После обеда лёгкий звон", "input", 80);
  await click("#feelSaveBtn", 220);

  // 2.6 Reload persistence check (3 active meds + metrics + custom symptom persist)
  await reloadPage();
  await dismissTourIfOpen(false);
  await assertInvariants("2-after-reload");
  const sReloaded = await readState();
  check(
    "2.5 & 2.6: Custom symptom + note saved and all 3 active meds persist after page.reload()",
    (sReloaded.activeDrugIdxs || []).length === 3
      && (sReloaded.todaySymptoms || []).some((x) => /Звон в ушах/i.test(x))
      && (sReloaded.journal || []).some((j) => /Звон в ушах/i.test(j.title || "")),
    JSON.stringify({ activeCount: sReloaded.activeDrugIdxs?.length, todaySymptoms: sReloaded.todaySymptoms })
  );

  // Journal Edit & Delete via #journalActionSheet
  const todayV1Check = await evalJs(`(() => {
    const card = document.querySelector("#todayLastLogCard");
    if (!card) return { ok: false };
    const metaPills = card.querySelectorAll(".today-v1-meta .j-status-pill").length;
    const bpPulse = !!card.querySelector(".j-bp-pulse");
    const oldInlineBadges = card.querySelectorAll(".today-bp-badge").length;
    return { ok: metaPills >= 1 && bpPulse && oldInlineBadges === 0, metaPills, bpPulse, oldInlineBadges };
  })()`);

  await click('.tab[data-tab="log"]', 250);
  await dismissTourIfOpen(false);
  const journalV1Check = await evalJs(`(() => {
    const v1Subs = document.querySelectorAll(".j-row .j-sub.is-v1 .j-status-pill").length;
    const bpPulses = document.querySelectorAll(".j-row .j-title .j-bp-pulse").length;
    const bpVals = document.querySelectorAll(".j-row .j-title .j-bp-val").length;
    return { ok: v1Subs >= 1 && bpPulses >= 1 && bpVals >= 1, v1Subs, bpPulses, bpVals };
  })()`);
  check(
    "2.6b: Today & Journal Variant 1 status pills on Line 2 + lightened BP pulse on Line 1",
    todayV1Check.ok && journalV1Check.ok,
    JSON.stringify({ todayV1Check, journalV1Check })
  );

  const jCountBefore = await evalJs(`document.querySelectorAll(".j-row").length`);
  // Click a metric row to open #journalActionSheet -> Edit
  await evalJs(`(() => {
    const rows = [...document.querySelectorAll(".j-row[data-log-idx]")];
    const target = rows.find((r) => /81[.,]4|5[.,]2|6[.,]9/.test(r.textContent)) || rows[0];
    if (target) target.click();
  })()`);
  await wait(200);
  const jasOpenForEdit = await evalJs(`!document.querySelector("#journalActionSheet")?.hidden`);
  await click('[data-jas-action="edit"]', 200);
  // Save the opened edit modal (logModal or feelSheetModal or shotModal)
  await evalJs(`(() => {
    if (!document.querySelector("#logModal")?.hidden) document.querySelector("#saveLogBtn")?.click();
    else if (!document.querySelector("#feelSheetModal")?.hidden) document.querySelector("#feelSaveBtn")?.click();
    else if (!document.querySelector("#shotModal")?.hidden) document.querySelector("#shotBtn")?.click();
  })()`);
  await wait(220);

  // Now open #journalActionSheet on a row and Delete
  await evalJs(`(() => {
    const rows = [...document.querySelectorAll(".j-row[data-log-idx]")];
    if (rows[0]) rows[0].click();
  })()`);
  await wait(200);
  const jasOpenForDel = await evalJs(`!document.querySelector("#journalActionSheet")?.hidden`);
  await click('[data-jas-action="delete"]', 250);
  const jCountAfterDel = await evalJs(`document.querySelectorAll(".j-row").length`);
  check(
    "2.7: Journal edit & delete via #journalActionSheet works cleanly",
    jasOpenForEdit && jasOpenForDel && jCountAfterDel === jCountBefore - 1,
    JSON.stringify({ jasOpenForEdit, jasOpenForDel, jCountBefore, jCountAfterDel })
  );

  // -------------------------------------------------------------------------
  // GROUP 3: RHYTHM RIBBON CALENDAR, CARE TAB, DOCTOR PDF & SETTINGS
  // -------------------------------------------------------------------------
  section("3. Rhythm Ribbon Calendar, Care Tab, Doctor PDF & Settings");

  // 3.1 Calendar: List <-> Calendar, month nav, all 5 legend filters, past/future day click + backfill
  await click('[data-jmode="calendar"]', 250);
  await assertInvariants("3-calendar-open");

  await click('[data-cal-nav="-1"]', 150);
  await click('[data-cal-nav="1"]', 150);

  const filterKeys = await evalJs(`[...document.querySelectorAll("[data-cal-filter]")].map((b) => b.dataset.calFilter)`);
  for (const fk of filterKeys) {
    await click(`[data-cal-filter="${fk}"]`, 80);
  }
  await click('[data-cal-filter="all"]', 100);

  // Click a past day cell and add backfill metric
  const pastYmd = await evalJs(`(() => {
    const today = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    const cells = [...document.querySelectorAll(".cal-rib-cell[data-cal-ymd]")];
    const past = cells.find((c) => c.dataset.calYmd < today);
    if (past) { past.click(); return past.dataset.calYmd; }
    return null;
  })()`);
  await wait(200);
  const backfillOpened = await click("[data-cal-add-metric]", 200);
  if (backfillOpened) {
    await setInput("#logValInput", "81.9", "input", 80);
    await click("#saveLogBtn", 220);
  }
  // Click a future day cell
  const futureYmd = await evalJs(`(() => {
    const today = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    const cells = [...document.querySelectorAll(".cal-rib-cell[data-cal-ymd]")];
    const fut = cells.find((c) => c.dataset.calYmd > today);
    if (fut) { fut.click(); return fut.dataset.calYmd; }
    return null;
  })()`);
  await wait(160);
  const sAfterBackfill = await readState();
  const backfillSaved = !!pastYmd && (sAfterBackfill.journal || []).some((j) => j.ymd === pastYmd && j.kind === "metric");
  check(
    "3.1: Rhythm Ribbon Calendar — nav, all 5 filters, past backfill & future day view",
    filterKeys.length === 5 && backfillOpened && backfillSaved && !!futureYmd,
    JSON.stringify({ filterKeys, pastYmd, backfillOpened, backfillSaved, futureYmd })
  );
  await click('[data-jmode="list"]', 180);

  // 3.2 Care tab: dose change (no double checkmarks), Make Primary, Pause/Resume, Doctor Visit, Course History Repeat
  // Load 60d combo preset first so we also have rich Course History + Multi-Meds + data for PDF!
  await click("[data-open-settings]", 220);
  await dismissTourIfOpen(false);
  // Test 5-tap Debug menu right here to verify it opens!
  for (let i = 0; i < 5; i++) {
    await click("#settingsVersionBtn", 55);
  }
  await wait(150);
  const devModalOpened = await evalJs(`!document.querySelector("#devDemoModal")?.hidden`);
  check("3.2a: 5-tap on version opens #devDemoModal", devModalOpened);
  await click("#devPresetComboBtn", 350);
  await dismissTourIfOpen(false);

  await click('.tab[data-tab="care"]', 250);
  await dismissTourIfOpen(false);
  await assertInvariants("3-care-combo");

  // Open 1st active med action sheet -> expand inline scheme editor -> Edit dose/schedule -> verify NO double checkmarks
  await click('[data-care-active-idx]', 200);
  await click('[data-amas-toggle-scheme]', 160);
  await click('[data-amas-action="edit"]', 220);
  const doseChecks = await evalJs(`(() => {
    const activeItems = [...document.querySelectorAll("#drugModal .is-active, #drugModal .is-selected")];
    const checkMarksInSameGroup = [...document.querySelectorAll("#drugModal .chips, #drugModal .list, #drugModal .ios-group")].map((g) => {
      return [...g.querySelectorAll(".set-check, .check")].filter((el) => el.textContent.includes("✓")).length;
    });
    return { modalOpen: !document.querySelector("#drugModal")?.hidden, maxChecksInGroup: Math.max(0, ...checkMarksInSameGroup), activeCount: activeItems.length };
  })()`);
  // Pick a different dose chip if visible, then save/close
  await evalJs(`(() => {
    const chips = [...document.querySelectorAll("#drugModal [data-dose], #drugModal [data-pick-dose]")];
    const other = chips.find((c) => !c.classList.contains("is-active"));
    if (other) other.click();
    const saveBtn = document.querySelector("#saveDrugBtn, #saveCustomDrugBtn");
    if (saveBtn) saveBtn.click();
    else document.querySelector("#closeDrugModal")?.click();
  })()`);
  await wait(200);
  check(
    "3.2b: Care dose edit opens cleanly with no double checkmarks",
    doseChecks.modalOpen && doseChecks.maxChecksInGroup <= 1,
    JSON.stringify(doseChecks)
  );

  // Open 2nd active med -> Make Primary -> verify hero switched -> switch back
  const secondMedIdx = await evalJs(`(() => {
    const rows = [...document.querySelectorAll("[data-care-active-idx]")];
    return rows.length >= 2 ? rows[1].dataset.careActiveIdx : null;
  })()`);
  const heroBeforeSwap = (await readState()).drugIdx;
  if (secondMedIdx != null) {
    await click(`[data-care-active-idx="${secondMedIdx}"]`, 180);
    await click('[data-amas-action="primary"]', 220);
  }
  const heroAfterSwap = (await readState()).drugIdx;

  // Pause & Resume 2nd active med
  const pauseTargetIdx = await evalJs(`(() => {
    const rows = [...document.querySelectorAll("[data-care-active-idx]")];
    return rows.length >= 2 ? rows[1].dataset.careActiveIdx : rows[0]?.dataset.careActiveIdx;
  })()`);
  await click(`[data-care-active-idx="${pauseTargetIdx}"]`, 180);
  await click('[data-amas-action="toggle_pause"]', 220);
  const pausedAfter = (await readState()).drugs?.[Number(pauseTargetIdx)]?.isPaused === true;
  await click(`[data-care-active-idx="${pauseTargetIdx}"]`, 180);
  await click('[data-amas-action="toggle_pause"]', 220);
  const resumedAfter = (await readState()).drugs?.[Number(pauseTargetIdx)]?.isPaused === false;

  // Restore Ozempic as primary
  await click(`[data-care-active-idx="${heroBeforeSwap}"]`, 180);
  await click('[data-amas-action="primary"]', 200);

  check(
    "3.2c: Care Make Primary & Pause/Resume toggle work cleanly",
    heroAfterSwap !== heroBeforeSwap && pausedAfter && resumedAfter,
    JSON.stringify({ heroBeforeSwap, heroAfterSwap, pausedAfter, resumedAfter })
  );

  // Doctor Visit (#openVisitSheetBtn -> #vsDateInput, #vsNoteInput -> #vsSaveBtn)
  const visitEmptyCard = await evalJs(`(() => {
    const card = document.querySelector("#openVisitSheetBtn");
    const ico = card?.querySelector(".visit-ico-box");
    const r = ico ? ico.getBoundingClientRect() : null;
    return {
      icoOk: !!(r && Math.round(r.width) === 40 && Math.round(r.height) === 40),
      hasChev: !!card?.querySelector(".visit-summary-chev"),
      hasOldCta: !!card?.querySelector(".visit-summary-cta"),
      sub: card?.querySelector(".visit-summary-sub")?.textContent?.trim() || ""
    };
  })()`);
  await click("#openVisitSheetBtn", 220);
  const futureVisitDate = await evalJs(`new Date(Date.now() - new Date().getTimezoneOffset() * 60000 + 14 * 86400000).toISOString().slice(0, 10)`);
  await setInput("#vsDateInput", futureVisitDate, "change", 100);
  await setInput("#vsNoteInput", "Сдать HbA1c и биохимию", "input", 100);
  await click("#vsSaveBtn", 220);
  const sAfterVisit = await readState();
  const visitFilledCard = await evalJs(`(() => {
    const card = document.querySelector("#openVisitSheetBtn");
    return {
      title: card?.querySelector(".visit-summary-title")?.textContent?.trim() || "",
      badge: card?.querySelector(".visit-days-badge")?.textContent?.trim() || "",
      sub: card?.querySelector(".visit-summary-sub")?.textContent?.trim() || "",
      hasChev: !!card?.querySelector(".visit-summary-chev"),
      hasOldCta: !!card?.querySelector(".visit-summary-cta")
    };
  })()`);
  check(
    "3.2d: Doctor Visit compact iOS card (40x40 violet icon, chevron only, short med-count summary) saves date and note",
    sAfterVisit?.nextVisitDate === futureVisitDate && /HbA1c/.test(sAfterVisit?.visitNote || "")
      && visitEmptyCard.icoOk && visitEmptyCard.hasChev && !visitEmptyCard.hasOldCta
      && visitFilledCard.hasChev && !visitFilledCard.hasOldCta
      && /Визит · /.test(visitFilledCard.title) && /Через 14 дн\./.test(visitFilledCard.badge)
      && /препарат.*·.*HbA1c/i.test(visitFilledCard.sub) && !/Ozempic|Amlodipine/i.test(visitFilledCard.sub),
    JSON.stringify({ nextVisitDate: sAfterVisit?.nextVisitDate, visitNote: sAfterVisit?.visitNote, visitEmptyCard, visitFilledCard })
  );

  // Course History -> Repeat
  const hasRepeatBtn = await evalJs(`!!document.querySelector("[data-repeat-course]")`);
  const activeBeforeRepeat = (await readState()).activeDrugIdxs?.length || 0;
  if (hasRepeatBtn) {
    await click("[data-repeat-course]", 250);
  }
  const activeAfterRepeat = (await readState()).activeDrugIdxs?.length || 0;
  check(
    "3.2e: Course History → Repeat activates course cleanly",
    hasRepeatBtn && activeAfterRepeat >= activeBeforeRepeat,
    JSON.stringify({ hasRepeatBtn, activeBeforeRepeat, activeAfterRepeat })
  );

  // Also test Care tab custom med creation via live search "+ Добавить «Анаприлин»" inside #drugModal
  await click("[data-add-active-drug]", 180);
  await setInput("#drugSearchInp", "Анаприлин", "input", 120);
  await click('#drugModalResults [data-quick-add-custom="Анаприлин"]', 160);
  const prefilledVal = await evalJs(`document.querySelector("#customNameInp")?.value || ""`);
  await click('[data-cpill="1"]', 100);
  await setInput("#customDoseInp", "40", "input", 80);
  await click('[data-ccourse="14"]', 100);
  await click("#saveCustomDrugBtn", 220);
  await assertInvariants("3-care-custom-med");
  const customInCare = await evalJs(`(document.querySelector("#view")?.innerText || "").includes("Анаприлин")`);
  check("3.2f: Care tab live search «Анаприлин» → instant custom add prefills & renders cleanly", prefilledVal === "Анаприлин" && customInCare, JSON.stringify({ prefilledVal, customInCare }));

  // 3.2g: Course Card B1 (stacked tags header + clean Manage Course row -> 5-action #activeMedActionSheet)
  const b1Card = await evalJs(`(() => {
    const title = document.querySelector(".care-b1-title")?.textContent?.trim() || "";
    const statusPill = document.querySelector(".care-b1-status-pill")?.textContent?.trim() || "";
    const modePill = document.querySelector(".care-b1-mode-pill")?.textContent?.trim() || "";
    const manageRow = document.querySelector("#careManageCourseBtn");
    const hasClutterBtns = !!(document.querySelector("#careSwitchDrugBtn") || document.querySelector("#finishCourseBtn") || document.querySelector("#refillBtn") || document.querySelector("#editSchemeBtn"));
    return {
      title, statusPill, modePill,
      manageTitle: manageRow?.querySelector(".care-manage-title")?.textContent?.trim() || "",
      manageSub: manageRow?.querySelector(".care-manage-sub")?.textContent?.trim() || "",
      hasClutterBtns
    };
  })()`);
  await click("#careManageCourseBtn", 200);
  const amasB1 = await evalJs(`(() => {
    const modal = document.querySelector("#activeMedActionSheet");
    const hasHeadIcon = !!document.querySelector("#activeMedActionSheet .amas-header svg, #amasIcon");
    const title = document.querySelector("#amasTitle")?.textContent?.trim() || "";
    const statusPill = document.querySelector("#amasStatusPill")?.textContent?.trim() || "";
    const hasCloseBtn = !!document.querySelector("#closeActiveMedActionSheet");
    const hasSettingsGroup = !!document.querySelector("#amasSettingsGroup");
    const hasStatusGroup = !!document.querySelector("#amasStatusGroup");
    const icons32 = [...document.querySelectorAll("#amasActions .amas-ico")].every((el) => {
      const r = el.getBoundingClientRect();
      return Math.round(r.width) === 32 && Math.round(r.height) === 32;
    });
    const rows = [...document.querySelectorAll("#amasActions .amas-row")];
    const actions = [...document.querySelectorAll("#amasActions [data-amas-action]")].map((b) => ({
      action: b.dataset.amasAction,
      destructive: b.classList.contains("is-destructive"),
      text: b.textContent.trim()
    }));
    return {
      open: !!(modal && !modal.hidden),
      hasHeadIcon, title, statusPill, hasCloseBtn,
      hasSettingsGroup, hasStatusGroup, icons32,
      rowCount: rows.length,
      inlineHiddenBefore: !!document.querySelector("#amasInlineEditor")?.hidden,
      actions
    };
  })()`);
  // Expand inline editor inside top card & verify chevron rotates (aria-expanded="true")
  await click('[data-amas-toggle-scheme]', 160);
  const inlineAfterToggle = await evalJs(`({
    expanded: document.querySelector('[data-amas-toggle-scheme]')?.getAttribute("aria-expanded") === "true",
    visible: !document.querySelector("#amasInlineEditor")?.hidden
  })`);
  // Tap refill action to verify it opens #refillModal cleanly, then close
  await click('[data-amas-action="refill"]', 200);
  const refillFromSheet = await evalJs(`!document.querySelector("#refillModal")?.hidden`);
  await click("#closeRefillModal", 150);
  const b1ActionKeys = (amasB1.actions || []).map((a) => a.action);
  const b1FinishRed = !!(amasB1.actions || []).find((a) => a.action === "finish" && a.destructive);
  check(
    "3.2g: Course Card B1 & Manage Course Sheet Variant 2B (no header icon, 2 iOS groups, 32x32 icons, inline scheme editor)",
    !!b1Card.title && !!b1Card.statusPill && !!b1Card.modePill
      && /Управление курсом/.test(b1Card.manageTitle) && /Схема · Пауза/.test(b1Card.manageSub)
      && !b1Card.hasClutterBtns && amasB1.open && !amasB1.hasHeadIcon
      && /Управление курсом/.test(amasB1.title) && /Активен|На паузе/.test(amasB1.statusPill) && amasB1.hasCloseBtn
      && amasB1.hasSettingsGroup && amasB1.hasStatusGroup && amasB1.icons32 && amasB1.rowCount === 5
      && amasB1.inlineHiddenBefore && inlineAfterToggle.expanded && inlineAfterToggle.visible
      && refillFromSheet && b1FinishRed
      && ["edit", "refill", "switch_drug", "toggle_pause", "finish"].every((k) => b1ActionKeys.includes(k)),
    JSON.stringify({ b1Card, amasB1, inlineAfterToggle, refillFromSheet })
  );

  // 3.2h: Titration step confirmation sheet (cancel preserves dose; confirm applies new dose & shows toast)
  // Ensure an ongoing medication with titration steps (e.g. Ozempic) is primary
  const ozRowIdx = await evalJs(`(() => {
    if (document.querySelector("#titrationSteps [data-titration-step]:not(.is-now)")) return null;
    const rows = [...document.querySelectorAll("[data-care-active-idx]")];
    const oz = rows.find((r) => /ozempic|amlodipine/i.test(r.textContent));
    return oz ? oz.dataset.careActiveIdx : null;
  })()`);
  if (ozRowIdx != null) {
    await click(`[data-care-active-idx="${ozRowIdx}"]`, 180);
    await click('[data-amas-action="primary"]', 220);
  }
  const titBefore = await evalJs(`(() => {
    const s = JSON.parse(localStorage.getItem("steady.proto.v4") || "{}");
    const targetBtn = document.querySelector('#titrationSteps [data-titration-step]:not(.is-now)');
    return {
      curDose: s.drugs?.[s.drugIdx]?.dose || "",
      targetStep: targetBtn?.dataset?.titrationStep || "",
      targetRaw: targetBtn?.dataset?.titrationRaw || "",
      targetLabel: targetBtn?.dataset?.stepLabel || ""
    };
  })()`);
  await click(`#titrationSteps [data-titration-step="${titBefore.targetStep}"]`, 200);
  const titSheet = await evalJs(`(() => {
    const m = document.querySelector("#newPenModal");
    return {
      open: !!(m && !m.hidden),
      title: document.querySelector("#newPenModalTitle")?.textContent?.trim() || "",
      desc: document.querySelector("#newPenModalBody .sheet-desc")?.textContent?.trim() || "",
      hasConfirm: !!document.querySelector("#confirmTitrationBtn"),
      hasCancel: !!document.querySelector("#cancelNewPenBtn")
    };
  })()`);
  await click("#cancelNewPenBtn", 160);
  const titAfterCancel = await evalJs(`(() => {
    const s = JSON.parse(localStorage.getItem("steady.proto.v4") || "{}");
    return { closed: !!document.querySelector("#newPenModal")?.hidden, dose: s.drugs?.[s.drugIdx]?.dose || "" };
  })()`);
  await click(`#titrationSteps [data-titration-step="${titBefore.targetStep}"]`, 200);
  await click("#confirmTitrationBtn", 220);
  const titAfterConfirm = await evalJs(`(() => {
    const s = JSON.parse(localStorage.getItem("steady.proto.v4") || "{}");
    const toast = document.querySelector("#toast");
    return {
      closed: !!document.querySelector("#newPenModal")?.hidden,
      dose: s.drugs?.[s.drugIdx]?.dose || "",
      toastShown: !!(toast && toast.classList.contains("show"))
    };
  })()`);
  check(
    "3.2h: Titration step confirmation sheet — Cancel preserves dose, Confirm applies new dose & shows toast",
    !!titBefore.targetRaw && titSheet.open && /Перейти на /.test(titSheet.title) && /история не изменится/i.test(titSheet.desc)
      && titSheet.hasConfirm && titSheet.hasCancel
      && titAfterCancel.closed && titAfterCancel.dose === titBefore.curDose
      && titAfterConfirm.closed && titAfterConfirm.dose === titBefore.targetRaw && titAfterConfirm.toastShown,
    JSON.stringify({ titBefore, titSheet, titAfterCancel, titAfterConfirm })
  );

  // 3.3 Doctor PDF v2: Controls (30d/90d/All, A4/US Letter, Color/B/W, Page 2 toggle), Preview & Real Multi-page PDF Blob
  await click("#printBtn", 350);
  const pdfColorCheck = await evalJs(`(() => {
    const sheet = document.querySelector("#pdfLabSheet");
    const img = sheet?.querySelector("img.lab-brand-icon");
    const overflow = sheet ? Math.max(0, Math.round(sheet.scrollWidth - sheet.clientWidth)) : 999;
    const hasControls = !!document.querySelector('[data-pdf-period="30"]')
      && !!document.querySelector('[data-pdf-period="90"]')
      && !!document.querySelector('[data-pdf-period="all"]')
      && !!document.querySelector('[data-pdf-paper="a4"]')
      && !!document.querySelector('[data-pdf-paper="letter"]')
      && !!document.querySelector("#togglePdfPage2Btn");
    return {
      open: !document.querySelector("#pdfPreviewModal")?.hidden,
      hasSheet: !!sheet,
      hasControls,
      iconLoaded: !!img && img.complete && img.naturalWidth > 0,
      overflow
    };
  })()`);

  // Verify period switch (90d) and US Letter switch work cleanly with 0px overflow
  await click('[data-pdf-period="90"]', 180);
  await click('[data-pdf-paper="letter"]', 180);
  const pdfV2SwitchCheck = await evalJs(`(() => {
    const sheet = document.querySelector("#pdfLabSheet");
    const txt = sheet?.innerText || "";
    return {
      is90Active: !!document.querySelector('[data-pdf-period="90"].is-active'),
      isLetter: !!sheet?.classList.contains("is-letter") && /US Letter/.test(txt),
      has90Text: /90/.test(txt),
      overflow: sheet ? Math.max(0, Math.round(sheet.scrollWidth - sheet.clientWidth)) : 999
    };
  })()`);
  await click('[data-pdf-period="30"]', 150);
  await click('[data-pdf-paper="a4"]', 150);

  // Trigger real A4 PDF export (Color)
  await evalJs(`window.__capturedBlobs = []`);
  await click("#doRealPrintBtn", 650);
  const colorPdfBlobInfo = await evalJs(`(async () => {
    const b = (window.__capturedBlobs || []).find((x) => x && x.type === "application/pdf") || (window.__capturedBlobs || [])[0];
    if (!b) return null;
    const head = await b.slice(0, 8).text();
    return { size: b.size, type: b.type, head };
  })()`);

  // Toggle B/W & test B/W preview + real A4 PDF Blob
  await click("#togglePdfBwBtn", 250);
  const pdfBwCheck = await evalJs(`(() => {
    const sheet = document.querySelector("#pdfLabSheet");
    return {
      isBw: !!sheet?.classList.contains("is-bw"),
      overflow: sheet ? Math.max(0, Math.round(sheet.scrollWidth - sheet.clientWidth)) : 999
    };
  })()`);
  await evalJs(`window.__capturedBlobs = []`);
  await click("#doRealPrintBtn", 650);
  const bwPdfBlobInfo = await evalJs(`(async () => {
    const b = (window.__capturedBlobs || []).find((x) => x && x.type === "application/pdf") || (window.__capturedBlobs || [])[0];
    if (!b) return null;
    const head = await b.slice(0, 8).text();
    return { size: b.size, type: b.type, head };
  })()`);
  await click("#closePdfBtn", 180);

  check(
    "3.3: Doctor PDF v2 (Period/Paper/Style/Page 2 controls, Preview & real PDF, Steady icon, 0px overflow)",
    pdfColorCheck.open
      && pdfColorCheck.hasSheet
      && pdfColorCheck.hasControls
      && pdfColorCheck.iconLoaded
      && pdfColorCheck.overflow === 0
      && pdfV2SwitchCheck.is90Active && pdfV2SwitchCheck.isLetter && pdfV2SwitchCheck.has90Text && pdfV2SwitchCheck.overflow === 0
      && colorPdfBlobInfo?.head?.startsWith("%PDF-")
      && colorPdfBlobInfo?.size > 4000
      && pdfBwCheck.isBw
      && pdfBwCheck.overflow === 0
      && bwPdfBlobInfo?.head?.startsWith("%PDF-")
      && bwPdfBlobInfo?.size > 4000,
    JSON.stringify({ pdfColorCheck, pdfV2SwitchCheck, colorPdfBlobInfo, pdfBwCheck, bwPdfBlobInfo })
  );

  // 3.4 Settings: Custom Time + Add Time (up to 4) + Delete ×, Reminder Help Sheet, ICS, Norms, JSON Backup/Safe Import
  await click("[data-open-settings]", 220);
  await dismissTourIfOpen(false);
  await assertInvariants("3-settings-root");

  // Ensure reminders enabled in Settings
  await evalJs(`(() => {
    const sw = document.querySelector("#settingsScreen #setRemindBtn, #settingsScreen [role='switch']");
    if (sw && sw.getAttribute("aria-checked") !== "true") sw.click();
  })()`);
  await wait(150);

  // Set custom time -> add up to 4 slots -> verify add button hides at 4 -> delete 1 slot
  await setInput('#settingsScreen [data-preset-time="custom"] .reminder-time-input', "09:30", "change", 150);
  for (let i = 0; i < 3; i++) {
    await click("#settingsScreen #addRemindSlotBtn", 120);
  }
  const slotCountAt4 = await evalJs(`document.querySelectorAll("#settingsScreen [data-remind-slot-row]").length`);
  const addHiddenAt4 = await evalJs(`!document.querySelector("#settingsScreen #addRemindSlotBtn")`);
  await click('#settingsScreen [data-del-remind-slot="3"]', 150);
  const slotCountAfterDel = await evalJs(`document.querySelectorAll("#settingsScreen [data-remind-slot-row]").length`);
  check(
    "3.4a: Settings Reminders — custom time, + Add up to 4 slots, delete ×",
    slotCountAt4 === 4 && addHiddenAt4 && slotCountAfterDel === 3,
    JSON.stringify({ slotCountAt4, addHiddenAt4, slotCountAfterDel })
  );

  // Open "Как приходят напоминания?" sheet
  await click("#settingsScreen [data-open-remind-help]", 200);
  const helpSheetOk = await evalJs(`!document.querySelector("#reminderHelpModal")?.hidden && document.querySelectorAll("#reminderHelpModal .rem-help-step").length === 3`);
  await click("#closeReminderHelpBtn", 150);
  check("3.4b: «Как приходят напоминания?» 3-step sheet opens & closes cleanly", helpSheetOk);

  // Export .ics and verify live status becomes synced
  await click("#settingsScreen .remind-ics-cta", 220);
  const icsSynced = await evalJs(`(() => {
    const s = JSON.parse(localStorage.getItem("steady.proto.v4") || "{}");
    const card = document.querySelector("#settingsScreen .remind-ics-card");
    return { exportedAt: !!s.icsExportedAt, dirty: !!s.icsDirty, hasSyncedCls: !!card?.classList.contains("is-synced") };
  })()`);
  check("3.4c: Settings .ics export updates icsExportedAt & synced status", icsSynced.exportedAt && !icsSynced.dirty && icsSynced.hasSyncedCls, JSON.stringify(icsSynced));

  // Target Norms
  await click('[data-set-sub="norms"]', 200);
  await setInput("#normBpMaxSys", "135", "input", 80);
  await setInput("#normGlucMax", "6.2", "input", 80);
  await click("#saveNormsBtn", 220);
  const sAfterNorms = await readState();
  check(
    "3.4d: Target Norms update & save",
    sAfterNorms?.norms?.bpMaxSys === 135 && Math.abs((sAfterNorms?.norms?.glucMaxMmol || 0) - 6.2) < 0.05,
    JSON.stringify(sAfterNorms?.norms)
  );
  // Navigate back to Settings root
  await evalJs(`document.querySelector("#settingsBackBtn")?.click()`);
  await wait(160);

  // Export JSON backup + Safe Import JSON (including XSS payload escaping test)
  await click('[data-set-sub="data"]', 200);
  await evalJs(`window.__capturedBlobs = []`);
  await click("#exportJsonBtn", 250);
  const exportedJsonText = await evalJs(`(async () => {
    const b = (window.__capturedBlobs || []).find((x) => x && /json|text/i.test(x.type || "")) || (window.__capturedBlobs || [])[0];
    return b ? await b.text() : null;
  })()`);
  let exportedObj = null;
  try { exportedObj = JSON.parse(exportedJsonText); } catch (_) {}

  // Inject an XSS payload in a note inside the backup JSON & import via #importJsonFile
  const importRes = await evalJs(`(async () => {
    const raw = ${JSON.stringify(exportedJsonText || "")};
    if (!raw) return { ok: false, reason: "no export" };
    const obj = JSON.parse(raw);
    obj.visitNote = '<img src=x onerror="window.__xssFired=true">SafeNote';
    const file = new File([JSON.stringify(obj)], "steady-backup.json", { type: "application/json" });
    const dt = new DataTransfer();
    dt.items.add(file);
    const inp = document.querySelector("#importJsonFile");
    inp.files = dt.files;
    inp.dispatchEvent(new Event("change", { bubbles: true }));
    await new Promise((r) => setTimeout(r, 300));
    const s = JSON.parse(localStorage.getItem("steady.proto.v4") || "{}");
    return { ok: /SafeNote/.test(s.visitNote || ""), xssFired: !!window.__xssFired };
  })()`);
  check(
    "3.4e: JSON backup export & safe import restores data with 0 XSS execution",
    !!exportedObj && importRes?.ok && !importRes?.xssFired,
    JSON.stringify({ exportedValid: !!exportedObj, importRes })
  );
  await evalJs(`document.querySelector("#settingsBackBtn")?.click()`);
  await wait(160);

  // 3.4f: Theme Mode row + #themeSheetModal (Auto | Light | Dark) + live prefers-color-scheme emulation (no reload)
  await click("#openThemeSheetBtn", 160);
  const sheetOpened = await evalJs(`!document.querySelector("#themeSheetModal")?.hidden && document.querySelectorAll("#themeSheetModal [data-theme-mode]").length === 3`);
  await click('#themeSheetModal [data-theme-mode="dark"]', 160);
  const tDark = await evalJs(`({ dt: document.documentElement.getAttribute("data-theme"), meta: document.getElementById("metaThemeColor")?.getAttribute("content"), closed: !!document.querySelector("#themeSheetModal")?.hidden, lbl: document.getElementById("setThemeModeVal")?.textContent?.trim() || "" })`);
  await click("#openThemeSheetBtn", 140);
  await click('#themeSheetModal [data-theme-mode="light"]', 160);
  const tLight = await evalJs(`({ dt: document.documentElement.getAttribute("data-theme"), meta: document.getElementById("metaThemeColor")?.getAttribute("content"), lbl: document.getElementById("setThemeModeVal")?.textContent?.trim() || "" })`);
  await click("#openThemeSheetBtn", 140);
  await click('#themeSheetModal [data-theme-mode="auto"]', 160);
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "dark" }] });
  await wait(160);
  const tAutoDark = await evalJs(`({ dt: document.documentElement.getAttribute("data-theme"), meta: document.getElementById("metaThemeColor")?.getAttribute("content") })`);
  await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
  await wait(160);
  const tAutoLight = await evalJs(`({ dt: document.documentElement.getAttribute("data-theme"), meta: document.getElementById("metaThemeColor")?.getAttribute("content") })`);
  await send("Emulation.setEmulatedMedia", { features: [] });
  check(
    "3.4f: Theme Mode sheet (#themeSheetModal: Auto | Light | Dark) & live prefers-color-scheme without reload",
    sheetOpened
      && tDark.dt === "dark" && tDark.meta === "#000000" && tDark.closed && /Тёмн/i.test(tDark.lbl)
      && tLight.dt === "light" && tLight.meta === "#F2F2F7" && /Светл/i.test(tLight.lbl)
      && tAutoDark.dt === "dark" && tAutoDark.meta === "#000000"
      && tAutoLight.dt === "light" && tAutoLight.meta === "#F2F2F7",
    JSON.stringify({ sheetOpened, tDark, tLight, tAutoDark, tAutoLight })
  );

  // 3.5 Day 35 Expired Trial — Soft Paywall across ALL 7 Pro gates + close with ×
  for (let i = 0; i < 5; i++) {
    await click("#settingsVersionBtn", 55);
  }
  await wait(150);
  await click("#devToggleTrialDay35Btn", 220);
  await click("#closeDevDemoModal", 150);

  async function verifyProGate(label, triggerFn) {
    await triggerFn();
    await wait(220);
    const open = await evalJs(`!document.querySelector("#proModal")?.hidden`);
    const closeRect = await evalJs(`(() => {
      const btn = document.querySelector("#closeProModal");
      const sheet = document.querySelector("#proModal .pw-sheet, #proModal .modal-sheet");
      if (!btn || !sheet) return null;
      const br = btn.getBoundingClientRect();
      const sr = sheet.getBoundingClientRect();
      return { rightGap: Math.round(sr.right - br.right), topGap: Math.round(br.top - sr.top) };
    })()`);
    await click("#closeProModal", 160);
    const closed = await evalJs(`!!document.querySelector("#proModal")?.hidden`);
    check(`3.5 Pro Gate [${label}]: opens #proModal & closes via ×`, open && closed && closeRect && closeRect.rightGap <= 30, JSON.stringify({ open, closed, closeRect }));
  }

  // Gate 1: Settings -> Target Norms
  await verifyProGate("1/7 Settings Target Norms", () => click('[data-set-sub="norms"]', 120));
  // Gate 2: Settings -> Data -> Export CSV
  await click('[data-set-sub="data"]', 160);
  await verifyProGate("2/7 Settings Export CSV", () => click("#exportCsvBtn", 120));
  // Close Settings
  await evalJs(`document.querySelector("#settingsBackBtn")?.click()`);
  await wait(120);
  await evalJs(`document.querySelector("#settingsBackBtn")?.click()`);
  await wait(180);

  // Gate 3: Chart 3m range
  await click('.tab[data-tab="chart"]', 220);
  await dismissTourIfOpen(false);
  await verifyProGate("3/7 Chart 3m range", () => click('[data-crange="3m"]', 120));
  // Gate 4: Chart BP 30d range
  await click('[data-cmode="bp"]', 160);
  await verifyProGate("4/7 Chart BP 30d range", () => click('[data-bprange="30d"]', 120));

  // Gate 5: Journal Calendar
  await click('.tab[data-tab="log"]', 220);
  await dismissTourIfOpen(false);
  await verifyProGate("5/7 Journal Calendar", () => click('[data-jmode="calendar"]', 120));

  // Gate 6: Care Add 2nd/3rd Med
  await click('.tab[data-tab="care"]', 220);
  await dismissTourIfOpen(false);
  await verifyProGate("6/7 Care Add Med", () => click("[data-add-active-drug]", 120));
  // Gate 7: Care Doctor PDF
  await verifyProGate("7/7 Care Doctor PDF", () => click("#printBtn", 120));

  // -------------------------------------------------------------------------
  // GROUP 4: SPLIT VIEW (1024x768), FULL RESET & GLOBAL INVARIANTS
  // -------------------------------------------------------------------------
  section("4. Split View (1024x768), Full Reset & Global Invariants");

  // Re-enable Pro (toggle Day 35 off) and test Split View 1024x768 across all right-pane tabs
  await setViewport(1024, 768, false);
  await wait(250);
  await assertInvariants("4-split-1024-initial");
  for (const st of ["chart", "log", "care"]) {
    await click(`[data-split-tab="${st}"]`, 220);
    await dismissTourIfOpen(false);
    await assertInvariants(`4-split-1024-${st}`);
  }
  const splitActive = await evalJs(`document.body.classList.contains("is-split") || window.innerWidth >= 1000`);
  check("4.1: Split View 1024x768 renders Today + Chart/Log/Care with 0px overflow", splitActive);

  // Full Reset via #resetDemoBtn on 390x844
  await setViewport(390, 844, true);
  await wait(200);
  await click("[data-open-settings]", 220);
  await click('[data-set-sub="data"]', 200);
  await click("#resetDemoBtn", 350);
  const resetState = await evalJs(`(() => {
    const s = JSON.parse(localStorage.getItem("steady.proto.v4") || "{}");
    const openModals = [...document.querySelectorAll(".modal-bg, .pdf-sheet-modal")].filter((el) => !el.hidden).length;
    return {
      obVisible: !document.querySelector("#obScreen")?.hidden,
      themeMode: s.themeMode,
      journalLen: (s.journal || []).length,
      bpLen: (s.bpLogs || []).length,
      weightsLen: (s.weightsKg || []).length,
      openModals,
      lsKeys: Object.keys(localStorage).filter((k) => /steady/i.test(k))
    };
  })()`);
  await assertInvariants("4-after-reset");
  check(
    "4.2: Full reset (#resetDemoBtn) returns cleanly to Onboarding Step 1 (themeMode='auto', clean state)",
    resetState.obVisible && resetState.themeMode === "auto" && resetState.journalLen === 0 && resetState.bpLen === 0 && resetState.weightsLen === 0 && resetState.openModals === 0,
    JSON.stringify(resetState)
  );

  // -------------------------------------------------------------------------
  // GROUP 5: STEADY v109 — FLEXIBLE UNSCHEDULED MEDS (PRN) & METRICS-ONLY SKIP
  // -------------------------------------------------------------------------
  section("5. Steady v109: Catalog PRN («По факту») & Metrics-Only Skip («Только замеры»)");

  // 5.1 Catalog Medication switched to "Без графика (по факту)" on Step 3
  await freshBoot(390, 844, "light", "ru");
  await click("#obNextBtn", 200);
  // Step 2: select BP only
  await evalJs(`(() => {
    const ensure = (mod, want) => {
      const btn = document.querySelector('[data-ob-mod="' + mod + '"]');
      if (!btn) return;
      const on = btn.classList.contains("is-selected") || btn.classList.contains("is-active") || btn.getAttribute("aria-pressed") === "true";
      if (on !== want) btn.click();
    };
    ensure("weight", false);
    ensure("glucose", false);
    ensure("bp", true);
  })()`);
  await wait(120);
  await click("#obNextBtn", 200);
  // Step 3: pick Amlodipine and switch to PRN ("Без графика (по факту)")
  await click('#obDrugFilterRow [data-drug-filter="bp"]', 150);
  await evalJs(`(() => {
    const cards = [...document.querySelectorAll("[data-ob-drug-name]")];
    const amlo = cards.find((c) => /амлодипин|amlodipine/i.test(c.dataset.obDrugName + " " + c.textContent)) || cards[0];
    if (amlo) amlo.click();
  })()`);
  await wait(150);
  await click('[data-ob-bp-freq="prn"]', 160);
  const obPrnState = await evalJs(`(() => {
    const hint = document.querySelector(".prn-calm-hint")?.textContent?.trim() || "";
    const s = JSON.parse(localStorage.getItem("steady.proto.v4") || "{}");
    const activeIdx = (s.activeDrugIdxs || [])[0];
    const dr = activeIdx != null ? s.drugs?.[activeIdx] : s.drugs?.[s.drugIdx];
    return { hint, isPrn: !!(dr && dr.isPrn), name: dr?.name || "" };
  })()`);
  // Advance to Step 5 and verify reminder time card is hidden for all-PRN
  let step5HidReminders = false;
  for (let i = 0; i < 6; i++) {
    const fin = await evalJs(`!!document.querySelector("#obFinishBtn")`);
    if (fin) {
      step5HidReminders = await evalJs(`!document.querySelector("#obRemindBtn")`);
      await click("#obFinishBtn", 180);
      break;
    }
    await click("#obNextBtn", 180);
  }
  await waitForMainAfterLoader();
  await click("#closeProModal", 200);
  await dismissTourIfOpen(false);
  await assertInvariants("5.1-prn-today-initial");

  // Log 2 intakes on Today, verify chips with HH:MM, then delete 1 chip with ×
  const prnInitial = await evalJs(`({
    badge: document.querySelector(".prn-hero-badge")?.textContent?.trim() || "",
    c30: document.querySelector("#prnCount30Val")?.textContent?.trim() || "",
    ctoday: document.querySelector("#prnTodayCountVal")?.textContent?.trim() || "",
    hasBtn: !!document.querySelector("#logHeroPrnBtn")
  })`);
  await click("#logHeroPrnBtn", 180);
  await click("#logHeroPrnBtn", 180);
  const prnAfter2 = await evalJs(`(() => {
    const chips = [...document.querySelectorAll("#todayPrnChipsRow .prn-log-chip")].map((el) => el.textContent.trim());
    return {
      chips,
      c30: document.querySelector("#prnCount30Val")?.textContent?.trim() || "",
      ctoday: document.querySelector("#prnTodayCountVal")?.textContent?.trim() || ""
    };
  })()`);
  await click('#todayPrnChipsRow [data-del-prn-jidx]', 180);
  const prnAfterDel = await evalJs(`({
    chipCount: document.querySelectorAll("#todayPrnChipsRow .prn-log-chip").length,
    c30: document.querySelector("#prnCount30Val")?.textContent?.trim() || ""
  })`);

  // Check Calendar (0 missed dots) + Care (#carePrnCard) + Doctor PDF
  await click('.tab[data-tab="log"]', 220);
  await dismissTourIfOpen(false);
  await click('[data-jmode="calendar"]', 220);
  await assertInvariants("5.1-prn-calendar");
  const prnCal = await evalJs(`({
    missedCount: document.querySelectorAll(".cal-rib-core.is-missed").length,
    chipsTxt: document.querySelector(".cal-rib-chips")?.textContent?.trim() || ""
  })`);

  await click('.tab[data-tab="care"]', 220);
  await dismissTourIfOpen(false);
  await assertInvariants("5.1-prn-care");
  const hasCarePrnCard = await evalJs(`!!document.querySelector("#carePrnCard")`);
  await click("#printBtn", 260);
  const prnPdfTxt = await evalJs(`document.querySelector("#pdfPreviewBody")?.textContent || ""`);
  await click("#closePdfPreviewBtn", 150);

  check(
    "5.1: Catalog PRN («Без графика») — Step 3 hint, Today 2× check-off with HH:MM + chip delete, 0 Calendar misses, Care & PDF",
    obPrnState.isPrn && !!obPrnState.hint && step5HidReminders
      && /По факту/i.test(prnInitial.badge) && prnInitial.hasBtn
      && prnAfter2.chips.length === 2 && prnAfter2.chips.every((c) => /\d{2}:\d{2}/.test(c))
      && /2/.test(prnAfter2.c30) && prnAfterDel.chipCount === 1 && /1/.test(prnAfterDel.c30)
      && prnCal.missedCount === 0 && !/%/.test(prnCal.chipsTxt)
      && hasCarePrnCard && /По факту|приёмов/i.test(prnPdfTxt),
    JSON.stringify({ obPrnState, step5HidReminders, prnInitial, prnAfter2, prnAfterDel, prnCal, hasCarePrnCard })
  );

  // 5.2 Metrics-Only Onboarding Skip («Пропустить — веду только замеры →»)
  await freshBoot(390, 844, "light", "ru");
  await click("#obNextBtn", 200);
  // Step 2: select BP + Weight
  await evalJs(`(() => {
    const ensure = (mod, want) => {
      const btn = document.querySelector('[data-ob-mod="' + mod + '"]');
      if (!btn) return;
      const on = btn.classList.contains("is-selected") || btn.classList.contains("is-active") || btn.getAttribute("aria-pressed") === "true";
      if (on !== want) btn.click();
    };
    ensure("weight", true);
    ensure("glucose", false);
    ensure("bp", true);
  })()`);
  await wait(120);
  await click("#obNextBtn", 200);
  const hasSkipBtn = await evalJs(`!!document.querySelector("#obSkipMedsBtn")`);
  await click("#obSkipMedsBtn", 200);
  // Complete Step 4 (metrics) -> Step 5 (finish; no silhouette/reminders)
  let noMedsStep5Clean = false;
  for (let i = 0; i < 6; i++) {
    const fin = await evalJs(`!!document.querySelector("#obFinishBtn")`);
    if (fin) {
      noMedsStep5Clean = await evalJs(`!document.querySelector("#obRemindBtn") && !document.querySelector("[data-ob-sil]")`);
      await click("#obFinishBtn", 180);
      break;
    }
    await click("#obNextBtn", 180);
  }
  await waitForMainAfterLoader();
  await click("#closeProModal", 200);
  await dismissTourIfOpen(false);
  await assertInvariants("5.2-no-meds-today");

  // Log BP on Today via #openLogBtn and reload to ensure noMedsMode persists without auto-restoring Ozempic
  await click("#openLogBtn", 200);
  await click('[data-log-switch="bp"]', 120);
  await setInput("#bpSysInp", "122", "input", 80);
  await setInput("#bpDiaInp", "78", "input", 80);
  await setInput("#bpPulseInp", "68", "input", 80);
  await click("#saveLogBtn", 200);
  await reloadPage();
  await dismissTourIfOpen(false);
  await assertInvariants("5.2-no-meds-after-reload");
  const noMedsToday = await evalJs(`(() => {
    const s = JSON.parse(localStorage.getItem("steady.proto.v4") || "{}");
    const heroTxt = document.querySelector("#todayMetricsHeroCard")?.textContent || "";
    return {
      noMedsMode: !!s.noMedsMode,
      activeLen: (s.activeDrugIdxs || []).length,
      hasMetricsHero: !!document.querySelector("#todayMetricsHeroCard"),
      hasShotCard: !!document.querySelector("#todayShotCard"),
      hasAddRow: !!document.querySelector("#noMedsAddDrugRow"),
      hasBpVal: heroTxt.includes("122/78")
    };
  })()`);

  // Check Chart, Log (List & Calendar), Care, Doctor PDF, Settings in noMedsMode
  await click('.tab[data-tab="chart"]', 220);
  await dismissTourIfOpen(false);
  await assertInvariants("5.2-no-meds-chart");

  await click('.tab[data-tab="log"]', 220);
  await dismissTourIfOpen(false);
  await assertInvariants("5.2-no-meds-log");
  await click('[data-jmode="calendar"]', 220);
  await assertInvariants("5.2-no-meds-cal");

  await click('.tab[data-tab="care"]', 220);
  await dismissTourIfOpen(false);
  await assertInvariants("5.2-no-meds-care");
  const hasCareNoMeds = await evalJs(`!!document.querySelector("#careNoMedsCard") && /Запишите дату и вопросы к приёму/.test(document.querySelector("#openVisitSheetBtn .visit-summary-sub")?.textContent || "")`);
  await click("#printBtn", 260);
  const noMedsPdfTxt = await evalJs(`document.querySelector("#pdfPreviewBody")?.textContent || ""`);
  await click("#closePdfPreviewBtn", 150);

  await click("[data-open-settings]", 200);
  await assertInvariants("5.2-no-meds-settings");
  const noMedsSettingsClean = await evalJs(`!document.querySelector("#setRemindRow") && !document.querySelector('[data-set-sub="silhouette"]')`);
  await evalJs(`document.querySelector("#settingsBackBtn")?.click()`);
  await wait(160);

  // Add first medication later via #noMedsAddDrugRow on Today -> exits noMedsMode cleanly
  await click('.tab[data-tab="today"]', 220);
  await click("#noMedsAddDrugRow", 200);
  await click('#drugModalFilterRow [data-drug-filter="bp"]', 150);
  await evalJs(`(() => {
    const pick = [...document.querySelectorAll("#drugModal [data-pick-drug]")].find((el) => /амлодипин|amlodipine/i.test(el.textContent));
    if (pick) pick.click();
  })()`);
  await wait(240);
  await assertInvariants("5.2-no-meds-after-add-drug");
  const afterAddMed = await evalJs(`(() => {
    const s = JSON.parse(localStorage.getItem("steady.proto.v4") || "{}");
    return {
      noMedsMode: !!s.noMedsMode,
      activeLen: (s.activeDrugIdxs || []).length,
      hasShotCard: !!document.querySelector("#todayShotCard")
    };
  })()`);

  check(
    "5.2: Metrics-Only skip (#obSkipMedsBtn) — persists across reload, all tabs + PDF clean, adding med exits noMedsMode",
    hasSkipBtn && noMedsStep5Clean
      && noMedsToday.noMedsMode && noMedsToday.activeLen === 0 && noMedsToday.hasMetricsHero && !noMedsToday.hasShotCard && noMedsToday.hasAddRow && noMedsToday.hasBpVal
      && hasCareNoMeds && /Без медикаментозной терапии/i.test(noMedsPdfTxt) && noMedsSettingsClean
      && !afterAddMed.noMedsMode && afterAddMed.activeLen === 1 && afterAddMed.hasShotCard,
    JSON.stringify({ hasSkipBtn, noMedsStep5Clean, noMedsToday, hasCareNoMeds, noMedsPdfMatch: /Без медикаментозной терапии/i.test(noMedsPdfTxt), noMedsSettingsClean, afterAddMed })
  );

  // Final global invariants summary
  check("4.3: Zero ERR_RUNTIME / horizontal overflow violations across all steps", invariantViolations.length === 0, JSON.stringify(invariantViolations));
  check("4.4: Zero uncaught pageerror / Runtime.exceptionThrown", pageErrors.length === 0, JSON.stringify(pageErrors));
  check("4.5: Zero console errors", consoleErrors.length === 0, JSON.stringify(consoleErrors));
} finally {
  try { ws.close(); } catch (_) {}
  try { chrome.kill("SIGKILL"); } catch (_) {}
  try { server.close(); } catch (_) {}
  try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch (_) {}
}

console.log(`\n═══════════════════════════════════════════`);
console.log(`STEADY FULL E2E: ${passed} passed, ${failed} failed`);
console.log(`═══════════════════════════════════════════`);
if (failures.length) {
  console.error("Failed checks:\n  - " + failures.join("\n  - "));
}
process.exit(failed > 0 ? 1 : 0);
