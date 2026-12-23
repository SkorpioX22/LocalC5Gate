// Operator config page. State arrives over the local WebSocket and every
// control writes back through the local HTTP API. Inputs being edited are not
// overwritten by incoming snapshots.
import { liveLapSeconds, setText } from "./live-time.js";

const $ = id => document.getElementById(id);

const STATUS_LABEL = {
  ready: "Ready",
  grid: "On grid",
  waiting: "Waiting",
  racing: "Racing",
  finished: "Finished",
  done: "Ended",
  disabled: "Disabled",
};

const BEEP_LABELS = {
  lap: "Lap complete",
  pb: "Personal best",
  raceStart: "Race start",
  raceEnd: "Race end",
  receiverDisconnect: "Receiver disconnect",
  receiverReconnect: "Receiver reconnect",
};

const CHANNELS = [
  { mhz: 5658, label: "R1 - 5658 MHz" },
  { mhz: 5695, label: "R2 - 5695 MHz" },
  { mhz: 5732, label: "R3 - 5732 MHz" },
  { mhz: 5769, label: "R4 - 5769 MHz" },
  { mhz: 5806, label: "R5 - 5806 MHz" },
  { mhz: 5843, label: "R6 - 5843 MHz" },
  { mhz: 5880, label: "R7 - 5880 MHz" },
  { mhz: 5917, label: "R8 - 5917 MHz" },
  { mhz: 5362, label: "L1 - 5362 MHz" },
  { mhz: 5399, label: "L2 - 5399 MHz" },
  { mhz: 5436, label: "L3 - 5436 MHz" },
  { mhz: 5473, label: "L4 - 5473 MHz" },
  { mhz: 5510, label: "L5 - 5510 MHz" },
  { mhz: 5547, label: "L6 - 5547 MHz" },
  { mhz: 5584, label: "L7 - 5584 MHz" },
  { mhz: 5621, label: "L8 - 5621 MHz" },
];

const TTS_HINTS = {
  off: "Voice announcements are off.",
  every: "Speaks every completed lap.",
  pb: "Speaks only personal best laps.",
  both: "Speaks every lap and calls out personal bests.",
};

let state = null;
let receivedAt = performance.now();
let ws = null;
let wsRetry = 500;
let wsRetryTimer = null;
let wsOpen = false;
let toastTimer = null;
let confirmResolve = null;
let overlayUrl = `${location.origin}/overlay`;

const busy = new Set();
const pendingSections = new Set();
const patchTimers = new Map();
const patchGen = new Map();

const pilotRefs = [];
let pilotRowsBuilt = false;
const beepRefs = [];
let beepRowsBuilt = false;
let lastPortSig = "";
let lastVoiceSig = "";

// ---- small helpers --------------------------------------------------------

function api(method, path, body) {
  const init = { method, headers: {} };
  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  return fetch(path, init).then(async res => {
    let data = null;
    try { data = await res.json(); } catch { /* non-JSON error */ }
    if (!res.ok) {
      const detail = data && (Array.isArray(data.errors) ? data.errors.join(" ") : data.error);
      const err = new Error(detail || `Request failed (${res.status}).`);
      err.status = res.status;
      throw err;
    }
    return data;
  }, () => {
    throw new Error("The broadcast companion is not reachable. Check that it is still running.");
  });
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function toast(message, isError = false) {
  const node = $("toast");
  node.textContent = message;
  node.className = isError ? "toast error" : "toast";
  node.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { node.hidden = true; }, isError ? 5200 : 3200);
}

function formatLap(s) {
  if (s === null || s === undefined || !Number.isFinite(s)) return "--.--";
  if (s >= 60) {
    const m = Math.floor(s / 60);
    return `${m}:${(s - m * 60).toFixed(2).padStart(5, "0")}`;
  }
  return s.toFixed(2);
}

