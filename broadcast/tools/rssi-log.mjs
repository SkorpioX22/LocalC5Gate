// FPVGate C5MK RSSI diagnostic recorder.
//
// A bench tool for finding out whether the receiver sees a transmitter, how
// strong it is, and why the lap detector does or does not count passes. It
// opens the receiver directly (no companion), runs a guided set of phases while
// you switch a transmitter on and off, and writes a folder of files that can be
// read back later.
//
//   node tools/rssi-log.mjs                 guided run, Espressif port auto-detected
//   node tools/rssi-log.mjs --port COM28    pin the port
//   node tools/rssi-log.mjs --free 60       one continuous 60 second capture, no prompts
//   node tools/rssi-log.mjs --sensitivity high --min-lap 2
//
// Output, in broadcast/diagnostics/<timestamp>/:
//   report.txt      human readable summary, safe to paste into a message
//   summary.json    the same numbers in machine readable form
//   samples.csv     level, floor and margin per slot, decimated to 100 Hz
//   passes.csv      every pass the detector accepted or rejected
//   raw-head.bin    the first 64 KB of raw receiver bytes, in case re-decoding
//                   is needed
//
// The detector is the same one the companion uses (multipilot/web/laps.js), so
// the pass decisions here match what a session would do.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { SerialPort } from "serialport";
import { FrameDecoder, RecordDecoder, encodeTextFrame, encodeRecordFrame } from "../src/protocol.js";
import { PassDetector, SENSITIVITY } from "../../multipilot/web/laps.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const RACEBAND = [5658, 5695, 5732, 5769, 5806, 5843, 5880, 5917];
const ESPRESSIF = { vendorId: 0x303A, productId: 0x1001 };
const SAMPLE_HZ = 100;
const RAW_HEAD_BYTES = 64 * 1024;

// Local time with the offset, so report timestamps match the bench clock and
// the output folder name. Everything is read back in GMT+8.
function localIso(date) {
  const p = n => String(n).padStart(2, "0");
  const off = -date.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const abs = Math.abs(off);
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}T${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}${sign}${p(Math.floor(abs / 60))}:${p(abs % 60)}`;
}

// ---- arguments -------------------------------------------------------------

function parseArgs(argv) {
  const opts = {
    port: "",
    out: "",
    seconds: 0,
    free: 0,
    sensitivity: "medium",
    minLap: 3,
    pilots: RACEBAND.slice(0, 8),
    keepRaw: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === "--port") opts.port = next();
    else if (a === "--out") opts.out = next();
    else if (a === "--seconds") opts.seconds = Number(next());
    else if (a === "--free") opts.free = Number(next());
    else if (a === "--sensitivity") opts.sensitivity = next();
    else if (a === "--min-lap") opts.minLap = Number(next());
    else if (a === "--pilots") opts.pilots = next().split(",").map(Number).filter(n => Number.isInteger(n));
    else if (a === "--no-raw") opts.keepRaw = false;
    else if (a === "--self-test") opts.selfTest = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else throw new Error(`Unknown option: ${a}`);
  }
  if (!SENSITIVITY[opts.sensitivity]) throw new Error(`--sensitivity must be low, medium or high`);
  if (opts.seconds && !(opts.seconds > 0)) throw new Error("--seconds must be a positive number");
  return opts;
}

function usage() {
  return [
    "FPVGate C5MK RSSI diagnostic recorder",
    "",
    "  node tools/rssi-log.mjs [options]",
    "",
    "  --port COMx        Serial port. Default: auto-detect the Espressif receiver",
    "  --out DIR          Output folder. Default: broadcast/diagnostics/<timestamp>",
    "  --free SECONDS     One continuous capture, no prompts",
    "  --seconds N        Seconds per guided phase (default 12, baseline 4)",
    "  --sensitivity X    low, medium (default) or high, matching the config page",
    "  --min-lap S        Minimum lap time in seconds (default 3)",
    "  --pilots LIST      MHz to scan, comma separated (default all eight Raceband)",
    "  --no-raw           Do not keep the raw byte sample",
    "  --self-test        Run the whole pipeline against a synthetic receiver and check the result",
    "  --help             This text",
  ].join("\n");
}

// ---- helpers ---------------------------------------------------------------

const sleep = ms => new Promise(r => setTimeout(r, ms));

function nowStamp() {
  return localIso(new Date()).replace(/[-:]/g, "");
}

function csvCell(v) {
  if (v === null || v === undefined) return "";
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// Is the companion already running? It owns the serial port, and a failed open
// is a confusing way to find that out.
async function companionRunning() {
  const portFile = path.join(process.env.LOCALAPPDATA || "", "FPVGateBroadcast", "port.txt");
  const candidates = [];
  try {
    if (fs.existsSync(portFile)) candidates.push(fs.readFileSync(portFile, "utf8").trim());
  } catch { /* ignore */ }
  for (let port = 4173; port <= 4193; port++) candidates.push(`http://127.0.0.1:${port}`);
  for (const url of candidates) {
    if (!url.startsWith("http")) continue;
    try {
      const res = await fetch(`${url}/api/state`, { signal: AbortSignal.timeout(400) });
      if (res.ok) return url;
    } catch { /* not this one */ }
  }
  return "";
}

