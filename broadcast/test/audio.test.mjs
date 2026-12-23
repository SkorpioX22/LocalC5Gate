import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { BEEP_PATTERNS, TtsService, BeepService, patternWav, toneWav } from "../src/audio.js";
import { tempDir, waitFor } from "./helpers/harness.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKERS = path.join(HERE, "..", "workers");
const flush = () => new Promise(resolve => setImmediate(resolve));

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.writes = [];
  child.exitCode = null;
  const originalWrite = child.stdin.write.bind(child.stdin);
  child.stdin.write = (chunk, enc, cb) => {
    child.writes.push(String(chunk));
    return originalWrite(chunk, enc, cb);
  };
  child.stdin.end = () => {
    queueMicrotask(() => {
      if (child.exitCode === null) {
        child.exitCode = 0;
        child.emit("exit", 0, null);
      }
    });
  };
  child.kill = () => {
    if (child.exitCode === null) {
      child.exitCode = null;
      child.emit("exit", null, "SIGTERM");
    }
  };
  return child;
}

function spawnHarness() {
  const spawned = [];
  const spawnFn = (command, args, options) => {
    const child = fakeChild();
    spawned.push({ command, args, options, child });
    return child;
  };
  return { spawned, spawnFn };
}

const say = (child, obj) => child.stdout.write(JSON.stringify(obj) + "\n");

function decodeVoiceLine(line) {
  assert.ok(line.endsWith("\n"));
  const [id, voiceB64, textB64, rate, volume] = line.slice(0, -1).split("\t");
  return {
    id,
    voice: Buffer.from(voiceB64, "base64").toString("utf8"),
    text: Buffer.from(textB64, "base64").toString("utf8"),
    rate: Number(rate),
    volume: Number(volume),
  };
}

const READY_VOICES = [
  { name: "Microsoft Zira Desktop", culture: "en-US", gender: "Female" },
  { name: "Microsoft David Desktop", culture: "en-US", gender: "Male" },
];

test("TtsService starts PowerShell with the worker path and reports unavailable without it", () => {
  const noPath = new TtsService({ workerPath: "", logger: null });
  noPath.start();
  assert.equal(noPath.getStatus().ready, false);
  assert.equal(noPath.getStatus().available, false);
  assert.match(noPath.getStatus().error, /worker path is not set/);
  assert.equal(noPath.speak("hello"), false);

  const throwing = new TtsService({
    workerPath: "tts.ps1",
    spawnFn: () => { throw new Error("powershell.exe not found"); },
    logger: null,
  });
  throwing.start();
  assert.equal(throwing.getStatus().ready, false);
  assert.match(throwing.getStatus().error, /powershell\.exe not found/);
  assert.equal(throwing.speak("hello"), false);

  const { spawned, spawnFn } = spawnHarness();
  const tts = new TtsService({ workerPath: "C:/workers/tts.ps1", spawnFn, logger: null });
  tts.start();
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].command, "powershell.exe");
  assert.deepEqual(spawned[0].args.slice(-2), ["-File", "C:/workers/tts.ps1"]);
  assert.ok(spawned[0].args.includes("-NoProfile"));
  assert.ok(spawned[0].args.includes("-NonInteractive"));
  assert.equal(spawned[0].options.windowsHide, true);
  assert.equal(spawned[0].options.stdio[0], "pipe");
  // Calling start again while running does not spawn a second worker.
  tts.start();
  assert.equal(spawned.length, 1);
});

test("TtsService accepts an alternate local worker command and arguments", async () => {
  const { spawned, spawnFn } = spawnHarness();
  const tts = new TtsService({
    workerPath: "tts_kokoro.py",
    workerArguments: ["tts_kokoro.py", "model.onnx", "voices.bin"],
    command: "python.exe",
    spawnFn,
    logger: null,
  });
  tts.start();
  assert.equal(spawned[0].command, "python.exe");
  assert.deepEqual(spawned[0].args, ["tts_kokoro.py", "model.onnx", "voices.bin"]);
  await tts.stop();
});

