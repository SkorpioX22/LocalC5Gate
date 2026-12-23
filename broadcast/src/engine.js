// Race engine: receiver readings -> pass detection -> sessions, snapshots,
// history and speech/beep cues. Serial I/O and audio playback stay outside so
// nothing here can block the timing path.
import { EventEmitter } from "node:events";
import { PassDetector, Session, SENSITIVITY } from "../../multipilot/web/laps.js";
import {
  PILOT_COLORS,
  applyConfigPatch,
  mergeConfig,
  validateConfig,
  createDefaultConfig,
  ConfigError,
} from "./config.js";
import { channelName } from "./protocol.js";

export class EngineError extends Error {
  constructor(message, statusCode = 409) {
    super(message);
    this.name = "EngineError";
    this.statusCode = statusCode;
  }
}

export const ACTIVE_HOLD_MS = 30000;
export const PB_FLASH_MS = 4000;
export const MAX_HISTORY = 200;

export function spokenSeconds(s) {
  if (!Number.isFinite(s)) return "0.0 seconds";
  if (s >= 60) {
    const m = Math.floor(s / 60);
    const rem = s - m * 60;
    return `${m} minute${m === 1 ? "" : "s"} ${rem.toFixed(1)} seconds`;
  }
  return `${s.toFixed(1)} seconds`;
}

function emptyReceiver() {
  return {
    mode: "serial",
    status: "disconnected",
    connected: false,
    connectionId: 0,
    path: "",
    baudRate: 115200,
    autoReconnect: true,
    info: null,
    error: "",
    lastError: "",
    lastDataAt: null,
    lastText: "",
    firmware: "",
    ports: [],
    attempts: 0,
    nextRetryMs: null,
  };
}