async function detectPorts(explicit) {
  let ports = [];
  try {
    ports = await SerialPort.list();
  } catch { /* ignore */ }
  if (explicit) {
    return [{ path: explicit, info: ports.find(p => p.path === explicit) || {} }];
  }
  const espressif = ports.filter(p => Number.parseInt(p.vendorId ?? "", 16) === ESPRESSIF.vendorId
    && Number.parseInt(p.productId ?? "", 16) === ESPRESSIF.productId);
  // A board with native USB and the JTAG bridge can expose more than one port,
  // and only one of them carries the protocol, so every candidate is probed
  // for real bytes below rather than trusting the order.
  return (espressif.length ? espressif : ports).map(p => ({ path: p.path, info: p }));
}

function openPort(portPath) {
  if (fakePorts && fakePorts.has(portPath)) {
    const fake = fakePorts.get(portPath);
    return new Promise((resolve, reject) => fake.open(err => (err ? reject(err) : resolve(fake))));
  }
  const port = new SerialPort({
    path: portPath,
    baudRate: 115200,
    dataBits: 8,
    stopBits: 1,
    parity: "none",
    autoOpen: false,
  });
  return new Promise((resolve, reject) => {
    port.once("error", reject);
    port.open(err => (err ? reject(err) : resolve(port)));
  });
}

// ---- synthetic receiver for --self-test -------------------------------------
//
// Stands in for the hardware so the whole pipeline (decode, detector, phase
// aggregation, report and files) can be checked without a receiver on the
// bench. The signal follows the phase the operator would be in: quiet on the
// baseline, switched on and left alone for the hold, and sweeping during the
// sweep.
const SELF_TEST_SPEED = 20; // virtual seconds per real second

// Set in --self-test so openPort hands back synthetic ports instead of opening
// a real serial device.
let fakePorts = null;

class FakePort extends EventEmitter {
  constructor({ mhz, getLevel, txMhz, tickMs = 8 }) {
    super();
    this.mhz = mhz;
    this.getLevel = getLevel;
    this.txMhz = txMhz;
    this.tickMs = tickMs;
    this.chipUs = 0;
    this.seq = 0;
    this.timer = null;
    this.phaseId = "baseline";
    this.isOpen = false;
  }

  open(cb) {
    this.isOpen = true;
    setImmediate(() => cb(null));
  }

  set(settings, cb) { if (cb) setImmediate(() => cb(null)); }

  write(data, cb) {
    const line = String(data).trim();
    if (line === "status") {
      setImmediate(() => this.emit("data", encodeTextFrame("FPVGate C5MK ready\nfirmware self-test\nscan off\n")));
    }
    // The real firmware starts streaming once it is told to scan, so the
    // fixture does the same and the port probe sees records.
    if (line === "scan on") setImmediate(() => this.start(this.phaseId));
    if (cb) setImmediate(() => cb(null));
    return true;
  }

  drain(cb) { if (cb) setImmediate(() => cb(null)); }

  close(cb) {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.isOpen = false;
    if (cb) setImmediate(() => cb(null));
  }

  start(phaseId) {
    this.phaseId = phaseId;
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(this.phaseId), this.tickMs);
    // Never hold the process open.
    this.timer.unref?.();
  }

  tick(phaseId) {
    const dtUs = this.tickMs * 1000 * SELF_TEST_SPEED;
    const chipUs = this.chipUs;
    this.chipUs += dtUs;
    if (!this.mhz.length) return;
    const entries = [];
    const n = this.mhz.length;
    for (let i = 0; i < n; i++) {
      const tUs = (chipUs + Math.floor((i * dtUs) / Math.max(1, n))) >>> 0;
      const seconds = tUs / 1e6;
      const db = this.getLevel(phaseId, seconds, this.mhz[i], this.txMhz);
      const cdb = Math.round(db * 100);
      entries.push({ tUs, rawCdb: cdb, filtCdb: cdb, mhz: this.mhz[i], gain: 30, clips: 0, flags: 0 });
    }
    this.emit("data", encodeRecordFrame({ seq: this.seq++ & 0xFFFF, count: entries.length, drops: 0, cycleUs: dtUs, entries }));
  }
}