test("TtsService handles the ready handshake, voices and default voice across split lines", async () => {
  const { spawned, spawnFn } = spawnHarness();
  const changes = [];
  const tts = new TtsService({ workerPath: "tts.ps1", spawnFn, logger: null, onChange: () => changes.push(tts.getStatus().ready) });
  tts.start();
  const child = spawned[0].child;
  const line = JSON.stringify({ event: "ready", voices: READY_VOICES, default: "Microsoft Zira Desktop" }) + "\n";
  child.stdout.write(line.slice(0, 17));
  await flush();
  assert.equal(tts.getStatus().ready, false);
  child.stdout.write(line.slice(17));
  await flush();
  const st = tts.getStatus();
  assert.equal(st.ready, true);
  assert.equal(st.available, true);
  assert.equal(st.error, "");
  assert.equal(st.defaultVoice, "Microsoft Zira Desktop");
  assert.deepEqual(st.voices, READY_VOICES);
  assert.equal(st.speaking, false);
  assert.equal(st.queued, 0);
  assert.equal(changes.length, 1);

  // getStatus returns defensive copies.
  const copy = tts.getStatus();
  copy.voices.push({ name: "fake" });
  assert.equal(tts.getStatus().voices.length, 2);
  // Unknown JSON lines are ignored without throwing.
  child.stdout.write("not json\n");
  child.stdout.write("{}\n");
  await flush();
  assert.equal(tts.getStatus().ready, true);
  await tts.stop();
});

test("TtsService speaks one utterance at a time, prioritizes high priority and dedupes keys", async () => {
  const { spawned, spawnFn } = spawnHarness();
  const tts = new TtsService({ workerPath: "tts.ps1", spawnFn, logger: null });
  tts.start();
  const child = spawned[0].child;
  assert.equal(tts.speak("too early"), false, "nothing is queued before ready");
  say(child, { event: "ready", voices: READY_VOICES, default: "Microsoft Zira Desktop" });
  await flush();

  assert.equal(tts.speak("Lap one", { key: "lap-1", voice: "Microsoft David Desktop", rate: 2, volume: 70 }), true);
  assert.equal(tts.getStatus().speaking, true);
  assert.equal(tts.getStatus().current.text, "Lap one");
  assert.equal(tts.getStatus().queued, 0);
  assert.equal(child.writes.length, 1);
  const first = decodeVoiceLine(child.writes[0]);
  assert.equal(first.id, "1");
  assert.equal(first.text, "Lap one");
  assert.equal(first.voice, "Microsoft David Desktop");
  assert.equal(first.rate, 2);
  assert.equal(first.volume, 70);

  // Duplicate key while still inside the dedupe window is dropped.
  assert.equal(tts.speak("Lap one", { key: "lap-1" }), false);
  // A different key is accepted and waits behind the current utterance.
  assert.equal(tts.speak("  Lap   two  ", { key: "lap-2", voice: "Not Installed", rate: 99, volume: 500 }), true);
  // High priority inserts ahead of already-queued normal items, keeping FIFO among high items.
  assert.equal(tts.speak("PB!", { key: "pb-1", priority: "high" }), true);
  assert.equal(tts.speak("Finish!", { key: "finish-1", priority: "high" }), true);
  assert.equal(tts.getStatus().queued, 3);
  assert.equal(child.writes.length, 1, "queued items are not written until the worker replies");

  // An empty or whitespace-only text is refused and does not consume the key.
  assert.equal(tts.speak("   "), false);
  assert.equal(tts.speak(null), false);

  // Worker finishes "Lap one": PB jumps ahead of "Lap two".
  say(child, { id: 1, ok: true });
  await flush();
  assert.equal(child.writes.length, 2);
  const second = decodeVoiceLine(child.writes[1]);
  assert.equal(second.text, "PB!");
  assert.equal(tts.getStatus().current.text, "PB!");
  assert.equal(tts.getStatus().current.priority, "high");
  assert.equal(tts.getStatus().queued, 2);

  say(child, { id: 3, ok: true });
  await flush();
  const third = decodeVoiceLine(child.writes[2]);
  assert.equal(third.id, "4");
  assert.equal(third.text, "Finish!");
  assert.equal(tts.getStatus().queued, 1);

  say(child, { id: 4, ok: true });
  await flush();
  const fourth = decodeVoiceLine(child.writes[3]);
  assert.equal(fourth.id, "2");
  assert.equal(fourth.text, "Lap two", "text is whitespace-normalized before speaking");
  assert.equal(fourth.voice, "", "an uninstalled voice falls back to the default");
  assert.equal(fourth.rate, 10, "rate is clamped to 10");
  assert.equal(fourth.volume, 100, "volume is clamped to 100");
  assert.equal(tts.getStatus().queued, 0);

  say(child, { id: 2, ok: true });
  await flush();
  assert.equal(tts.getStatus().speaking, false);
  assert.equal(tts.getStatus().current, null);
  assert.equal(tts.getStatus().queued, 0);

  // After the first utterance the same key is still deduped inside the window.
  assert.equal(tts.speak("Lap one", { key: "lap-1" }), false);
  // A message for a stale id does not clear the active utterance.
  assert.equal(tts.speak("Next", { key: "next" }), true);
  say(child, { id: 99, ok: true });
  await flush();
  assert.equal(tts.getStatus().current.text, "Next");
  say(child, { id: 5, ok: true });
  await flush();
  assert.equal(tts.getStatus().current, null);
  await tts.stop();
});

