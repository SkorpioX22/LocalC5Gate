import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { EngineError, spokenSeconds } from "../src/engine.js";
import {
  makeEngine, FakeClock, record, baseline, gatePass, passTime,
  connectWithData,
} from "./helpers/harness.mjs";

const near = (actual, expected, tolerance = 0.011) => {
  assert.ok(Math.abs(actual - expected) <= tolerance, `expected ${actual} to be within ${tolerance} of ${expected}`);
};
const ttsCues = cues => cues.filter(c => c.type === "tts");
const beepCues = cues => cues.filter(c => c.type === "beep");

test("initial snapshot exposes eight slots, defaults and empty race state", () => {
  const { engine } = makeEngine();
  const snap = engine.getSnapshot();
  assert.equal(snap.pilots.length, 8);
  assert.deepEqual(snap.enabledPilots, [0, 1, 2, 3]);
  assert.deepEqual(snap.activePilots, []);
  assert.equal(snap.race.status, "idle");
  assert.equal(snap.race.mode, "practice");
  assert.equal(snap.race.hasSession, false);
  assert.equal(snap.race.sessionActive, false);
  assert.equal(snap.race.winnerSlot, null);
  assert.equal(snap.race.leaderSlot, null);
  assert.equal(snap.history.length, 0);
  assert.deepEqual(snap.stats, { sessionsStarted: 0, sessionsCompleted: 0, lapsCounted: 0, personalBests: 0 });
  assert.deepEqual(snap.pilots.map(p => p.status), ["ready", "ready", "ready", "ready", "disabled", "disabled", "disabled", "disabled"]);
  assert.equal(snap.pilots[0].channel, "R1");
  assert.equal(snap.pilots[0].mhz, 5658);
  assert.equal(snap.pilots[0].name, "Pilot 1");
  assert.equal(snap.settings.pilots.length, 8);
  assert.equal(snap.audio, null);
});

test("startSession checks receiver, readings and enabled pilots", () => {
  const { engine } = makeEngine();
  assert.throws(() => engine.startSession(), err => err instanceof EngineError && /Connect the receiver/.test(err.message));

  engine.setReceiverState({ connected: true, status: "connected", connectionId: 1, path: "COM9" });
  assert.throws(() => engine.startSession(), /No receiver readings yet/);

  // Disable every pilot: readings alone are not enough.
  baseline(engine, 5658, 0, 3);
  const cfg = engine.getConfig();
  assert.throws(() => {
    engine.updateConfig({ pilots: cfg.pilots.map(p => ({ ...p, enabled: false })) });
    engine.startSession();
  }, /Enable at least one pilot/);
  assert.equal(engine.getSnapshot().race.status, "idle");
});