// Level the synthetic receiver reports, in dB, as the companion reads them.
// Only the first channel carries the transmitter, so the self test also proves
// that the report names the right channel rather than every one of them.
function selfTestLevel(phaseId, seconds, mhz, txMhz) {
  if (mhz !== txMhz) return -3;
  const noise = -3;
  const close = 38;
  if (phaseId === "hold") return seconds < 5 ? noise : close;
  if (phaseId === "sweep") {
    // A 250 ms crossing every 4 virtual seconds, above the minimum lap time.
    const phase = seconds % 4;
    if (phase > 1.5 && phase < 1.75) return close;
    return noise;
  }
  return noise;
}

// A port that opens but never delivers a byte, like the second interface of a
// board with both a native USB link and a JTAG bridge.
class SilentFakePort extends FakePort {
  start() { /* never emits */ }
}

const closePort = port => new Promise(resolve => port.close(() => resolve()));

// Both handshake lines low, so opening the port does not reset the C5.
const setSignalsLow = port => new Promise(resolve => port.set({ dtr: false, rts: false }, () => resolve()));

function sendLines(port, lines) {
  return new Promise(resolve => {
    let pending = lines.length;
    if (!pending) return resolve();
    for (const line of lines) {
      port.write(`${line}\n`, () => port.drain(() => {
        pending--;
        if (!pending) resolve();
      }));
    }
  });
}

function listPortsText(ports) {
  if (!ports.length) return "  (none reported)";
  return ports
    .map(p => `  ${p.path}  ${p.manufacturer || "unknown"}  vid=${p.vendorId || "?"} pid=${p.productId || "?"}`)
    .join("\n");
}

function ask(rl, question) {
  return new Promise(resolve => rl.question(question, answer => resolve(answer)));
}

// ---- the run ---------------------------------------------------------------