test("TtsService dedupe window expires, queue caps drop normal items and speech errors continue", async () => {
  const { spawned, spawnFn } = spawnHarness();
  const errors = [];
  const tts = new TtsService({ workerPath: "tts.ps1", spawnFn, logger: null, dedupeWindowMs: 30, maxQueue: 3 });
  tts.on("speechError", m => errors.push(m));
  tts.start();
  const child = spawned[0].child;
  say(child, { event: "ready", voices: READY_VOICES, default: "Microsoft David Desktop" });
  await flush();

  assert.equal(tts.speak("A", { key: "k" }), true);
  assert.equal(tts.speak("A", { key: "k" }), false);
  await new Promise(resolve => setTimeout(resolve, 45));
  // Key expired after 30 ms, so the same key is accepted and queued behind the current item.
  assert.equal(tts.speak("A again", { key: "k" }), true);
  assert.equal(tts.getStatus().queued, 1);
  // No key means no dedupe.
  assert.equal(tts.speak("B1"), true);
  assert.equal(tts.speak("B2"), true);
  assert.equal(tts.getStatus().queued, 3);
  // Queue is full (maxQueue 3): another normal item drops the oldest normal ("A again").
  assert.equal(tts.speak("C"), true);
  assert.equal(tts.getStatus().queued, 3);
  say(child, { id: 1, ok: true });
  await flush();
  assert.equal(tts.getStatus().current.text, "B1");

  // A failed utterance reports the error, clears current and moves on.
  say(child, { id: 3, ok: false, error: "voice failed" });
  await flush();
  assert.deepEqual(errors, ["voice failed"]);
  assert.equal(tts.getStatus().lastError, "voice failed");
  assert.equal(tts.getStatus().ready, true);
  assert.equal(tts.getStatus().current.text, "B2");
  say(child, { id: 4, ok: true });
  await flush();
  assert.equal(tts.getStatus().current.text, "C");
  say(child, { id: 5, ok: true });
  await flush();
  assert.equal(tts.getStatus().current, null);
  assert.equal(tts.getStatus().lastError, "voice failed", "last error stays visible");
  await tts.stop();
});