test("practice session counts laps, personal bests, rejected passes and ignores disabled slots", () => {
  const { engine, cues } = makeEngine();
  engine.updateConfig({ tts: { mode: "both" } });
  const cfg = engine.getConfig();
  const renamed = cfg.pilots.map((p, i) => (i === 0 ? { ...p, name: "Speedy" } : p));
  engine.updateConfig({ pilots: renamed });
  connectWithData(engine);

  const started = engine.startSession();
  assert.equal(started.race.status, "running");
  assert.equal(started.race.sessionId, 1);
  assert.equal(started.stats.sessionsStarted, 1);
  assert.deepEqual(beepCues(cues).map(c => c.event), ["raceStart"]);
  assert.equal(ttsCues(cues)[0].text, "Ready");
  assert.equal(ttsCues(cues)[0].key, "ready:1");

  const mhz = 5658;
  // First pass starts the lap timer; no lap is recorded yet.
  gatePass(engine, mhz, 1.0);
  let snap = engine.getSnapshot();
  assert.equal(snap.pilots[0].status, "racing");
  assert.equal(snap.pilots[0].currentLap, 1);
  assert.equal(snap.history.length, 0);
  assert.equal(snap.pilots[0].isLeader, true);
  assert.equal(snap.race.leaderSlot, 0);

  // Second pass: lap 1 at 4.00 s. First lap is a best but never a PB callout.
  gatePass(engine, mhz, 5.0);
  snap = engine.getSnapshot();
  assert.equal(snap.history.length, 1);
  assert.equal(snap.history[0].pilot, "Speedy");
  assert.equal(snap.history[0].lap, 1);
  assert.equal(snap.history[0].pb, false);
  assert.equal(snap.history[0].best, true);
  near(snap.history[0].lapS, passTime(5.0) - passTime(1.0));
  near(snap.history[0].lapS, 4.0);
  assert.equal(snap.pilots[0].currentLap, 2);
  near(snap.pilots[0].lastLapS, 4.0);
  near(snap.pilots[0].bestLapS, 4.0);
  assert.equal(snap.pilots[0].lapSeq, 1);
  assert.equal(snap.pilots[0].pbSeq, 0);
  assert.equal(snap.pilots[0].pbActive, false);
  assert.equal(snap.stats.lapsCounted, 1);
  assert.equal(snap.stats.personalBests, 0);
  assert.equal(ttsCues(cues).at(-1).text, "Speedy, lap 1, 4.0 seconds");
  assert.equal(ttsCues(cues).at(-1).priority, "normal");
  assert.equal(beepCues(cues).at(-1).event, "lap");

  // Third pass: slower lap 2 at 5.00 s.
  gatePass(engine, mhz, 10.0);
  snap = engine.getSnapshot();
  near(snap.history[0].lapS, 5.0);
  assert.equal(snap.history[0].lap, 2);
  assert.equal(snap.history[0].best, false);
  assert.equal(snap.history[0].pb, false);
  near(snap.pilots[0].bestLapS, 4.0);
  assert.equal(ttsCues(cues).at(-1).text, "Speedy, lap 2, 5.0 seconds");
  assert.equal(beepCues(cues).at(-1).event, "lap");

  // Fourth pass: faster lap 3, so a personal best with high priority speech.
  gatePass(engine, mhz, 13.9);
  snap = engine.getSnapshot();
  near(snap.history[0].lapS, 3.9);
  assert.equal(snap.history[0].lap, 3);
  assert.equal(snap.history[0].best, true);
  assert.equal(snap.history[0].pb, true);
  assert.equal(snap.pilots[0].pbSeq, 1);
  assert.equal(snap.pilots[0].pbActive, true);
  assert.equal(snap.stats.personalBests, 1);
  assert.equal(beepCues(cues).at(-1).event, "pb");
  assert.equal(ttsCues(cues).at(-1).text, "Speedy, lap 3, 3.9 seconds, personal best");
  assert.equal(ttsCues(cues).at(-1).priority, "high");
  assert.equal(cues.at(-1).type, "tts");

  // A pass 2 s later is rejected by the min lap filter.
  const historyBefore = snap.history.length;
  gatePass(engine, mhz, 15.9);
  snap = engine.getSnapshot();
  assert.equal(snap.history.length, historyBefore);
  assert.equal(snap.stats.lapsCounted, 3);

  // After the min lap interval a pass counts again, timed from the last lap.
  gatePass(engine, mhz, 18.0);
  snap = engine.getSnapshot();
  assert.equal(snap.history.length, historyBefore + 1);
  near(snap.history[0].lapS, passTime(18.0) - passTime(13.9));

  // A disabled slot's passes never enter history or speech.
  const ttsBefore = ttsCues(cues).length;
  gatePass(engine, 5806, 22.0);
  gatePass(engine, 5806, 26.0);
  snap = engine.getSnapshot();
  assert.equal(snap.history.length, historyBefore + 1);
  assert.equal(ttsCues(cues).length, ttsBefore);

  // Unrelated frequencies and failed readings are ignored safely.
  gatePass(engine, 5917, 30.0);
  record(engine, [{ t: 31, filt: NaN, mhz: 5658 }]);
  record(engine, []);
  engine.handleRecord(null);
  snap = engine.getSnapshot();
  assert.equal(snap.history.length, historyBefore + 1);
});

