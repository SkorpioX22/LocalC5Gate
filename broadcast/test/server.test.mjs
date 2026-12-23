import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { createBroadcastApp } from "../src/app.js";
import { tempDir, waitFor } from "./helpers/harness.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER_JS = path.join(HERE, "..", "src", "server.js");
const execFileAsync = promisify(execFile);

function makeClient(base) {
  return async function api(pathname, { method = "GET", body, raw } = {}) {
    const init = { method, headers: {} };
    if (body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = raw ? body : JSON.stringify(body);
    }
    const res = await fetch(base + pathname, init);
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* not json */ }
    return { status: res.status, headers: res.headers, text, json };
  };
}

function tempPaths(prefix) {
  const dir = tempDir(prefix);
  return { dir, configPath: path.join(dir, "config.json"), wavDir: path.join(dir, "beeps") };
}

test("sim app auto-connects, sends the native init sequence and serves API, static routes and saved config", async t => {
  const { dir, configPath, wavDir } = tempPaths("fpvgate-server-");
  const app = await createBroadcastApp({
    sim: true, audio: false, autoConnect: true, configPath, wavDir,
    simOptions: { tickMs: 5, autoPasses: false },
  });
  t.after(() => app.close());
  const sent = [];
  const originalSend = app.receiver.send.bind(app.receiver);
  app.receiver.send = line => {
    sent.push(String(line));
    return originalSend(line);
  };
  const base = await app.listen(0, "127.0.0.1");
  const api = makeClient(base);

  await waitFor(() => app.engine.getSnapshot().receiver.connected, { label: "sim auto connect" });
  await waitFor(() => sent.includes("scan on"), { label: "init commands" });
  assert.deepEqual(sent.slice(0, 3), ["status", "pilots 5658,5695,5732,5769", "scan on"]);

  // State endpoint exposes receiver, capabilities and stub audio status.
  const stateRes = await api("/api/state");
  assert.equal(stateRes.status, 200);
  assert.match(stateRes.headers.get("content-type"), /application\/json/);
  assert.equal(stateRes.json.receiver.connected, true);
  assert.equal(stateRes.json.receiver.mode, "sim");
  assert.equal(stateRes.json.receiver.streaming, true);
  assert.equal(stateRes.json.pilots.length, 8);
  assert.deepEqual(stateRes.json.capabilities, { simulation: true, audio: false, maxPilots: 8 });
  assert.equal(stateRes.json.audio.disabled, true);
  assert.equal(stateRes.json.audio.speech.ready, false);
  assert.equal(stateRes.json.audio.beeps.ready, false);

  // Config endpoint returns the stored config.
  const cfgRes = await api("/api/config");
  assert.equal(cfgRes.status, 200);
  assert.equal(cfgRes.json.pilots.length, 8);
  assert.equal(cfgRes.json.tts.mode, "every");

  // Static pages and assets.
  const root = await fetch(base + "/", { redirect: "manual" });
  assert.equal(root.status, 302);
  assert.equal(root.headers.get("location"), "/config");
  for (const [route, type] of [
    ["/config", /text\/html/],
    ["/overlay", /text\/html/],
    ["/css/overlay.css", /text\/css/],
    ["/css/config.css", /text\/css/],
    ["/js/overlay.js", /text\/javascript/],
    ["/js/config.js", /text\/javascript/],
    ["/favicon.ico", /image\/svg\+xml/],
    ["/assets/favicon.svg", /image\/svg\+xml/],
  ]) {
    const res = await fetch(base + route);
    assert.equal(res.status, 200, route);
    assert.match(res.headers.get("content-type"), type, route);
    assert.ok((await res.text()).length > 50, route);
  }
  const head = await fetch(base + "/overlay", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal((await head.text()).length, 0);

  // Unknown routes, traversal attempts and wrong methods.
  assert.equal((await api("/api/nope")).status, 404);
  assert.equal((await api("/js/..%2fsrc%2fapp.js")).status, 404);
  assert.equal((await api("/js/missing.js")).status, 404);
  assert.equal((await api("/nothing-here")).status, 404);
  const wrongApiMethod = await api("/api/state", { method: "POST", body: {} });
  assert.equal(wrongApiMethod.status, 405);
  assert.match(wrongApiMethod.headers.get("allow"), /GET/);
  const wrongStaticMethod = await fetch(base + "/overlay", { method: "POST" });
  assert.equal(wrongStaticMethod.status, 405);
  assert.match(wrongStaticMethod.headers.get("allow"), /GET, HEAD/);

  // Config PATCH updates state, persists to disk and rejects invalid input.
  const patch = await api("/api/config", { method: "PATCH", body: { overlay: { scale: 1.4 } } });
  assert.equal(patch.status, 200);
  assert.equal(patch.json.ok, true);
  assert.equal(patch.json.config.overlay.scale, 1.4);
  assert.equal(patch.json.settings.overlay.scale, 1.4);
  assert.equal(JSON.parse(fs.readFileSync(configPath, "utf8")).overlay.scale, 1.4);

  const invalid = await api("/api/config", { method: "PATCH", body: { overlay: { scale: 99 } } });
  assert.equal(invalid.status, 400);
  assert.ok(Array.isArray(invalid.json.errors) && invalid.json.errors.some(e => /overlay\.scale/.test(e)));
  assert.equal(app.engine.getConfig().overlay.scale, 1.4);

  const badJson = await api("/api/config", { method: "PATCH", body: "{oops", raw: true });
  assert.equal(badJson.status, 400);
  assert.match(badJson.json.error, /valid JSON/);
  const arrayBody = await api("/api/config", { method: "PATCH", body: [1, 2] });
  assert.equal(arrayBody.status, 400);

  // Changing enabled pilots changes the plan sent to the receiver.
  const current = (await api("/api/config")).json;
  const pilots = current.pilots.map((p, i) => ({ ...p, enabled: i < 2 }));
  const planPatch = await api("/api/config", { method: "PUT", body: { pilots } });
  assert.equal(planPatch.status, 200);
  assert.equal(sent.at(-1), "pilots 5658,5695");

  // Race controls: start practice, reject clearing while active, stop, then clear.
  await waitFor(() => app.engine.nowChip() !== null, { label: "sim readings" });
  const started = await api("/api/race/start", { method: "POST", body: {} });
  assert.equal(started.status, 200);
  assert.equal(started.json.ok, true);
  assert.equal(started.json.race.status, "running");
  const blocked = await api("/api/race/history/clear", { method: "POST", body: {} });
  assert.equal(blocked.status, 409);
  assert.match(blocked.json.error, /End or reset/);
  const blockedStats = await api("/api/race/stats/reset", { method: "POST" });
  assert.equal(blockedStats.status, 409);
  const stopped = await api("/api/race/stop", { method: "POST" });
  assert.equal(stopped.status, 200);
  assert.equal(stopped.json.race.status, "finished");
  assert.equal((await api("/api/race/history/clear", { method: "POST" })).status, 200);
  assert.equal((await api("/api/race/stats/reset", { method: "POST" })).status, 200);
  assert.equal((await api("/api/race/reset", { method: "POST" })).status, 200);
  assert.equal((await api("/api/race/reset")).status, 405);

  // Ports and receiver lifecycle.
  const ports = await api("/api/ports");
  assert.equal(ports.status, 200);
  assert.equal(ports.json.ports[0].path, "sim://c5mk");
  const disconnected = await api("/api/receiver/disconnect", { method: "POST" });
  assert.equal(disconnected.status, 200);
  assert.equal(disconnected.json.receiver.connected, false);
  const reconnected = await api("/api/receiver/reconnect", { method: "POST", body: { path: "sim://c5mk" } });
  assert.equal(reconnected.status, 200);
  assert.equal(reconnected.json.ok, true);
  assert.equal(reconnected.json.receiver.connected, true);
  await waitFor(() => sent.filter(s => s === "scan on").length === 2, { label: "re-init after reconnect" });

  // Audio endpoints with audio disabled report ok:false but validate input.
  const speechTest = await api("/api/audio/speech/test", { method: "POST", body: {} });
  assert.equal(speechTest.status, 200);
  assert.equal(speechTest.json.ok, false);
  const badSpeech = await api("/api/audio/speech/test", { method: "POST", body: { text: 5 } });
  assert.equal(badSpeech.status, 400);
  const beepTest = await api("/api/audio/beep/test", { method: "POST", body: { event: "lap" } });
  assert.equal(beepTest.status, 200);
  assert.equal(beepTest.json.ok, false);
  const badBeep = await api("/api/audio/beep/test", { method: "POST", body: { event: "nope" } });
  assert.equal(badBeep.status, 400);
  assert.match(badBeep.json.error, /Unknown beep event/);
  const restart = await api("/api/audio/restart", { method: "POST" });
  assert.equal(restart.status, 200);
  assert.equal(restart.json.ok, true);

  // Config file is the only file created by these operations.
  assert.ok(fs.existsSync(configPath));
  assert.ok(fs.statSync(dir).isDirectory());
});

test("WebSocket pushes state on connect, answers ping and broadcasts config and race changes", async t => {
  const { configPath, wavDir } = tempPaths("fpvgate-ws-");
  const app = await createBroadcastApp({
    sim: true, audio: false, autoConnect: false, configPath, wavDir,
    simOptions: { tickMs: 5, autoPasses: false },
  });
  const base = await app.listen(0, "127.0.0.1");
  const api = makeClient(base);
  const wsUrl = base.replace(/^http/, "ws") + "/ws";
  const ws = new WebSocket(wsUrl);
  t.after(async () => {
    try { ws.terminate(); } catch { /* ignore */ }
    await app.close();
  });
  const messages = [];
  ws.on("message", data => {
    const text = data.toString("utf8");
    messages.push(text === "pong" ? { raw: "pong" } : JSON.parse(text));
  });
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
    ws.once("unexpected-response", (req, res) => reject(new Error(`unexpected response ${res.statusCode}`)));
  });
  await waitFor(() => messages.some(m => m.type === "state"), { label: "initial state message" });
  const first = messages.find(m => m.type === "state").state;
  assert.equal(first.pilots.length, 8);
  assert.equal(first.capabilities.simulation, true);
  assert.equal(first.capabilities.audio, false);
  assert.equal(app.clients, 1);

  // Text and JSON pings.
  ws.send("ping");
  await waitFor(() => messages.some(m => m.raw === "pong"), { label: "text pong" });
  ws.send(JSON.stringify({ type: "ping" }));
  await waitFor(() => messages.some(m => m.type === "pong"), { label: "json pong" });

  // A config patch is pushed without polling.
  const before = messages.length;
  const patch = await api("/api/config", { method: "PATCH", body: { overlay: { anchor: "bottom-center", scale: 1.2 }, tts: { mode: "pb" } } });
  assert.equal(patch.status, 200);
  await waitFor(() => messages.slice(before).some(m => m.type === "state" && m.state.settings.overlay.anchor === "bottom-center"), { label: "config broadcast" });
  const pushed = messages.slice(before).filter(m => m.type === "state").at(-1).state;
  assert.equal(pushed.settings.tts.mode, "pb");
  assert.equal(pushed.settings.overlay.scale, 1.2);

  // A state-changing receiver event (disconnect) is also broadcast.
  const connected = await api("/api/receiver/connect", { method: "POST", body: {} });
  assert.equal(connected.status, 200);
  assert.equal(connected.json.receiver.connected, true);
  await waitFor(() => messages.some(m => m.type === "state" && m.state.receiver.connected === true), { label: "connect broadcast" });
  const beforeDisc = messages.length;
  await api("/api/receiver/disconnect", { method: "POST" });
  await waitFor(() => messages.slice(beforeDisc).some(m => m.type === "state" && m.state.receiver.connected === false), { label: "disconnect broadcast" });

  // Non-/ws upgrades are refused.
  const bad = new WebSocket(base.replace(/^http/, "ws") + "/other");
  const outcome = await new Promise(resolve => {
    bad.once("open", () => resolve("open"));
    bad.once("error", () => resolve("error"));
    bad.once("unexpected-response", (req, res) => resolve(`status ${res.statusCode}`));
  });
  assert.notEqual(outcome, "open");
  try { bad.terminate(); } catch { /* ignore */ }
});

