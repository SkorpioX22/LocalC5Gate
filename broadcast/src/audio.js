// Windows speech and beep playback through persistent PowerShell workers.
// Playback is serialized by each worker and driven from Node without blocking
// the event loop, so serial reads and lap timing never wait for audio.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";

const SAMPLE_RATE = 44100;

// Bright square beep with short fades. Peak is normalized to 82% at full volume.
export function toneWav({ frequency = 1000, durationMs = 100, volume = 35 } = {}) {
  const freq = Math.max(50, Math.min(8000, Number(frequency) || 1000));
  const ms = Math.max(20, Math.min(2000, Number(durationMs) || 100));
  const vol = Math.max(0, Math.min(100, Number(volume) || 0));
  const samples = Math.max(1, Math.round((SAMPLE_RATE * ms) / 1000));
  const peak = 0.82 * (vol / 100);
  const data = Buffer.alloc(samples * 2);
  const attack = Math.max(1, Math.round(SAMPLE_RATE * 0.005));
  const release = Math.max(1, Math.round(SAMPLE_RATE * 0.025));
  for (let i = 0; i < samples; i++) {
    let env = 1;
    if (i < attack) env = i / attack;
    const fromEnd = samples - 1 - i;
    if (fromEnd < release) env = Math.min(env, fromEnd / release);
    const wave = Math.sin((2 * Math.PI * freq * i) / SAMPLE_RATE) >= 0 ? 1 : -1;
    const s = wave * peak * env;
    data.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(s * 32767))), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

const clampInt = (v, lo, hi, fallback) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, Math.round(n)));
};

function spawnWorker({ command, args, spawnFn, logger, label }) {
  try {
    const child = spawnFn(command, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    if (!child || !child.stdout || !child.stdin) throw new Error(`${label} worker did not provide stdio pipes`);
    if (logger) {
      child.on("error", err => logger.warn?.(`${label} worker error: ${err.message}`));
    }
    return { child, error: null };
  } catch (err) {
    return { child: null, error: err instanceof Error ? err.message : String(err) };
  }
}

function readLines(stream, onLine, onRaw) {
  let buf = "";
  stream.setEncoding("utf8");
  stream.on("data", chunk => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, "");
      buf = buf.slice(nl + 1);
      if (line.trim()) onLine(line);
    }
    if (buf.length > 65536) {
      onRaw?.(buf);
      buf = "";
    }
  });
  stream.on("error", () => {});
}

function workerArgs(workerPath) {
  return ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", workerPath];
}

// Sequential Windows SAPI speech queue. One utterance at a time; PB and
// finish calls jump ahead of normal lap calls; repeated keys are dropped.
export class TtsService extends EventEmitter {
  constructor({
    workerPath,
    workerArguments = null,
    command = "powershell.exe",
    spawnFn = spawn,
    logger = console,
    onChange = () => {},
    maxQueue = 30,
    dedupeWindowMs = 30000,
  } = {}) {
    super();
    this.workerPath = workerPath;
    this.workerArguments = workerArguments;
    this.command = command;
    this.spawnFn = spawnFn;
    this.logger = logger;
    this.onChange = onChange;
    this.maxQueue = maxQueue;
    this.dedupeWindowMs = dedupeWindowMs;
    this._queue = [];
    this._current = null;
    this._child = null;
    this._stopping = false;
    this._stderr = "";
    this._seq = 0;
    this._dedupe = new Map();
    this._status = {
      ready: false,
      available: false,
      error: "",
      defaultVoice: "",
      voices: [],
      speaking: false,
      queued: 0,
      current: null,
      lastError: "",
    };
  }

