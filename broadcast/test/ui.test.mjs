// Browser checks through the installed Edge or Chrome with playwright-core.
// Skipped automatically on machines without either browser.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";
import { createBroadcastApp } from "../src/app.js";
import { tempDir, waitFor } from "./helpers/harness.mjs";
import { segmentChars } from "../public/js/segments.js";

test("segmentChars maps digits and display punctuation to seven-segment descriptors", () => {
  assert.deepEqual(segmentChars("12:34.5/--"), [
    { char: "1", kind: "digit", segments: "bc" },
    { char: "2", kind: "digit", segments: "abdeg" },
    { char: ":", kind: "colon" },
    { char: "3", kind: "digit", segments: "abcdg" },
    { char: "4", kind: "digit", segments: "bcfg" },
    { char: ".", kind: "dot" },
    { char: "5", kind: "digit", segments: "acdfg" },
    { char: "/", kind: "slash" },
    { char: "-", kind: "dash" },
    { char: "-", kind: "dash" },
  ]);
});

const CANDIDATES = [
  process.env.FPVGATE_BROWSER,
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
].filter(Boolean);
const BROWSER = CANDIDATES.find(p => fs.existsSync(p));
const SKIP = BROWSER ? false : "No Edge or Chrome executable found; set FPVGATE_BROWSER to run UI tests.";

async function launch() {
  return chromium.launch({ executablePath: BROWSER, headless: true, args: ["--no-first-run", "--no-default-browser-check"] });
}

function tempPaths(prefix) {
  const dir = tempDir(prefix);
  return { dir, configPath: path.join(dir, "config.json"), wavDir: path.join(dir, "beeps") };
}

function watchPage(page) {
  const errors = [];
  page.on("pageerror", err => errors.push(`pageerror: ${err.message}`));
  page.on("console", msg => {
    if (msg.type() === "error") errors.push(`console: ${msg.text()}`);
  });
  return errors;
}

function previewFrame(page) {
  return page.frames().find(f => {
    try { return new URL(f.url()).pathname === "/overlay"; } catch { return false; }
  }) || null;
}

const noOverflow = () => {
  const doc = document.documentElement;
  return { ok: doc.scrollWidth <= doc.clientWidth + 1, scrollWidth: doc.scrollWidth, clientWidth: doc.clientWidth };
};