test("sim mode produces live laps end to end and the state feed reports them", async t => {
  const { configPath, wavDir } = tempPaths("fpvgate-live-");
  const app = await createBroadcastApp({
    sim: true, audio: false, autoConnect: true, configPath, wavDir,
    // Fast deterministic passes: first gate at 0.3 s, then every 1.25 s.
    simOptions: { tickMs: 5, startS: 0.3, baseLapS: 1.25, seed: 7 },
  });
  t.after(() => app.close());
  const base = await app.listen(0, "127.0.0.1");
  const api = makeClient(base);
  await waitFor(() => app.engine.getSnapshot().receiver.connected, { label: "sim connect" });
  await waitFor(() => app.engine.nowChip() !== null, { label: "sim readings" });

  // Allow 1 s laps so the synthetic 1.25 s cadence is accepted by the detector.
  const minLap = await api("/api/config", { method: "PATCH", body: { race: { minLapS: 1 } } });
  assert.equal(minLap.status, 200);

  const started = await api("/api/race/start", { method: "POST" });
  assert.equal(started.status, 200);
  assert.equal(started.json.race.status, "running");

  const state = await waitFor(async () => {
    const res = await api("/api/state");
    return res.json.history.length >= 1 ? res.json : null;
  }, { timeout: 8000, label: "first simulated lap" });
  const entry = state.history[0];
  assert.ok(entry.pilot.startsWith("Pilot "));
  assert.equal(entry.lap, 1);
  assert.ok(Number.isFinite(entry.lapS) && entry.lapS > 0.8 && entry.lapS < 2.5, `lapS ${entry.lapS}`);
  assert.equal(state.receiver.connected, true);
  assert.ok(state.receiver.stats.records > 0);
  const active = state.pilots.filter(p => p.enabled);
  assert.ok(active.some(p => p.status === "racing" || p.status === "finished" || p.currentLap >= 1));
  assert.ok(state.stats.lapsCounted >= 1);
  assert.equal(state.capabilities.simulation, true);
});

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
      child.exitCode = 1;
      child.emit("exit", null, "SIGTERM");
    }
  };
  return child;
}