let decoder = null;
let recordDecoder = null;

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    console.error("");
    console.error(usage());
    process.exit(2);
  }
  if (opts.help) {
    console.log(usage());
    return;
  }

  console.log("FPVGate C5MK RSSI diagnostic recorder");
  console.log("");

  let synthetic = null;
  if (opts.selfTest) {
    // Same pipeline, synthetic ports, so the recording, the detector, the
    // report and the file writing are all exercised without hardware. The first
    // candidate opens but stays silent, which is what the port selection has to
    // handle on a board that exposes two interfaces.
    opts.seconds = 4;
    const good = new FakePort({ mhz: opts.pilots, getLevel: selfTestLevel, txMhz: opts.pilots[0] });
    const decoy = new SilentFakePort({ mhz: opts.pilots, getLevel: selfTestLevel, txMhz: opts.pilots[0] });
    fakePorts = new Map([["SELF-TEST-DECOY", decoy], ["SELF-TEST", good]]);
    synthetic = good;
    console.log("Self test: running the full pipeline against a synthetic receiver.");
    console.log("");
  } else {
    const busy = await companionRunning();
    if (busy) {
      console.error(`The broadcast companion is running at ${busy} and owns the serial port.`);
      console.error("Quit it first (tray icon, then Quit), close any browser timer or serial monitor, then run this again.");
      process.exit(1);
    }
  }

  let ports = [];
  try {
    ports = await SerialPort.list();
  } catch { /* ignore */ }
  const candidates = synthetic
    ? [
      { path: "SELF-TEST-DECOY", info: { manufacturer: "synthetic silent interface", vendorId: "self", productId: "decoy" } },
      { path: "SELF-TEST", info: { manufacturer: "synthetic receiver", vendorId: "self", productId: "test" } },
    ]
    : await detectPorts(opts.port);
  if (!candidates.length) {
    console.error("No serial ports found.");
    console.error("Note the port name in Device Manager, then pass it: node tools/rssi-log.mjs --port COMx");
    process.exit(1);
  }

  const outDir = opts.out
    ? path.resolve(opts.out)
    : path.join(HERE, "..", "diagnostics", nowStamp());
  fs.mkdirSync(outDir, { recursive: true });

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const phases = buildPhases(opts, rl);

  const detectors = new Map();
  for (const mhz of opts.pilots) detectors.set(mhz, new PassDetector({ ...SENSITIVITY[opts.sensitivity], minLapS: opts.minLap }));

  const state = {
    startedAt: new Date(),
    port: "",
    portInfo: {},
    opts,
    text: [],
    samples: [],
    passes: [],
    stats: null,
    clockResets: 0,
    phases: [],
    rawBytes: 0,
    recordFrames: 0,
    rawHead: [],
    rawHeadBytes: 0,
  };

  recordDecoder = new RecordDecoder();
  let phase = null;
  let lastSampleAt = new Map();
  const minSampleGap = 1 / SAMPLE_HZ;

  const onFrame = (type, payload) => {
    if (type === "T") {
      const text = payload.toString("utf8").trim();
      if (text) state.text.push(text);
      return;
    }
    if (type !== "R") return;
    state.recordFrames++;
    const rec = recordDecoder.decode(payload);
    if (!rec) return;
    if (rec.reset) state.clockResets++;
    for (const entry of rec.entries) {
      const det = detectors.get(entry.mhz);
      if (!det) continue;
      const pass = det.push(entry.t, entry.filt);
      const wall = Date.now();
      const phaseId = phase ? phase.id : "probe";
      if (pass) {
        state.passes.push({
          phase: phaseId,
          at: localIso(new Date(wall)),
          chipT: pass.t,
          mhz: entry.mhz,
          peakDb: pass.peakDb,
          durationS: pass.durationS,
          rejected: pass.rejected || "",
        });
      }
      // Decimate to SAMPLE_HZ so the CSV stays readable and small.
      const lastAt = lastSampleAt.get(entry.mhz) || 0;
      if (wall - lastAt >= minSampleGap * 1000) {
        lastSampleAt.set(entry.mhz, wall);
        state.samples.push({
          phase: phaseId,
          ms: wall,
          mhz: entry.mhz,
          level: entry.filt,
          floor: det.floor,
          above: det.above(),
          inPass: det.inPass ? 1 : 0,
          gain: entry.gain,
          clips: entry.clips,
        });
      }
    }
  };

  decoder = new FrameDecoder({ onFrame });

  // Attach the recording pipeline to a port. Used first to pick the right
  // interface, then for the recording itself.
  const attach = port => {
    const onData = chunk => {
      state.rawBytes += chunk.length;
      if (opts.keepRaw && state.rawHeadBytes < RAW_HEAD_BYTES) {
        const room = RAW_HEAD_BYTES - state.rawHeadBytes;
        const slice = Buffer.from(chunk.subarray(0, room));
        state.rawHead.push(slice);
        state.rawHeadBytes += slice.length;
      }
      decoder.push(chunk);
    };
    port.on("data", onData);
    return () => port.off("data", onData);
  };

  const initLines = ["status", `pilots ${opts.pilots.join(",")}`, "scan on"];

  // Probe every candidate and keep the one that actually delivers scan records.
  // A board with a native USB link and a JTAG bridge can expose two ports, and
  // the wrong one can still send boot text, so bytes alone are not enough.
  let port = null;
  const attempts = [];
  for (const candidate of candidates) {
    let candidatePort;
    try {
      candidatePort = await openPort(candidate.path);
    } catch (err) {
      attempts.push({ path: candidate.path, note: `did not open: ${err.message}` });
      continue;
    }
    await setSignalsLow(candidatePort);
    const detach = attach(candidatePort);
    const before = state.recordFrames;
    await sendLines(candidatePort, initLines);
    await sleep(synthetic ? 600 : 2000);
    const got = state.recordFrames - before;
    if (got > 0) {
      port = candidatePort;
      state.port = candidate.path;
      state.portInfo = candidate.info;
      detach();
      console.log(`Port: ${candidate.path}${candidate.info.manufacturer ? ` (${candidate.info.manufacturer})` : ""} - receiving scan records`);
      console.log("");
      break;
    }
    attempts.push({ path: candidate.path, note: state.rawBytes > 0 ? "sent data but no scan records" : "opened but sent nothing" });
    detach();
    await closePort(candidatePort);
  }

  if (!port) {
    // Nothing answered. Report the first port that opened so the run still
    // produces evidence instead of just an error.
    const fallback = candidates[0];
    for (const attempt of attempts) console.log(`  ${attempt.path}: ${attempt.note}`);
    try {
      port = await openPort(fallback.path);
      state.port = fallback.path;
      state.portInfo = fallback.info;
      console.log(`Port: ${fallback.path} - opened but no data yet, recording anyway`);
      console.log("");
    } catch (err) {
      console.error(`Could not open ${fallback.path}: ${err.message}`);
      console.error("Check the port name, then pass it: node tools/rssi-log.mjs --port COMx");
      console.error("Ports seen:");
      console.error(listPortsText(ports));
      process.exit(1);
    }
  }

  await setSignalsLow(port);
  attach(port);

  // Start the recording from a clean slate: the port probe above is only there
  // to find the right interface, so its bytes and decoded state are dropped
  // rather than counted twice or half-fed to the detector.
  decoder = new FrameDecoder({ onFrame });
  recordDecoder = new RecordDecoder();
  state.samples.length = 0;
  state.passes.length = 0;
  state.text.length = 0;
  state.rawBytes = 0;
  state.rawHead.length = 0;
  state.rawHeadBytes = 0;
  state.recordFrames = 0;
  state.clockResets = 0;
  lastSampleAt = new Map();
  detectors.forEach(d => d.reset());

  console.log(`Scanning: ${opts.pilots.join(", ")} MHz`);
  console.log(`Detector: ${opts.sensitivity} sensitivity (enter ${SENSITIVITY[opts.sensitivity].enterDb} / exit ${SENSITIVITY[opts.sensitivity].exitDb} dB), minimum lap ${opts.minLap} s`);
  console.log("");

  process.on("SIGINT", () => {
    console.log("\nStopping, writing what has been recorded so far.");
    finish(state, outDir, phases).then(() => process.exit(130));
  });

  try {
    await sleep(300);
    await sendLines(port, initLines);
    await sleep(1200);

    if (!state.rawBytes) {
      console.log("The port opened but the receiver has sent nothing. Recording that as the result.");
    }

    for (const p of phases) {
      phase = p;
      if (typeof port.start === "function") port.start(p.id);
      p.startedAt = new Date();
      await p.run();
      p.endedAt = new Date();
      console.log("");
    }
  } finally {
    await closePort(port);
    if (fakePorts) {
      for (const fake of fakePorts.values()) await closePort(fake);
    }
    rl.close();
  }

  state.stats = { ...decoder.stats };
  const summary = await finish(state, outDir, phases);
  if (opts.selfTest) return selfTestChecks(summary, outDir);
  return summary;
}