function formatClock(s) {
  if (!Number.isFinite(s) || s < 0) return "00:00.0";
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, "0")}:${(s - m * 60).toFixed(1).padStart(4, "0")}`;
}

function timeOnly(iso) {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "-";
  return d.toLocaleTimeString([], { hour12: false });
}

function relTime(iso) {
  if (!iso) return "-";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "-";
  const diff = Date.now() - t;
  if (diff < 0) return "just now";
  if (diff < 1500) return "just now";
  if (diff < 60000) return `${(diff / 1000).toFixed(1)} s ago`;
  return timeOnly(iso);
}

function isActiveSession() {
  return !!state && (state.race.status === "running" || state.race.status === "countdown");
}

// ---- state and pending patches --------------------------------------------

function applySnapshot(snap) {
  if (!snap || !Array.isArray(snap.pilots) || !snap.race || !snap.settings) return;
  state = snap;
  // The lap stopwatch is extrapolated from this moment until the next snapshot.
  receivedAt = performance.now();
  render();
}

// Only the stopwatch changes between snapshots, so it is refreshed every frame
// instead of re-rendering the tables.
function tickTimers() {
  if (state) {
    const now = performance.now();
    for (const tr of $("raceLiveBody").children) {
      const cell = tr.querySelector(".col-timer");
      if (!cell) continue;
      const p = state.pilots[Number(tr.dataset.slot)];
      if (!p) continue;
      if (p.totalS !== null && p.totalS !== undefined) {
        setText(cell, `total ${formatLap(p.totalS)}`);
        continue;
      }
      const seconds = liveLapSeconds(p, state.race, receivedAt, now);
      setText(cell, seconds === null ? "-" : formatLap(seconds));
    }
  }
  requestAnimationFrame(tickTimers);
}

async function refreshState() {
  try {
    const snap = await api("GET", "/api/state");
    applySnapshot(snap);
  } catch { /* offline banner already shows */ }
}

function schedulePatch(section, delay, build) {
  pendingSections.add(section);
  const prev = patchTimers.get(section);
  if (prev) clearTimeout(prev.timer);
  const gen = (patchGen.get(section) || 0) + 1;
  patchGen.set(section, gen);
  const timer = setTimeout(() => flushPatch(section), delay);
  patchTimers.set(section, { timer, build, gen });
}

async function flushPatch(section) {
  const entry = patchTimers.get(section);
  if (!entry) return;
  clearTimeout(entry.timer);
  patchTimers.delete(section);
  let patch;
  try {
    patch = entry.build();
  } catch (err) {
    pendingSections.delete(section);
    toast(err.message, true);
    render();
    return;
  }
  try {
    const res = await api("PATCH", "/api/config", patch);
    if (patchGen.get(section) === entry.gen) pendingSections.delete(section);
    applySnapshot(res);
  } catch (err) {
    if (patchGen.get(section) === entry.gen) {
      pendingSections.delete(section);
      toast(err.message, true);
      render();
    }
  }
}

function flushSection(section) {
  const entry = patchTimers.get(section);
  if (entry) flushPatch(section);
}

function collectPilots() {
  return pilotRefs.map((r, i) => ({
    name: r.name.value.trim() || `Pilot ${i + 1}`,
    mhz: Number(r.mhz.value),
    enabled: r.enabled.checked,
  }));
}

function collectRace() {
  const laps = Number($("raceLaps").value);
  if (!Number.isInteger(laps) || laps < 1 || laps > 50) throw new Error("Laps to win must be a whole number from 1 to 50.");
  const minLapS = Number($("raceMinLap").value);
  if (!Number.isFinite(minLapS) || minLapS < 1 || minLapS > 30) throw new Error("Minimum lap must be between 1 and 30 seconds.");
  return {
    race: {
      mode: $("raceMode").value,
      laps,
      sensitivity: $("raceSensitivity").value,
      minLapS,
    },
  };
}

function collectOverlay() {
  const scale = Number($("overlayScale").value);
  return {
    overlay: {
      theme: $("overlayTheme").value,
      anchor: $("overlayAnchor").value,
      scale: Number.isFinite(scale) ? Number(scale.toFixed(2)) : 1,
      eventTitle: $("overlayEventTitle").value.trim(),
      showHeader: $("ovShowHeader").checked,
      showPositions: $("ovShowPositions").checked,
      showLap: $("ovShowLap").checked,
      showLapTimer: $("ovShowLapTimer").checked,
      showLastLap: $("ovShowLastLap").checked,
      showBestLap: $("ovShowBestLap").checked,
      showStatus: $("ovShowStatus").checked,
      showLeader: $("ovShowLeader").checked,
      showPersonalBest: $("ovShowPersonalBest").checked,
      highlightLeader: $("ovHighlightLeader").checked,
      hideInactive: $("ovHideInactive").checked,
    },
  };
}

function collectDashboard() {
  return {
    dashboard: {
      showLapTimer: $("dashShowLapTimer").checked,
    },
  };
}

function collectTts() {  return {
    tts: {
      engine: $("ttsEngine").value,
      mode: $("ttsMode").value,
      voice: $("ttsVoice").value,
      rate: Number($("ttsRate").value),
      volume: Number($("ttsVolume").value),
    },
  };
}

function collectBeeps() {
  const events = {};
  for (const ref of beepRefs) {
    events[ref.event] = { ...state.settings.beeps.events[ref.event], enabled: ref.enabled.checked };
  }
  return {
    beeps: {
      enabled: $("beepsEnabled").checked,
      volume: Number($("beepsVolume").value),
      events,
    },
  };
}

async function runAction(id, fn) {
  if (busy.has(id)) return;
  if (!state) {
    toast("Waiting for the companion state. Try again in a moment.", true);
    return;
  }
  busy.add(id);
  render();
  try {
    await fn();
  } catch (err) {
    toast(err.message, true);
    await refreshState();
  } finally {
    busy.delete(id);
    render();
  }
}

function askConfirm({ title, message, confirmLabel = "Confirm", danger = true }) {
  const dlg = $("confirmDialog");
  if (typeof dlg.showModal !== "function") {
    return Promise.resolve(window.confirm(`${title}\n\n${message}`));
  }
  $("confirmTitle").textContent = title;
  $("confirmMessage").textContent = message;
  $("confirmOk").textContent = confirmLabel;
  $("confirmOk").className = danger ? "btn danger" : "btn primary";
  dlg.returnValue = "";
  return new Promise(resolve => {
    confirmResolve = resolve;
    dlg.showModal();
  });
}

// ---- static UI construction -----------------------------------------------

function buildPilotRows() {
  const container = $("pilotRows");
  container.replaceChildren();
  pilotRefs.length = 0;
  for (let i = 0; i < 8; i++) {
    const row = el("div", "pilot-row");
    const bar = el("span", "slot-bar");
    bar.title = `Slot ${i + 1}`;
    const enabled = el("input");
    enabled.type = "checkbox";
    enabled.id = `pilotEnabled${i}`;
    enabled.setAttribute("aria-label", `Enable pilot slot ${i + 1}`);
    const enabledWrap = el("label", "check");
    enabledWrap.append(enabled);

    const name = el("input");
    name.type = "text";
    name.id = `pilotName${i}`;
    name.maxLength = 24;
    name.placeholder = `Pilot ${i + 1}`;
    name.autocomplete = "off";
    name.setAttribute("aria-label", `Pilot ${i + 1} name`);

    const mhz = el("select");
    mhz.id = `pilotChannel${i}`;
    mhz.setAttribute("aria-label", `Pilot ${i + 1} channel`);

    const live = el("span", "pilot-live");
    const liveBody = el("span", "live-body");
    liveBody.append(el("span", "live-text", "No readings yet"), el("span", "live-note", ""));
    live.append(el("i", "live-dot"), liveBody);

    row.append(bar, enabledWrap, name, mhz, live);
    container.append(row);
    const ref = { row, bar, enabled, name, mhz, live };
    pilotRefs.push(ref);

    enabled.addEventListener("change", () => schedulePatch("pilots", 0, () => ({ pilots: collectPilots() })));
    name.addEventListener("input", () => schedulePatch("pilots", 350, () => ({ pilots: collectPilots() })));
    name.addEventListener("change", () => flushSection("pilots"));
    mhz.addEventListener("change", () => schedulePatch("pilots", 0, () => ({ pilots: collectPilots() })));
  }
  pilotRowsBuilt = true;
}

function buildBeepRows() {
  const container = $("beepRows");
  container.replaceChildren();
  beepRefs.length = 0;
  for (const event of Object.keys(BEEP_LABELS)) {
    const row = el("div", "beep-row");
    const enabled = el("input");
    enabled.type = "checkbox";
    enabled.id = `beepOn${event}`;
    enabled.setAttribute("aria-label", `Enable ${BEEP_LABELS[event]} beep`);
    const enabledWrap = el("label", "check");
    enabledWrap.append(enabled);

    const label = el("label", "event-name", BEEP_LABELS[event]);
    label.htmlFor = enabled.id;

    const test = el("button", "btn small", "Test");
    test.type = "button";
    test.id = `beepTest${event}`;

    row.append(enabledWrap, label, test);
    container.append(row);
    beepRefs.push({ event, enabled, test });

    enabled.addEventListener("change", () => schedulePatch("beeps", 0, collectBeeps));
    test.addEventListener("click", () => runAction(test.id, async () => {
      if (!state || !state.capabilities.audio) throw new Error("Audio is disabled for this run.");
      const res = await api("POST", "/api/audio/beep/test", { event });
      applySnapshot(res);
      if (res.ok) toast(`Playing ${BEEP_LABELS[event].toLowerCase()} beep.`);
      else toast("Beep worker is not ready yet. Check the announcements panel.", true);
    }));
  }
  beepRowsBuilt = true;
}

// ---- rendering ------------------------------------------------------------

// The preview iframe renders at 960x540 and is scaled to the frame width, so it
// shows the overlay at the size it has on a half-scale 1080p canvas.
function sizePreview() {
  const frame = document.querySelector(".preview-frame");
  const iframe = $("overlayPreview");
  if (!frame || !iframe) return;
  const width = frame.clientWidth;
  if (width <= 0) return;
  const scale = width / 960;
  iframe.style.transform = `scale(${scale})`;
  frame.style.height = `${Math.round(540 * scale)}px`;
}

function render() {
  if (!state) return;
  renderTop();
  renderReceiver();
  renderPilots();
  renderRace();
  renderOverlayControls();
  renderAudio();
  renderDashboard();
}

function renderDashboard() {
  const cfg = state.settings.dashboard || { showLapTimer: true };
  const show = cfg.showLapTimer !== false;
  const box = $("dashShowLapTimer");
  if (document.activeElement !== box) box.checked = show;
  $("liveTable").classList.toggle("hide-timer", !show);
}

function renderTop() {
  const r = state.receiver;
  const sim = !!state.capabilities.simulation;
  const chip = $("topReceiver");
  let cls = "chip";
  let text;
  if (r.connected) {
    // An open port with no bytes is not a working link, so it is not shown as
    // a plain success.
    const silent = !sim && !r.streaming;
    cls += sim ? " sim" : (silent ? " busy" : " ok");
    text = sim ? "Simulator connected" : (silent ? "Receiver port open" : "Receiver connected");
  } else if (r.status === "connecting") {
    cls += " busy";
    text = "Connecting...";
  } else if (r.retrying) {
    cls += " busy";
    text = "Reconnecting...";
  } else {
    cls += " bad";
    text = sim ? "Simulator offline" : "Receiver offline";
  }
  chip.className = cls;
  $("topReceiverText").textContent = text;
  $("simBanner").hidden = !sim;
}

function renderReceiver() {
  const cfg = state.settings.receiver;
  const r = state.receiver;
  const sim = !!state.capabilities.simulation;
  const ports = r.ports || [];

  // Port selector: only rebuilt when the list or current path changes.
  const selectedPath = cfg.path || (r.connected && r.mode === "serial" ? r.path : (sim && r.connected ? r.path : ""));
  const sig = JSON.stringify(ports.map(p => [p.path, p.manufacturer])) + `|${selectedPath}`;
  if (!pendingSections.has("receiverPort") && sig !== lastPortSig) {
    const select = $("receiverPath");
    const frag = document.createDocumentFragment();
    const auto = el("option", null, "Auto-detect C5MK (Espressif)");
    auto.value = "";
    frag.append(auto);
    const seen = new Set([""]);
    for (const p of ports) {
      if (seen.has(p.path)) continue;
      seen.add(p.path);
      const isSim = p.vendorId === "sim" || /^sim:/.test(p.path);
      const detail = isSim ? "simulated receiver" : (p.manufacturer || "unknown device");
      const opt = el("option", null, `${p.path} - ${detail}`);
      opt.value = p.path;
      frag.append(opt);
    }
    if (selectedPath && !seen.has(selectedPath)) {
      const opt = el("option", null, `${selectedPath} - not currently listed`);
      opt.value = selectedPath;
      frag.append(opt);
    }
    select.replaceChildren(frag);
    select.value = selectedPath;
    if (!selectedPath && seen.has("")) select.value = "";
    lastPortSig = sig;
  } else if (!pendingSections.has("receiverPort") && document.activeElement !== $("receiverPath")) {
    $("receiverPath").value = selectedPath;
  }

  if (!pendingSections.has("receiverSettings")) {
    if (document.activeElement !== $("autoConnect")) $("autoConnect").checked = !!cfg.autoConnect;
    if (document.activeElement !== $("autoReconnect")) $("autoReconnect").checked = !!cfg.autoReconnect;
  }

  // Buttons.
  const connecting = r.status === "connecting";
  $("btnConnect").disabled = busy.has("btnConnect") || !!r.connected || connecting;
  const fullyIdle = !r.connected && !connecting && !r.retrying && r.status === "disconnected";
  $("btnDisconnect").disabled = busy.has("btnDisconnect") || fullyIdle;
  $("btnReconnect").disabled = busy.has("btnReconnect") || connecting;
  $("btnRefreshPorts").disabled = busy.has("btnRefreshPorts");

  // Status line.
  let dotCls = "";
  let statusText;
  if (r.connected) {
    const silent = !sim && !r.streaming;
    dotCls = silent ? "busy" : "ok";
    statusText = sim ? "Simulator connected" : (silent ? "Port open, no data yet" : "Connected");
  } else if (connecting) {
    dotCls = "busy";
    statusText = "Connecting...";
  } else if (r.retrying) {
    dotCls = "busy";
    statusText = sim ? "Simulator offline - retrying" : "Receiver disconnected - retrying";
  } else if (r.status === "error") {
    dotCls = "bad";
    statusText = sim ? "Simulator error" : "Receiver error";
  } else {
    statusText = sim ? "Simulator disconnected" : "Disconnected";
  }
  $("receiverDot").className = `dot ${dotCls}`.trim();
  $("receiverStatus").textContent = statusText;

  let summary = "";
  if (r.connected) {
    const parts = [r.path || "port open"];
    if (r.baudRate) parts.push(`${r.baudRate} baud`);
    if (r.firmware) parts.push(`firmware ${r.firmware}`);
    if (!sim && !r.streaming) parts.push("no data received yet");
    summary = parts.join(" - ");
  } else if (r.retrying && r.nextRetryMs) {
    const secs = Math.max(0, Math.ceil((r.nextRetryMs - Date.now()) / 1000));
    summary = `next attempt in about ${secs} s`;
  } else if (r.attempts > 0) {
    summary = `${r.attempts} connection attempt${r.attempts === 1 ? "" : "s"} so far`;
  }
  $("receiverSummary").textContent = summary;

  const errBox = $("receiverError");
  let errText = "";
  let errCls = "notice err";
  if (r.error) errText = r.error;
  else if (r.connected && !sim && !r.streaming) {
    errText = `${r.path || "The serial port"} opened, but the receiver has not sent any data. Check that the C5MK firmware is running and scanning, that a scan is started, and that this port is the receiver rather than another serial device.`;
    errCls = "notice warn";
  } else if (r.retrying) {
    errText = `Connection lost. Retrying automatically.${r.lastError ? ` ${r.lastError}` : ""}`;
    errCls = "notice warn";
  } else if (r.status === "error" && r.lastError) errText = r.lastError;
  errBox.hidden = !errText;
  errBox.className = errCls;
  errBox.textContent = errText;

  // Facts.
  const stats = r.stats || {};
  $("factMode").textContent = sim ? "Simulator" : "USB serial (C5MK)";
  $("factPort").textContent = sim ? (r.connected ? `${r.path} (no hardware)` : "simulated") : (r.connected ? r.path : (cfg.path || "auto-detect"));
  $("factFirmware").textContent = r.firmware || "-";
  $("factSince").textContent = r.connected && r.connectedAt ? timeOnly(r.connectedAt) : "-";
  $("factLastData").textContent = r.connected ? relTime(r.lastDataAt) : "-";
  $("factFrames").textContent = String(stats.frames ?? 0);
  $("factRecords").textContent = `${stats.records ?? 0} / ${stats.text ?? 0}`;
  $("factErrors").textContent = `${stats.crcErrors ?? 0} / ${stats.lost ?? 0}`;
  $("factBytes").textContent = Number(stats.bytes ?? 0).toLocaleString();
  const lastText = String(r.lastText || "").replace(/\s+/g, " ").trim();
  const textCell = $("factText");
  textCell.textContent = lastText ? (lastText.length > 90 ? `${lastText.slice(0, 90)}...` : lastText) : "-";
  textCell.title = lastText.slice(0, 400);
}

function renderPilots() {
  if (!pilotRowsBuilt) buildPilotRows();
  const pilots = state.pilots;
  const settings = state.settings.pilots;
  const editable = !pendingSections.has("pilots") && !isActiveSession();

  pilotRefs.forEach((ref, i) => {
    const p = pilots[i];
    const cfg = settings[i];
    ref.bar.style.background = p.color;

    if (!pendingSections.has("pilots")) {
      ref.enabled.checked = !!cfg.enabled;
      ref.enabled.disabled = isActiveSession();
      if (document.activeElement !== ref.name) ref.name.value = cfg.name;
      ref.name.disabled = isActiveSession();

      const wanted = String(cfg.mhz);
      const sig = CHANNELS.map(c => c.mhz).join(",") + "|" + wanted;
      if (ref.mhz.dataset.sig !== sig) {
        const frag = document.createDocumentFragment();
        let found = false;
        for (const c of CHANNELS) {
          const opt = el("option", null, c.label);
          opt.value = String(c.mhz);
          if (String(c.mhz) === wanted) found = true;
          frag.append(opt);
        }
        if (!found) {
          const opt = el("option", null, `${cfg.mhz} MHz (custom)`);
          opt.value = wanted;
          frag.append(opt);
        }
        ref.mhz.replaceChildren(frag);
        ref.mhz.value = wanted;
        ref.mhz.dataset.sig = sig;
      }
      ref.mhz.disabled = isActiveSession();
    }

    const live = ref.live;
    let cls = "pilot-live";
    const body = live.querySelector(".live-text");
    const note = live.querySelector(".live-note");
    const abs = p.signalDbAbs;
    const floor = p.floorDb;
    const over = p.signalDb;
    if (!cfg.enabled) {
      cls += " disabled";
      setText(body, "Disabled");
      setText(note, "");
    } else if (abs === null || abs === undefined) {
      setText(body, "No readings yet");
      setText(note, "");
    } else {
      // The level and the floor are both shown because a transmitter left
      // sitting at the gate is absorbed into the floor, which looks like a dead
      // receiver if only the margin above the floor is displayed.
      if (p.active) cls += " active";
      setText(body, `${p.inPass ? "Pass" : "Level"} ${Number(abs).toFixed(1)} dB`);
      const overText = over === null || over === undefined ? "-" : `${over > 0 ? "+" : ""}${Number(over).toFixed(1)}`;
      const floorText = floor === null || floor === undefined ? "-" : Number(floor).toFixed(1);
      setText(note, `floor ${floorText} dB, ${overText} over`);
    }
    live.className = cls;
    live.title = abs === null || abs === undefined
      ? (cfg.enabled ? "No readings for this channel yet." : "Slot is disabled.")
      : `Received level ${Number(abs).toFixed(1)} dB, adaptive floor ${floor === null || floor === undefined ? "-" : Number(floor).toFixed(1)} dB, `
        + `${over === null || over === undefined ? "-" : `${over > 0 ? "+" : ""}${Number(over).toFixed(1)}`} dB above the floor.`
        + (p.active ? "" : " No gate signal in the last 30 seconds.");
  });

  const enabledCount = state.enabledPilots.length;
  const activeCount = state.activePilots.length;
  let summaryText = `${enabledCount} of 8 slots enabled, ${activeCount} active now.`;
  if (editable) summaryText += " Changes save automatically.";
  else if (isActiveSession()) summaryText += " Slot settings are locked while a session is active.";
  $("pilotSummary").textContent = summaryText;
}

function statusLabel(p) {
  return STATUS_LABEL[p.status] || "Ready";
}

function renderRace() {
  const race = state.race;
  const cfg = state.settings.race;
  const active = race.status === "running" || race.status === "countdown";
  const editable = !pendingSections.has("race");

  if (editable) {
    const modeSel = $("raceMode");
    if (document.activeElement !== modeSel) modeSel.value = cfg.mode;
    modeSel.disabled = active;
    const lapsInput = $("raceLaps");
    if (document.activeElement !== lapsInput) lapsInput.value = String(cfg.laps);
    lapsInput.disabled = active;
    const sensSel = $("raceSensitivity");
    if (document.activeElement !== sensSel) sensSel.value = cfg.sensitivity;
    const minInput = $("raceMinLap");
    if (document.activeElement !== minInput) minInput.value = String(cfg.minLapS);
  }

  // Banner.
  const banner = $("raceBanner");
  banner.className = `race-banner ${race.status === "idle" ? "" : race.status}`.trim();
  let title;
  let detail;
  if (race.status === "idle") {
    title = "Idle";
    detail = `${state.enabledPilots.length} pilot${state.enabledPilots.length === 1 ? "" : "s"} enabled`;
  } else if (race.status === "countdown") {
    title = `Starting in ${race.countdown ?? 3}`;
    detail = `Session ${race.sessionId} - get pilots on the gate`;
  } else if (race.status === "running") {
    title = "Running";
    if (race.mode === "race") detail = `Race to ${race.laps} laps - ${formatClock(race.raceElapsedS)}`;
    else detail = `Practice - session ${race.sessionId}`;
  } else {
    const finishedRace = race.mode === "race" && !race.endedManually;
    title = finishedRace ? "Race complete" : "Session ended";
    const winner = race.winnerSlot !== null && race.winnerSlot !== undefined ? state.pilots[race.winnerSlot] : null;
    const allDone = state.pilots.filter(p => p.status === "finished").length;
    if (finishedRace && winner) detail = `${winner.name} finished first${race.raceElapsedS != null ? ` - ${formatClock(race.raceElapsedS)}` : ""}`;
    else if (race.endedManually) detail = "Ended by operator";
    else detail = `${allDone} pilot${allDone === 1 ? "" : "s"} finished`;
  }
  $("raceBannerText").textContent = title;
  $("raceBannerDetail").textContent = detail;

  // Buttons.
  const connected = !!state.receiver.connected;
  const hasEnabled = state.enabledPilots.length > 0;
  $("btnStart").disabled = busy.has("btnStart") || active || !connected || !hasEnabled;
  $("btnStop").disabled = busy.has("btnStop") || !active;
  $("btnResetSession").disabled = busy.has("btnResetSession") || (!race.hasSession && race.status === "idle");
  $("btnClearHistory").disabled = busy.has("btnClearHistory") || active || state.history.length === 0;
  $("btnResetStats").disabled = busy.has("btnResetStats") || active;

  // Live table.
  const liveBody = $("raceLiveBody");
  const ordered = state.pilots
    .filter(p => p.enabled)
    .sort((a, b) => (a.position ?? 99) - (b.position ?? 99) || a.slot - b.slot);
  if (!ordered.length) {
    const tr = el("tr", "empty-row");
    const td = el("td", null, "No pilots enabled. Turn on at least one slot above.");
    td.colSpan = 7;
    tr.append(td);
    liveBody.replaceChildren(tr);
  } else {
    const rows = ordered.map(p => {
      const tr = el("tr");
      const posTd = el("td", "num", p.position !== null && p.position !== undefined ? String(p.position) : "-");
      const nameTd = el("td", "name-cell");
      const chip = el("span", "pilot-chip");
      chip.style.setProperty("--slot-color", p.color);
      nameTd.append(chip, document.createTextNode(p.name));
      nameTd.title = `${p.name} - ${p.channel} - slot ${p.slot + 1}`;
      const statusTd = el("td");
      statusTd.append(el("span", `status-text ${p.status}`, statusLabel(p)));
      let lapText = "-";
      if (p.currentLap > 0) lapText = race.mode === "race" ? `${p.lapsCompleted}/${race.laps}` : String(p.lapsCompleted);
      const lapTd = el("td", "num", lapText);
      const lastTd = el("td", "num", formatLap(p.lastLapS));
      const bestTd = el("td", "num", formatLap(p.bestLapS));
      // The stopwatch cell is refreshed every frame; render() only seeds it.
      const elapsedTd = el("td", "num col-timer", "-");
      tr.append(posTd, nameTd, statusTd, lapTd, lastTd, bestTd, elapsedTd);
      tr.dataset.slot = String(p.slot);
      return tr;
    });
    liveBody.replaceChildren(...rows);
  }

  // History.
  const history = state.history || [];
  const historyBody = $("historyBody");
  $("historyCount").textContent = history.length
    ? `Latest ${Math.min(history.length, 30)} of ${history.length} kept`
    : "";
  if (!history.length) {
    const tr = el("tr", "empty-row");
    const td = el("td", null, "No laps recorded yet. Start a session and fly through the gate.");
    td.colSpan = 5;
    tr.append(td);
    historyBody.replaceChildren(tr);
  } else {
    const rows = history.slice(0, 30).map(h => {
      const tr = el("tr");
      const pilot = state.pilots[h.slot];
      const timeTd = el("td", "num", timeOnly(h.at));
      const lapTd = el("td", "num", String(h.lap));
      const nameTd = el("td");
      const chip = el("span", "pilot-chip");
      chip.style.setProperty("--slot-color", pilot ? pilot.color : "#6fb2f2");
      nameTd.append(chip, document.createTextNode(h.pilot));
      const timeLapTd = el("td", "num", formatLap(h.lapS));
      const noteTd = el("td");
      if (h.pb && h.finished) noteTd.append(el("span", "note-pb", "PB + Finish"));
      else if (h.pb) noteTd.append(el("span", "note-pb", "PB"));
      else if (h.finished) noteTd.append(el("span", "note-finish", "Finish"));
      else noteTd.append(el("span", "muted", "-"));
      tr.append(timeTd, lapTd, nameTd, timeLapTd, noteTd);
      return tr;
    });
    historyBody.replaceChildren(...rows);
  }

  const st = state.stats;
  $("statsLine").textContent = `Sessions: ${st.sessionsStarted} started, ${st.sessionsCompleted} completed. Laps counted: ${st.lapsCounted}. Personal bests: ${st.personalBests}.`;
}

function renderOverlayControls() {
  $("overlayUrlInput").value = overlayUrl;
  if (pendingSections.has("overlay")) return;
  const ov = state.settings.overlay;
  const theme = $("overlayTheme");
  if (document.activeElement !== theme) theme.value = ov.theme;
  const anchor = $("overlayAnchor");
  if (document.activeElement !== anchor) anchor.value = ov.anchor;
  const scale = $("overlayScale");
  if (document.activeElement !== scale) scale.value = String(ov.scale);
  $("overlayScaleOut").textContent = `${Number(ov.scale).toFixed(2)}x`;
  const title = $("overlayEventTitle");
  if (document.activeElement !== title) title.value = ov.eventTitle || "";
  $("ovShowHeader").checked = !!ov.showHeader;
  $("ovShowPositions").checked = !!ov.showPositions;
  $("ovShowLap").checked = !!ov.showLap;
  $("ovShowLapTimer").checked = !!ov.showLapTimer;
  $("ovShowLastLap").checked = !!ov.showLastLap;
  $("ovShowBestLap").checked = !!ov.showBestLap;
  $("ovShowStatus").checked = !!ov.showStatus;
  $("ovShowLeader").checked = !!ov.showLeader;
  $("ovShowPersonalBest").checked = !!ov.showPersonalBest;
  $("ovHighlightLeader").checked = !!ov.highlightLeader;
  $("ovHideInactive").checked = !!ov.hideInactive;
}

function renderAudio() {
  const audioCap = !!state.capabilities.audio;
  const speech = state.audio.speech;
  const beepStatus = state.audio.beeps;
  const cfgTts = state.settings.tts;
  const cfgBeeps = state.settings.beeps;

  const notice = $("audioNotice");
  notice.hidden = audioCap;
  if (!audioCap) {
    notice.className = "notice warn";
    notice.textContent = "Audio is disabled for this run (--no-audio). Voice and beep settings are still saved, but nothing will play.";
  }

  // Voice settings.
  if (!pendingSections.has("tts")) {
    const mode = $("ttsMode");
    if (document.activeElement !== mode) mode.value = cfgTts.mode;
    const engine = $("ttsEngine");
    if (document.activeElement !== engine) engine.value = cfgTts.engine;
    $("ttsModeHint").textContent = TTS_HINTS[cfgTts.mode] || "";

    const voices = speech.voices || [];
    const voiceSel = $("ttsVoice");
    const voiceSig = JSON.stringify(voices.map(v => [v.name, v.culture || ""])) + "|" + cfgTts.voice + "|" + (speech.defaultVoice || "") + "|" + speech.ready;
    if (voiceSig !== lastVoiceSig) {
      const frag = document.createDocumentFragment();
      const def = el("option", null, speech.defaultVoice ? `System default (${speech.defaultVoice})` : "System default");
      def.value = "";
      frag.append(def);
      let found = false;
      for (const v of voices) {
        const opt = el("option", null, `${v.name}${v.culture ? ` (${v.culture})` : ""}`);
        opt.value = v.name;
        if (v.name === cfgTts.voice) found = true;
        frag.append(opt);
      }
      if (cfgTts.voice && !found) {
        const opt = el("option", null, `${cfgTts.voice} (not installed)`);
        opt.value = cfgTts.voice;
        frag.append(opt);
      }
      if (!voices.length) {
        const opt = el("option", null, speech.ready ? "No voices installed" : "Loading voices...");
        opt.value = cfgTts.voice || "";
        frag.append(opt);
      }
      voiceSel.replaceChildren(frag);
      voiceSel.value = cfgTts.voice || "";
      lastVoiceSig = voiceSig;
    } else if (document.activeElement !== voiceSel) {
      voiceSel.value = cfgTts.voice || "";
    }
    voiceSel.disabled = !audioCap;

    const rate = $("ttsRate");
    if (document.activeElement !== rate) rate.value = String(cfgTts.rate);
    $("ttsRateOut").textContent = String(cfgTts.rate);
    const vol = $("ttsVolume");
    if (document.activeElement !== vol) vol.value = String(cfgTts.volume);
    $("ttsVolumeOut").textContent = `${cfgTts.volume}%`;
  }

  const ttsBox = $("ttsStatus");
  if (!audioCap) {
    ttsBox.hidden = true;
  } else {
    ttsBox.hidden = false;
    let text;
    let cls = "notice";
    if (speech.error) {
      text = `${cfgTts.engine === "kokoro" ? "Kokoro local voice" : "Windows voice"} is unavailable. ${speech.error}`;
      cls = "notice err";
    } else if (!speech.ready) {
      text = `Starting the ${cfgTts.engine === "kokoro" ? "Kokoro local" : "Windows"} speech worker...`;
    } else {
      const voiceCount = (speech.voices || []).length;
      if (speech.speaking && speech.current) {
        text = `Speaking: ${speech.current.text}${speech.queued ? ` (${speech.queued} queued)` : ""}`;
      } else {
        text = `${cfgTts.engine === "kokoro" ? "Kokoro local voice" : "Windows speech"} ready. ${voiceCount} voice${voiceCount === 1 ? "" : "s"} available.`;
      }
      if (speech.lastError) {
        text += ` Last error: ${speech.lastError}`;
        cls = "notice warn";
      }
    }
    ttsBox.className = cls;
    ttsBox.textContent = text;
  }
  $("btnTestSpeech").disabled = busy.has("btnTestSpeech") || !audioCap;

  // Beep settings.
  if (!pendingSections.has("beeps")) {
    const enabled = $("beepsEnabled");
    if (document.activeElement !== enabled) enabled.checked = !!cfgBeeps.enabled;
    const vol = $("beepsVolume");
    if (document.activeElement !== vol) vol.value = String(cfgBeeps.volume);
    $("beepsVolumeOut").textContent = `${cfgBeeps.volume}%`;
    if (!beepRowsBuilt) buildBeepRows();
    for (const ref of beepRefs) {
      const ev = cfgBeeps.events[ref.event];
      if (document.activeElement !== ref.enabled) ref.enabled.checked = !!ev.enabled;
      ref.test.disabled = busy.has(ref.test.id) || !audioCap;
    }
  } else if (beepRowsBuilt) {
    for (const ref of beepRefs) ref.test.disabled = busy.has(ref.test.id) || !audioCap;
  } else {
    buildBeepRows();
    for (const ref of beepRefs) ref.test.disabled = true;
  }

  const beepBox = $("beepStatus");
  if (!audioCap) {
    beepBox.hidden = true;
  } else {
    beepBox.hidden = false;
    let text;
    let cls = "notice";
    if (beepStatus.error) {
      text = `Beep playback is unavailable. ${beepStatus.error}`;
      cls = "notice err";
    } else if (!beepStatus.ready) {
      text = "Starting the Windows beep worker...";
    } else if (!cfgBeeps.enabled) {
      text = "Beeps are disabled in settings. The worker is ready when you turn them on.";
    } else if (beepStatus.current || beepStatus.queued > 0) {
      text = `Playing beep${beepStatus.current ? `: ${beepStatus.current}` : ""}${beepStatus.queued ? ` (${beepStatus.queued} queued)` : ""}`;
    } else {
      const last = beepStatus.lastPlayed ? String(beepStatus.lastPlayed).replace(/^test:/, "") : "";
      text = `Beep worker ready.${last ? ` Last played: ${BEEP_LABELS[last] || last}.` : ""}`;
      if (beepStatus.lastError) {
        text += ` Last error: ${beepStatus.lastError}`;
        cls = "notice warn";
      }
    }
    beepBox.className = cls;
    beepBox.textContent = text;
  }
  $("btnRestartAudio").disabled = busy.has("btnRestartAudio") || !audioCap;
}

// ---- WebSocket state feed --------------------------------------------------

function setWsOpen(open) {
  wsOpen = open;
  $("offlineBanner").hidden = open;
}

function connectWs() {
  if (wsRetryTimer) {
    clearTimeout(wsRetryTimer);
    wsRetryTimer = null;
  }
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  let socket;
  try {
    socket = new WebSocket(`${proto}//${location.host}/ws`);
  } catch {
    scheduleWsRetry();
    return;
  }
  ws = socket;
  socket.addEventListener("open", () => {
    if (ws !== socket) return;
    wsRetry = 500;
    setWsOpen(true);
  });
  socket.addEventListener("message", event => {
    if (ws !== socket) return;
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    if (msg && msg.type === "state" && msg.state) applySnapshot(msg.state);
  });
  socket.addEventListener("close", () => {
    if (ws !== socket) return;
    ws = null;
    setWsOpen(false);
    scheduleWsRetry();
  });
  socket.addEventListener("error", () => {
    try { socket.close(); } catch { /* close handler reconnects */ }
  });
}