test("audio cue wiring sends engine cues to the workers and test endpoints report worker acceptance", async t => {
  const { configPath, wavDir } = tempPaths("fpvgate-audio-");
  const spawned = [];
  const spawnFn = (command, args, options) => {
    const child = fakeChild();
    spawned.push({ command, args, options, child });
    return child;
  };
  const app = await createBroadcastApp({
    sim: true, audio: true, autoConnect: false, configPath, wavDir, spawnFn,
    simOptions: { tickMs: 5, autoPasses: false },
  });
  t.after(() => app.close());
  const base = await app.listen(0, "127.0.0.1");
  const api = makeClient(base);
  assert.equal(spawned.length, 2);
  const tts = spawned.find(s => s.args.some(a => /tts\.ps1$/.test(a)));
  const beep = spawned.find(s => s.args.some(a => /beep\.ps1$/.test(a)));
  assert.ok(tts && beep);
  assert.equal(tts.command, "powershell.exe");
  assert.equal(tts.options.windowsHide, true);

  // Workers announce readiness on stdout.
  tts.child.stdout.write(JSON.stringify({
    event: "ready",
    voices: [{ name: "Microsoft Zira Desktop", culture: "en-US", gender: "Female" }],
    default: "Microsoft Zira Desktop",
  }) + "\n");
  beep.child.stdout.write(JSON.stringify({ event: "ready" }) + "\n");
  await waitFor(() => app.tts.getStatus().ready && app.beeps.getStatus().ready, { label: "workers ready" });

  // Prewarm generated the configured tone files in the wav folder.
  const cfg = app.engine.getConfig();
  const eventNames = Object.keys(cfg.beeps.events);
  const wavCount = () => (fs.existsSync(wavDir) ? fs.readdirSync(wavDir).filter(n => n.endsWith(".wav")).length : 0);
  await waitFor(() => wavCount() === eventNames.length, { label: "prewarmed tone files" });

  await app.connectNow();
  await waitFor(() => app.engine.nowChip() !== null, { label: "sim readings" });

  const started = await api("/api/race/start", { method: "POST" });
  assert.equal(started.status, 200);
  assert.equal(started.json.ok, true);
  // Practice start speaks "Ready" and plays the raceStart beep.
  const speakWrites = tts.child.writes;
  assert.ok(speakWrites.length >= 1, "speech worker received the Ready callout");
  const fields = speakWrites[0].trim().split("\t");
  assert.equal(Buffer.from(fields[2], "base64").toString("utf8"), "Ready");
  assert.equal(Number(fields[3]), cfg.tts.rate);
  assert.equal(Number(fields[4]), cfg.tts.volume);
  assert.ok(beep.child.writes.length >= 1, "beep worker received the raceStart tone");
  const tonePath = Buffer.from(beep.child.writes[0].trim(), "base64").toString("utf8");
  assert.ok(fs.existsSync(tonePath), `tone file exists: ${tonePath}`);
  const raceStart = cfg.beeps.events.raceStart;
  assert.equal(path.basename(tonePath), `pattern-raceStart-v${cfg.beeps.volume}.wav`);
  assert.equal(fs.readFileSync(tonePath).toString("ascii", 0, 4), "RIFF");

  // While the first utterance is active, a test speech request is queued.
  const speechTest = await api("/api/audio/speech/test", { method: "POST", body: { text: "Testing one two" } });
  assert.equal(speechTest.status, 200);
  assert.equal(speechTest.json.ok, true);
  assert.equal(tts.child.writes.length, 1, "queued until the worker reports the first callout done");
  tts.child.stdout.write(JSON.stringify({ id: 1, ok: true }) + "\n");
  await waitFor(() => tts.child.writes.length === 2, { label: "queued test speech" });
  const testFields = tts.child.writes[1].trim().split("\t");
  assert.equal(Buffer.from(testFields[2], "base64").toString("utf8"), "Testing one two");
  const testStatus = app.tts.getStatus();
  assert.equal(testStatus.current.text, "Testing one two");
  tts.child.stdout.write(JSON.stringify({ id: 2, ok: true }) + "\n");

  // Beep test endpoint names the cue test:<event> and queues behind the active tone.
  const beepTest = await api("/api/audio/beep/test", { method: "POST", body: { event: "lap" } });
  assert.equal(beepTest.status, 200);
  assert.equal(beepTest.json.ok, true);
  beep.child.stdout.write(JSON.stringify({ ok: true }) + "\n");
  await waitFor(() => app.beeps.getStatus().lastPlayed === "raceStart", { label: "raceStart beep finished" });
  await waitFor(() => app.beeps.getStatus().current === "test:lap", { label: "test beep running" });
  const testBeepPath = Buffer.from(beep.child.writes[1].trim(), "base64").toString("utf8");
  assert.equal(path.basename(testBeepPath), `pattern-test_lap-v${cfg.beeps.volume}.wav`);
  beep.child.stdout.write(JSON.stringify({ ok: true }) + "\n");
  await waitFor(() => app.beeps.getStatus().lastPlayed === "test:lap", { label: "test beep finished" });

  // TTS mode off stops speech but keeps beeps; disabled beep events are skipped.
  await api("/api/config", { method: "PATCH", body: { tts: { mode: "off" } } });
  await api("/api/race/reset", { method: "POST" });
  const speechWritesBefore = tts.child.writes.length;
  const beepWritesBefore = beep.child.writes.length;
  await api("/api/race/start", { method: "POST" });
  assert.equal(tts.child.writes.length, speechWritesBefore, "no speech when TTS mode is off");
  assert.equal(beep.child.writes.length, beepWritesBefore + 1, "raceStart beep still plays");
  assert.equal(app.tts.getStatus().ready, true);
  assert.equal(app.beeps.getStatus().ready, true);
});

