// Receiver transports. Both expose the same surface to the app:
//   state events, decoded records, text lines, send(line), configure()
// SerialReceiver owns one COM port at a time and reconnects after a loss.
// SimReceiver generates the same framed bytes and runs them through the same
// decoder, so the simulated path exercises the production parsing code.
import { EventEmitter } from "node:events";
import { SerialPort } from "serialport";
import { FrameDecoder, RecordDecoder, encodeRecordFrame, encodeTextFrame } from "./protocol.js";

function defaultStartS() {
  const v = Number(process.env.FPVGATE_SIM_START_S);
  return Number.isFinite(v) && v >= 0 ? v : 2.4;
}

function defaultLapS() {
  const v = Number(process.env.FPVGATE_SIM_LAP_S);
  return Number.isFinite(v) && v > 0 ? v : 6.0;
}

const ESPRESSIF_VID = "303a";
const ESPRESSIF_PID = "1001";
const RACEBAND = [5658, 5695, 5732, 5769, 5806, 5843, 5880, 5917];

function isoNow() {
  return new Date().toISOString();
}

function hex4(v) {
  if (v === undefined || v === null) return "";
  return String(v).toLowerCase().replace(/^0x/, "").padStart(4, "0");
}

function friendlyPortError(err, path) {
  const raw = err && err.message ? err.message : String(err || "unknown error");
  if (/in use|access|denied|busy|locked|claimed|sharing/i.test(raw)) {
    return `The receiver port ${path} is in use by another program or tab. Close the other serial app and try again.`;
  }
  if (/cannot open|no such file|not found|ENOENT|FileNotFound/i.test(raw)) {
    return `Receiver port ${path} was not found. Check the USB cable and reconnect the receiver.`;
  }
  return `Could not open ${path}: ${raw}`;
}

function openAsync(port) {
  return new Promise((resolve, reject) => port.open(err => (err ? reject(err) : resolve())));
}