export class RaceEngine extends EventEmitter {
  constructor({ store, mono = () => performance.now(), wall = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
    super();
    if (!store) throw new Error("RaceEngine needs a config store");
    this.store = store;
    this.config = validateConfig(mergeConfig(createDefaultConfig(), store.get()));
    this._mono = mono;
    this._wall = wall;
    this._setTimer = setTimer;
    this._clearTimer = clearTimer;

    this.receiver = emptyReceiver();
    this._hasConnected = false;
    this.status = "idle";
    this.session = null;
    this.sessionId = 0;
    this.sessionStartedAt = null;
    this.countdown = null;
    this.endedManually = false;
    this.manualEndChipT = null;
    this.autoFinishChipT = null;
    this._countdownTimer = null;

    this.history = [];
    this._historySeq = 0;
    this.stats = { sessionsStarted: 0, sessionsCompleted: 0, lapsCounted: 0, personalBests: 0 };

    this._detectedUntil = Array(8).fill(0);
    this._lastDetectedWall = Array(8).fill(null);
    this._pbUntil = Array(8).fill(0);
    this._lapSeq = Array(8).fill(0);
    this._pbSeq = Array(8).fill(0);

    this._chipNow = { t: null, mono: 0 };
    this._lastUnifiedT = null;
    this._lastMono = null;
    this._epoch = null;
    this._epochOffset = 0;
    this._needsAnchor = false;
    this._lastRawT = null;

    this._mhzToSlot = new Map();
    this.detectors = [];
    this._initDetectors();
  }

  _initDetectors() {
    const preset = SENSITIVITY[this.config.race.sensitivity] || SENSITIVITY.medium;
    this.detectors = this.config.pilots.map(() => new PassDetector({ ...preset, minLapS: this.config.race.minLapS }));
    this._mhzToSlot = new Map(this.config.pilots.map((p, i) => [p.mhz, i]));
  }

  // ---- receiver state and clock mapping ------------------------------------

  setReceiverState(state) {
    const prev = this.receiver;
    const next = { ...emptyReceiver(), ...state };
    const changed = JSON.stringify({ ...prev, ports: null }) !== JSON.stringify({ ...next, ports: null });
    this.receiver = next;
    const was = !!prev.connected;
    const now = !!next.connected;
    if (was && !now) {
      for (const d of this.detectors) this._clearDetectorTransient(d);
      this._emitCue({ type: "beep", event: "receiverDisconnect" });
    } else if (!was && now) {
      if (this._hasConnected) this._emitCue({ type: "beep", event: "receiverReconnect" });
      this._hasConnected = true;
    }
    if (changed) this._emitChange(true);
  }

  // Forget an in-progress pass and the floor, but keep the lap reference.
  _clearDetectorTransient(d) {
    d.v = null;
    d.floor = null;
    d.lastT = null;
    d.inPass = false;
    d.samples = [];
    d.peak = -Infinity;
    d.start = 0;
  }

  nowChip() {
    if (this._chipNow.t === null) return null;
    return this._chipNow.t + Math.max(0, this._mono() - this._chipNow.mono) / 1000;
  }

  // One decoded 'R' record. Entries carry C5 clock seconds from the decoder.
  // Pure C5 timestamps are used within a connection; only a reconnect or a
  // receiver restart re-anchors the new clock to the old timeline, using the
  // host monotonic gap so sessions can continue without going backwards.
  handleRecord(record) {
    const entries = record && Array.isArray(record.entries) ? record.entries : [];
    if (!entries.length) return;
    const nowMono = this._mono();
    const epoch = this.receiver.connectionId ?? 0;
    const epochChanged = this._epoch !== epoch;
    if (record.reset) this._needsAnchor = this._lastUnifiedT !== null;
    if (epochChanged) {
      this._epoch = epoch;
      // A restarted receiver begins its 32-bit clock near zero. A receiver
      // that kept running after a cable blip continues its old clock, so only
      // anchor when the new clock is behind the last raw chip timestamp.
      const firstRaw = entries[0].t;
      if (this._lastUnifiedT !== null && (this._lastRawT === null || firstRaw < this._lastRawT - 0.001)) {
        this._needsAnchor = true;
      }
    }

    if (this._needsAnchor) {
      const gapS = Math.max(0, (nowMono - this._lastMono) / 1000);
      this._epochOffset = this._lastUnifiedT + gapS - entries[0].t;
      this._needsAnchor = false;
    }

    let maxT = this._lastUnifiedT ?? -Infinity;
    let maxRaw = this._lastRawT ?? -Infinity;
    for (const entry of entries) {
      const t = entry.t + this._epochOffset;
      if (entry.t > maxRaw) maxRaw = entry.t;
      if (t > maxT) maxT = t;
      this._feedEntry(entry, t);
    }
    if (maxT > (this._chipNow.t ?? -Infinity)) this._chipNow = { t: maxT, mono: nowMono };
    if (this._lastUnifiedT === null || maxT > this._lastUnifiedT) this._lastUnifiedT = maxT;
    this._lastRawT = maxRaw;
    this._lastMono = nowMono;
  }

  _feedEntry(entry, t) {
    const slot = this._mhzToSlot.get(entry.mhz);
    if (slot === undefined) return;
    const det = this.detectors[slot];
    const pass = det.push(t, entry.filt);
    if (Number.isFinite(entry.filt) && det.above() >= 4) this._markDetected(slot);
    if (pass) {
      this._markDetected(slot);
      this._handlePass(slot, pass);
    }
  }

  _markDetected(slot) {
    const nowMs = this._wall();
    this._detectedUntil[slot] = nowMs + ACTIVE_HOLD_MS;
    this._lastDetectedWall[slot] = nowMs;
  }

  // ---- config ---------------------------------------------------------------

  getConfig() {
    return structuredClone(this.config);
  }

  updateConfig(patch) {
    const prev = this.config;
    const next = applyConfigPatch(prev, patch);
    const active = this.status === "running" || this.status === "countdown";
    if (active) {
      const pilotLockChange = next.pilots.some((p, i) => p.enabled !== prev.pilots[i].enabled || p.mhz !== prev.pilots[i].mhz);
      if (pilotLockChange) throw new EngineError("Stop the session before changing pilot channels or enabled pilots.");
      if (next.race.mode !== prev.race.mode || next.race.laps !== prev.race.laps) {
        throw new EngineError("Stop the session before changing race mode or laps to win.");
      }
    }

    const saved = this.store.set(next);
    this.config = validateConfig(mergeConfig(createDefaultConfig(), saved));

    // The receiver channel plan is the list of enabled pilots, so the C5 needs
    // a fresh pilots line when a slot is enabled, disabled or moved.
    const channelsChanged = this.config.pilots.some((p, i) => p.mhz !== prev.pilots[i].mhz || p.enabled !== prev.pilots[i].enabled);
    for (let i = 0; i < 8; i++) {
      if (this.config.pilots[i].mhz !== prev.pilots[i].mhz) {
        const preset = SENSITIVITY[this.config.race.sensitivity] || SENSITIVITY.medium;
        this.detectors[i] = new PassDetector({ ...preset, minLapS: this.config.race.minLapS });
        this._detectedUntil[i] = 0;
        this._pbUntil[i] = 0;
      }
    }
    this._mhzToSlot = new Map(this.config.pilots.map((p, i) => [p.mhz, i]));
    const preset = SENSITIVITY[this.config.race.sensitivity] || SENSITIVITY.medium;
    for (const d of this.detectors) d.configure({ ...preset, minLapS: this.config.race.minLapS });

    const shapeChanged = next.race.mode !== prev.race.mode || next.race.laps !== prev.race.laps;
    if (shapeChanged && this.status === "finished") this._resetSessionInternal();

    if (channelsChanged) this.emit("channelsChanged");
    this._emitChange(true);
    return this.getConfig();
  }

  // ---- session lifecycle ----------------------------------------------------

  startSession() {
    if (this.status === "running" || this.status === "countdown") {
      throw new EngineError("A session is already running. End or reset it first.");
    }
    if (!this.receiver.connected) throw new EngineError("Connect the receiver before starting a session.");
    if (!this.config.pilots.some(p => p.enabled)) throw new EngineError("Enable at least one pilot before starting.");
    if (this.nowChip() === null) throw new EngineError("No receiver readings yet. Wait for live data, then start again.");

    this._clearCountdown();
    this.sessionId++;
    this.session = new Session({ mode: this.config.race.mode, laps: this.config.race.laps, pilots: 8 });
    for (const d of this.detectors) d.newSession();
    this._lapSeq = Array(8).fill(0);
    this._pbSeq = Array(8).fill(0);
    this._pbUntil = Array(8).fill(0);
    this.manualEndChipT = null;
    this.autoFinishChipT = null;
    this.endedManually = false;
    this.sessionStartedAt = new Date(this._wall()).toISOString();
    this.stats.sessionsStarted++;

    if (this.config.race.mode === "race" && (this.config.tts.mode === "every" || this.config.tts.mode === "both")) {
      this._emitCue({
        type: "tts",
        text: `Racers, arm your quads. Best of ${this.config.race.laps} laps. Your timer starts on your first pass.`,
        priority: "high",
        key: `briefing:${this.sessionId}`,
      });
    }

    if (this.config.race.mode === "race") {
      this.status = "countdown";
      this.countdown = 3;
      this._countdownCue(this.countdown);
      this._emitChange(true);
      this._scheduleCountdownTick();
    } else {
      this.status = "running";
      this.countdown = null;
      this._emitCue({ type: "beep", event: "raceStart" });
      if (this.config.tts.mode === "every" || this.config.tts.mode === "both") {
        this._emitCue({ type: "tts", text: "Ready", priority: "normal", key: `ready:${this.sessionId}` });
      }
      this._emitChange(true);
    }
    return this.getSnapshot();
  }

  _scheduleCountdownTick() {
    this._countdownTimer = this._setTimer(() => {
      this._countdownTimer = null;
      this._countdownStep();
    }, 1000);
  }

  _countdownCue(n) {
    if (this.config.tts.mode !== "every" && this.config.tts.mode !== "both") return;
    const word = n === 3 ? "Three" : n === 2 ? "Two" : "One";
    this._emitCue({ type: "tts", text: word, priority: "high", key: `count:${this.sessionId}:${n}` });
  }

  _countdownStep() {
    if (this.status !== "countdown") return;
    if (this.countdown > 1) {
      this.countdown--;
      this._countdownCue(this.countdown);
      this._emitChange(true);
      this._scheduleCountdownTick();
      return;
    }
    this.countdown = null;
    this.status = "running";
    this._emitCue({ type: "beep", event: "raceStart" });
    if (this.config.tts.mode === "every" || this.config.tts.mode === "both") {
      this._emitCue({ type: "tts", text: "Go", priority: "high", key: `go:${this.sessionId}` });
    }
    this._emitChange(true);
  }

  _clearCountdown() {
    if (this._countdownTimer !== null) {
      this._clearTimer(this._countdownTimer);
      this._countdownTimer = null;
    }
    this.countdown = null;
  }

  endSession() {
    if (this.status === "countdown") {
      this._clearCountdown();
      this.status = "idle";
      this.session = null;
      this._emitChange(true);
      return this.getSnapshot();
    }
    if (this.status !== "running") return this.getSnapshot();
    this._clearCountdown();
    this.status = "finished";
    this.endedManually = true;
    this.manualEndChipT = this.nowChip();
    this.stats.sessionsCompleted++;
    this._emitCue({ type: "beep", event: "raceEnd" });
    this._emitChange(true);
    return this.getSnapshot();
  }

  _completeSession() {
    if (this.status !== "running") return;
    this._clearCountdown();
    this.status = "finished";
    this.endedManually = false;
    const finishes = this.session.pilots.map(p => p.finishT).filter(Number.isFinite);
    this.autoFinishChipT = finishes.length ? Math.max(...finishes) : this.nowChip();
    this.stats.sessionsCompleted++;
    this._emitCue({ type: "beep", event: "raceEnd" });
    this._emitChange(true);
  }

  _resetSessionInternal() {
    this._clearCountdown();
    this.status = "idle";
    this.session = null;
    this.endedManually = false;
    this.manualEndChipT = null;
    this.autoFinishChipT = null;
    this.sessionStartedAt = null;
    this._lapSeq = Array(8).fill(0);
    this._pbSeq = Array(8).fill(0);
    this._pbUntil = Array(8).fill(0);
  }

  resetSession() {
    this._resetSessionInternal();
    this._emitChange(true);
    return this.getSnapshot();
  }

  clearLapHistory() {
    if (this.status === "running" || this.status === "countdown") {
      throw new EngineError("End or reset the active session before clearing lap history.");
    }
    this._resetSessionInternal();
    this.history = [];
    this._historySeq = 0;
    this._emitChange(true);
    return this.getSnapshot();
  }

  resetStats() {
    if (this.status === "running" || this.status === "countdown") {
      throw new EngineError("End or reset the active session before resetting stats.");
    }
    this._resetSessionInternal();
    this.history = [];
    this._historySeq = 0;
    this.stats = { sessionsStarted: 0, sessionsCompleted: 0, lapsCounted: 0, personalBests: 0 };
    this._detectedUntil = Array(8).fill(0);
    this._lastDetectedWall = Array(8).fill(null);
    this._pbUntil = Array(8).fill(0);
    this._initDetectors();
    this._emitChange(true);
    return this.getSnapshot();
  }

  // ---- passes ---------------------------------------------------------------

  _handlePass(slot, pass) {
    const pilotCfg = this.config.pilots[slot];
    if (pass.rejected || !pilotCfg.enabled) return;
    if (this.status !== "running" || !this.session) return;

    if (this.session.mode === "race" && this.session.goT === null) this.session.go(pass.t);
    const r = this.session.pass(slot, pass.t);
    if (r.kind === "ignored") return;

    const name = pilotCfg.name;
    const ttsMode = this.config.tts.mode;

    if (r.kind === "start") {
      if (ttsMode === "every" || ttsMode === "both") {
        this._emitCue({
          type: "tts",
          text: `${name}, started`,
          priority: "normal",
          key: `start:${this.sessionId}:${slot}:${r.lap}:${Math.round(pass.t * 1000)}`,
        });
      }
      this._emitChange(true);
      return;
    }
    if (r.kind === "holeshot") {
      this._emitChange(true);
      return;
    }

    const pb = !!(r.best && r.lap > 1);
    const nowMs = this._wall();
    this.stats.lapsCounted++;
    if (pb) {
      this.stats.personalBests++;
      this._pbSeq[slot]++;
      this._pbUntil[slot] = nowMs + PB_FLASH_MS;
    }
    this._lapSeq[slot]++;

    this.history.push({
      seq: ++this._historySeq,
      at: new Date(nowMs).toISOString(),
      sessionId: this.sessionId,
      slot,
      pilot: name,
      lap: r.lap,
      lapS: r.lapS,
      best: !!r.best,
      pb,
      finished: !!r.finished,
    });
    if (this.history.length > MAX_HISTORY) this.history.splice(0, this.history.length - MAX_HISTORY);

    this._emitCue({ type: "beep", event: pb ? "pb" : "lap" });

    if (ttsMode !== "off") {
      const speak = ttsMode === "every" || ttsMode === "both" || (pb && ttsMode === "pb");
      if (speak) {
        let text = `${name}, lap ${r.lap}, ${spokenSeconds(r.lapS)}`;
        if (pb && (ttsMode === "both" || ttsMode === "pb")) text += ", personal best";
        if (r.finished) text += `, finished, total ${spokenSeconds(r.totalS)}`;
        this._emitCue({
          type: "tts",
          text,
          priority: pb || r.finished ? "high" : "normal",
          key: `lap:${this.sessionId}:${slot}:${r.lap}:${Math.round(r.lapS * 1000)}`,
        });
      }
    }

    if (r.finished && this._allEnabledFinished()) this._completeSession();
    this._emitChange(true);
  }

  _allEnabledFinished() {
    if (!this.session) return false;
    const enabled = this.config.pilots.map((p, i) => (p.enabled ? i : -1)).filter(i => i >= 0);
    return enabled.length > 0 && enabled.every(i => this.session.pilots[i].finished);
  }

  // ---- snapshot -------------------------------------------------------------

  _positions() {
    const enabled = this.config.pilots.map((p, i) => (p.enabled ? i : -1)).filter(i => i >= 0);
    if (!this.session) return enabled;
    return this.session.standings().filter(i => this.config.pilots[i].enabled);
  }

  getSnapshot() {
    const wallNow = this._wall();
    const nowT = this.nowChip();
    const session = this.session;
    const mode = this.config.race.mode;
    const lapsToWin = this.config.race.laps;
    const status = this.status;
    const order = this._positions();
    const rank = new Map(order.map((slot, i) => [slot, i + 1]));
    const firstSlot = order.length ? order[0] : null;
    const startedFirst = session && firstSlot !== null && session.pilots[firstSlot].lastT !== null;
    const leaderSlot = session && (status === "running" || status === "finished") && startedFirst ? firstSlot : null;
    const sessionLive = session !== null && status !== "idle";

    const pilots = this.config.pilots.map((p, i) => {
      const s = session ? session.pilots[i] : null;
      const det = this.detectors[i];
      const laps = s ? s.laps : [];
      const completed = laps.length;
      const started = !!s && s.lastT !== null;
      const finished = !!s && s.finished;
      const detected = this._detectedUntil[i] > wallNow;
      const active = p.enabled && (sessionLive || detected);

      let pstatus;
      if (!p.enabled) pstatus = "disabled";
      else if (status === "idle") pstatus = "ready";
      else if (status === "countdown") pstatus = "grid";
      else if (finished) pstatus = "finished";
      else if (status === "finished") pstatus = "done";
      else if (started) pstatus = "racing";
      else pstatus = "waiting";

      // Two lap numbers, on purpose. currentLap is the lap being flown (1 while
      // the pilot is on their first lap) and lapsCompleted counts finished laps,
      // which is what the overlay and control panel display next to the last lap
      // time. A race finishes when lapsCompleted reaches the lap target.
      let currentLap = 0;
      if (started) {
        currentLap = mode === "race" ? Math.min(completed + 1, lapsToWin) : completed + 1;
        if (finished && mode === "race") currentLap = lapsToWin;
      }

      let elapsedS = null;
      let totalS = null;
      if (finished && mode === "race" && s.finishT !== null && session && session.goT !== null) {
        totalS = s.finishT - session.goT;
        elapsedS = totalS;
      } else if (started && status === "running" && nowT !== null) {
        elapsedS = Math.max(0, nowT - s.lastT);
      } else if (started && status === "finished") {
        const endT = this.endedManually
          ? this.manualEndChipT
          : mode === "race" && s.finishT !== null && session && session.goT !== null ? s.finishT : null;
        if (endT !== null) elapsedS = Math.max(0, endT - s.lastT);
      }

      return {
        slot: i,
        name: p.name,
        mhz: p.mhz,
        channel: channelName(p.mhz),
        enabled: p.enabled,
        color: PILOT_COLORS[i],
        active,
        detected,
        lastActivityAt: this._lastDetectedWall[i] !== null ? new Date(this._lastDetectedWall[i]).toISOString() : null,
        signalDb: det.v === null ? null : Math.round(det.above() * 10) / 10,
        // Absolute level and the tracked floor, so the control panel can show
        // what the detector is working with. A transmitter left sitting at the
        // gate shows a high absolute level with the floor climbed onto it and
        // nothing left above, which looks like a dead receiver otherwise.
        signalDbAbs: det.v === null ? null : Math.round(det.v * 10) / 10,
        floorDb: det.floor === null ? null : Math.round(det.floor * 10) / 10,
        inPass: !!det.inPass,
        status: pstatus,
        position: p.enabled ? rank.get(i) ?? null : null,
        isLeader: i === leaderSlot,
        currentLap,
        lapsCompleted: completed,
        lastLapS: completed ? laps[completed - 1] : null,
        bestLapS: s && s.best !== null && s.best !== undefined ? s.best : null,
        recentLaps: laps.slice(-6),
        elapsedS,
        totalS,
        finished,
        lapSeq: this._lapSeq[i],
        pbSeq: this._pbSeq[i],
        pbActive: p.enabled && this._pbUntil[i] > wallNow,
      };
    });

    let raceElapsedS = null;
    if (mode === "race" && session && session.goT !== null) {
      let endT;
      if (status === "finished") {
        endT = this.endedManually ? this.manualEndChipT : this.autoFinishChipT;
      } else {
        endT = nowT;
      }
      if (endT !== null && endT !== undefined) raceElapsedS = Math.max(0, endT - session.goT);
    }

    return {
      generatedAt: new Date(wallNow).toISOString(),
      mode: this.receiver.mode,
      receiver: structuredClone(this.receiver),
      race: {
        status,
        mode,
        laps: lapsToWin,
        lapsToWin,
        countdown: this.countdown,
        sessionId: session ? this.sessionId : 0,
        sessionStartedAt: this.sessionStartedAt,
        sessionActive: status === "running" || status === "countdown",
        hasSession: session !== null,
        endedManually: this.endedManually,
        raceElapsedS,
        leaderSlot,
        winnerSlot: status === "finished" && firstSlot !== null && startedFirst ? firstSlot : null,
      },
      pilots,
      settings: structuredClone(this.config),
      activePilots: pilots.filter(p => p.enabled && p.active).map(p => p.slot),
      enabledPilots: pilots.filter(p => p.enabled).map(p => p.slot),
      history: this.history.slice(-50).reverse().map(h => ({ ...h })),
      stats: { ...this.stats },
      audio: null,
    };
  }

  _emitCue(cue) {
    this.emit("cue", cue);
  }

  _emitChange(immediate = true) {
    this.emit("change", { immediate: !!immediate });
  }
}