test("changing speech engine restarts the worker with local Kokoro arguments", async t => {
  const { configPath, wavDir } = tempPaths("fpvgate-kokoro-");
  const spawned = [];
  const spawnFn = (command, args, options) => {
    const child = fakeChild();
    spawned.push({ command, args, options, child });
    return child;
  };
  const app = await createBroadcastApp({
    sim: true, audio: true, autoConnect: false, configPath, wavDir,
    spawnFn, python: "python.exe",
  });
  t.after(() => app.close());
  await app.listen(0, "127.0.0.1");
  assert.equal(spawned.length, 2);

  const api = makeClient(app.url);
  const changed = await api("/api/config", { method: "PATCH", body: { tts: { engine: "kokoro" } } });
  assert.equal(changed.status, 200);
  assert.equal(spawned.length, 3);
  assert.equal(spawned[2].command, "python.exe");
  assert.match(spawned[2].args[0], /tts_kokoro\.py$/);
  assert.match(spawned[2].args[1], /kokoro-v1\.0\.onnx$/);
  assert.match(spawned[2].args[2], /voices-v1\.0\.bin$/);
});

test("server CLI prints help and rejects bad options", async () => {
  const help = await execFileAsync(process.execPath, [SERVER_JS, "--help"], { timeout: 15000 });
  assert.equal(help.stdout.includes("--sim"), true);
  assert.equal(help.stdout.includes("--no-audio"), true);
  assert.equal(help.stdout.includes("--config FILE"), true);
  assert.equal(help.stdout.includes("--data-dir DIR"), true);
  await assert.rejects(
    execFileAsync(process.execPath, [SERVER_JS, "--bogus"], { timeout: 15000 }),
    err => err.code === 2 && /Unknown option: --bogus/.test(err.stderr),
  );
  await assert.rejects(
    execFileAsync(process.execPath, [SERVER_JS, "--port", "notaport"], { timeout: 15000 }),
    err => err.code === 2 && /--port must be an integer/.test(err.stderr),
  );
});