  start() {
    if (this._child) return this;
    if (!this.workerPath) {
      this._fail("Speech worker path is not set.");
      return this;
    }
    this._stopping = false;
    this._stderr = "";
    const { child, error } = spawnWorker({
      command: this.command,
      args: this.workerArguments || workerArgs(this.workerPath),
      spawnFn: this.spawnFn,
      logger: this.logger,
      label: "Speech",
    });
    if (!child) {
      this._fail(error || "Could not start Windows speech worker.");
      return this;
    }
    this._child = child;
    readLines(child.stdout, line => this._line(line));
    readLines(child.stderr, line => {
      this._stderr += `${line}\n`;
      if (this._stderr.length > 2000) this._stderr = this._stderr.slice(-2000);
    });
    child.stdin.on("error", () => {});
    child.on("error", err => {
      if (this._child === child) {
        this._child = null;
        this._fail(`Speech worker error: ${err.message}`);
      }
    });
    child.on("exit", (code, signal) => {
      if (this._child !== child) return;
      this._child = null;
      const hadCurrent = this._current;
      this._current = null;
      this._queue = [];
      const detail = this._stderr.trim().split(/\r?\n/).filter(Boolean).slice(-1)[0];
      const reason = this._stopping ? "" : `Speech worker stopped (${signal || `exit ${code}`})${detail ? `: ${detail}` : ""}`;
      if (hadCurrent && !this._stopping) this._status.lastError = reason;
      this._status.ready = false;
      this._status.available = false;
      this._status.speaking = false;
      this._status.queued = 0;
      this._status.current = null;
      if (!this._stopping) this._status.error = reason || "Speech worker stopped.";
      this.onChange();
      this.emit("exit", code, signal);
    });
    return this;
  }

  _fail(message) {
    this._status.ready = false;
    this._status.available = false;
    this._status.error = message;
    this._status.lastError = message;
    this._status.speaking = false;
    this._status.queued = 0;
    this._status.current = null;
    this.onChange();
  }

  _line(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.event === "ready") {
      const voices = Array.isArray(msg.voices) ? msg.voices : msg.voices ? [msg.voices] : [];
      this._status.voices = voices.filter(v => v && typeof v.name === "string");
      if (typeof msg.default === "string") this._status.defaultVoice = msg.default;
      this._status.ready = true;
      this._status.available = true;
      this._status.error = "";
      this.onChange();
      this._pump();
      return;
    }
    if (msg.event === "fatal") {
      this._fail(`Windows speech unavailable: ${msg.error || "unknown error"}`);
      return;
    }
    if (msg.id === undefined || !this._current || String(this._current.id) !== String(msg.id)) return;
    if (msg.ok === false) this._status.lastError = String(msg.error || "speech failed");
    this._current = null;
    this._status.current = null;
    this._status.speaking = false;
    this.onChange();
    if (msg.ok === false) this.emit("speechError", this._status.lastError);
    this._pump();
  }

  speak(text, { priority = "normal", key = null, voice = "", rate = 1, volume = 85 } = {}) {
    if (!this._status.ready || !this._child) return false;
    const clean = String(text ?? "").replace(/\s+/g, " ").trim();
    if (!clean) return false;
    const now = Date.now();
    if (key) {
      this._pruneDedupe(now);
      const seen = this._dedupe.get(key);
      if (seen !== undefined && now - seen < this.dedupeWindowMs) return false;
      this._dedupe.set(key, now);
    }
    const installed = this._status.voices.map(v => v.name);
    let chosenVoice = String(voice || "");
    if (chosenVoice && installed.length && !installed.includes(chosenVoice)) chosenVoice = "";
    const item = {
      id: ++this._seq,
      text: clean,
      priority: priority === "high" ? "high" : "normal",
      key,
      voice: chosenVoice,
      rate: clampInt(rate, -10, 10, 1),
      volume: clampInt(volume, 0, 100, 85),
    };
    if (item.priority === "high") {
      let at = 0;
      while (at < this._queue.length && this._queue[at].priority === "high") at++;
      this._queue.splice(at, 0, item);
    } else {
      this._queue.push(item);
    }
    while (this._queue.length > this.maxQueue) {
      const drop = this._queue.findIndex(q => q.priority !== "high");
      if (drop >= 0) this._queue.splice(drop, 1);
      else this._queue.shift();
    }
    this._status.queued = this._queue.length;
    this.onChange();
    this._pump();
    return true;
  }

  _pruneDedupe(now) {
    if (this._dedupe.size < 200) return;
    for (const [key, at] of this._dedupe) if (now - at >= this.dedupeWindowMs) this._dedupe.delete(key);
  }

  _pump() {
    if (this._current || !this._status.ready || !this._child || !this._queue.length) {
      this._status.queued = this._queue.length;
      return;
    }
    const item = this._queue.shift();
    this._current = item;
    this._status.current = { key: item.key, text: item.text, priority: item.priority };
    this._status.speaking = true;
    this._status.queued = this._queue.length;
    const voiceB64 = Buffer.from(item.voice, "utf8").toString("base64");
    const textB64 = Buffer.from(item.text, "utf8").toString("base64");
    try {
      this._child.stdin.write(`${item.id}\t${voiceB64}\t${textB64}\t${item.rate}\t${item.volume}\n`);
    } catch (err) {
      this._current = null;
      this._status.current = null;
      this._status.speaking = false;
      this._status.lastError = `Speech write failed: ${err.message}`;
    }
    this.onChange();
  }

  clearQueue() {
    this._queue = [];
    this._status.queued = 0;
    this.onChange();
  }

  getStatus() {
    return { ...this._status, voices: [...this._status.voices], current: this._status.current ? { ...this._status.current } : null };
  }

  async stop() {
    this._stopping = true;
    this._queue = [];
    this._status.queued = 0;
    const child = this._child;
    if (!child) return;
    await new Promise(resolve => {
      let done = false;
      const finish = () => { if (!done) { done = true; clearTimeout(timer); resolve(); } };
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* ignore */ }
        finish();
      }, 500);
      timer.unref?.();
      child.once("exit", finish);
      try {
        child.stdin.write("quit\n");
        child.stdin.end();
      } catch {
        try { child.kill(); } catch { /* ignore */ }
      }
    });
    if (this._child === child) this._child = null;
  }
}

