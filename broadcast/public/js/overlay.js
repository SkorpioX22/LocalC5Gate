// Overlay client: renders companion snapshots onto the transparent OBS page.
// Everything comes from the local WebSocket feed; no external requests.
import { liveLapSeconds } from "./live-time.js";
import { segmentChars } from "./segments.js";

const $ = id => document.getElementById(id);

const root = $("overlayRoot");
const board = $("board");
const connecting = $("connecting");
const boardHead = $("boardHead");
const eventTitle = $("eventTitle");
const modeTag = $("modeTag");
const raceState = $("raceState");
const feedState = $("feedState");
const feedText = $("feedText");
const raceClock = $("raceClock");
const countdown = $("countdown");
const countdownLabel = $("countdownLabel");
const countdownValue = $("countdownValue");
const pilotList = $("pilotList");
const boardColumns = $("boardColumns");
const boardEmpty = $("boardEmpty");

const LAP_FLASH_MS = 950;
const PB_FLASH_MS = 1600;
const GO_MS = 1100;

let ws = null;
let state = null;
let receivedAt = performance.now();
let hasShownBoard = false;
let reconnectDelay = 500;
let reconnectTimer = null;
let goUntil = 0;
let lastClockText = "";
const flashes = new Map();

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function setDisplayValue(node, value, segmented) {
  const text = String(value);
  const segmentedValue = String(!!segmented);
  if (node.dataset.displayText === text && node.dataset.segmented === segmentedValue) return;
  node.dataset.displayText = text;
  node.dataset.segmented = segmentedValue;
  node.setAttribute("aria-label", text);
  if (!segmented) {
    node.textContent = text;
    return;
  }
  const chars = segmentChars(text).map(part => {
    if (part.kind === "digit") {
      const digit = el("span", "seg-digit");
      digit.setAttribute("aria-hidden", "true");
      for (const segment of "abcdefg") {
        const bar = el("i", `seg-bar seg-${segment}${part.segments.includes(segment) ? " on" : ""}`);
        digit.append(bar);
      }
      digit.append(el("span", "seg-glyph", part.char));
      return digit;
    }
    return el("span", `seg-char seg-${part.kind}`, part.char);
  });
  node.replaceChildren(...chars);
}

export function formatLap(s) {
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
  const sec = s - m * 60;
  return `${String(m).padStart(2, "0")}:${sec.toFixed(1).padStart(4, "0")}`;
}

function statusLabel(p) {
  switch (p.status) {
    case "grid": return "On grid";
    case "waiting": return "Waiting";
    case "racing": return "Racing";
    case "finished": return "Finished";
    case "done": return "Ended";
    case "disabled": return "Disabled";
    default: return "Ready";
  }
}

function raceStateLabel(race) {
  if (race.status === "countdown") return "Grid";
  if (race.status === "running") return "Racing";
  if (race.status === "finished") {
    return race.mode === "race" && !race.endedManually ? "Race complete" : "Session ended";
  }
  return "Ready";
}

function feedInfo(snap) {
  const receiver = snap.receiver || {};
  const sim = !!(snap.capabilities && snap.capabilities.simulation) || snap.mode === "sim";
  if (receiver.connected) {
    if (sim) return { cls: "feed sim", text: "SIMULATED FEED" };
    // An open port with no incoming bytes is not a live feed, so the badge
    // stays honest instead of claiming a stream that is not arriving.
    if (receiver.streaming === false) return { cls: "feed searching", text: "WAITING FOR FEED" };
    return { cls: "feed live", text: "LIVE" };
  }
  if (receiver.status === "connecting") return { cls: "feed searching", text: "CONNECTING" };
  if (receiver.retrying) return { cls: "feed searching", text: "SEARCHING" };
  return sim
    ? { cls: "feed offline", text: "SIMULATOR OFFLINE" }
    : { cls: "feed offline", text: "RECEIVER OFFLINE" };
}