// The self test asserts the run produced what a working receiver would: real
// samples, no decode errors, a stationary signal absorbed into the floor, and
// accepted passes from the sweep.
function selfTestChecks(summary, outDir) {
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail });
  add("samples recorded", summary.sampleCount > 0, `${summary.sampleCount} samples`);
  add("records decoded", (summary.decode?.records ?? 0) > 0, `${summary.decode?.records ?? 0} records`);
  add("no CRC errors", (summary.decode?.crcErrors ?? 0) === 0, `${summary.decode?.crcErrors ?? 0} errors`);
  add("receiver text captured", summary.receiverText.length > 0, `${summary.receiverText.length} frames`);

  const strongest = bucket => {
    const entries = Object.values(bucket || {});
    return entries.sort((a, b) => b.aboveMax - a.aboveMax)[0] || null;
  };
  const hold = summary.perPhase.hold;
  const holdBest = strongest(hold);
  add("transmitter seen in the hold phase", !!holdBest && holdBest.aboveMax > 20, holdBest ? `${holdBest.mhz} MHz peaked ${holdBest.aboveMax} dB above floor` : "no samples");
  add("stationary signal absorbed into the floor", !!holdBest && holdBest.floorRise >= 8, holdBest ? `floor rose ${holdBest.floorRise} dB` : "no samples");

  const sweep = summary.perPhase.sweep;
  const sweepPasses = Object.values(sweep || {}).reduce((n, e) => n + e.passesAccepted, 0);
  add("sweep produced passes", sweepPasses >= 2, `${sweepPasses} accepted`);
  const channelsSeen = Object.values(summary.perPhase.hold || {}).filter(e => e.aboveMax > 20).length;
  add("only the transmitter channel was seen", channelsSeen === 1, `${channelsSeen} channel(s) above 20 dB`);

  for (const file of ["report.txt", "summary.json", "samples.csv", "passes.csv"]) {
    add(`${file} written`, fs.existsSync(path.join(outDir, file)), "");
  }

  console.log("");
  console.log("Self test result");
  let failed = 0;
  for (const c of checks) {
    if (!c.ok) failed++;
    console.log(`  ${c.ok ? "PASS" : "FAIL"}  ${c.name}${c.detail ? ` (${c.detail})` : ""}`);
  }
  console.log("");
  console.log(failed ? `SELF TEST FAILED: ${failed} check(s) failed` : "SELF TEST PASSED");
  if (failed) process.exitCode = 1;
  return summary;
}

