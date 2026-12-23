// Shared test helpers: fake clock, temporary config store and synthetic gate
// signal feeding for engine tests. No hardware or audio workers are involved.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConfigStore, createDefaultConfig, mergeConfig, validateConfig } from "../../src/config.js";
import { RaceEngine } from "../../src/engine.js";

export function tempDir(prefix = "fpvgate-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function makeStore(config = {}, dir = tempDir()) {
  const filePath = path.join(dir, "config.json");
  const store = new ConfigStore(filePath);
  if (Object.keys(config).length) {
    store.set(validateConfig(mergeConfig(createDefaultConfig(), config)));
  } else {
    store.load();
  }
  return { store, filePath, dir };
}

export class FakeClock {
  constructor(mono = 10_000, wall = Date.UTC(2026, 0, 15, 12, 0, 0)) {
    this._mono = mono;
    this._wall = wall;
    this._wallBase = wall;
    this._monoBase = mono;
    this._nextId = 1;
    this._timers = new Map();
  }

  mono = () => this._mono;
  wall = () => this._wall;
  setTimer = (fn, ms) => {
    const id = this._nextId++;
    this._timers.set(id, { at: this._mono + Math.max(0, Number(ms) || 0), fn });
    return id;
  };
  clearTimer = id => {
    this._timers.delete(id);
  };

  // Moves time forward, firing due timers in chronological order.
  advance(ms) {
    const target = this._mono + ms;
    for (;;) {
      let best = null;
      for (const [id, t] of this._timers) {
        if (t.at <= target && (!best || t.at < best.t.at || (t.at === best.t.at && id < best.id))) {
          best = { id, t };
        }
      }
      if (!best) break;
      this._mono = best.t.at;
      this._wall = this._wallBase + (this._mono - this._monoBase);
      this._timers.delete(best.id);
      best.t.fn();
    }
    this._mono = target;
    this._wall = this._wallBase + (this._mono - this._monoBase);
  }

  pendingTimers() {
    return this._timers.size;
  }
}

export function makeEngine(config = {}, { clock = new FakeClock() } = {}) {
  const { store, filePath, dir } = makeStore(config);
  const engine = new RaceEngine({
    store,
    mono: clock.mono,
    wall: clock.wall,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  const cues = [];
  engine.on("cue", cue => cues.push(cue));
  const changes = [];
  engine.on("change", info => changes.push(info));
  const channelsChanged = [];
  engine.on("channelsChanged", () => channelsChanged.push(true));
  return { engine, store, filePath, dir, clock, cues, changes, channelsChanged };
}

// Sends one decoded-style record. Only the fields the engine reads are needed.
export function record(engine, entries, opts = {}) {
  engine.handleRecord({
    seq: opts.seq ?? 0,
    drops: opts.drops ?? 0,
    cycleUs: opts.cycleUs ?? 20_000,
    reset: !!opts.reset,
    entries: entries.map(e => ({ t: e.t, filt: e.filt, mhz: e.mhz })),
  });
}

export const STEP_S = 0.02;

// Establishes a zero dB floor for one pilot at t = 0..N.
export function baseline(engine, mhz, t = 0, samples = 3) {
  for (let i = 0; i < samples; i++) record(engine, [{ t: t + i * STEP_S, filt: 0, mhz }]);
  return t + (samples - 1) * STEP_S;
}

// Sends a synthetic gate pass: +26 dB for 250 ms, then 160 ms back at the
// floor. The detector timestamps the pass at firstPeakT + 0.02 s (its smoothing
// delay and plateau midpoint cancel). Returns the last sample time.
export function gatePass(engine, mhz, firstPeakT, { depth = 26, holdS = 0.25, tailS = 0.16, dt = STEP_S } = {}) {
  let t = firstPeakT;
  const hold = Math.max(2, Math.round(holdS / dt));
  for (let i = 0; i < hold; i++) {
    t = firstPeakT + i * dt;
    record(engine, [{ t, filt: depth, mhz }]);
  }
  const tail = Math.max(2, Math.round(tailS / dt));
  for (let i = 1; i <= tail; i++) {
    record(engine, [{ t: firstPeakT + (hold - 1) * dt + i * dt, filt: 0, mhz }]);
  }
  return firstPeakT + (hold - 1) * dt + tail * dt;
}

// Pass timestamp produced by gatePass for a given firstPeakT: the middle of
// the flat top of the pass, minus the detector's smoothing delay.
export const passTime = (firstPeakT, { holdS = 0.25, dt = STEP_S } = {}) => {
  const hold = Math.max(2, Math.round(holdS / dt));
  return firstPeakT + (hold * dt) / 2 - 0.02;
};

// Connects the receiver state and primes one baseline record so nowChip() is
// available for startSession().
export function connectWithData(engine, mhzList = null) {
  const list = mhzList || engine.getConfig().pilots.filter(p => p.enabled).map(p => p.mhz);
  engine.setReceiverState({
    mode: "serial",
    status: "connected",
    connected: true,
    connectionId: 1,
    path: "COM9",
    baudRate: 115200,
  });
  for (const mhz of list) baseline(engine, mhz, 0, 3);
  return list;
}

export async function waitFor(fn, { timeout = 3000, interval = 20, label = "condition" } = {}) {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - start > timeout) throw new Error(`Timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, interval));
  }
}