test("TTS modes control lap, personal best, start and countdown speech", () => {
  const run = mode => {
    const { engine, cues } = makeEngine({ tts: { mode } });
    connectWithData(engine, [5658]);
    engine.startSession();
    gatePass(engine, 5658, 1.0); // start
    gatePass(engine, 5658, 5.0); // lap 1, 4.0 s, best but not PB
    gatePass(engine, 5658, 8.9); // lap 2, 3.9 s, PB
    gatePass(engine, 5658, 13.0); // lap 3, 4.1 s, normal
    return { cues: cues.slice(), tts: ttsCues(cues), beeps: beepCues(cues) };
  };

  const off = run("off");
  assert.equal(off.tts.length, 0);
  assert.deepEqual(off.beeps.map(b => b.event), ["raceStart", "lap", "pb", "lap"]);

  const every = run("every");
  // "every" speaks each lap plainly; only "both" and "pb" add the PB phrase.
  assert.deepEqual(every.tts.map(c => c.text), [
    "Ready",
    "Pilot 1, started",
    "Pilot 1, lap 1, 4.0 seconds",
    "Pilot 1, lap 2, 3.9 seconds",
    "Pilot 1, lap 3, 4.1 seconds",
  ]);
  assert.deepEqual(every.tts.map(c => c.priority), ["normal", "normal", "normal", "high", "normal"]);
  // Every cue has a distinct dedupe key.
  assert.equal(new Set(every.tts.map(c => c.key)).size, every.tts.length);

  const pb = run("pb");
  assert.deepEqual(pb.tts.map(c => c.text), ["Pilot 1, lap 2, 3.9 seconds, personal best"]);
  assert.equal(pb.tts[0].priority, "high");
  assert.deepEqual(pb.beeps.map(b => b.event), ["raceStart", "lap", "pb", "lap"]);

  const both = run("both");
  assert.deepEqual(both.tts.map(c => c.text), [
    "Ready",
    "Pilot 1, started",
    "Pilot 1, lap 1, 4.0 seconds",
    "Pilot 1, lap 2, 3.9 seconds, personal best",
    "Pilot 1, lap 3, 4.1 seconds",
  ]);
});