test("TtsService handles fatal events and worker exits", async () => {
  // Fatal event during startup.
  const a = spawnHarness();
  const ttsA = new TtsService({ workerPath: "tts.ps1", spawnFn: a.spawnFn, logger: null });
  ttsA.start();
  say(a.spawned[0].child, { event: "fatal", error: "No speech voices are installed" });
  await flush();
  let st = ttsA.getStatus();
  assert.equal(st.ready, false);
  assert.equal(st.available, false);
  assert.match(st.error, /Windows speech unavailable: No speech voices are installed/);
  assert.equal(ttsA.speak("hello"), false);
  await ttsA.stop();

  // Worker crashes while speaking: queued speech is dropped and the error surfaces.
  const b = spawnHarness();
  const ttsB = new TtsService({ workerPath: "tts.ps1", spawnFn: b.spawnFn, logger: null });
  ttsB.start();
  const child = b.spawned[0].child;
  say(child, { event: "ready", voices: [], default: "" });
  await flush();
  ttsB.speak("First");
  ttsB.speak("Second");
  child.stderr.write("PS error: speech engine crashed\n");
  await flush();
  child.exitCode = 1;
  child.emit("exit", 1, null);
  await flush();
  st = ttsB.getStatus();
  assert.equal(st.ready, false);
  assert.equal(st.available, false);
  assert.equal(st.speaking, false);
  assert.equal(st.queued, 0);
  assert.equal(st.current, null);
  assert.match(st.error, /Speech worker stopped \(exit 1\): PS error: speech engine crashed/);
  assert.match(st.lastError, /Speech worker stopped/);
  // A restart creates a fresh worker.
  const before = b.spawned.length;
  ttsB.start();
  assert.equal(b.spawned.length, before + 1);
  await ttsB.stop();
});

test("TtsService stop clears the queue, sends quit and waits for exit", async () => {
  const { spawned, spawnFn } = spawnHarness();
  const tts = new TtsService({ workerPath: "tts.ps1", spawnFn, logger: null });
  tts.start();
  const child = spawned[0].child;
  say(child, { event: "ready", voices: READY_VOICES, default: "Microsoft David Desktop" });
  await flush();
  tts.speak("One");
  tts.speak("Two");
  assert.equal(tts.getStatus().queued, 1);
  await tts.stop();
  assert.equal(child.writes.includes("quit\n"), true);
  assert.equal(tts.getStatus().ready, false);
  assert.equal(tts.getStatus().queued, 0);
});

test("toneWav writes a mono 16-bit 44.1 kHz square-wave WAV with fades and strong bounded amplitude", () => {
  const wav = toneWav({ frequency: 1000, durationMs: 100, volume: 100 });
  const samples = Math.round(44.1 * 100);
  assert.equal(wav.length, 44 + samples * 2);
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.readUInt32LE(4), 36 + samples * 2);
  assert.equal(wav.toString("ascii", 8, 12), "WAVE");
  assert.equal(wav.toString("ascii", 12, 16), "fmt ");
  assert.equal(wav.readUInt32LE(16), 16);
  assert.equal(wav.readUInt16LE(20), 1);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 44100);
  assert.equal(wav.readUInt32LE(28), 88200);
  assert.equal(wav.readUInt16LE(32), 2);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.toString("ascii", 36, 40), "data");
  assert.equal(wav.readUInt32LE(40), samples * 2);

  let min = 0;
  let max = 0;
  for (let i = 0; i < samples; i++) {
    const v = wav.readInt16LE(44 + i * 2);
    if (v < min) min = v;
    if (v > max) max = v;
  }
  assert.equal(wav.readInt16LE(44), 0, "attack starts at silence");
  assert.equal(wav.readInt16LE(44 + (samples - 1) * 2), 0, "release ends at silence");
  assert.ok(max > 0.78 * 32767, `peak ${max} should be near 0.82 full scale`);
  assert.ok(max < 0.84 * 32767, `peak ${max} should stay below 0.84 full scale`);
  assert.ok(min < -0.78 * 32767);
  assert.ok(Math.abs(max + min) < 20, `square wave should be balanced, got ${min}..${max}`);

  // Volume scales the amplitude; zero volume is silent.
  const half = toneWav({ frequency: 1000, durationMs: 100, volume: 50 });
  let halfMax = 0;
  for (let i = 0; i < samples; i++) halfMax = Math.max(halfMax, half.readInt16LE(44 + i * 2));
  assert.ok(halfMax < max * 0.55 && halfMax > max * 0.45);
  const silent = toneWav({ frequency: 1000, durationMs: 100, volume: 0 });
  assert.equal(silent.length, wav.length);
  for (let i = 44; i < silent.length; i += 2) assert.equal(silent.readInt16LE(i), 0);

  // Inputs are clamped to sensible ranges and bad numbers fall back.
  const tiny = toneWav({ frequency: 1, durationMs: 1, volume: 900 });
  assert.equal(tiny.length, 44 + Math.round(44.1 * 20) * 2);
  const long = toneWav({ frequency: 99999, durationMs: 99999, volume: 5 });
  assert.equal(long.length, 44 + 88200 * 2);
  const fallback = toneWav({ frequency: "abc", durationMs: null, volume: "x" });
  assert.equal(fallback.length, 44 + Math.round(44.1 * 100) * 2);
});