function toneFileName({ frequency, durationMs, volume }) {
  return `tone-${frequency}Hz-${durationMs}ms-v${volume}.wav`;
}

export const BEEP_PATTERNS = {
  lap: [{ frequency: 1040, durationMs: 75 }, { frequency: 1320, durationMs: 75, gapMs: 45 }],
  pb: [{ frequency: 880, durationMs: 90 }, { frequency: 1175, durationMs: 90, gapMs: 35 }, { frequency: 1568, durationMs: 150, gapMs: 35 }],
  raceStart: [{ frequency: 740, durationMs: 100 }, { frequency: 988, durationMs: 100, gapMs: 40 }, { frequency: 1318, durationMs: 220, gapMs: 40 }],
  raceEnd: [{ frequency: 1318, durationMs: 110 }, { frequency: 988, durationMs: 110, gapMs: 45 }, { frequency: 740, durationMs: 220, gapMs: 45 }],
  receiverDisconnect: [{ frequency: 440, durationMs: 150 }, { frequency: 330, durationMs: 220, gapMs: 65 }],
  receiverReconnect: [{ frequency: 660, durationMs: 100 }, { frequency: 880, durationMs: 180, gapMs: 45 }],
};

export function patternWav(pattern, volume = 75) {
  const notes = Array.isArray(pattern) ? pattern : [];
  const chunks = [];
  for (const note of notes) {
    const wav = toneWav({ frequency: note.frequency, durationMs: note.durationMs, volume });
    chunks.push(wav.subarray(44));
    const gapSamples = Math.round(SAMPLE_RATE * clampInt(note.gapMs ?? 0, 0, 500, 0) / 1000);
    if (gapSamples) chunks.push(Buffer.alloc(gapSamples * 2));
  }
  const data = Buffer.concat(chunks);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(SAMPLE_RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

// Sequential beep queue backed by System.Media.SoundPlayer in a worker.
export class BeepService extends EventEmitter {
  constructor({
    workerPath,
    wavDir,
    command = "powershell.exe",
    spawnFn = spawn,
    logger = console,
    onChange = () => {},
    maxQueue = 4,
  } = {}) {
    super();
    this.workerPath = workerPath;
    this.wavDir = wavDir;
    this.command = command;
    this.spawnFn = spawnFn;
    this.logger = logger;
    this.onChange = onChange;
    this.maxQueue = maxQueue;
    this._queue = [];
    this._current = null;
    this._child = null;
    this._stopping = false;
    this._stderr = "";
    this._seq = 0;
    this._readyFiles = new Set();
    this._status = {
      ready: false,
      available: false,
      error: "",
      queued: 0,
      current: null,
      lastPlayed: null,
      lastPlayedAt: null,
      lastError: "",
    };
  }

  start() {
    if (this._child) return this;
    if (!this.workerPath || !this.wavDir) {
      this._fail("Beep worker path or tone folder is not set.");
      return this;
    }
    this._stopping = false;
    this._stderr = "";
    try { fs.mkdirSync(this.wavDir, { recursive: true }); } catch { /* reported by worker */ }
    const { child, error } = spawnWorker({
      command: this.command,
      args: workerArgs(this.workerPath),
      spawnFn: this.spawnFn,
      logger: this.logger,
      label: "Beep",
    });
    if (!child) {
      this._fail(error || "Could not start Windows beep worker.");
      return this;
    }
    this._child = child;
    readLines(child.stdout, line => this._line(line));
    readLines(child.stderr, line => {
      this._stderr += `${line}\n`;
      if (this._stderr.length > 2000) this._stderr = this._stderr.slice(-2000);
    });
    child.stdin.on("error", () => {});
    child.on("error", err => {
      if (this._child === child) {
        this._child = null;
        this._fail(`Beep worker error: ${err.message}`);
      }
    });
    child.on("exit", (code, signal) => {
      if (this._child !== child) return;
      this._child = null;
      this._current = null;
      this._queue = [];
      const detail = this._stderr.trim().split(/\r?\n/).filter(Boolean).slice(-1)[0];
      const reason = this._stopping ? "" : `Beep worker stopped (${signal || `exit ${code}`})${detail ? `: ${detail}` : ""}`;
      this._status.ready = false;
      this._status.available = false;
      this._status.queued = 0;
      this._status.current = null;
      if (!this._stopping) {
        this._status.error = reason || "Beep worker stopped.";
        this._status.lastError = this._status.error;
      }
      this.onChange();
      this.emit("exit", code, signal);
    });
    return this;
  }

  _fail(message) {
    this._status.ready = false;
    this._status.available = false;
    this._status.error = message;
    this._status.lastError = message;
    this._status.queued = 0;
    this._status.current = null;
    this.onChange();
  }

  _line(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.event === "ready") {
      this._status.ready = true;
      this._status.available = true;
      this._status.error = "";
      this.onChange();
      this._pump();
      return;
    }
    if (msg.event === "fatal") {
      this._fail(`Windows beep playback unavailable: ${msg.error || "unknown error"}`);
      return;
    }
    if (!this._current) return;
    if (msg.ok === false) this._status.lastError = String(msg.error || "beep playback failed");
    else {
      this._status.lastPlayed = this._current.label;
      this._status.lastPlayedAt = new Date().toISOString();
    }
    this._current = null;
    this._status.current = null;
    this._status.queued = this._queue.length;
    this.onChange();
    this._pump();
  }

  tonePath({ frequency, durationMs, volume }) {
    const clean = {
      frequency: clampInt(frequency, 200, 2000, 1000),
      durationMs: clampInt(durationMs, 40, 600, 100),
      volume: clampInt(volume, 0, 100, 35),
    };
    return {
      ...clean,
      name: toneFileName(clean),
      path: path.join(this.wavDir, toneFileName(clean)),
    };
  }

  // Generate tone files ahead of time so the cue path does no file writes.
  async prewarm(beepConfig, patterns = null) {
    if (!beepConfig || !this.wavDir) return;
    const volume = clampInt(beepConfig.volume, 0, 100, 35);
    const jobs = [];
    for (const [name, event] of Object.entries(beepConfig.events || {})) {
      if (patterns?.[name]) {
        const fileName = `pattern-${name}-v${volume}.wav`;
        if (this._readyFiles.has(fileName)) continue;
        const filePath = path.join(this.wavDir, fileName);
        jobs.push(fs.promises.mkdir(this.wavDir, { recursive: true })
          .then(() => fs.promises.writeFile(filePath, patternWav(patterns[name], volume)))
          .then(() => this._readyFiles.add(fileName))
          .catch(err => { this._status.lastError = `Could not prepare beep pattern: ${err.message}`; }));
        continue;
      }
      const tone = this.tonePath({ frequency: event.frequency, durationMs: event.durationMs, volume });
      if (this._readyFiles.has(tone.name)) continue;
      jobs.push(this._ensureFile(tone).then(() => this._readyFiles.add(tone.name)).catch(err => {
        this._status.lastError = `Could not prepare beep tone: ${err.message}`;
      }));
    }
    await Promise.all(jobs);
  }

  async _ensureFile(tone) {
    await fs.promises.mkdir(this.wavDir, { recursive: true });
    try {
      const st = await fs.promises.stat(tone.path);
      if (st.size > 44) return;
    } catch { /* generate below */ }
    await fs.promises.writeFile(tone.path, toneWav(tone));
  }

  _ensureFileSync(tone) {
    try {
      if (fs.existsSync(tone.path) && fs.statSync(tone.path).size > 44) return;
    } catch { /* generate below */ }
    fs.mkdirSync(this.wavDir, { recursive: true });
    fs.writeFileSync(tone.path, toneWav(tone));
  }

  playTone({ frequency, durationMs, volume = 35, label = "beep" } = {}) {
    if (!this._status.ready || !this._child) return false;
    const tone = this.tonePath({ frequency, durationMs, volume });
    if (tone.volume <= 0) return false;
    if (!this._readyFiles.has(tone.name)) {
      try { this._ensureFileSync(tone); this._readyFiles.add(tone.name); } catch (err) {
        this._status.lastError = `Could not write beep tone: ${err.message}`;
        return false;
      }
    }
    const item = { id: ++this._seq, label, path: tone.path };
    this._queue.push(item);
    // Keep latency low: drop the oldest waiting cue if a burst piles up.
    while (this._queue.length > this.maxQueue) this._queue.shift();
    this._status.queued = this._queue.length;
    this.onChange();
    this._pump();
    return true;
  }

  playPattern(pattern, { volume = 75, label = "beep" } = {}) {
    if (!this._status.ready || !this._child || !Array.isArray(pattern) || !pattern.length) return false;
    const cleanVolume = clampInt(volume, 0, 100, 75);
    if (cleanVolume <= 0) return false;
    const safeLabel = String(label).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80) || "beep";
    const name = `pattern-${safeLabel}-v${cleanVolume}.wav`;
    const tonePath = path.join(this.wavDir, name);
    if (!this._readyFiles.has(name)) {
      try {
        fs.mkdirSync(this.wavDir, { recursive: true });
        fs.writeFileSync(tonePath, patternWav(pattern, cleanVolume));
        this._readyFiles.add(name);
      } catch (err) {
        this._status.lastError = `Could not write beep pattern: ${err.message}`;
        return false;
      }
    }
    this._queue.push({ id: ++this._seq, label, path: tonePath });
    while (this._queue.length > this.maxQueue) this._queue.shift();
    this._status.queued = this._queue.length;
    this.onChange();
    this._pump();
    return true;
  }

  _pump() {
    if (this._current || !this._status.ready || !this._child || !this._queue.length) {
      this._status.queued = this._queue.length;
      return;
    }
    const item = this._queue.shift();
    this._current = item;
    this._status.current = item.label;
    this._status.queued = this._queue.length;
    const b64 = Buffer.from(item.path, "utf8").toString("base64");
    try {
      this._child.stdin.write(`${b64}\n`);
    } catch (err) {
      this._current = null;
      this._status.current = null;
      this._status.lastError = `Beep write failed: ${err.message}`;
    }
    this.onChange();
  }

  getStatus() {
    return { ...this._status };
  }

  async stop() {
    this._stopping = true;
    this._queue = [];
    this._status.queued = 0;
    const child = this._child;
    if (!child) return;
    await new Promise(resolve => {
      let done = false;
      const finish = () => { if (!done) { done = true; clearTimeout(timer); resolve(); } };
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* ignore */ }
        finish();
      }, 500);
      timer.unref?.();
      child.once("exit", finish);
      try {
        child.stdin.write("quit\n");
        child.stdin.end();
      } catch {
        try { child.kill(); } catch { /* ignore */ }
      }
    });
    if (this._child === child) this._child = null;
  }
}