function closeAsync(port) {
  return new Promise(resolve => {
    if (!port) return resolve();
    let isOpen = false;
    try { isOpen = typeof port.isOpen === "boolean" ? port.isOpen : true; } catch { isOpen = false; }
    if (!isOpen) return resolve();
    try {
      port.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

function writeAsync(port, bytes) {
  return new Promise((resolve, reject) => port.write(bytes, err => (err ? reject(err) : resolve())));
}

function setSignalsAsync(port, signals) {
  return new Promise((resolve, reject) => port.set(signals, err => (err ? reject(err) : resolve())));
}

export class SerialReceiver extends EventEmitter {
  constructor({
    SerialPortClass = SerialPort,
    listFn,
    serialOptions = {},
    autoReconnect = true,
    path = "",
    baudRate = 115200,
    logger = console,
  } = {}) {
    super();
    this.mode = "serial";
    this.SerialPortClass = SerialPortClass;
    this.listFn = listFn || (() => SerialPortClass.list());
    this.serialOptions = serialOptions;
    this.logger = logger;
    this._prefs = { path: path || "", baudRate: baudRate || 115200, autoReconnect: !!autoReconnect };
    this._targetPath = this._prefs.path;
    this._port = null;
    this._gen = 0;
    this._manual = true;
    this._retryTimer = null;
    this._writeChain = Promise.resolve();
    this._decoder = new FrameDecoder();
    this._recordDecoder = new RecordDecoder();
    this._connectedAt = null;
    this._connectionId = 0;
    this._retryAttempts = 0;
    this.state = this._blankState();
    this.state.ports = [];
  }

  _blankState() {
    return {
      mode: "serial",
      status: "disconnected",
      connected: false,
      retrying: false,
      connectionId: this._connectionId || 0,
      path: "",
      baudRate: this._prefs.baudRate,
      autoReconnect: this._prefs.autoReconnect,
      info: null,
      error: "",
      lastError: "",
      connectedAt: null,
      lastDataAt: null,
      lastText: "",
      firmware: "",
      ports: this.state ? this.state.ports : [],
      attempts: 0,
      nextRetryMs: null,
      stats: { frames: 0, text: 0, records: 0, crcErrors: 0, bytes: 0, lost: 0 },
    };
  }

  configure(settings = {}) {
    if (typeof settings.path === "string") {
      this._prefs.path = settings.path;
      if (!this._port) this._targetPath = settings.path;
    }
    if (Number.isFinite(settings.baudRate)) this._prefs.baudRate = settings.baudRate;
    if (typeof settings.autoReconnect === "boolean") this._prefs.autoReconnect = settings.autoReconnect;
    this.state.baudRate = this._prefs.baudRate;
    this.state.autoReconnect = this._prefs.autoReconnect;
    if (!this._prefs.autoReconnect) this._clearRetry();
  }

  async listPorts() {
    let ports = [];
    try {
      ports = (await this.listFn()) || [];
    } catch (err) {
      this.state.lastError = `Could not list serial ports: ${err.message}`;
      ports = [];
    }
    const clean = ports.map(p => ({
      path: p.path,
      manufacturer: p.manufacturer || "",
      serialNumber: p.serialNumber || "",
      pnpId: p.pnpId || "",
      friendlyName: p.friendlyName || "",
      vendorId: hex4(p.vendorId),
      productId: hex4(p.productId),
    }));
    this.state.ports = clean;
    return clean;
  }

  _isEspressif(port) {
    const vid = String(port.vendorId || "").toLowerCase().replace(/^0x/, "");
    const pid = String(port.productId || "").toLowerCase().replace(/^0x/, "");
    if (vid === ESPRESSIF_VID && pid === ESPRESSIF_PID) return true;
    return /espressif/i.test(port.manufacturer || "") || /espressif/i.test(port.friendlyName || "");
  }

  async _choosePort() {
    const ports = await this.listPorts();
    const wanted = this._targetPath || "";
    if (wanted) {
      return ports.find(p => p.path === wanted) || { path: wanted, manufacturer: "", serialNumber: "", vendorId: "", productId: "" };
    }
    return ports.find(p => this._isEspressif(p)) || null;
  }

  _emitState() {
    this.emit("state", this.getState());
  }

  _setState(patch) {
    Object.assign(this.state, patch);
    this._emitState();
  }

  _clearRetry() {
    if (this._retryTimer) clearTimeout(this._retryTimer);
    this._retryTimer = null;
    this.state.retrying = false;
    this.state.nextRetryMs = null;
  }

  _scheduleRetry() {
    if (this._manual || !this._prefs.autoReconnect) return;
    this._clearRetry();
    const delay = Math.min(5000, 1000 * 2 ** Math.min(this._retryAttempts, 3));
    this._retryAttempts++;
    this.state.retrying = true;
    this.state.nextRetryMs = Date.now() + delay;
    this._retryTimer = setTimeout(() => {
      this._retryTimer = null;
      this.state.retrying = false;
      if (this._manual) return;
      this.connect(this._targetPath || undefined).catch(() => {});
    }, delay);
    this._retryTimer.unref?.();
  }

  async connect(pathOverride) {
    if (this._port || this.state.status === "connecting") return false;
    if (pathOverride !== undefined && pathOverride !== null) this._targetPath = String(pathOverride);
    this._manual = false;
    this._clearRetry();
    this._setState({ status: "connecting", connected: false, error: "", nextRetryMs: null, attempts: this.state.attempts + 1 });

    const chosen = await this._choosePort();
    if (!chosen || !chosen.path) {
      const message = "No C5MK receiver found. Check the USB cable and that the receiver is powered.";
      this.state.lastError = message;
      this._setState({ status: "error", connected: false, error: message, attempts: this.state.attempts });
      this._scheduleRetry();
      if (this.state.retrying) this._emitState();
      return false;
    }

    const gen = ++this._gen;
    const path = chosen.path;
    let port;
    try {
      port = new this.SerialPortClass({
        path,
        baudRate: this._prefs.baudRate,
        dataBits: 8,
        stopBits: 1,
        parity: "none",
        rtscts: false,
        xon: false,
        xoff: false,
        hupcl: false,
        lock: true,
        autoOpen: false,
        ...this.serialOptions,
      });
    } catch (err) {
      const message = friendlyPortError(err, path);
      this.state.lastError = message;
      this._setState({ status: "error", connected: false, path, error: message });
      this._scheduleRetry();
      return false;
    }

    port.on("data", chunk => {
      if (this._port === port && gen === this._gen) this._onData(chunk);
    });
    port.on("error", err => {
      if (this._port === port && gen === this._gen) this._onPortError(err, path);
    });
    port.on("close", err => {
      if (this._port === port && gen === this._gen) this._onPortClosed(err);
    });

    try {
      await openAsync(port);
    } catch (err) {
      if (gen === this._gen) {
        const message = friendlyPortError(err, path);
        this.state.lastError = message;
        this._setState({ status: "error", connected: false, path, error: message });
        this._scheduleRetry();
      }
      return false;
    }

    if (gen !== this._gen || this._manual) {
      await closeAsync(port);
      return false;
    }

    // Match the browser link: low DTR and RTS so opening the port does not
    // reset the C5. Some USB-serial stacks ignore these lines.
    try {
      await setSignalsAsync(port, { dtr: false, rts: false });
    } catch { /* not fatal */ }

    if (gen !== this._gen || this._manual) {
      await closeAsync(port);
      return false;
    }

    this._port = port;
    this._connectedAt = isoNow();
    this._connectionId++;
    this._retryAttempts = 0;
    this._decoder = new FrameDecoder({ onFrame: (type, payload) => this._onFrame(type, payload) });
    this._recordDecoder = new RecordDecoder();
    this._writeChain = Promise.resolve();
    const patch = {
      status: "connected",
      connected: true,
      retrying: false,
      connectionId: this._connectionId,
      path,
      baudRate: this._prefs.baudRate,
      autoReconnect: this._prefs.autoReconnect,
      info: {
        path,
        manufacturer: chosen.manufacturer || "",
        serialNumber: chosen.serialNumber || "",
        vendorId: chosen.vendorId || "",
        productId: chosen.productId || "",
      },
      error: "",
      lastError: "",
      connectedAt: this._connectedAt,
      lastDataAt: null,
      lastText: "",
      firmware: "",
      attempts: 0,
      nextRetryMs: null,
      stats: this.getStats(),
    };
    this._setState(patch);
    return true;
  }

  _onData(chunk) {
    this.state.lastDataAt = isoNow();
    this._decoder.push(chunk);
  }

  _onFrame(type, payload) {
    if (type === "T") {
      const text = payload.toString("utf8");
      this.state.lastText = text.slice(0, 4000);
      const m = /firmware\s+([^\s,;]+)/i.exec(text);
      if (m) this.state.firmware = m[1];
      this.emit("text", text);
      return;
    }
    if (type === "R") {
      const record = this._recordDecoder.decode(payload);
      if (record) this.emit("record", record);
      return;
    }
    if (type === "C") this.emit("capture", payload);
  }

  _onPortError(err, path) {
    const message = friendlyPortError(err, path);
    this.state.lastError = message;
    this._handleLoss(err);
  }

  _onPortClosed(err) {
    this._handleLoss(err);
  }

  _detachPort(port) {
    if (!port) return;
    try { port.removeAllListeners("data"); } catch { /* ignore */ }
    try { port.removeAllListeners("error"); } catch { /* ignore */ }
    try { port.removeAllListeners("close"); } catch { /* ignore */ }
    try { port.removeAllListeners("open"); } catch { /* ignore */ }
  }

  _handleLoss(err) {
    const port = this._port;
    if (!port) return;
    this._port = null;
    this._gen++;
    this._detachPort(port);
    closeAsync(port).catch(() => {});
    const detail = err && err.message ? err.message : "";
    const message = detail ? `Receiver disconnected: ${detail}` : "Receiver disconnected. Check the USB cable.";
    this.state.lastError = message;
    const patch = {
      status: "error",
      connected: false,
      retrying: false,
      info: null,
      error: message,
      nextRetryMs: null,
      stats: this.getStats(),
    };
    this._setState(patch);
    if (!this._manual) {
      this._scheduleRetry();
      if (this.state.retrying) this._emitState();
    }
  }

  async disconnect() {
    this._manual = true;
    this._clearRetry();
    this._gen++;
    const port = this._port;
    const wasActive = !!port || this.state.connected || this.state.status === "connecting";
    this._port = null;
    this._detachPort(port);
    if (port) await closeAsync(port).catch(() => {});
    if (wasActive) {
      this._setState({
        status: "disconnected",
        connected: false,
        retrying: false,
        info: null,
        path: "",
        error: "",
        nextRetryMs: null,
        stats: this.getStats(),
      });
    }
    return true;
  }

  async reconnect(pathOverride) {
    await this.disconnect();
    return this.connect(pathOverride);
  }

  send(line) {
    const port = this._port;
    if (!port || !this.state.connected) return Promise.resolve(false);
    const bytes = Buffer.from(String(line).trim() + "\n", "utf8");
    this._writeChain = this._writeChain
      .then(async () => {
        if (this._port !== port || !this.state.connected) return false;
        await writeAsync(port, bytes);
        return true;
      })
      .catch(err => {
        this.state.lastError = `Receiver write failed: ${err.message}`;
        if (this._port === port) this._handleLoss(err);
        return false;
      });
    return this._writeChain;
  }

  getStats() {
    const f = this._decoder ? this._decoder.stats : {};
    const r = this._recordDecoder ? this._recordDecoder.stats : {};
    return {
      frames: f.frames || 0,
      text: f.text || 0,
      records: f.records || 0,
      crcErrors: f.crcErrors || 0,
      bytes: f.bytes || 0,
      lost: r.lost || 0,
    };
  }

  getState() {
    const stats = this.getStats();
    return {
      ...this.state,
      stats,
      // A port that opened but never delivered a byte is not a working link.
      // Exposing it separately stops the UI showing a false green light when
      // the receiver firmware is not running or the cable only carries power.
      streaming: !!this.state.connected && stats.bytes > 0,
      ports: this.state.ports.map(p => ({ ...p })),
      info: this.state.info ? { ...this.state.info } : null,
    };
  }
}

// Deterministic PRNG for repeatable simulated noise.
function makeRng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

export class SimReceiver extends EventEmitter {
  constructor({ tickMs = 5, autoPasses = true, seed = 20261, baseLapS = defaultLapS(), startS = defaultStartS(), logger = console } = {}) {
    super();
    this.mode = "sim";
    this.tickMs = tickMs;
    this.autoPasses = autoPasses;
    this.baseLapS = baseLapS;
    this.startS = startS;
    this.logger = logger;
    this._rng = makeRng(seed);
    this._gain = 0.6;
    this._timer = null;
    this._scanning = false;
    this._mhz = [...RACEBAND];
    this._seq = 0;
    this._clockUs = 0;
    this._connectionId = 0;
    this._connected = false;
    this._decoder = new FrameDecoder({ onFrame: (type, payload) => this._onFrame(type, payload) });
    this._recordDecoder = new RecordDecoder();
    this.state = {
      mode: "sim",
      status: "disconnected",
      connected: false,
      retrying: false,
      connectionId: 0,
      path: "sim://c5mk",
      baudRate: 115200,
      autoReconnect: true,
      info: { path: "sim://c5mk", manufacturer: "FPVGate simulator", serialNumber: "SIMULATOR", vendorId: "sim", productId: "sim" },
      error: "",
      lastError: "",
      connectedAt: null,
      lastDataAt: null,
      lastText: "",
      firmware: "simulator",
      ports: [{ path: "sim://c5mk", manufacturer: "FPVGate simulator", serialNumber: "SIMULATOR", vendorId: "sim", productId: "sim" }],
      attempts: 0,
      nextRetryMs: null,
    };
  }

  _gauss() {
    const u = Math.max(this._rng(), 1e-9);
    const v = this._rng();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }

  configure(settings = {}) {
    if (typeof settings.autoReconnect === "boolean") this.state.autoReconnect = settings.autoReconnect;
    if (Number.isFinite(settings.baudRate)) this.state.baudRate = settings.baudRate;
  }

  async listPorts() {
    return this.state.ports.map(p => ({ ...p }));
  }

  async connect() {
    if (this._connected) return false;
    this.state.status = "connecting";
    this.emit("state", this.getState());
    this._connected = true;
    this._connectionId++;
    this._seq = 0;
    this._clockUs = 0; // a restarted receiver, exercises clock re-anchoring
    this._scanning = false;
    this._decoder = new FrameDecoder({ onFrame: (type, payload) => this._onFrame(type, payload) });
    this._recordDecoder = new RecordDecoder();
    Object.assign(this.state, {
      status: "connected",
      connected: true,
      connectionId: this._connectionId,
      error: "",
      lastError: "",
      connectedAt: isoNow(),
      lastDataAt: null,
      lastText: "",
      firmware: "simulator",
      attempts: 0,
    });
    this.emit("state", this.getState());
    return true;
  }

  async disconnect() {
    const was = this._connected || this.state.connected;
    this._connected = false;
    this._scanning = false;
    this._stopTimer();
    if (was) {
      Object.assign(this.state, { status: "disconnected", connected: false, error: "", info: null });
      this.emit("state", this.getState());
    }
    return true;
  }

  async reconnect() {
    await this.disconnect();
    return this.connect();
  }

  send(line) {
    if (!this._connected) return Promise.resolve(false);
    const cmd = String(line).trim();
    if (!cmd) return Promise.resolve(true);
    if (cmd === "status") {
      this._text(`FPVGate C5MK ready\nfirmware ${this.state.firmware}\npilots ${this._mhz.join(",")}\nscan ${this._scanning ? "on" : "off"}\n`);
    } else if (cmd === "scan on") {
      this._scanning = true;
      this._startTimer();
      this._text("scan on\n");
    } else if (cmd === "scan off") {
      this._scanning = false;
      this._stopTimer();
      this._text("scan off\n");
    } else if (cmd.startsWith("pilots ")) {
      const arg = cmd.slice(7).trim();
      let list;
      if (arg === "rb") list = [...RACEBAND];
      else list = arg.split(/[ ,]+/).filter(Boolean).map(Number);
      const valid = list.length >= 1 && list.length <= 8 && list.every(v => Number.isInteger(v) && v >= 5100 && v <= 5950);
      if (valid) {
        this._mhz = list;
        this._text(`pilots ${list.join(",")}\n`);
      } else {
        this._text("pilots: 1-8 values, 5100-5950 MHz, or 'rb'\n");
      }
    } else if (cmd === "quit") {
      this._text("simulator ready\n");
    } else {
      this._text(`sim: ignored command "${cmd}"\n`);
    }
    return Promise.resolve(true);
  }

  _text(text) {
    if (!this._connected) return;
    this._decoder.push(encodeTextFrame(text));
  }

  _onFrame(type, payload) {
    if (type === "T") {
      const text = payload.toString("utf8");
      this.state.lastText = text.slice(0, 4000);
      this.emit("text", text);
    } else if (type === "R") {
      const record = this._recordDecoder.decode(payload);
      if (record) this.emit("record", record);
    }
  }

  _startTimer() {
    this._stopTimer();
    this._timer = setInterval(() => this._tick(), this.tickMs);
    this._timer.unref?.();
  }

  _stopTimer() {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
  }

  // Pass crossings are deterministic in the simulator clock so the demo is
  // repeatable. Every enabled or disabled slot still produces signal passes;
  // the engine decides which slots participate in timing.
  _crossingsAround(slot, tSec) {
    if (!this.autoPasses) return [];
    const start = this.startS + slot * 0.62;
    const period = this.baseLapS + slot * 0.47;
    const kNow = Math.max(0, Math.round((tSec - start) / period));
    const out = [];
    for (let k = Math.max(1, kNow - 2); k <= kNow + 2; k++) {
      // Slight per-lap variation gives slower and faster laps, so PBs occur.
      const tc = start + (k - 1) * period + 0.06 * period * Math.sin(k * 1.7 + slot * 0.9);
      out.push({ tc, k, peakDb: 24 + (slot % 3) * 1.5 + 1.2 * Math.sin(k * 0.8 + slot) });
    }
    return out;
  }

  _level(slot, tSec) {
    const floor = 4;
    let above = 0;
    for (const c of this._crossingsAround(slot, tSec)) {
      const r = (tSec - c.tc) * 10; // 20 m/s, 2 m closest distance
      above = Math.max(above, c.peakDb - 10 * Math.log10(1 + r * r));
    }
    const value = floor + Math.max(0, above) + 0.6 * this._gauss();
    return value;
  }

  _tick() {
    if (!this._connected || !this._scanning) return;
    const tickUs = this.tickMs * 1000;
    const cycleStartUs = this._clockUs;
    this._clockUs += tickUs;
    const tSec = (cycleStartUs + tickUs / 2) / 1e6;
    const n = this._mhz.length;
    const entries = [];
    for (let i = 0; i < n; i++) {
      const tUs = (cycleStartUs + Math.floor((i * tickUs) / Math.max(1, n))) >>> 0;
      const tEntry = tUs / 1e6;
      const db = this._level(i % 8, tEntry);
      const cdb = Math.round(db * 100);
      entries.push({
        tUs: (tUs > 0xFFFFFFFF ? tUs % 0x100000000 : tUs) >>> 0,
        rawCdb: cdb,
        filtCdb: cdb,
        mhz: this._mhz[i],
        gain: 30,
        clips: 0,
        flags: 0,
      });
    }
    this.state.lastDataAt = isoNow();
    this._decoder.push(encodeRecordFrame({ seq: this._seq++ & 0xFFFF, count: n, drops: 0, cycleUs: tickUs, entries }));
  }

  getStats() {
    const f = this._decoder ? this._decoder.stats : {};
    const r = this._recordDecoder ? this._recordDecoder.stats : {};
    return {
      frames: f.frames || 0,
      text: f.text || 0,
      records: f.records || 0,
      crcErrors: f.crcErrors || 0,
      bytes: f.bytes || 0,
      lost: r.lost || 0,
    };
  }

  getState() {
    const stats = this.getStats();
    return {
      ...this.state,
      stats,
      // The simulator always has a synthetic feed once connected, so it does
      // not wait for decoded bytes to count as streaming.
      streaming: !!this.state.connected,
      ports: this.state.ports.map(p => ({ ...p })),
      info: this.state.info ? { ...this.state.info } : null,
    };
  }
}