test("patternWav combines distinct square-wave notes and silence into one valid WAV", () => {
  const wav = patternWav([
    { frequency: 500, durationMs: 100, gapMs: 50 },
    { frequency: 1000, durationMs: 200 },
  ], 75);
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.toString("ascii", 8, 12), "WAVE");
  assert.equal(wav.readUInt32LE(40), wav.length - 44);
  assert.equal(wav.length, 44 + Math.round(44100 * 0.35) * 2);
  const first = wav.readInt16LE(44 + Math.round(44100 * 0.02) * 2);
  assert.ok(Math.abs(first) > 14000, `note should be strong, got ${first}`);
  assert.equal(wav.readInt16LE(44 + Math.round(44100 * 0.125) * 2), 0, "gap should be silent");
});

test("BeepService prewarms event patterns before cue playback", async () => {
  const wavDir = path.join(tempDir("fpvgate-patterns-"), "tones");
  const beeps = new BeepService({ workerPath: "beep.ps1", wavDir, logger: null });
  await beeps.prewarm({
    volume: 75,
    events: Object.fromEntries(Object.keys(BEEP_PATTERNS).map(name => [name, { frequency: 880, durationMs: 100 }])),
  }, BEEP_PATTERNS);
  const files = fs.readdirSync(wavDir).sort();
  assert.equal(files.length, Object.keys(BEEP_PATTERNS).length);
  assert.ok(files.includes("pattern-raceStart-v75.wav"));
  assert.equal(fs.readFileSync(path.join(wavDir, "pattern-raceStart-v75.wav")).toString("ascii", 0, 4), "RIFF");
});

