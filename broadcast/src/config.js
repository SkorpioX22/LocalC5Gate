// Configuration defaults, validation, deep merge and local JSON persistence.
import fs from "node:fs";
import path from "node:path";
import { MIN_MHZ, MAX_MHZ } from "./protocol.js";

export const PILOT_COLORS = [
  "#4f9cf0", "#ef7f4f", "#4fc48c", "#e3b341",
  "#b58bf2", "#4fc3d9", "#e66f9a", "#9bbf57",
];

export const BEEP_EVENT_NAMES = [
  "lap", "pb", "raceStart", "raceEnd", "receiverDisconnect", "receiverReconnect",
];

export const TTS_MODES = ["off", "every", "pb", "both"];
export const TTS_ENGINES = ["windows", "kokoro"];
export const RACE_MODES = ["practice", "race"];
export const SENSITIVITIES = ["low", "medium", "high"];
export const OVERLAY_LAYOUTS = ["rows", "cards"];
export const OVERLAY_THEMES = ["classic", "simple"];
export const OVERLAY_ANCHORS = [
  "top-left", "top-center", "top-right",
  "bottom-left", "bottom-center", "bottom-right",
];

const RACEBAND = [5658, 5695, 5732, 5769, 5806, 5843, 5880, 5917];

const DEFAULT_BEEPS = {
  lap: { enabled: true, frequency: 1040, durationMs: 80 },
  pb: { enabled: true, frequency: 1480, durationMs: 130 },
  raceStart: { enabled: true, frequency: 880, durationMs: 160 },
  raceEnd: { enabled: true, frequency: 587, durationMs: 260 },
  receiverDisconnect: { enabled: true, frequency: 294, durationMs: 220 },
  receiverReconnect: { enabled: true, frequency: 784, durationMs: 120 },
};

export function createDefaultConfig() {
  return {
    receiver: {
      path: "",
      baudRate: 115200,
      autoReconnect: true,
      autoConnect: true,
    },
    pilots: RACEBAND.map((mhz, i) => ({
      name: `Pilot ${i + 1}`,
      mhz,
      enabled: i < 4,
    })),
    race: {
      mode: "practice",
      laps: 3,
      sensitivity: "medium",
      minLapS: 3,
    },
    overlay: {
      layout: "rows",
      theme: "simple",
      anchor: "top-left",
      scale: 1,
      gap: 0.65,
      eventTitle: "",
      showHeader: true,
      showPositions: true,
      showLap: true,
      showLastLap: true,
      showBestLap: true,
      showLapTimer: true,
      showStatus: true,
      showLeader: true,
      showPersonalBest: true,
      highlightLeader: true,
      hideInactive: false,
    },
    dashboard: {
      showLapTimer: true,
    },
    tts: {
      engine: "windows",
      mode: "every",
      voice: "",
      rate: 1,
      volume: 85,
    },
    beeps: {
      enabled: true,
      volume: 75,
      events: structuredClone(DEFAULT_BEEPS),
    },
  };
}