test("race mode runs a 3-2-1-GO countdown, ignores passes before GO and ends when all enabled pilots finish", () => {
  const { engine, cues, clock } = makeEngine({ race: { mode: "race", laps: 2 }, tts: { mode: "both" } });
  connectWithData(engine);

  let snap = engine.startSession();
  assert.equal(snap.race.status, "countdown");
  assert.equal(snap.race.countdown, 3);
  assert.ok(ttsCues(cues).some(c => c.text === "Racers, arm your quads. Best of 2 laps. Your timer starts on your first pass."));
  assert.equal(snap.race.mode, "race");
  assert.equal(snap.pilots[0].status, "grid");
  assert.equal(snap.pilots[4].status, "disabled");
   assert.deepEqual(ttsCues(cues).map(c => c.text), [
     "Racers, arm your quads. Best of 2 laps. Your timer starts on your first pass.",
     "Three",
   ]);
  assert.equal(engine.nowChip() !== null, true);

  // A gate pass during the countdown must not count.
  gatePass(engine, 5658, 1.0);
  assert.equal(engine.getSnapshot().history.length, 0);

  clock.advance(1000);
  snap = engine.getSnapshot();
  assert.equal(snap.race.countdown, 2);
  assert.deepEqual(ttsCues(cues).map(c => c.text).slice(-2), ["Three", "Two"]);

  clock.advance(1000);
  snap = engine.getSnapshot();
  assert.equal(snap.race.countdown, 1);
   assert.deepEqual(ttsCues(cues).map(c => c.text).slice(-1), ["One"]);

  clock.advance(1000);
  snap = engine.getSnapshot();
  assert.equal(snap.race.status, "running");
  assert.equal(snap.race.countdown, null);
  assert.equal(snap.pilots[0].status, "waiting");
    assert.deepEqual(ttsCues(cues).map(c => c.text).slice(-4), ["Three", "Two", "One", "Go"]);
   assert.equal(beepCues(cues).at(-1).event, "raceStart");
   const goT = engine.session.goT;
   assert.equal(goT, null, "race timer waits for first accepted pilot pass");

  // Pilot 0 (5658): holeshot, then a 3.2 s lap and a slower 3.3 s lap to win.
  const p0 = [5.0, 8.2, 11.5];
   assert.equal(engine.session.goT, null);
   gatePass(engine, 5658, p0[0]);
   const firstPassT = passTime(p0[0]);
  near(engine.session.goT, firstPassT, 0.02);
  snap = engine.getSnapshot();
  assert.equal(snap.history.length, 0);
  assert.equal(snap.pilots[0].status, "racing");
  near(snap.pilots[0].lastLapS, 0, 1);
  assert.equal(snap.pilots[0].currentLap, 1);
  assert.equal(snap.pilots[0].elapsedS !== null, true);

  gatePass(engine, 5658, p0[1]);
  snap = engine.getSnapshot();
  assert.equal(snap.history.length, 1);
  near(snap.history[0].lapS, 3.2);
  assert.equal(snap.history[0].pb, false);
  assert.equal(snap.pilots[0].currentLap, 2);
  assert.equal(snap.pilots[0].isLeader, true);
  assert.equal(ttsCues(cues).at(-1).text, "Pilot 1, lap 1, 3.2 seconds");

  gatePass(engine, 5658, p0[2]);
  snap = engine.getSnapshot();
  assert.equal(snap.race.status, "running", "race waits for the other enabled pilots");
  assert.equal(snap.pilots[0].status, "finished");
  assert.equal(snap.pilots[0].finished, true);
  assert.equal(snap.race.winnerSlot, null);
   near(snap.pilots[0].totalS, passTime(p0[2]) - firstPassT);
  assert.equal(snap.pilots[0].elapsedS, snap.pilots[0].totalS);
  assert.equal(snap.pilots[0].currentLap, 2);
  near(snap.history[0].lapS, 3.3);
  assert.equal(snap.history[0].pb, false);
  assert.match(ttsCues(cues).at(-1).text, /^Pilot 1, lap 2, 3\.3 seconds, finished, total 6\.5 seconds$/);
  assert.equal(beepCues(cues).at(-1).event, "lap");

  // Pilot 1, 2 and 3 each finish two laps at the same cadence, slightly later.
  for (let i = 1; i < 4; i++) {
    const mhz = engine.getConfig().pilots[i].mhz;
    const base = 5.0 + i * 0.6;
    gatePass(engine, mhz, base);
    gatePass(engine, mhz, base + 3.2);
    gatePass(engine, mhz, base + 6.4);
  }
  snap = engine.getSnapshot();
  assert.equal(snap.race.status, "finished");
  assert.equal(snap.race.endedManually, false);
  assert.equal(snap.race.winnerSlot, 0);
  assert.equal(snap.race.leaderSlot, 0);
  assert.equal(snap.pilots.every(p => !p.enabled || p.status === "finished"), true);
  assert.deepEqual(snap.pilots.filter(p => p.enabled).map(p => p.position), [1, 2, 3, 4]);
  assert.equal(snap.stats.sessionsCompleted, 1);
  assert.equal(snap.stats.lapsCounted, 8);
  assert.equal(snap.history.length, 8);
  assert.equal(beepCues(cues).at(-1).event, "raceEnd");
  near(snap.race.raceElapsedS, passTime(5.0 + 3 * 0.6 + 6.4) - firstPassT);
  assert.equal(clock.pendingTimers(), 0);

  // Reset keeps history and statistics for the next session.
  snap = engine.resetSession();
  assert.equal(snap.race.status, "idle");
  assert.equal(snap.race.hasSession, false);
  assert.equal(snap.race.sessionId, 0);
  assert.equal(snap.history.length, 8);
  assert.equal(snap.stats.sessionsStarted, 1);
  assert.equal(snap.stats.sessionsCompleted, 1);
  assert.deepEqual(snap.pilots.map(p => p.currentLap), Array(8).fill(0));
});