test("BeepService validates setup, prewarms tone files and plays through one worker", async () => {
  const wavDir = path.join(tempDir("fpvgate-beeps-"), "tones");
  const noDir = new BeepService({ workerPath: "beep.ps1", wavDir: "", logger: null });
  noDir.start();
  assert.match(noDir.getStatus().error, /tone folder is not set/);
  assert.equal(noDir.playTone({ frequency: 1000, durationMs: 80, volume: 35 }), false);

  const throwing = new BeepService({
    workerPath: "beep.ps1", wavDir,
    spawnFn: () => { throw new Error("cannot spawn"); },
    logger: null,
  });
  throwing.start();
  assert.match(throwing.getStatus().error, /cannot spawn/);
  assert.equal(throwing.getStatus().ready, false);

  const { spawned, spawnFn } = spawnHarness();
  const beeps = new BeepService({ workerPath: "beep.ps1", wavDir, spawnFn, logger: null, maxQueue: 2 });
  beeps.start();
  assert.equal(spawned.length, 1);
  assert.deepEqual(spawned[0].args.slice(-2), ["-File", "beep.ps1"]);
  assert.equal(beeps.getStatus().ready, false);
  assert.equal(beeps.playTone({ frequency: 1040, durationMs: 80, volume: 35, label: "lap" }), false, "not ready yet");

  const child = spawned[0].child;
  say(child, { event: "ready" });
  await flush();
  assert.equal(beeps.getStatus().ready, true);
  assert.equal(beeps.getStatus().available, true);
  assert.equal(beeps.getStatus().error, "");

  // Prewarm writes one WAV per configured event, with the expected tone data.
  const events = {
    lap: { enabled: true, frequency: 1040, durationMs: 80 },
    pb: { enabled: true, frequency: 1480, durationMs: 130 },
    raceStart: { enabled: true, frequency: 880, durationMs: 160 },
    raceEnd: { enabled: true, frequency: 587, durationMs: 260 },
    receiverDisconnect: { enabled: true, frequency: 294, durationMs: 220 },
    receiverReconnect: { enabled: true, frequency: 784, durationMs: 120 },
  };
  await beeps.prewarm({ volume: 35, events });
  const files = fs.readdirSync(wavDir).sort();
  assert.equal(files.length, 6);
  assert.ok(files.includes("tone-1040Hz-80ms-v35.wav"));
  assert.ok(files.includes("tone-587Hz-260ms-v35.wav"));
  assert.deepEqual(fs.readFileSync(path.join(wavDir, "tone-1040Hz-80ms-v35.wav")), toneWav(events.lap));
  // Running prewarm again is a no-op.
  await beeps.prewarm({ volume: 35, events });
  assert.equal(fs.readdirSync(wavDir).length, 6);

  // Play tone: writes the base64 path of the prewarmed file and serializes playback.
  assert.equal(beeps.playTone({ frequency: 1040, durationMs: 80, volume: 35, label: "lap" }), true);
  assert.equal(beeps.getStatus().current, "lap");
  assert.equal(beeps.getStatus().queued, 0);
  assert.equal(child.writes.length, 1);
  assert.equal(child.writes[0].endsWith("\n"), true);
  const sentPath = Buffer.from(child.writes[0].trim(), "base64").toString("utf8");
  assert.equal(sentPath, path.join(wavDir, "tone-1040Hz-80ms-v35.wav"));

  // Queue cap 2: oldest waiting cue is dropped when a burst piles up.
  assert.equal(beeps.playTone({ frequency: 1480, durationMs: 130, volume: 35, label: "pb" }), true);
  assert.equal(beeps.playTone({ frequency: 880, durationMs: 160, volume: 35, label: "raceStart" }), true);
  assert.equal(beeps.playTone({ frequency: 587, durationMs: 260, volume: 35, label: "raceEnd" }), true);
  assert.equal(beeps.getStatus().queued, 2);
  assert.equal(child.writes.length, 1);

  // Result advances to the next queued cue.
  say(child, { ok: true });
  await flush();
  assert.equal(beeps.getStatus().lastPlayed, "lap");
  assert.ok(beeps.getStatus().lastPlayedAt);
  assert.equal(beeps.getStatus().current, "raceStart");
  assert.equal(beeps.getStatus().queued, 1);

  // Failure records the error but does not stop the next cue.
  say(child, { ok: false, error: "file missing" });
  await flush();
  assert.equal(beeps.getStatus().lastError, "file missing");
  assert.equal(beeps.getStatus().lastPlayed, "lap");
  assert.equal(beeps.getStatus().current, "raceEnd");
  assert.equal(beeps.getStatus().queued, 0);
  say(child, { ok: true });
  await flush();
  assert.equal(beeps.getStatus().lastPlayed, "raceEnd");
  assert.equal(beeps.getStatus().current, null);

  // A tone that was never prewarmed is generated lazily; parameters are clamped.
  assert.equal(beeps.playTone({ frequency: 50, durationMs: 5000, volume: 35, label: "custom" }), true);
  const lazyPath = Buffer.from(child.writes.at(-1).trim(), "base64").toString("utf8");
  assert.equal(path.basename(lazyPath), "tone-200Hz-600ms-v35.wav");
  assert.ok(fs.existsSync(lazyPath));
  // Volume 0 is silence and is never queued.
  const writesBefore = child.writes.length;
  assert.equal(beeps.playTone({ frequency: 1040, durationMs: 80, volume: 0, label: "silent" }), false);
  assert.equal(child.writes.length, writesBefore);
  say(child, { ok: true });
  await flush();
  assert.equal(beeps.getStatus().lastPlayed, "custom");

  await beeps.stop();
  assert.equal(child.writes.includes("quit\n"), true);
  assert.equal(beeps.getStatus().ready, false);
});