function buildRow(p, snap, now) {
  const ov = snap.settings.overlay;
  const flash = flashes.get(p.slot) || { lapUntil: 0, pbUntil: 0 };

  const row = el("div", "pilot");
  row.dataset.slot = String(p.slot);
  row.setAttribute("role", "listitem");
  if (p.isLeader) row.classList.add("leader");
  if (p.pbActive) row.classList.add("pb-active");
  if (flash.lapUntil > now) row.classList.add("lap-flash");
  if (flash.pbUntil > now) row.classList.add("pb-flash");

  const positionText = p.position !== null && p.position !== undefined ? String(p.position) : "-";
  const pos = el("span", "pos");
  setDisplayValue(pos, positionText, root.dataset.theme === "classic");
  pos.setAttribute("aria-label", p.position !== null && p.position !== undefined ? `Position ${p.position}` : "No position");

  const who = el("div", "who");
  who.append(el("span", "name", p.name));
  if (p.channel) {
    // The channel tag carries the pilot's lane colour, the same one the control
    // panel uses, so pilots can be matched to their video channel at a glance.
    const tag = el("span", "channel", p.channel);
    tag.style.setProperty("--channel", p.color);
    who.append(tag);
  }

  const status = el("span", `status ${p.status || "ready"}`, statusLabel(p));

  // Completed laps, so the number agrees with the last lap time beside it.
  const started = p.currentLap > 0;
  const doneText = started
    ? (snap.race.mode === "race" ? `${p.lapsCompleted}/${snap.race.laps}` : String(p.lapsCompleted))
    : "--";

  const bestCell = cell("best", "Best", formatLap(p.bestLapS));
  if (ov.showPersonalBest && p.pbActive) cellLine(bestCell).append(el("span", "pb-mark", "PB"));

  row.append(
    pos,
    who,
    status,
    cell("lap", "Done", doneText),
    cell("timer", "Now", "--.--"),
    cell("last", "Last", formatLap(p.lastLapS)),
    bestCell,
  );
  return row;
}

function cell(className, label, value) {
  const node = el("span", `cell ${className}`);
  const line = el("span", "value-line");
  const display = el("span", "value");
  setDisplayValue(display, value, root.dataset.theme === "classic");
  line.append(display);
  node.append(el("span", "label", label), line);
  return node;
}

function cellLine(node) {
  return node.querySelector(".value-line");
}

function render() {
  if (!state) return;
  const cfg = state.settings;
  const ov = cfg.overlay;
  const now = performance.now();

  root.style.setProperty("--scale", String(ov.scale));
  root.dataset.anchor = ov.anchor;
  root.dataset.theme = ov.theme;
  root.dataset.layout = ov.theme === "classic" ? "rows" : "cards";
  root.dataset.showHeader = String(!!ov.showHeader);
  root.dataset.showPositions = String(!!ov.showPositions);
  root.dataset.showLap = String(!!ov.showLap);
  root.dataset.showTimer = String(!!ov.showLapTimer);
  root.dataset.showLast = String(!!ov.showLastLap);
  root.dataset.showBest = String(!!ov.showBestLap);
  root.dataset.showStatus = String(!!ov.showStatus);
  root.dataset.showLeader = String(!!ov.showLeader);
  root.dataset.showPb = String(!!ov.showPersonalBest);
  root.dataset.highlightLeader = String(!!ov.highlightLeader);

  eventTitle.textContent = ov.eventTitle || "FPV GATE";
  boardHead.hidden = !ov.showHeader;
  boardColumns.hidden = !ov.showHeader || ov.theme === "simple";
  modeTag.textContent = state.race.mode === "race" ? `RACE ${state.race.laps} LAPS` : "PRACTICE";
  raceState.textContent = raceStateLabel(state.race);

  const feed = feedInfo(state);
  feedState.className = feed.cls;
  feedText.textContent = feed.text;

  // Countdown panel: countdown numbers while on the grid, then a brief GO.
  if (state.race.status === "countdown" && state.race.countdown !== null && state.race.countdown !== undefined) {
    countdown.hidden = false;
    countdown.classList.remove("go");
    countdownLabel.textContent = "RACE STARTS IN";
    setDisplayValue(countdownValue, state.race.countdown, ov.theme === "classic");
  } else if (now < goUntil) {
    countdown.hidden = false;
    countdown.classList.add("go");
    countdownLabel.textContent = "RACE STARTED";
    setDisplayValue(countdownValue, "GO", ov.theme === "classic");
  } else {
    countdown.hidden = true;
    countdown.classList.remove("go");
  }

  const visible = state.pilots
    .filter(p => p.enabled && (!ov.hideInactive || p.active))
    .sort((a, b) => (a.position ?? 99) - (b.position ?? 99) || a.slot - b.slot);

  const rows = visible.map(p => buildRow(p, state, now));
  pilotList.replaceChildren(...rows);
  pilotList.hidden = rows.length === 0;

  boardEmpty.hidden = rows.length !== 0;
  if (!rows.length) {
    boardEmpty.textContent = ov.hideInactive
      ? "Waiting for pilot activity. Enable Hide inactive pilots off to show all enabled pilots."
      : "No pilots enabled. Set up pilot slots on the config page.";
  }

  if (!hasShownBoard) {
    hasShownBoard = true;
    board.hidden = false;
    connecting.hidden = true;
  }
}