export class ConfigError extends Error {
  constructor(errors) {
    const list = Array.isArray(errors) ? errors : [String(errors)];
    super(list.join("; "));
    this.name = "ConfigError";
    this.errors = list;
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

// Arrays replace, plain objects merge, everything else replaces.
export function mergeConfig(base, patch) {
  if (!isPlainObject(patch)) return structuredClone(patch);
  const out = isPlainObject(base) ? structuredClone(base) : {};
  for (const [key, value] of Object.entries(patch)) {
    if (isPlainObject(value) && isPlainObject(out[key])) out[key] = mergeConfig(out[key], value);
    else out[key] = structuredClone(value);
  }
  return out;
}

// Validates a full config after defaults and a patch have been merged.
// Returns a clean config with only known fields, or throws ConfigError.
export function validateConfig(input) {
  const errors = [];
  const fail = msg => errors.push(msg);
  const obj = (v, name) => {
    if (!isPlainObject(v)) {
      fail(`${name} must be an object`);
      return {};
    }
    return v;
  };
  const bool = (v, name) => {
    if (typeof v !== "boolean") {
      fail(`${name} must be true or false`);
      return false;
    }
    return v;
  };
  const str = (v, name, max) => {
    if (typeof v !== "string") {
      fail(`${name} must be a string`);
      return "";
    }
    const s = v.trim();
    if (s.length > max) {
      fail(`${name} must be ${max} characters or fewer`);
      return s.slice(0, max);
    }
    return s;
  };
  const int = (v, name, min, max) => {
    if (typeof v !== "number" || !Number.isInteger(v)) {
      fail(`${name} must be a whole number`);
      return min;
    }
    if (v < min || v > max) {
      fail(`${name} must be between ${min} and ${max}`);
      return Math.max(min, Math.min(max, v));
    }
    return v;
  };
  const num = (v, name, min, max) => {
    if (typeof v !== "number" || !Number.isFinite(v)) {
      fail(`${name} must be a number`);
      return min;
    }
    if (v < min || v > max) {
      fail(`${name} must be between ${min} and ${max}`);
      return Math.max(min, Math.min(max, v));
    }
    return v;
  };
  const oneOf = (v, name, allowed) => {
    if (!allowed.includes(v)) {
      fail(`${name} must be one of: ${allowed.join(", ")}`);
      return allowed[0];
    }
    return v;
  };

  const root = obj(input, "config");

  const r = obj(root.receiver, "receiver");
  const receiver = {
    path: str(r.path, "receiver.path", 260),
    baudRate: int(r.baudRate, "receiver.baudRate", 9600, 921600),
    autoReconnect: bool(r.autoReconnect, "receiver.autoReconnect"),
    autoConnect: bool(r.autoConnect, "receiver.autoConnect"),
  };

  const pilotsIn = Array.isArray(root.pilots) ? root.pilots : [];
  if (!Array.isArray(root.pilots) || pilotsIn.length !== 8) {
    fail("pilots must contain exactly 8 slots");
  }
  const seenMhz = new Map();
  const pilots = [];
  for (let i = 0; i < 8; i++) {
    const p = obj(pilotsIn[i] ?? {}, `pilots[${i}]`);
    let name = str(p.name ?? "", `pilots[${i}].name`, 24);
    if (!name) name = `Pilot ${i + 1}`;
    const mhz = int(p.mhz, `pilots[${i}].mhz`, MIN_MHZ, MAX_MHZ);
    if (seenMhz.has(mhz)) {
      fail(`pilots[${i}].mhz duplicates slot ${seenMhz.get(mhz) + 1} (${mhz} MHz)`);
    } else {
      seenMhz.set(mhz, i);
    }
    const enabled = bool(p.enabled, `pilots[${i}].enabled`);
    pilots.push({ name, mhz, enabled });
  }

  const rc = obj(root.race, "race");
  const race = {
    mode: oneOf(rc.mode, "race.mode", RACE_MODES),
    laps: int(rc.laps, "race.laps", 1, 50),
    sensitivity: oneOf(rc.sensitivity, "race.sensitivity", SENSITIVITIES),
    minLapS: num(rc.minLapS, "race.minLapS", 1, 30),
  };

  const o = obj(root.overlay, "overlay");
  const overlay = {
    layout: oneOf(o.layout, "overlay.layout", OVERLAY_LAYOUTS),
    theme: oneOf(o.theme ?? "simple", "overlay.theme", OVERLAY_THEMES),
    anchor: oneOf(o.anchor, "overlay.anchor", OVERLAY_ANCHORS),
    scale: num(o.scale, "overlay.scale", 0.5, 2.5),
    gap: num(o.gap, "overlay.gap", 0, 2),
    eventTitle: str(o.eventTitle, "overlay.eventTitle", 40),
    showHeader: bool(o.showHeader, "overlay.showHeader"),
    showPositions: bool(o.showPositions, "overlay.showPositions"),
    showLap: bool(o.showLap, "overlay.showLap"),
    showLastLap: bool(o.showLastLap, "overlay.showLastLap"),
    showBestLap: bool(o.showBestLap, "overlay.showBestLap"),
    showLapTimer: bool(o.showLapTimer, "overlay.showLapTimer"),
    showStatus: bool(o.showStatus, "overlay.showStatus"),
    showLeader: bool(o.showLeader, "overlay.showLeader"),
    showPersonalBest: bool(o.showPersonalBest, "overlay.showPersonalBest"),
    highlightLeader: bool(o.highlightLeader, "overlay.highlightLeader"),
    hideInactive: bool(o.hideInactive, "overlay.hideInactive"),
  };

  const t = obj(root.tts, "tts");
  const tts = {
    engine: oneOf(t.engine, "tts.engine", TTS_ENGINES),
    mode: oneOf(t.mode, "tts.mode", TTS_MODES),
    voice: str(t.voice, "tts.voice", 120),
    rate: int(t.rate, "tts.rate", -10, 10),
    volume: int(t.volume, "tts.volume", 0, 100),
  };

  const b = obj(root.beeps, "beeps");
  const beepsEventsIn = obj(b.events, "beeps.events");
  const events = {};
  for (const name of BEEP_EVENT_NAMES) {
    const e = obj(beepsEventsIn[name], `beeps.events.${name}`);
    events[name] = {
      enabled: bool(e.enabled, `beeps.events.${name}.enabled`),
      frequency: int(e.frequency, `beeps.events.${name}.frequency`, 200, 2000),
      durationMs: int(e.durationMs, `beeps.events.${name}.durationMs`, 40, 600),
    };
  }
  const beeps = {
    enabled: bool(b.enabled, "beeps.enabled"),
    volume: int(b.volume, "beeps.volume", 0, 100),
    events,
  };

  const d = obj(root.dashboard, "dashboard");
  const dashboard = {
    showLapTimer: bool(d.showLapTimer, "dashboard.showLapTimer"),
  };

  if (errors.length) throw new ConfigError(errors);
  return { receiver, pilots, race, overlay, dashboard, tts, beeps };
}

// Merge a partial patch over a known-good base and validate the result.
export function applyConfigPatch(base, patch) {
  if (!isPlainObject(patch)) throw new ConfigError(["request body must be a JSON object"]);
  return validateConfig(mergeConfig(base, patch));
}

export class ConfigStore {
  constructor(filePath, { defaults = createDefaultConfig() } = {}) {
    this.filePath = filePath;
    this.defaults = defaults;
    this.config = null;
    this.lastLoadError = null;
  }

  load() {
    let raw = null;
    try {
      if (fs.existsSync(this.filePath)) {
        raw = fs.readFileSync(this.filePath, "utf8");
        this.config = validateConfig(mergeConfig(this.defaults, JSON.parse(raw)));
      } else {
        this.config = validateConfig(this.defaults);
      }
    } catch (err) {
      this.lastLoadError = err instanceof Error ? err.message : String(err);
      try {
        if (raw !== null) {
          fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
          fs.writeFileSync(`${this.filePath}.invalid-${Date.now()}`, raw, "utf8");
        }
      } catch {
        // The original parse or validation error is the useful one.
      }
      this.config = validateConfig(this.defaults);
    }
    return this.get();
  }

  get() {
    if (!this.config) this.config = validateConfig(this.defaults);
    return structuredClone(this.config);
  }

  set(next) {
    const clean = validateConfig(next);
    this.config = clean;
    this.save();
    return this.get();
  }

  save() {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    const text = JSON.stringify(this.config, null, 2) + "\n";
    fs.writeFileSync(tmp, text, "utf8");
    try {
      fs.renameSync(tmp, this.filePath);
    } catch {
      // Windows can refuse a replace while another process holds the target.
      fs.writeFileSync(this.filePath, text, "utf8");
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
  }
}