test("BeepService handles fatal events and worker exits", async () => {
  const wavDir = path.join(tempDir("fpvgate-beeps-"), "tones");
  const a = spawnHarness();
  const beepsA = new BeepService({ workerPath: "beep.ps1", wavDir, spawnFn: a.spawnFn, logger: null });
  beepsA.start();
  say(a.spawned[0].child, { event: "fatal", error: "no audio device" });
  await flush();
  let st = beepsA.getStatus();
  assert.equal(st.ready, false);
  assert.match(st.error, /Windows beep playback unavailable: no audio device/);
  assert.equal(beepsA.playTone({ frequency: 1000, durationMs: 80, volume: 35 }), false);
  await beepsA.stop();

  const b = spawnHarness();
  const beepsB = new BeepService({ workerPath: "beep.ps1", wavDir, spawnFn: b.spawnFn, logger: null });
  beepsB.start();
  const child = b.spawned[0].child;
  say(child, { event: "ready" });
  await flush();
  beepsB.playTone({ frequency: 1040, durationMs: 80, volume: 35, label: "lap" });
  beepsB.playTone({ frequency: 1480, durationMs: 130, volume: 35, label: "pb" });
  child.stderr.write("audio device vanished\n");
  await flush();
  child.exitCode = 1;
  child.emit("exit", 1, null);
  await flush();
  st = beepsB.getStatus();
  assert.equal(st.ready, false);
  assert.equal(st.available, false);
  assert.equal(st.current, null);
  assert.equal(st.queued, 0);
  assert.match(st.error, /Beep worker stopped \(exit 1\): audio device vanished/);
  const before = b.spawned.length;
  beepsB.start();
  assert.equal(b.spawned.length, before + 1);
  await beepsB.stop();
});

test("worker scripts and bundled assets are present", () => {
  const tts = fs.readFileSync(path.join(WORKERS, "tts.ps1"), "utf8");
  const kokoro = fs.readFileSync(path.join(WORKERS, "tts_kokoro.py"), "utf8");
  const beep = fs.readFileSync(path.join(WORKERS, "beep.ps1"), "utf8");
  for (const src of [tts, beep]) {
    assert.equal(src.includes("quit"), true);
    assert.equal(src.includes("FromBase64String"), true);
    assert.equal(src.includes("ConvertTo-Json"), true);
    assert.equal(src.includes("\u2014"), false, "no em dashes in scripts");
  }
  assert.ok(tts.includes("System.Speech"));
  assert.ok(tts.includes("GetInstalledVoices"));
  assert.ok(tts.includes("SelectVoice"));
  assert.ok(kokoro.includes("from kokoro_onnx import Kokoro"));
  assert.ok(kokoro.includes("kokoro.create(text, voice=voice, speed=speed, lang=\"en-us\")"));
  assert.ok(kokoro.includes("winsound.PlaySound"));
  assert.equal(kokoro.includes("\u2014"), false, "no em dashes in worker");
  assert.ok(beep.includes("System.Media.SoundPlayer"));
  assert.ok(beep.includes("PlaySync"));
  assert.ok(beep.includes("Beep path:"), "load errors should report the exact path received by the worker");
});