test("server CLI stores config under --data-dir and reports the bundled page URLs", async t => {
  const dir = tempDir("fpvgate-datadir-");
  const child = spawn(process.execPath, [
    SERVER_JS, "--sim", "--no-audio", "--host", "127.0.0.1", "--port", "0", "--data-dir", dir,
  ], { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk.toString("utf8"); });
  child.stderr.on("data", chunk => { stderr += chunk.toString("utf8"); });
  t.after(() => {
    try { child.kill(); } catch { /* already exited */ }
  });

  const match = await waitFor(() => stdout.match(/listening on (http:\/\/127\.0\.0\.1:\d+)\n[\s\S]*\/config\n[\s\S]*\/overlay\n[\s\S]*Mode: SIMULATOR/), {
    timeout: 15000,
    label: "CLI server listening with page URLs",
  });
  const base = match[1];

  const state = await (await fetch(base + "/api/state")).json();
  assert.equal(state.receiver.mode, "sim");
  assert.equal(state.receiver.connected, true);

  const patch = await fetch(base + "/api/config", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ overlay: { scale: 1.25 } }),
  });
  assert.equal(patch.status, 200, stderr);
  assert.equal(fs.existsSync(path.join(dir, "config.json")), true, "config stored inside --data-dir");
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8")).overlay.scale, 1.25);
});