function scheduleWsRetry() {
  if (wsRetryTimer) return;
  const delay = wsRetry;
  wsRetry = Math.min(4000, Math.round(wsRetry * 1.8));
  wsRetryTimer = setTimeout(() => {
    wsRetryTimer = null;
    connectWs();
  }, delay);
}

// ---- wiring ---------------------------------------------------------------

function wire() {
  overlayUrl = `${location.origin}/overlay`;

  // Receiver.
  $("receiverPath").addEventListener("change", () => {
    const path = $("receiverPath").value;
    schedulePatch("receiverPort", 0, () => ({ receiver: { path } }));
  });
  $("autoConnect").addEventListener("change", () => {
    const autoConnect = $("autoConnect").checked;
    schedulePatch("receiverSettings", 0, () => ({ receiver: { autoConnect } }));
  });
  $("autoReconnect").addEventListener("change", () => {
    const autoReconnect = $("autoReconnect").checked;
    schedulePatch("receiverSettings", 0, () => ({ receiver: { autoReconnect } }));
  });
  $("btnRefreshPorts").addEventListener("click", () => runAction("btnRefreshPorts", async () => {
    const res = await api("GET", "/api/ports");
    applySnapshot(res);
    const n = (res.ports || []).length;
    toast(`Found ${n} serial port${n === 1 ? "" : "s"}.`);
  }));
  $("btnConnect").addEventListener("click", () => runAction("btnConnect", async () => {
    const res = await api("POST", "/api/receiver/connect", {});
    applySnapshot(res);
    if (!res.ok) {
      const reason = res.receiver && (res.receiver.error || res.receiver.lastError);
      toast(reason || "Could not connect to the receiver.", true);
    } else {
      toast(state.capabilities.simulation ? "Simulator connected." : "Receiver connected.");
    }
  }));
  $("btnDisconnect").addEventListener("click", () => runAction("btnDisconnect", async () => {
    const res = await api("POST", "/api/receiver/disconnect", {});
    applySnapshot(res);
    toast("Receiver disconnected. The serial port is released.");
  }));
  $("btnReconnect").addEventListener("click", () => runAction("btnReconnect", async () => {
    const res = await api("POST", "/api/receiver/reconnect", {});
    applySnapshot(res);
    if (!res.ok) {
      const reason = res.receiver && (res.receiver.error || res.receiver.lastError);
      toast(reason || "Could not reconnect to the receiver.", true);
    } else {
      toast("Receiver reconnected.");
    }
  }));

  // Race settings.
  for (const id of ["raceMode", "raceSensitivity"]) {
    $(id).addEventListener("change", () => schedulePatch("race", 0, collectRace));
  }
  for (const id of ["raceLaps", "raceMinLap"]) {
    $(id).addEventListener("change", () => schedulePatch("race", 0, collectRace));
  }

  // Race actions.
  $("btnStart").addEventListener("click", () => runAction("btnStart", async () => {
    const cfg = state.settings.race;
    const message = cfg.mode === "race"
      ? `Start a race session with ${cfg.laps} lap${cfg.laps === 1 ? "" : "s"} to win? The countdown runs 3, 2, 1, then timing starts on GO.`
      : "Start a practice session? The first gate pass for each pilot starts their lap timer.";
    const ok = await askConfirm({ title: "Start session", message, confirmLabel: "Start session", danger: false });
    if (!ok) return;
    const res = await api("POST", "/api/race/start", {});
    applySnapshot(res);
    toast("Session started.");
  }));
  $("btnStop").addEventListener("click", () => runAction("btnStop", async () => {
    const ok = await askConfirm({
      title: "End session",
      message: "End the active session now? Lap timing stops and the current results stay on screen.",
      confirmLabel: "End session",
    });
    if (!ok) return;
    const res = await api("POST", "/api/race/stop", {});
    applySnapshot(res);
    toast("Session ended.");
  }));
  $("btnResetSession").addEventListener("click", () => runAction("btnResetSession", async () => {
    const ok = await askConfirm({
      title: "Reset session",
      message: "Reset the session and clear all pilot lap times on screen? Lap history and statistics are kept.",
      confirmLabel: "Reset session",
    });
    if (!ok) return;
    const res = await api("POST", "/api/race/reset", {});
    applySnapshot(res);
    toast("Session reset.");
  }));
  $("btnClearHistory").addEventListener("click", () => runAction("btnClearHistory", async () => {
    const ok = await askConfirm({
      title: "Clear lap history",
      message: "Clear the lap history list? Pilot times and session results stay as they are.",
      confirmLabel: "Clear history",
    });
    if (!ok) return;
    const res = await api("POST", "/api/race/history/clear", {});
    applySnapshot(res);
    toast("Lap history cleared.");
  }));
  $("btnResetStats").addEventListener("click", () => runAction("btnResetStats", async () => {
    const ok = await askConfirm({
      title: "Reset stats",
      message: "Reset all statistics and clear the lap history? This cannot be undone.",
      confirmLabel: "Reset stats",
    });
    if (!ok) return;
    const res = await api("POST", "/api/race/stats/reset", {});
    applySnapshot(res);
    toast("Statistics reset.");
  }));

  // Overlay settings.
  $("btnCopyOverlay").addEventListener("click", async () => {
    const input = $("overlayUrlInput");
    try {
      await navigator.clipboard.writeText(overlayUrl);
      toast("Overlay URL copied.");
    } catch {
      input.focus();
      input.select();
      let copied = false;
      try { copied = document.execCommand("copy"); } catch { copied = false; }
      toast(copied ? "Overlay URL copied." : "Select the URL and copy it manually.", !copied);
    }
  });
  for (const id of ["overlayTheme", "overlayAnchor"]) {
    $(id).addEventListener("change", () => schedulePatch("overlay", 0, collectOverlay));
  }
  const overlayChecks = [
    "ovShowHeader", "ovShowPositions", "ovShowLap", "ovShowLapTimer", "ovShowLastLap", "ovShowBestLap",
    "ovShowStatus", "ovShowLeader", "ovShowPersonalBest", "ovHighlightLeader", "ovHideInactive",
  ];
  for (const id of overlayChecks) {
    $(id).addEventListener("change", () => schedulePatch("overlay", 0, collectOverlay));
  }
  $("dashShowLapTimer").addEventListener("change", () => schedulePatch("dashboard", 0, collectDashboard));
  $("overlayScale").addEventListener("input", () => {
    $("overlayScaleOut").textContent = `${Number($("overlayScale").value).toFixed(2)}x`;
    schedulePatch("overlay", 150, collectOverlay);
  });
  $("overlayScale").addEventListener("change", () => flushSection("overlay"));
  $("overlayEventTitle").addEventListener("input", () => schedulePatch("overlay", 350, collectOverlay));
  $("overlayEventTitle").addEventListener("change", () => flushSection("overlay"));

  // Audio settings.
  $("ttsMode").addEventListener("change", () => {
    $("ttsModeHint").textContent = TTS_HINTS[$("ttsMode").value] || "";
    schedulePatch("tts", 0, collectTts);
  });
  $("ttsEngine").addEventListener("change", () => schedulePatch("tts", 0, collectTts));
  $("ttsVoice").addEventListener("change", () => schedulePatch("tts", 0, collectTts));
  $("ttsRate").addEventListener("input", () => {
    $("ttsRateOut").textContent = $("ttsRate").value;
    schedulePatch("tts", 120, collectTts);
  });
  $("ttsRate").addEventListener("change", () => flushSection("tts"));
  $("ttsVolume").addEventListener("input", () => {
    $("ttsVolumeOut").textContent = `${$("ttsVolume").value}%`;
    schedulePatch("tts", 120, collectTts);
  });
  $("ttsVolume").addEventListener("change", () => flushSection("tts"));

  $("btnTestSpeech").addEventListener("click", () => runAction("btnTestSpeech", async () => {
    if (!state || !state.capabilities.audio) throw new Error("Audio is disabled for this run.");
    if (!state.audio.speech.ready) throw new Error("The speech worker is not ready yet. Check the status line above.");
    const res = await api("POST", "/api/audio/speech/test", {});
    applySnapshot(res);
    if (res.ok) toast("Test sentence queued for speech.");
    else toast("The speech worker did not accept the test sentence.", true);
  }));

  $("beepsEnabled").addEventListener("change", () => schedulePatch("beeps", 0, collectBeeps));
  $("beepsVolume").addEventListener("input", () => {
    $("beepsVolumeOut").textContent = `${$("beepsVolume").value}%`;
    schedulePatch("beeps", 120, collectBeeps);
  });
  $("beepsVolume").addEventListener("change", () => flushSection("beeps"));

  $("btnRestartAudio").addEventListener("click", () => runAction("btnRestartAudio", async () => {
    if (!state || !state.capabilities.audio) throw new Error("Audio is disabled for this run.");
    const res = await api("POST", "/api/audio/restart", {});
    applySnapshot(res);
    toast("Audio workers are starting again.");
  }));

  // Confirm dialog.
  const dlg = $("confirmDialog");
  $("confirmOk").addEventListener("click", () => dlg.close("ok"));
  $("confirmCancel").addEventListener("click", () => dlg.close("cancel"));
  dlg.addEventListener("cancel", event => {
    event.preventDefault();
    dlg.close("cancel");
  });
  dlg.addEventListener("close", () => {
    if (confirmResolve) {
      const resolve = confirmResolve;
      confirmResolve = null;
      resolve(dlg.returnValue === "ok");
    }
  });
}

wire();
connectWs();
api("GET", "/api/state").then(applySnapshot).catch(() => {});
requestAnimationFrame(tickTimers);

sizePreview();
if (typeof ResizeObserver === "function") {
  new ResizeObserver(sizePreview).observe(document.querySelector(".preview-frame"));
} else {
  window.addEventListener("resize", sizePreview);
}

// Keep relative labels ("last data") fresh even when snapshots pause.
setInterval(() => {
  if (state && !document.hidden) renderReceiver();
}, 2000);

export { formatLap };