test("config page drives receiver status, settings, race controls and the live overlay preview", { skip: SKIP }, async t => {
  const { configPath, wavDir } = tempPaths("fpvgate-ui-config-");
  const app = await createBroadcastApp({
    sim: true, audio: false, autoConnect: true, configPath, wavDir,
    simOptions: { tickMs: 5, startS: 0.3, baseLapS: 1.25, seed: 7 },
  });
  // Accept the fast synthetic cadence before the browser test starts.
  app.engine.updateConfig({ race: { minLapS: 1 } });
  const base = await app.listen(0, "127.0.0.1");
  const browser = await launch();
  t.after(async () => {
    await browser.close().catch(() => {});
    await app.close().catch(() => {});
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = watchPage(page);

  await page.goto(base + "/config", { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => document.getElementById("receiverStatus")?.textContent === "Simulator connected", null, { timeout: 6000 });
  assert.equal(await page.locator("#simBanner").isVisible(), true, "simulation banner is shown");
  assert.equal(await page.locator("#audioNotice").isVisible(), true, "audio disabled notice is shown");
  assert.equal(await page.locator("#pilotRows .pilot-row").count(), 8);
  assert.equal(await page.locator("#beepRows .beep-row").count(), 6);
  assert.equal(await page.locator("#overlayUrlInput").inputValue(), `${base}/overlay`);
  assert.equal(await page.locator("#btnTestSpeech").isDisabled(), true);
  assert.equal(await page.locator("#beepTestlap").isDisabled(), true);
  const overflow = await page.evaluate(noOverflow);
  assert.equal(overflow.ok, true, `config page horizontal overflow: ${JSON.stringify(overflow)}`);

  // The preview iframe renders the overlay from the same WebSocket state.
  await waitFor(() => previewFrame(page) !== null, { label: "overlay preview frame" });
  const frame = previewFrame(page);
  await waitFor(() => frame.evaluate(() => document.querySelectorAll("#pilotList .pilot").length === 4), { label: "preview rows" });
  assert.equal(await frame.evaluate(() => document.getElementById("eventTitle").textContent), "FPV GATE");
  assert.equal(await frame.evaluate(() => getComputedStyle(document.body).backgroundColor), "rgba(0, 0, 0, 0)");

  // Rename a pilot: saved automatically and reflected in the preview.
  await page.locator("#pilotName0").fill("Speedy");
  await page.locator("#pilotName0").press("Tab");
  await waitFor(() => app.engine.getConfig().pilots[0].name === "Speedy", { label: "pilot rename saved" });
  await waitFor(() => frame.evaluate(() => document.querySelector('#pilotList .pilot[data-slot="0"] .name')?.textContent === "Speedy"), { label: "preview rename" });

  // Disable slot 2: the channel plan sent to the receiver shrinks and the preview drops to 3 rows.
  await page.locator("#pilotEnabled1").evaluate(el => {
    el.checked = false;
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await waitFor(() => app.engine.getConfig().pilots[1].enabled === false, { label: "pilot disabled" });
  await waitFor(() => app.receiver._mhz.length === 3 && app.receiver._mhz.join(",") === "5658,5732,5769", { label: "receiver channel plan updated" });
  await waitFor(() => frame.evaluate(() => document.querySelectorAll("#pilotList .pilot").length === 3), { label: "preview row removed" });
  assert.match(await page.locator("#pilotSummary").textContent(), /3 of 8 slots enabled/);

  // Overlay appearance controls update config and preview without a reload.
  await page.locator("#overlayTheme").selectOption("classic");
  await waitFor(() => app.engine.getConfig().overlay.theme === "classic", { label: "classic theme saved" });
  await page.locator("#overlayTheme").selectOption("simple");
  await waitFor(() => app.engine.getConfig().overlay.theme === "simple", { label: "simple theme saved" });
  assert.equal(app.engine.getConfig().overlay.showLapTimer, true, "theme changes preserve overlay fields");

  await page.locator("#overlayEventTitle").fill("Club Race Night");
  await page.locator("#overlayEventTitle").press("Tab");
  await waitFor(() => app.engine.getConfig().overlay.eventTitle === "Club Race Night", { label: "title saved" });
  await waitFor(() => frame.evaluate(() => document.getElementById("eventTitle").textContent === "Club Race Night"), { label: "preview title" });

  await page.locator("#overlayScale").evaluate(el => {
    el.value = "1.4";
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await waitFor(() => app.engine.getConfig().overlay.scale === 1.4, { label: "scale saved" });
  await waitFor(() => frame.evaluate(() => document.getElementById("overlayRoot").style.getPropertyValue("--scale") === "1.4"), { label: "preview scale" });

  await page.locator("#ovShowBestLap").evaluate(el => {
    el.checked = false;
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await waitFor(() => app.engine.getConfig().overlay.showBestLap === false, { label: "best lap toggle saved" });
  await waitFor(() => frame.evaluate(() => document.getElementById("overlayRoot").dataset.showBest === "false"), { label: "preview best toggle" });

  // Start a practice session through the confirmation dialog.
  await page.locator("#btnStart").click();
  await page.locator("#confirmDialog").waitFor({ state: "visible" });
  assert.equal(await page.locator("#confirmTitle").textContent(), "Start session");
  assert.match(await page.locator("#confirmMessage").textContent(), /practice session/);
  await page.locator("#confirmOk").click();
  await waitFor(() => app.engine.getSnapshot().race.status === "running", { label: "practice started" });
  await page.waitForFunction(() => document.getElementById("raceBannerText")?.textContent === "Running");
  assert.equal(await page.locator("#raceMode").isDisabled(), true);
  assert.equal(await page.locator("#raceLaps").isDisabled(), true);
  assert.equal(await page.locator("#btnStart").isDisabled(), true);
  assert.equal(await page.locator("#btnStop").isDisabled(), false);
  await waitFor(() => frame.evaluate(() => document.getElementById("raceState").textContent === "Racing"), { label: "preview racing state" });

  // Simulated gate passes reach the race table and the preview.
  await waitFor(() => app.engine.getSnapshot().history.length >= 1, { timeout: 12000, label: "first simulated lap in UI" });
  await page.waitForFunction(() => {
    const rows = document.querySelectorAll("#historyBody tr:not(.empty-row)");
    return rows.length >= 1 && document.getElementById("historyBody").textContent.includes("Speedy");
  }, null, { timeout: 12000 });
  const previewLast = await waitFor(async () => {
    const text = await frame.evaluate(() => document.querySelector('#pilotList .pilot[data-slot="0"] .cell.last .value')?.textContent);
    return text && text !== "--.--" ? text : null;
  }, { timeout: 12000, label: "preview lap time" });
  assert.match(previewLast, /^\d+\.\d{2}$/);
  await waitFor(() => frame.evaluate(() => {
    const row = document.querySelector('#pilotList .pilot[data-slot="0"]');
    return row && (row.classList.contains("lap-flash") || row.classList.contains("pb-flash") || row.classList.contains("leader"));
  }), { timeout: 4000, label: "preview lap feedback" });

  // End the session through its dialog; results stay on screen.
  await page.locator("#btnStop").click();
  await page.locator("#confirmDialog").waitFor({ state: "visible" });
  assert.equal(await page.locator("#confirmTitle").textContent(), "End session");
  await page.locator("#confirmOk").click();
  await waitFor(() => app.engine.getSnapshot().race.status === "finished", { label: "session ended" });
  await page.waitForFunction(() => document.getElementById("raceBannerText")?.textContent === "Session ended");
  await waitFor(() => frame.evaluate(() => document.getElementById("raceState").textContent === "Session ended"), { label: "preview ended state" });
  assert.equal(await page.locator("#btnStart").isDisabled(), false);

  // Clear lap history after the session: confirmed, then the table shows its empty state.
  await page.locator("#btnClearHistory").click();
  await page.locator("#confirmDialog").waitFor({ state: "visible" });
  assert.equal(await page.locator("#confirmTitle").textContent(), "Clear lap history");
  await page.locator("#confirmOk").click();
  await waitFor(() => app.engine.getSnapshot().history.length === 0, { label: "history cleared" });
  await page.waitForFunction(() => document.querySelectorAll("#historyBody tr.empty-row").length === 1);

  // Reset stats after the session: confirmed, numbers return to zero.
  await page.locator("#btnResetStats").click();
  await page.locator("#confirmDialog").waitFor({ state: "visible" });
  assert.equal(await page.locator("#confirmTitle").textContent(), "Reset stats");
  await page.locator("#confirmOk").click();
  await waitFor(() => app.engine.getSnapshot().stats.lapsCounted === 0 && app.engine.getSnapshot().stats.sessionsStarted === 0, { label: "stats reset" });
  await page.waitForFunction(() => /Sessions: 0 started, 0 completed\. Laps counted: 0\. Personal bests: 0\./.test(document.getElementById("statsLine").textContent));

  // Config saved to disk reflects the UI edits.
  const saved = JSON.parse(fs.readFileSync(configPath, "utf8"));
  assert.equal(saved.pilots[0].name, "Speedy");
  assert.equal(saved.pilots[1].enabled, false);
  assert.equal(saved.overlay.theme, "simple");
  assert.equal(saved.overlay.layout, "rows", "legacy layout field remains compatible but presets control layout");
  assert.equal(saved.overlay.eventTitle, "Club Race Night");
  assert.equal(saved.overlay.scale, 1.4);
  assert.equal(saved.overlay.showBestLap, false);

  await page.close();
  assert.deepEqual(errors, [], "no page or console errors");
});

test("open serial port with no incoming data is reported as waiting, not live", { skip: SKIP }, async t => {
  const { SerialReceiver } = await import("../src/receiver.js");
  const { EventEmitter } = await import("node:events");
  const { configPath, wavDir } = tempPaths("fpvgate-ui-silent-");

  // A port that opens successfully but never delivers a byte, which is what a
  // receiver with no running firmware looks like on a real desk.
  class SilentPort extends EventEmitter {
    constructor(options) {
      super();
      this.settings = options;
      this.isOpen = false;
    }
    open(cb) { this.isOpen = true; setImmediate(() => cb(null)); }
    close(cb) { this.isOpen = false; setImmediate(() => cb && cb(null)); }
    set(settings, cb) { if (cb) setImmediate(() => cb(null)); }
    flush(cb) { if (cb) setImmediate(() => cb(null)); }
    write(data, cb) { if (cb) setImmediate(() => cb(null)); return true; }
    drain(cb) { if (cb) setImmediate(() => cb(null)); }
  }
  const receiver = new SerialReceiver({
    SerialPortClass: SilentPort,
    listFn: async () => [{ path: "COM9", manufacturer: "Espressif", vendorId: "303a", productId: "1001" }],
    logger: { log() {}, warn() {}, error() {} },
  });

  const app = await createBroadcastApp({ receiver, audio: false, autoConnect: true, configPath, wavDir });
  const base = await app.listen(0, "127.0.0.1");
  const browser = await launch();
  t.after(async () => {
    await browser.close().catch(() => {});
    await app.close().catch(() => {});
  });
  await waitFor(() => app.receiver.getState().connected === true, { label: "silent port connected" });
  assert.equal(app.receiver.getState().streaming, false);

  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = watchPage(page);
  await page.goto(base + "/config", { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => document.getElementById("receiverStatus")?.textContent === "Port open, no data yet", null, { timeout: 6000 });
  assert.match(await page.locator("#receiverSummary").textContent(), /no data received yet/);
  assert.match(await page.locator("#topReceiverText").textContent(), /Receiver port open/);
  assert.equal(await page.locator("#receiverError").isVisible(), true, "warning explains the silent port");
  assert.match(await page.locator("#receiverError").textContent(), /has not sent any data/);

  // The broadcast overlay must not claim a live feed for a silent port.
  const overlay = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  const overlayErrors = watchPage(overlay);
  await overlay.goto(base + "/overlay", { waitUntil: "domcontentloaded" });
  await overlay.waitForFunction(() => document.getElementById("feedText")?.textContent === "WAITING FOR FEED", null, { timeout: 6000 });

  await page.close();
  await overlay.close();
  assert.deepEqual(errors, [], "no config page errors");
  assert.deepEqual(overlayErrors, [], "no overlay page errors");
});

test("overlay page renders transparently for OBS and follows live state changes", { skip: SKIP }, async t => {
  const { configPath, wavDir } = tempPaths("fpvgate-ui-overlay-");
  const app = await createBroadcastApp({
    sim: true, audio: false, autoConnect: true, configPath, wavDir,
    simOptions: { tickMs: 5, autoPasses: false },
  });
  app.engine.updateConfig({ overlay: { theme: "classic" } });
  const base = await app.listen(0, "127.0.0.1");
  const browser = await launch();
  t.after(async () => {
    await browser.close().catch(() => {});
    await app.close().catch(() => {});
  });
  const api = async (pathname, method = "GET", body) => {
    const res = await fetch(base + pathname, {
      method,
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return res.json();
  };

  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, colorScheme: "dark" });
  const errors = watchPage(page);
  await page.goto(base + "/overlay", { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => !document.getElementById("board").hidden, null, { timeout: 6000 });
  assert.equal(await page.locator("#overlayRoot").getAttribute("data-theme"), "classic");
  assert.equal(await page.locator("#overlayRoot").getAttribute("data-layout"), "rows");
  assert.equal(await page.locator('#pilotList .pilot[data-slot="0"] .pos .seg-digit').count(), 1);

  // Transparent page and board for OBS Browser Source compositing.
  assert.equal(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), "rgba(0, 0, 0, 0)");
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor), "rgba(0, 0, 0, 0)");
  // Chromium paints the page canvas with the base colour of the used scheme, so
  // a dark scheme would put an opaque backdrop behind the whole source. The
  // overlay colours are explicit and must not opt into a UA scheme.
  assert.equal(
    await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme),
    "normal",
    "overlay must not declare a dark colour scheme or OBS transparency breaks",
  );
  // The panel is the only solid surface; rows are separated by hairlines inside
  // it, so the whole board stays legible over the game feed.
  assert.equal(await page.locator("#board").evaluate(el => getComputedStyle(el).backgroundColor), "rgb(0, 0, 0)", "board panel is black");
  assert.equal(await page.locator('#pilotList .pilot[data-slot="0"] .cell.last .value').getAttribute("aria-label"), "--.--");
  assert.equal(await page.locator('#pilotList .pilot[data-slot="0"] .cell.last .value .seg-dash').count(), 4);
  assert.equal(await page.locator('#pilotList .pilot[data-slot="0"] .cell.last .value .seg-dot').count(), 1);
  const classicColors = await page.evaluate(() => {
    const nodes = ["#eventTitle", "#modeTag", "#raceState", "#feedState", ".channel", ".status", ".cell.last .value"];
    return nodes.map(selector => {
      const value = getComputedStyle(document.querySelector(selector)).color;
      const numbers = value.match(/[\d.]+/g).map(Number);
      return numbers.slice(0, 3);
    });
  });
  assert.equal(classicColors.every(([red, green, blue]) => red === green && green === blue), true, `Classic indicators stay monochrome: ${JSON.stringify(classicColors)}`);
  assert.equal(await page.locator("#boardHead").evaluate(el => getComputedStyle(el).borderBottomStyle), "none");
  assert.equal(await page.locator("#pilotList .pilot").first().evaluate(el => getComputedStyle(el).borderBottomStyle), "solid");
  // Column names are printed once in the strip, not repeated in every row.
  assert.deepEqual(
    await page.locator("#boardColumns > span").allTextContents(),
    ["Pos", "Pilot", "State", "Done", "Now", "Last", "Best"],
  );
  assert.equal(await page.locator("#pilotList .pilot").first().locator(".label").first().evaluate(el => getComputedStyle(el).display), "none");
  assert.equal(await page.locator("#pilotList .pilot").count(), 4);
  assert.equal(await page.locator("#feedText").textContent(), "SIMULATED FEED");
  assert.equal(await page.locator("#modeTag").textContent(), "PRACTICE");
  assert.equal(await page.locator("#raceState").textContent(), "Ready");
  assert.equal(await page.locator("#eventTitle").textContent(), "FPV GATE");
  const slot0 = page.locator('#pilotList .pilot[data-slot="0"]');
  assert.equal(await slot0.locator(".name").textContent(), "Pilot 1");
  assert.equal(await slot0.locator(".channel").textContent(), "R1");
  assert.equal(await slot0.locator(".status").textContent(), "Ready");
  assert.equal(await slot0.locator(".pos").textContent(), "1");

  // Live config changes restyle the overlay.
  await api("/api/config", "PATCH", {
    overlay: { theme: "simple", anchor: "bottom-right", eventTitle: "Finals", hideInactive: false, showPositions: false },
  });
  await page.waitForFunction(() => {
    const root = document.getElementById("overlayRoot");
    return root.dataset.theme === "simple" && root.dataset.layout === "cards" && root.dataset.anchor === "bottom-right"
      && root.dataset.showPositions === "false" && document.getElementById("eventTitle").textContent === "Finals";
  });
  assert.equal(await page.locator("#board").evaluate(el => getComputedStyle(el).backgroundColor), "rgb(0, 0, 0)");
  assert.equal(await page.locator('#pilotList .pilot[data-slot="0"] .cell.last .value .seg-digit').count(), 0, "Simple keeps standard text numerals");
  assert.equal(await page.locator('#pilotList .pilot[data-slot="0"] .cell.last .value').textContent(), "--.--");
  const simpleColors = await page.evaluate(() => [".channel", ".status", ".feed", ".mode-tag"]
    .map(selector => getComputedStyle(document.querySelector(selector)).color)
    .map(value => value.match(/[\d.]+/g).slice(0, 3).map(Number)));
  assert.equal(simpleColors.every(([red, green, blue]) => red === green && green === blue), true, "Simple indicators stay monochrome");

  // No gate activity yet with hideInactive on: the empty state explains what to do.
  await api("/api/config", "PATCH", { overlay: { hideInactive: true } });
  await page.waitForFunction(() => document.getElementById("pilotList").children.length === 0);
  assert.equal(await page.locator("#boardEmpty").isVisible(), true);
  assert.match(await page.locator("#boardEmpty").textContent(), /Waiting for pilot activity/);

  // Turn hideInactive off, hide the header and switch back to Classic.
  await api("/api/config", "PATCH", { overlay: { hideInactive: false, showHeader: false, theme: "classic" } });
  await page.waitForFunction(() => document.getElementById("pilotList").children.length === 4
    && document.getElementById("boardHead").hidden
    && document.getElementById("overlayRoot").dataset.layout === "rows");
  assert.equal(await page.locator("#boardEmpty").isVisible(), false);

  // Race mode shows the countdown panel, then it clears when the operator stops.
  await api("/api/config", "PATCH", { overlay: { showHeader: true }, race: { mode: "race", laps: 3 } });
  await waitFor(() => app.engine.nowChip() !== null, { label: "sim readings for race start" });
  const started = await api("/api/race/start", "POST");
  assert.equal(started.ok, true);
  assert.equal(started.race.status, "countdown");
  await page.waitForFunction(() => !document.getElementById("countdown").hidden && document.getElementById("countdownValue").textContent === "3");
  assert.equal(await page.locator("#countdownValue").getAttribute("aria-label"), "3");
  assert.equal(await page.locator("#countdownValue .seg-digit").count(), 1);
  assert.equal(await page.locator("#raceState").textContent(), "Grid");
  assert.equal(await page.locator("#modeTag").textContent(), "RACE 3 LAPS");
  await page.waitForFunction(() => document.getElementById("countdownValue").textContent === "2", null, { timeout: 2500 });
  const stopped = await api("/api/race/stop", "POST");
  assert.equal(stopped.race.status, "idle");
  await page.waitForFunction(() => document.getElementById("countdown").hidden && document.getElementById("raceState").textContent === "Ready");

  // Receiver loss and return swap the feed badge.
  await api("/api/receiver/disconnect", "POST");
  await page.waitForFunction(() => document.getElementById("feedText").textContent === "SIMULATOR OFFLINE");
  assert.equal(await page.locator("#feedState").evaluate(el => el.classList.contains("offline")), true);
  await api("/api/receiver/connect", "POST", {});
  await page.waitForFunction(() => document.getElementById("feedText").textContent === "SIMULATED FEED");

  // Responsive at a smaller OBS-sized window: the board stays inside the viewport.
  await page.setViewportSize({ width: 800, height: 600 });
  await page.waitForFunction(() => document.getElementById("pilotList").children.length === 4);
  const rect = await page.evaluate(() => {
    const r = document.getElementById("board").getBoundingClientRect();
    return { left: r.left, right: r.right, top: r.top, innerWidth: window.innerWidth, docWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth };
  });
  assert.ok(rect.left >= -0.5 && rect.right <= rect.innerWidth + 0.5, `board fits at 800 px: ${JSON.stringify(rect)}`);
  assert.ok(rect.docWidth <= rect.clientWidth + 1, "no horizontal document overflow");

  await page.close();
  assert.deepEqual(errors, [], "no page or console errors");
});

test("overlay and control panel show completed laps and a ticking stopwatch", { skip: SKIP }, async t => {
  const { configPath, wavDir } = tempPaths("fpvgate-ui-laps-");
  const app = await createBroadcastApp({
    sim: true, audio: false, autoConnect: true, configPath, wavDir,
    simOptions: { tickMs: 5, autoPasses: false },
  });
  const cfg = app.engine.getConfig();
  app.engine.updateConfig({
    race: { minLapS: 1, mode: "practice", laps: 3 },
    pilots: cfg.pilots.map((p, i) => ({ ...p, enabled: i === 0 })),
  });
  const base = await app.listen(0, "127.0.0.1");
  const browser = await launch();
  t.after(async () => {
    await browser.close().catch(() => {});
    await app.close().catch(() => {});
  });
  const api = async (pathname, method = "GET", body) => {
    const res = await fetch(base + pathname, {
      method,
      headers: body ? { "Content-Type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return res.json();
  };

  const overlay = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  const errors = watchPage(overlay);
  await overlay.goto(base + "/overlay", { waitUntil: "domcontentloaded" });
  await overlay.waitForFunction(() => !document.getElementById("board").hidden);

  const panel = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const panelErrors = watchPage(panel);
  await panel.goto(base + "/config", { waitUntil: "domcontentloaded" });
  await panel.waitForFunction(() => document.querySelectorAll("#raceLiveBody tr").length === 1);

  const overlayLap = async () => (await overlay.locator('#pilotList .pilot[data-slot="0"] .cell.lap .value').textContent()).trim();
  const overlayNow = async () => (await overlay.locator('#pilotList .pilot[data-slot="0"] .cell.timer .value').textContent()).trim();
  const panelLap = async () => (await panel.locator("#raceLiveBody tr td").nth(3).textContent()).trim();
  const panelNow = async () => (await panel.locator("#raceLiveBody tr td.col-timer").textContent()).trim();

  // Before the first pass there is nothing to count yet.
  assert.equal(await overlayLap(), "--");
  assert.equal(await panelLap(), "-");
  assert.equal(await overlayNow(), "--.--");
  assert.equal(await panelNow(), "-");

  await waitFor(() => app.engine.nowChip() !== null, { label: "sim readings" });
  const started = await api("/api/race/start", "POST");
  assert.equal(started.race.status, "running");

  // The first pass starts the pilot's lap clock but completes nothing, so both
  // surfaces must still read zero completed laps rather than jumping to 1.
  app.engine._handlePass(0, { t: app.engine.nowChip() + 0.001, peakDb: 20, durationS: 0.4 });
  await overlay.waitForFunction(() => document.querySelector('#pilotList .pilot[data-slot="0"] .cell.lap .value').textContent === "0");
  await panel.waitForFunction(() => document.querySelector("#raceLiveBody tr td:nth-child(4)").textContent.trim() === "0");
  assert.equal(await overlayLap(), "0");
  assert.equal(await panelLap(), "0");

  // The stopwatch ticks between frames instead of stepping once per snapshot.
  // Only the page in front runs animation frames, so each surface is measured
  // while it is the visible one.
  await overlay.bringToFront();
  await overlay.waitForFunction(() => /^\d+\.\d{2}$/.test(document.querySelector('#pilotList .pilot[data-slot="0"] .cell.timer .value').textContent));
  const firstNow = await overlayNow();
  await new Promise(r => setTimeout(r, 600));
  const secondNow = await overlayNow();
  assert.match(secondNow, /^\d+\.\d{2}$/);
  assert.notEqual(firstNow, secondNow, `overlay stopwatch should tick: ${firstNow} then ${secondNow}`);

  await panel.bringToFront();
  await panel.waitForFunction(() => /^\d+\.\d{2}$/.test(document.querySelector("#raceLiveBody tr td.col-timer").textContent.trim()));
  const firstPanelNow = await panelNow();
  await new Promise(r => setTimeout(r, 600));
  const secondPanelNow = await panelNow();
  assert.match(secondPanelNow, /^\d+\.\d{2}$/);
  assert.notEqual(firstPanelNow, secondPanelNow, `dashboard stopwatch should tick: ${firstPanelNow} then ${secondPanelNow}`);

  // A completed lap moves both surfaces to 1, matching the last lap time shown
  // beside it.
  await new Promise(r => setTimeout(r, 1100));
  app.engine._handlePass(0, { t: app.engine.nowChip() + 0.001, peakDb: 20, durationS: 0.4 });
  await overlay.waitForFunction(() => document.querySelector('#pilotList .pilot[data-slot="0"] .cell.lap .value').textContent === "1");
  await panel.waitForFunction(() => document.querySelector("#raceLiveBody tr td:nth-child(4)").textContent.trim() === "1");
  assert.equal(await overlayLap(), "1");
  assert.equal(await panelLap(), "1");
  assert.match((await overlay.locator('#pilotList .pilot[data-slot="0"] .cell.last .value').textContent()).trim(), /^\d+\.\d{2}$/);

  // The two stopwatch toggles are independent, so the overlay can be clean while
  // the operator keeps theirs.
  await api("/api/config", "PATCH", { overlay: { showLapTimer: false } });
  await overlay.waitForFunction(() => document.getElementById("overlayRoot").dataset.showTimer === "false");
  assert.equal(await overlay.locator('#pilotList .pilot[data-slot="0"] .cell.timer').isVisible(), false, "overlay stopwatch hidden");
  assert.equal(await overlay.locator("#boardColumns .col-timer").isVisible(), false, "overlay strip column hidden with it");
  assert.equal(await panel.locator("#raceLiveBody tr td.col-timer").isVisible(), true, "dashboard stopwatch still shown");

  await api("/api/config", "PATCH", { overlay: { showLapTimer: true }, dashboard: { showLapTimer: false } });
  await panel.waitForFunction(() => document.getElementById("liveTable").classList.contains("hide-timer"));
  assert.equal(await panel.locator("#raceLiveBody tr td.col-timer").isVisible(), false, "dashboard stopwatch hidden");
  assert.equal(await panel.locator("#liveTable th.col-timer").isVisible(), false, "dashboard column header hidden with it");
  assert.equal(await overlay.locator('#pilotList .pilot[data-slot="0"] .cell.timer').isVisible(), true, "overlay stopwatch back");

  // The dashboard toggle reflects the saved setting after a reload.
  await panel.reload({ waitUntil: "domcontentloaded" });
  await panel.waitForFunction(() => document.querySelectorAll("#raceLiveBody tr").length === 1);
  assert.equal(await panel.locator("#dashShowLapTimer").isChecked(), false);

  await overlay.close();
  await panel.close();
  assert.deepEqual(errors, [], "no overlay page errors");
  assert.deepEqual(panelErrors, [], "no control panel errors");
});