function tick() {
  if (state) {
    const now = performance.now();

    if (state.race.status !== "countdown" && !countdown.hidden && now >= goUntil) {
      countdown.hidden = true;
      countdown.classList.remove("go");
    }

    const race = state.race;
    let clockText = "";
    if (race.mode === "race" && race.raceElapsedS !== null && race.raceElapsedS !== undefined
      && (race.status === "running" || race.status === "finished")) {
      let s = race.raceElapsedS;
      if (race.status === "running") s += (performance.now() - receivedAt) / 1000;
      clockText = formatClock(s);
    }
    if (clockText !== lastClockText || raceClock.dataset.segmented !== String(state.settings.overlay.theme === "classic")) {
      lastClockText = clockText;
      setDisplayValue(raceClock, clockText, state.settings.overlay.theme === "classic");
      raceClock.hidden = !clockText;
    }

    for (const row of pilotList.children) {
      const slot = Number(row.dataset.slot);
      const f = flashes.get(slot);
      row.classList.toggle("lap-flash", !!f && now < f.lapUntil);
      row.classList.toggle("pb-flash", !!f && now < f.pbUntil);

      // The stopwatch is the only value that changes between messages.
      const p = state.pilots[slot];
      const timerValue = row.querySelector(".cell.timer .value");
      if (timerValue) {
        const seconds = liveLapSeconds(p, race, receivedAt, now);
        setDisplayValue(timerValue, seconds === null ? "--.--" : formatLap(seconds), state.settings.overlay.theme === "classic");
      }
    }
  }
  requestAnimationFrame(tick);
}

function applyState(next) {
  const prev = state;
  const now = performance.now();

  if (prev && prev.race.status === "countdown" && next.race.status === "running") {
    goUntil = now + GO_MS;
  }

  const prevBySlot = new Map((prev ? prev.pilots : []).map(p => [p.slot, p]));
  for (const p of next.pilots) {
    const old = prevBySlot.get(p.slot);
    if (!old) continue;
    const f = flashes.get(p.slot) || { lapUntil: 0, pbUntil: 0 };
    if (p.lapSeq > old.lapSeq) f.lapUntil = now + LAP_FLASH_MS;
    if (p.pbSeq > old.pbSeq) f.pbUntil = now + PB_FLASH_MS;
    flashes.set(p.slot, f);
  }

  state = next;
  receivedAt = now;
  render();
}

function connect() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  let socket;
  try {
    socket = new WebSocket(`${proto}//${location.host}/ws`);
  } catch {
    scheduleReconnect();
    return;
  }
  ws = socket;

  socket.addEventListener("open", () => {
    if (ws !== socket) return;
    reconnectDelay = 500;
    connecting.textContent = "Connecting to the FPVGate companion...";
  });

  socket.addEventListener("message", event => {
    if (ws !== socket) return;
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    if (msg && msg.type === "state" && msg.state) {
      applyState(msg.state);
    }
  });

  socket.addEventListener("close", () => {
    if (ws !== socket) return;
    ws = null;
    state = null;
    hasShownBoard = false;
    board.hidden = true;
    connecting.hidden = false;
    connecting.textContent = "Companion connection lost. Reconnecting...";
    scheduleReconnect();
  });

  socket.addEventListener("error", () => {
    try { socket.close(); } catch { /* close handler reconnects */ }
  });
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = reconnectDelay;
  reconnectDelay = Math.min(5000, Math.round(reconnectDelay * 1.8));
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
}

connect();
requestAnimationFrame(tick);