test("eight pilots are tracked independently in one race", () => {
  const pilots = Array.from({ length: 8 }, (_, i) => ({
    name: `Racer ${i + 1}`,
    mhz: 5658 + i * 37,
    enabled: true,
  }));
  const clock = new FakeClock();
  const second = makeEngine({ pilots, race: { mode: "race", laps: 1 }, tts: { mode: "off" } }, { clock });
  connectWithData(second.engine);
  second.engine.startSession();
  clock.advance(3000);
  assert.equal(second.engine.getSnapshot().race.status, "running");

  for (let i = 0; i < 8; i++) {
    const mhz = pilots[i].mhz;
    const t0 = 5.0 + i * 0.3;
    gatePass(second.engine, mhz, t0); // holeshot
    gatePass(second.engine, mhz, t0 + 3.2); // lap 1 of 1, finishes
  }
  const snap = second.engine.getSnapshot();
  assert.equal(snap.race.status, "finished");
  assert.equal(snap.pilots.length, 8);
  assert.equal(snap.pilots.every(p => p.finished && p.status === "finished"), true);
  assert.deepEqual(snap.pilots.map(p => p.position), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(snap.race.winnerSlot, 0);
  assert.equal(snap.history.length, 8);
  assert.equal(snap.stats.lapsCounted, 8);
  assert.equal(snap.enabledPilots.length, 8);
  assert.equal(snap.activePilots.length, 8);
  assert.equal(second.cues.filter(c => c.type === "tts").length, 0);
  assert.equal(second.cues.filter(c => c.type === "beep" && c.event === "raceEnd").length, 1);
});

test("manual end and reset behave for running, countdown and practice sessions", () => {
  const { engine, cues, clock } = makeEngine({ race: { mode: "race", laps: 3 }, tts: { mode: "off" } });
  connectWithData(engine);

  // Stop during countdown returns to idle without recording a finished session.
  engine.startSession();
  assert.equal(engine.getSnapshot().race.status, "countdown");
  let snap = engine.endSession();
  assert.equal(snap.race.status, "idle");
  assert.equal(snap.race.hasSession, false);
  assert.equal(snap.stats.sessionsStarted, 1);
  assert.equal(snap.stats.sessionsCompleted, 0);
  assert.equal(clock.pendingTimers(), 0);
  clock.advance(5000);
  assert.equal(engine.getSnapshot().race.status, "idle");

  // Running race ended by the operator keeps times and marks it manual.
  engine.startSession();
  clock.advance(3000);
  assert.equal(engine.getSnapshot().race.status, "running");
  gatePass(engine, 5658, 5.0);
  gatePass(engine, 5658, 9.0);
  engine.endSession();
  snap = engine.getSnapshot();
  assert.equal(snap.race.status, "finished");
  assert.equal(snap.race.endedManually, true);
  assert.equal(snap.race.winnerSlot, 0);
  assert.equal(snap.pilots[0].status, "done");
  assert.ok(snap.pilots[0].elapsedS > 0);
  assert.ok(snap.race.raceElapsedS > 0);
  assert.equal(snap.stats.sessionsCompleted, 1);
  assert.equal(beepCues(cues).at(-1).event, "raceEnd");
  // Ending again is a no-op.
  const id = snap.race.sessionId;
  snap = engine.endSession();
  assert.equal(snap.stats.sessionsCompleted, 1);
  assert.equal(snap.race.sessionId, id);
});

test("clock anchoring keeps laps monotonic across receiver restarts and cable reconnects", () => {
  const { engine, clock } = makeEngine({ tts: { mode: "off" } });
  connectWithData(engine, [5658]);
  engine.startSession();
  gatePass(engine, 5658, 1.0); // start at unified 1.11
  gatePass(engine, 5658, 5.0); // lap 1 at unified 5.11, lapS 4.0
  let snap = engine.getSnapshot();
  near(snap.history[0].lapS, 4.0);
  const lastUnifiedBefore = engine._lastUnifiedT;
  assert.ok(lastUnifiedBefore > 5.3);

  // Receiver restarts (record.reset) after a 500 ms host gap and a clock near 0.
  const chipBeforeReset = engine.nowChip();
  clock.advance(500);
  record(engine, [{ t: 0.1, filt: 0, mhz: 5658 }], { reset: true });
  assert.ok(engine.nowChip() >= chipBeforeReset, "anchored clock never jumps backwards");
  near(engine.nowChip(), chipBeforeReset + 0.5, 0.06);
  assert.ok(engine._epochOffset > 5);

  // Baseline the detector at the restarted raw clock, then a pass at raw 3.0.
  baseline(engine, 5658, 0.14, 3);
  gatePass(engine, 5658, 3.0);
  snap = engine.getSnapshot();
  assert.equal(snap.history.length, 2);
  // Unified pass time is raw 3.11 + offset (5.4 + 0.5 - 0.1 = 5.8) = 8.91; last was 5.11.
  near(snap.history[0].lapS, 3.8, 0.03);

  // Cable reconnect where the receiver kept running: no new anchor.
  const offsetBefore = engine._epochOffset;
  const rawBefore = engine._lastRawT;
  engine.setReceiverState({ mode: "serial", status: "connected", connected: true, connectionId: 2, path: "COM9" });
  baseline(engine, 5658, rawBefore + 1, 3);
  assert.equal(engine._epochOffset, offsetBefore);
  assert.ok(engine._lastUnifiedT > rawBefore + 1);

  // Cable reconnect where the receiver restarted: raw clock is far behind.
  engine.setReceiverState({ mode: "serial", status: "disconnected", connected: false, connectionId: 2, path: "COM9" });
  const chipBeforeRestart = engine.nowChip();
  engine.setReceiverState({ mode: "serial", status: "connected", connected: true, connectionId: 3, path: "COM9" });
  baseline(engine, 5658, 0.05, 3);
  assert.ok(engine.nowChip() >= chipBeforeRestart - 1e-6);
  assert.ok(engine._epochOffset > offsetBefore);
  assert.ok(engine._lastUnifiedT >= lastUnifiedBefore);
});

test("config updates persist and lock pilot/race shape while a session is active", () => {
  const { engine, store, filePath, channelsChanged } = makeEngine();
  connectWithData(engine);
  engine.startSession();
  const base = engine.getConfig();

  // Names and non-shape settings stay editable while running.
  const renamed = base.pilots.map((p, i) => (i === 1 ? { ...p, name: "Turner" } : p));
  engine.updateConfig({ pilots: renamed, overlay: { scale: 1.25 } });
  assert.equal(engine.getConfig().pilots[1].name, "Turner");
  assert.equal(engine.getConfig().overlay.scale, 1.25);
  assert.equal(JSON.parse(storeText(filePath)).pilots[1].name, "Turner");

  // Channel, enable flag, mode and laps are locked. 5621 MHz is free in the defaults.
  assert.throws(
    () => engine.updateConfig({ pilots: renamed.map((p, i) => (i === 0 ? { ...p, mhz: 5621 } : p)) }),
    err => err instanceof EngineError && err.statusCode === 409 && /Stop the session/.test(err.message),
  );
  assert.throws(
    () => engine.updateConfig({ pilots: renamed.map((p, i) => (i === 0 ? { ...p, enabled: false } : p)) }),
    /Stop the session/,
  );
  assert.throws(() => engine.updateConfig({ race: { mode: "race" } }), /Stop the session/);
  assert.throws(() => engine.updateConfig({ race: { laps: 5 } }), /Stop the session/);
  // Sensitivity and min lap are not locked by the engine.
  engine.updateConfig({ race: { sensitivity: "high", minLapS: 4 } });
  assert.equal(engine.getConfig().race.sensitivity, "high");
  assert.equal(engine.getConfig().race.minLapS, 4);
  assert.equal(engine.getConfig().race.laps, 3);

  // Invalid patches are rejected without touching the saved config.
  assert.throws(() => engine.updateConfig({ race: { laps: 99 } }));
  assert.equal(engine.getConfig().race.laps, 3);

  // After the session ends the channel change is accepted and emits channelsChanged.
  engine.endSession();
  const enabledBefore = channelsChanged.length;
  const moved = engine.getConfig().pilots.map((p, i) => (i === 0 ? { ...p, mhz: 5621 } : i === 7 ? { ...p, mhz: 5658 } : p));
  engine.updateConfig({ pilots: moved });
  assert.equal(engine.getConfig().pilots[0].mhz, 5621);
  assert.equal(channelsChanged.length, enabledBefore + 1);

  // Changing race shape while finished clears the old session results on screen.
  assert.equal(engine.getSnapshot().race.status, "finished");
  engine.updateConfig({ race: { laps: 5 } });
  const snap = engine.getSnapshot();
  assert.equal(snap.race.status, "idle");
  assert.equal(snap.race.hasSession, false);
  assert.equal(snap.settings.race.laps, 5);
  assert.equal(JSON.parse(storeText(filePath)).race.laps, 5);
});

function storeText(filePath) {
  return fs.readFileSync(filePath, "utf8");
}

test("history clearing and stats reset are blocked during a session and work afterwards", () => {
  const { engine, clock } = makeEngine({ tts: { mode: "off" } });
  connectWithData(engine, [5658]);
  engine.startSession();
  gatePass(engine, 5658, 1.0);
  gatePass(engine, 5658, 5.0);
  gatePass(engine, 5658, 9.0);
  assert.equal(engine.getSnapshot().history.length, 2);
  assert.throws(() => engine.clearLapHistory(), /End or reset the active session/);
  assert.throws(() => engine.resetStats(), /End or reset the active session/);
  assert.equal(engine.getSnapshot().history.length, 2);

  // Reset works mid-session.
  let snap = engine.resetSession();
  assert.equal(snap.race.status, "idle");
  assert.equal(snap.race.hasSession, false);
  assert.equal(snap.history.length, 2);

  // Clear history keeps statistics.
  snap = engine.clearLapHistory();
  assert.equal(snap.history.length, 0);
  assert.equal(snap.stats.lapsCounted, 2);
  assert.equal(snap.stats.sessionsStarted, 1);

  // Reset stats zeroes everything and clears detection hold.
  clock.advance(500);
  snap = engine.resetStats();
  assert.equal(snap.history.length, 0);
  assert.deepEqual(snap.stats, { sessionsStarted: 0, sessionsCompleted: 0, lapsCounted: 0, personalBests: 0 });
  assert.deepEqual(snap.activePilots, []);
});

test("receiver connect and disconnect cues fire once per transition", () => {
  const { engine, cues } = makeEngine();
  engine.setReceiverState({ connected: true, status: "connected", connectionId: 1, path: "COM9" });
  assert.deepEqual(beepCues(cues), []);
  engine.setReceiverState({ connected: false, status: "disconnected", connectionId: 1 });
  assert.deepEqual(beepCues(cues).map(c => c.event), ["receiverDisconnect"]);
  engine.setReceiverState({ connected: true, status: "connected", connectionId: 2, path: "COM9" });
  assert.deepEqual(beepCues(cues).map(c => c.event), ["receiverDisconnect", "receiverReconnect"]);
  engine.setReceiverState({ connected: true, status: "connected", connectionId: 2, path: "COM9" });
  assert.equal(beepCues(cues).length, 2);
  engine.setReceiverState({ connected: false, status: "disconnected", connectionId: 2 });
  engine.setReceiverState({ connected: false, status: "disconnected", connectionId: 2 });
  assert.equal(beepCues(cues).filter(c => c.event === "receiverDisconnect").length, 2);
});

test("pilot activity is detected from gate signal and expires after the hold window", () => {
  const { engine, clock } = makeEngine();
  connectWithData(engine, [5658, 5695]);
  assert.deepEqual(engine.getSnapshot().activePilots, []);

  gatePass(engine, 5695, 1.0);
  let snap = engine.getSnapshot();
  assert.deepEqual(snap.activePilots, [1]);
  assert.equal(snap.pilots[1].active, true);
  assert.equal(snap.pilots[1].status, "ready");
  assert.ok(snap.pilots[1].lastActivityAt);
  assert.ok(snap.pilots[1].signalDb !== null);

  clock.advance(29_000);
  assert.deepEqual(engine.getSnapshot().activePilots, [1]);
  clock.advance(2_000);
  assert.deepEqual(engine.getSnapshot().activePilots, []);
  assert.equal(engine.getSnapshot().pilots[1].active, false);
});

test("a transmitter left sitting at the gate parks the floor and counts no laps", () => {
  const { engine, clock } = makeEngine({ race: { minLapS: 1 } });
  connectWithData(engine, [5658]);
  engine.startSession();
  const STEP = 0.02;

  // Switch a transmitter on next to the receiver and leave it there. The
  // detector sees one long rise, then absorbs the level as the new room floor
  // (the park reset in the shared detector), so the reading collapses to about
  // zero above the floor and no lap is ever produced. This is the behaviour a
  // stationary transmitter produces, and it is deliberate: a quad parked at the
  // gate must not be timed as a pass.
  let t = 0.08;
  for (let i = 0; i < 600; i++) record(engine, [{ t: t + i * STEP, filt: 38, mhz: 5658 }]);
  t += 600 * STEP;

  const parked = engine.getSnapshot().pilots[0];
  assert.equal(parked.signalDb, 0, "nothing is left above the floor");
  assert.equal(parked.signalDbAbs, 38, "the absolute level is still high");
  assert.equal(parked.floorDb, 38, "the floor has climbed onto the signal");
  assert.equal(engine.getSnapshot().history.length, 0);
  assert.equal(parked.lapsCompleted, 0);

  // A quad sweeping past the gate is a rise and a fall above that floor: the
  // first pass starts the lap clock and the second one completes lap 1.
  const bump = (startT) => {
    for (let i = 0; i < 13; i++) record(engine, [{ t: startT + i * STEP, filt: 64, mhz: 5658 }]);
    for (let i = 1; i <= 8; i++) record(engine, [{ t: startT + 12 * STEP + i * STEP, filt: 38, mhz: 5658 }]);
    return startT + 12 * STEP + 8 * STEP;
  };
  t = bump(t + 0.5);
  t = bump(t + 1.5);
  clock.advance(120);

  const after = engine.getSnapshot();
  assert.equal(after.history.length, 1, "a pass through the gate counts one lap");
  assert.equal(after.pilots[0].lapsCompleted, 1);
  assert.ok(after.pilots[0].lastLapS > 1.4 && after.pilots[0].lastLapS < 2.4, `lap time ${after.pilots[0].lastLapS}`);
});

test("spokenSeconds formats seconds and minutes", () => {
  assert.equal(spokenSeconds(59.98), "60.0 seconds");
  assert.equal(spokenSeconds(60), "1 minute 0.0 seconds");
  assert.equal(spokenSeconds(125.25), "2 minutes 5.3 seconds");
  assert.equal(spokenSeconds(NaN), "0.0 seconds");
});