// The guided phases. Each one tells the operator what to do with the
// transmitter, so the recorded data covers a baseline, a stationary signal, a
// real sweep and the return to baseline.
function buildPhases(opts, rl) {
  if (opts.free) {
    return [{
      id: "free",
      run: async () => {
        console.log(`Recording continuously for ${opts.free} s. Watch the receiver or move the transmitter as you like.`);
        for (let left = opts.free; left > 0; left -= 5) {
          process.stdout.write(`  ${left} s left\r`);
          await sleep(Math.min(5000, left * 1000));
        }
        process.stdout.write("            \r");
      },
    }];
  }

  const long = opts.seconds || 12;
  const short = Math.max(3, Math.round(long / 3));
  const steps = [
    { id: "baseline", title: "Baseline", detail: "Leave the transmitter OFF.", seconds: short, prompt: true },
    { id: "hold", title: "Transmitter on, held still", detail: "Turn the transmitter ON now and leave it where it normally sits.", seconds: long, prompt: true },
    { id: "sweep", title: "Sweep through the gate", detail: "Move the transmitter past the antenna the way a quad flies through, again and again.", seconds: long, prompt: true },
    { id: "off", title: "Transmitter off", detail: "Turn the transmitter OFF and put it down.", seconds: short, prompt: true },
  ];

  let index = 0;
  return steps.map(step => ({
    ...step,
    run: async () => {
      index++;
      console.log(`Phase ${index}/${steps.length}: ${step.title}`);
      console.log(`  ${step.detail}`);
      if (step.prompt && !opts.selfTest) await ask(rl, "  Press Enter to record this phase, or Ctrl+C to stop: ");
      const total = step.seconds;
      for (let left = total; left > 0; left -= 1) {
        process.stdout.write(`  recording ${total - left + 1}/${total} s\r`);
        await sleep(1000);
      }
      process.stdout.write("                          \r");
      console.log(`  ${step.title} recorded.`);
    },
  }));
}

// ---- output ----------------------------------------------------------------

async function finish(state, outDir, phases) {
  const phaseIds = phases.map(p => p.id);
  const phaseLabel = id => {
    const p = phases.find(x => x.id === id);
    return p ? `${p.id} (${p.title})` : id;
  };

  // samples.csv
  const sampleLines = ["phase,elapsed_ms,elapsed_s,mhz,level_db,floor_db,above_db,in_pass,gain,clips"];
  const t0 = state.startedAt.getTime();
  for (const s of state.samples) {
    sampleLines.push([s.phase, s.ms - t0, ((s.ms - t0) / 1000).toFixed(2), s.mhz, s.level, s.floor, s.above, s.inPass, s.gain, s.clips].join(","));
  }
  fs.writeFileSync(path.join(outDir, "samples.csv"), `${sampleLines.join("\n")}\n`, "utf8");

  // passes.csv
  const passLines = ["phase,at,chip_t,mhz,peak_db,duration_s,rejected"];
  for (const p of state.passes) {
    passLines.push([p.phase, p.at, p.chipT.toFixed(3), p.mhz, p.peakDb.toFixed(2), p.durationS.toFixed(3), p.rejected].map(csvCell).join(","));
  }
  fs.writeFileSync(path.join(outDir, "passes.csv"), `${passLines.join("\n")}\n`, "utf8");

  // Per phase, per slot aggregates.
  const byPhase = {};
  for (const id of phaseIds) byPhase[id] = {};
  for (const s of state.samples) {
    const bucket = byPhase[s.phase];
    if (!bucket) continue;
    const entry = bucket[s.mhz] || (bucket[s.mhz] = {
      mhz: s.mhz, samples: 0, levelMin: Infinity, levelMax: -Infinity, levelSum: 0,
      floorMin: Infinity, floorMax: -Infinity, aboveMax: -Infinity, floorFirst: null, floorLast: null,
      clips: 0, passesAccepted: 0, passesRejected: 0, passPeaks: [],
    });
    entry.samples++;
    entry.levelMin = Math.min(entry.levelMin, s.level);
    entry.levelMax = Math.max(entry.levelMax, s.level);
    entry.levelSum += s.level;
    entry.floorMin = Math.min(entry.floorMin, s.floor);
    entry.floorMax = Math.max(entry.floorMax, s.floor);
    entry.aboveMax = Math.max(entry.aboveMax, s.above);
    if (entry.floorFirst === null) entry.floorFirst = s.floor;
    entry.floorLast = s.floor;
    entry.clips += s.clips || 0;
  }
  for (const p of state.passes) {
    const bucket = byPhase[p.phase];
    if (!bucket) continue;
    const entry = bucket[p.mhz];
    if (!entry) continue;
    if (p.rejected) entry.passesRejected++;
    else {
      entry.passesAccepted++;
      entry.passPeaks.push(p.peakDb);
    }
  }
  for (const id of phaseIds) {
    for (const entry of Object.values(byPhase[id])) {
      entry.levelMin = round1(entry.levelMin);
      entry.levelMax = round1(entry.levelMax);
      entry.levelMean = round1(entry.levelSum / Math.max(1, entry.samples));
      entry.floorMin = round1(entry.floorMin);
      entry.floorMax = round1(entry.floorMax);
      entry.floorFirst = round1(entry.floorFirst);
      entry.floorLast = round1(entry.floorLast);
      entry.floorRise = round1(entry.floorLast - entry.floorFirst);
      entry.aboveMax = round1(entry.aboveMax);
      delete entry.levelSum;
    }
  }

  const summary = {
    tool: "fpvgate-c5mk-rssi-diagnostic",
    startedAt: localIso(state.startedAt),
    startedAtUtc: state.startedAt.toISOString(),
    port: state.port,
    portInfo: state.portInfo,
    settings: {
      pilotsMhz: state.opts.pilots,
      sensitivity: state.opts.sensitivity,
      enterDb: SENSITIVITY[state.opts.sensitivity].enterDb,
      exitDb: SENSITIVITY[state.opts.sensitivity].exitDb,
      minLapS: state.opts.minLap,
      mode: state.opts.free ? "free" : "guided",
    },
    receiverText: state.text.slice(0, 40),
    decode: state.stats,
    rawBytes: state.rawBytes,
    clockResets: state.clockResets,
    sampleCount: state.samples.length,
    passCount: state.passes.length,
    phases: phases.map(p => ({ id: p.id, title: p.title, detail: p.detail, startedAt: p.startedAt?.toISOString(), endedAt: p.endedAt?.toISOString() })),
    perPhase: byPhase,
  };
  fs.writeFileSync(path.join(outDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf8");

  if (state.opts.keepRaw && state.rawHead.length) {
    fs.writeFileSync(path.join(outDir, "raw-head.bin"), Buffer.concat(state.rawHead));
  }

  const report = renderReport(state, summary, phaseLabel);
  fs.writeFileSync(path.join(outDir, "report.txt"), report, "utf8");

  console.log(report);
  console.log(`Files written to ${outDir}`);
  return summary;
}

const round1 = v => (Number.isFinite(v) ? Math.round(v * 10) / 10 : null);
const round2 = v => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);

function renderReport(state, summary, phaseLabel) {
  const L = [];
  L.push("FPVGate C5MK RSSI diagnostic");
  L.push(`Run: ${localIso(state.startedAt)}`);
  L.push(`Port: ${state.port}${state.portInfo.manufacturer ? ` (${state.portInfo.manufacturer})` : ""} vid=${state.portInfo.vendorId || "?"} pid=${state.portInfo.productId || "?"}`);
  L.push(`Scan plan: ${summary.settings.pilotsMhz.join(", ")} MHz`);
  L.push(`Detector: ${summary.settings.sensitivity} (enter ${summary.settings.enterDb} dB / exit ${summary.settings.exitDb} dB above the floor), minimum lap ${summary.settings.minLapS} s`);
  L.push("");
  L.push(`Decode: bytes=${state.stats?.bytes ?? 0} frames=${state.stats?.frames ?? 0} records=${state.stats?.records ?? 0} crcErrors=${state.stats?.crcErrors ?? 0} lost=${state.stats?.lost ?? 0} clockResets=${state.clockResets}`);
  L.push("");
  if (state.text.length) {
    L.push("Receiver text:");
    for (const t of state.text.slice(0, 12)) for (const line of t.split("\n")) L.push(`  ${line}`);
    L.push("");
  } else {
    L.push("Receiver text: none received (the firmware sends this after `status`)");
    L.push("");
  }

  for (const p of state.phases) {
    const bucket = summary.perPhase[p.id];
    if (!bucket) continue;
    L.push(`Phase ${p.id}: ${p.detail}`);
    const entries = Object.values(bucket).sort((a, b) => a.mhz - b.mhz);
    if (!entries.length) {
      L.push("  no samples");
      L.push("");
      continue;
    }
    for (const e of entries) {
      L.push(
        `  ${e.mhz} MHz: level ${e.levelMin} to ${e.levelMax} dB (mean ${e.levelMean}), floor ${e.floorFirst} to ${e.floorLast} dB (rise ${e.floorRise}), `
        + `max ${e.aboveMax} dB above floor, passes ${e.passesAccepted} accepted / ${e.passesRejected} rejected`
        + (e.passPeaks.length ? `, accepted peaks ${e.passPeaks.map(v => round1(v)).join(", ")} dB` : ""),
      );
    }
    L.push("");
  }

  L.push(...observations(state, summary, phaseLabel));
  L.push("");
  L.push("Files: report.txt, summary.json, samples.csv, passes.csv" + (state.opts.keepRaw ? ", raw-head.bin" : ""));
  return L.join("\n");
}

// Factual statements about the recording. Each one is a direct reading of the
// numbers, so the report can be acted on without guessing.
function observations(state, summary, phaseLabel) {
  const L = ["Observations"];
  if (!summary.sampleCount) {
    L.push("  No samples were recorded, so the receiver sent no scan data at all.");
    L.push("  Check the USB cable and port, confirm the C5MK firmware is running and scanning, and make sure nothing else holds the port.");
    return L;
  }
  const phases = Object.keys(summary.perPhase);
  if (!phases.length) return ["Observations", "  no samples were recorded"];

  for (const id of phases) {
    const entries = Object.values(summary.perPhase[id]).sort((a, b) => b.aboveMax - a.aboveMax);
    const best = entries[0];
    if (!best) continue;
    L.push(`  ${phaseLabel(id)}: strongest channel ${best.mhz} MHz, peaking ${best.aboveMax} dB above its floor`);
    if (id === "hold" && best.floorRise >= 8) {
      L.push(`  ${phaseLabel(id)}: the floor climbed ${best.floorRise} dB onto a stationary transmitter, which is expected and is why a held transmitter stops reading a margin`);
    }
    const accepted = entries.reduce((n, e) => n + e.passesAccepted, 0);
    const rejected = entries.reduce((n, e) => n + e.passesRejected, 0);
    if (accepted || rejected) L.push(`  ${phaseLabel(id)}: ${accepted} passes accepted, ${rejected} rejected`);
  }

  const hold = summary.perPhase.hold || summary.perPhase.free;
  if (hold) {
    const best = Object.values(hold).sort((a, b) => b.aboveMax - a.aboveMax)[0];
    if (best && best.aboveMax < summary.settings.enterDb) {
      L.push(`  No channel reached the ${summary.settings.enterDb} dB entry threshold while the transmitter was on. Either the transmitter is on a channel that is not in the scan plan, or the receiver is not picking it up.`);
    } else if (best) {
      L.push(`  The transmitter was seen on ${best.mhz} MHz at up to ${best.aboveMax} dB above the floor, which is enough to clear the ${summary.settings.enterDb} dB entry threshold.`);
    }
  }
  const sweep = summary.perPhase.sweep;
  if (sweep) {
    const accepted = Object.values(sweep).reduce((n, e) => n + e.passesAccepted, 0);
    if (accepted) L.push(`  The sweep produced ${accepted} accepted passes, so lap timing would count them.`);
    else {
      const best = Object.values(sweep).sort((a, b) => b.aboveMax - a.aboveMax)[0];
      L.push(`  The sweep produced no accepted passes (best channel peaked ${best ? best.aboveMax : "?"} dB above its floor). A pass needs a rise above ${summary.settings.enterDb} dB followed by a fall below ${summary.settings.exitDb} dB.`);
    }
  }
  if ((state.stats?.crcErrors ?? 0) > 0 || (state.stats?.lost ?? 0) > 0) {
    L.push(`  The link reported ${state.stats.crcErrors} CRC errors and ${state.stats.lost} missing records, which means the USB link is dropping data.`);
  }
  return L;
}

main().catch(err => {
  console.error("");
  console.error(`Failed: ${err.message}`);
  if (/access denied|EBUSY|resource busy/i.test(err.message)) {
    console.error("That usually means another program holds the port. Close the companion, the browser timer and any serial monitor.");
  }
  if (/no such file|cannot open|ENOENT/i.test(err.message)) {
    console.error("Check the port name with: node tools/rssi-log.mjs --help, or list ports in Device Manager.");
  }
  process.exit(1);
});
