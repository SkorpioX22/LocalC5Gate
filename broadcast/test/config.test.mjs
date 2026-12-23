import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  createDefaultConfig, validateConfig, mergeConfig, applyConfigPatch,
  ConfigError, ConfigStore, PILOT_COLORS, BEEP_EVENT_NAMES, TTS_MODES,
  RACE_MODES, OVERLAY_ANCHORS, OVERLAY_LAYOUTS, OVERLAY_THEMES,
} from "../src/config.js";
import { tempDir } from "./helpers/harness.mjs";

const base = () => createDefaultConfig();
const withPatch = patch => applyConfigPatch(base(), patch);
const errorsOf = fn => {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof ConfigError, `expected ConfigError, got ${err && err.name}: ${err && err.message}`);
    return err.errors;
  }
  assert.fail("expected a ConfigError");
};

test("default config is valid and describes eight Raceband slots", () => {
  const cfg = validateConfig(base());
  assert.equal(cfg.pilots.length, 8);
  assert.deepEqual(cfg.pilots.map(p => p.mhz), [5658, 5695, 5732, 5769, 5806, 5843, 5880, 5917]);
  assert.deepEqual(cfg.pilots.map(p => p.enabled), [true, true, true, true, false, false, false, false]);
  assert.equal(cfg.pilots[0].name, "Pilot 1");
  assert.equal(cfg.race.mode, "practice");
  assert.equal(cfg.race.laps, 3);
  assert.equal(cfg.race.sensitivity, "medium");
  assert.equal(cfg.race.minLapS, 3);
  assert.equal(cfg.overlay.showLapTimer, true);
  assert.equal(cfg.overlay.theme, "simple");
  assert.equal(cfg.dashboard.showLapTimer, true);
  assert.equal(cfg.tts.mode, "every");
  assert.equal(cfg.tts.engine, "windows");
  assert.equal(cfg.beeps.enabled, true);
  assert.deepEqual(Object.keys(cfg.beeps.events), BEEP_EVENT_NAMES);
  assert.equal(PILOT_COLORS.length, 8);
  assert.deepEqual(TTS_MODES, ["off", "every", "pb", "both"]);
  assert.deepEqual(RACE_MODES, ["practice", "race"]);
  assert.deepEqual(OVERLAY_LAYOUTS, ["rows", "cards"]);
  assert.deepEqual(OVERLAY_THEMES, ["classic", "simple"]);
  assert.equal(OVERLAY_ANCHORS.length, 6);
  for (const ev of Object.values(cfg.beeps.events)) {
    assert.equal(ev.enabled, true);
    assert.ok(ev.frequency >= 200 && ev.frequency <= 2000);
    assert.ok(ev.durationMs >= 40 && ev.durationMs <= 600);
  }
});

test("overlay theme defaults to simple for older configs and accepts both presets", () => {
  const legacy = base();
  delete legacy.overlay.theme;
  assert.equal(validateConfig(legacy).overlay.theme, "simple");
  assert.equal(withPatch({ overlay: { theme: "classic" } }).overlay.theme, "classic");
  assert.equal(withPatch({ overlay: { theme: "simple" } }).overlay.theme, "simple");
});

test("validateConfig rejects unknown overlay themes", () => {
  assert.ok(errorsOf(() => withPatch({ overlay: { theme: "neon" } }))
    .some(error => /overlay\.theme must be one of: classic, simple/.test(error)));
});

test("validateConfig trims strings, fills blank names and drops unknown fields", () => {
  const patch = base();
  patch.pilots[0].name = "  Speedy  ";
  patch.pilots[1].name = "   ";
  patch.pilots[2].name = "x".repeat(24);
  patch.overlay.eventTitle = "  Club Race Night  ";
  patch.tts.voice = "  Microsoft Zira Desktop ";
  patch.extraRoot = "dropped";
  patch.race.bogus = 1;
  patch.overlay.bogus = true;
  patch.beeps.events.lap.bogus = 3;
  const cfg = validateConfig(patch);
  assert.equal(cfg.pilots[0].name, "Speedy");
  assert.equal(cfg.pilots[1].name, "Pilot 2");
  assert.equal(cfg.pilots[2].name, "x".repeat(24));
  assert.equal(cfg.overlay.eventTitle, "Club Race Night");
  assert.equal(cfg.tts.voice, "Microsoft Zira Desktop");
  assert.equal("extraRoot" in cfg, false);
  assert.equal("bogus" in cfg.race, false);
  assert.equal("bogus" in cfg.overlay, false);
  assert.equal("bogus" in cfg.beeps.events.lap, false);
  assert.deepEqual(Object.keys(cfg).sort(), ["beeps", "dashboard", "overlay", "pilots", "race", "receiver", "tts"]);
});

test("validateConfig accepts boundary values", () => {
  const patch = base();
  patch.pilots = Array.from({ length: 8 }, (_, i) => ({ name: "P", mhz: 5180 + i, enabled: i % 2 === 0 }));
  patch.pilots[1].mhz = 5917; // MAX_MHZ
  patch.race = { mode: "race", laps: 50, sensitivity: "high", minLapS: 1 };
  patch.overlay = {
    layout: "cards", anchor: "bottom-right", scale: 2.5, gap: 2,
    eventTitle: "T".repeat(40), showHeader: false, showPositions: false,
    showLap: false, showLapTimer: false, showLastLap: false, showBestLap: false, showStatus: false,
    showLeader: false, showPersonalBest: false, highlightLeader: false, hideInactive: true,
  };
  patch.dashboard = { showLapTimer: false };
  patch.tts = { engine: "kokoro", mode: "both", voice: "V".repeat(120), rate: -10, volume: 0 };
  patch.beeps = {
    enabled: false,
    volume: 100,
    events: Object.fromEntries(BEEP_EVENT_NAMES.map(n => [n, { enabled: false, frequency: 200, durationMs: 40 }])),
  };
  const cfg = validateConfig(patch);
  assert.equal(cfg.pilots[1].mhz, 5917);
  assert.equal(cfg.race.laps, 50);
  assert.equal(cfg.overlay.scale, 2.5);
  assert.equal(cfg.overlay.showLapTimer, false);
  assert.equal(cfg.dashboard.showLapTimer, false);
  assert.equal(cfg.tts.voice.length, 120);
  assert.equal(cfg.beeps.volume, 100);

  const min = base();
  min.race = { mode: "practice", laps: 1, sensitivity: "low", minLapS: 30 };
  min.overlay.layout = "rows";
  min.overlay.anchor = "top-left";
  min.overlay.scale = 0.5;
  min.overlay.gap = 0;
  min.overlay.eventTitle = "";
  min.tts = { engine: "windows", mode: "off", voice: "", rate: 10, volume: 100 };
  min.beeps = {
    enabled: true,
    volume: 0,
    events: Object.fromEntries(BEEP_EVENT_NAMES.map(n => [n, { enabled: true, frequency: 2000, durationMs: 600 }])),
  };
  const low = validateConfig(min);
  assert.equal(low.race.minLapS, 30);
  assert.equal(low.overlay.scale, 0.5);
  assert.equal(low.beeps.events.raceEnd.frequency, 2000);
});

test("validateConfig reports pilot slot count, uniqueness and bounds", () => {
  const short = base();
  short.pilots = short.pilots.slice(0, 7);
  const e1 = errorsOf(() => validateConfig(short));
  assert.ok(e1.some(e => /exactly 8 slots/.test(e)));

  const dup = base();
  dup.pilots[3].mhz = dup.pilots[1].mhz;
  const e2 = errorsOf(() => validateConfig(dup));
  assert.ok(e2.some(e => /duplicates slot 2/.test(e)));

  for (const bad of [5179, 5918, 5658.5, "5658", null]) {
    const p = base();
    p.pilots[0].mhz = bad;
    const errors = errorsOf(() => validateConfig(p));
    assert.ok(errors.some(e => /pilots\[0\]\.mhz/.test(e)), `expected mhz error for ${bad}`);
  }

  const longName = base();
  longName.pilots[4].name = "n".repeat(25);
  assert.ok(errorsOf(() => validateConfig(longName)).some(e => /pilots\[4\]\.name must be 24/.test(e)));

  const badEnabled = base();
  badEnabled.pilots[0].enabled = "yes";
  assert.ok(errorsOf(() => validateConfig(badEnabled)).some(e => /pilots\[0\]\.enabled/.test(e)));

  const notObject = base();
  notObject.pilots[0] = "pilot";
  assert.ok(errorsOf(() => validateConfig(notObject)).some(e => /pilots\[0\] must be an object/.test(e)));
});

test("validateConfig reports every invalid section and collects multiple errors", () => {
  const bad = base();
  bad.receiver = { path: 5, baudRate: 100, autoReconnect: "yes", autoConnect: 1 };
  bad.race = { mode: "endurance", laps: 51, sensitivity: "max", minLapS: 0.5 };
  bad.overlay = { layout: "grid", theme: "neon", anchor: "middle", scale: 3, gap: -1, eventTitle: "e".repeat(41), showLapTimer: "yes" };
  bad.dashboard = { showLapTimer: 1 };
  bad.tts = { engine: "cloud", mode: "loud", voice: 7, rate: 11, volume: -5 };
  bad.beeps = {
    enabled: "no",
    volume: 101,
    events: { ...base().beeps.events, lap: { enabled: 1, frequency: 199, durationMs: 39 }, pb: { enabled: true, frequency: 2001, durationMs: 601 } },
  };
  const errors = errorsOf(() => validateConfig(bad));
  const expected = [
    /receiver\.path must be a string/, /receiver\.baudRate must be between/, /receiver\.autoReconnect must be true or false/,
    /race\.mode must be one of/, /race\.laps must be between 1 and 50/, /race\.sensitivity must be one of/, /race\.minLapS must be between 1 and 30/,
    /overlay\.layout must be one of/, /overlay\.anchor must be one of/, /overlay\.scale must be between 0\.5 and 2\.5/,
    /overlay\.theme must be one of: classic, simple/,
    /overlay\.gap must be between 0 and 2/, /overlay\.eventTitle must be 40 characters or fewer/,
    /overlay\.showLapTimer must be true or false/, /dashboard\.showLapTimer must be true or false/,
    /tts\.engine must be one of/, /tts\.mode must be one of/, /tts\.voice must be a string/, /tts\.rate must be between -10 and 10/, /tts\.volume must be between 0 and 100/,
    /beeps\.enabled must be true or false/, /beeps\.volume must be between 0 and 100/,
    /beeps\.events\.lap\.enabled must be true or false/, /beeps\.events\.lap\.frequency must be between 200 and 2000/,
    /beeps\.events\.lap\.durationMs must be between 40 and 600/, /beeps\.events\.pb\.frequency must be between 200 and 2000/,
    /beeps\.events\.pb\.durationMs must be between 40 and 600/,
  ];
  for (const pattern of expected) {
    assert.ok(errors.some(e => pattern.test(e)), `missing error matching ${pattern}`);
  }
  assert.ok(errors.length >= expected.length);

  // Whole-number fields reject fractions and non-numeric types.
  const frac = base();
  frac.race.laps = 2.5;
  frac.tts.volume = "50";
  frac.beeps.events.pb.durationMs = null;
  const errs2 = errorsOf(() => validateConfig(frac));
  assert.ok(errs2.some(e => /race\.laps must be a whole number/.test(e)));
  assert.ok(errs2.some(e => /tts\.volume must be a whole number/.test(e)));
  assert.ok(errs2.some(e => /beeps\.events\.pb\.durationMs must be a whole number/.test(e)));

  const missingEvents = base();
  delete missingEvents.beeps.events.lap;
  missingEvents.beeps.events.extra = { enabled: true, frequency: 900, durationMs: 90 };
  assert.ok(errorsOf(() => validateConfig(missingEvents)).some(e => /beeps\.events\.lap must be an object/.test(e)));
});

test("mergeConfig deep merges objects, replaces arrays and primitives", () => {
  const a = base();
  const b = {
    race: { laps: 5 },
    overlay: { showHeader: false },
    beeps: { events: { lap: { frequency: 990 } } },
    pilots: [{ name: "Solo" }],
  };
  const merged = mergeConfig(a, b);
  assert.equal(merged.race.laps, 5);
  assert.equal(merged.race.mode, "practice");
  assert.equal(merged.race.minLapS, 3);
  assert.equal(merged.overlay.showHeader, false);
  assert.equal(merged.overlay.scale, 1);
  assert.equal(merged.beeps.events.lap.frequency, 990);
  assert.equal(merged.beeps.events.lap.durationMs, 80);
  assert.equal(merged.beeps.events.pb.frequency, 1480);
  assert.deepEqual(merged.pilots, [{ name: "Solo" }]);
  // The inputs are not mutated.
  assert.equal(a.race.laps, 3);
  assert.equal(a.overlay.showHeader, true);
  assert.equal(b.race.mode, undefined);

  assert.equal(mergeConfig(a, 5), 5);
  assert.equal(mergeConfig(null, { a: 1 }).a, 1);
  const cloned = mergeConfig(a, {});
  assert.notEqual(cloned.pilots, a.pilots);
});

test("applyConfigPatch applies partial patches over a valid base", () => {
  const cfg = withPatch({ overlay: { scale: 1.5, anchor: "bottom-center" }, tts: { mode: "pb" }, beeps: { events: { pb: { enabled: false } } } });
  assert.equal(cfg.overlay.scale, 1.5);
  assert.equal(cfg.overlay.anchor, "bottom-center");
  assert.equal(cfg.overlay.showLap, true);
  assert.equal(cfg.tts.mode, "pb");
  assert.equal(cfg.tts.volume, 85);
  assert.equal(cfg.beeps.events.pb.enabled, false);
  assert.equal(cfg.beeps.events.pb.frequency, 1480);
  assert.equal(cfg.beeps.enabled, true);

  assert.throws(() => applyConfigPatch(base(), null), err => err instanceof ConfigError && /JSON object/.test(err.message));
  assert.throws(() => applyConfigPatch(base(), []), ConfigError);
  assert.throws(() => applyConfigPatch(base(), "patch"), ConfigError);
  assert.throws(() => applyConfigPatch(base(), { overlay: { scale: 99 } }), ConfigError);
});

test("ConfigStore persists, reloads and falls back safely on corrupt files", () => {
  const dir = tempDir();
  const file = path.join(dir, "nested", "config.json");
  const store = new ConfigStore(file);
  // No file yet: defaults are returned without writing.
  const initial = store.load();
  assert.equal(fs.existsSync(file), false);
  assert.equal(initial.tts.mode, "every");
  assert.equal(store.lastLoadError, null);

  // set writes JSON and returns a copy.
  const next = withPatch({ pilots: base().pilots.map((p, i) => (i === 0 ? { ...p, name: "Speedy" } : p)), race: { sensitivity: "high" } });
  const returned = store.set(next);
  returned.tts.mode = "off"; // copies must not alias internal state
  assert.equal(store.get().tts.mode, "every");
  assert.ok(fs.existsSync(file));
  assert.equal(fs.readdirSync(path.dirname(file)).filter(n => n.endsWith(".tmp")).length, 0);

  // A second store reloads the saved file.
  const store2 = new ConfigStore(file);
  const loaded = store2.load();
  assert.equal(loaded.pilots[0].name, "Speedy");
  assert.equal(loaded.race.sensitivity, "high");
  assert.equal(store2.lastLoadError, null);

  // Invalid set is rejected without overwriting the file.
  const before = fs.readFileSync(file, "utf8");
  assert.throws(() => store2.set({ ...loaded, race: { ...loaded.race, laps: 0 } }), ConfigError);
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.equal(store2.get().race.laps, 3);

  // JSON that does not parse: defaults, error recorded, original kept as a backup.
  const brokenFile = path.join(dir, "broken.json");
  fs.writeFileSync(brokenFile, "{ not valid json", "utf8");
  const broken = new ConfigStore(brokenFile);
  const fallback = broken.load();
  assert.equal(fallback.race.laps, 3);
  assert.match(broken.lastLoadError, /.+/);
  const backups = fs.readdirSync(dir).filter(n => n.startsWith("broken.json.invalid-"));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), "utf8"), "{ not valid json");

  // Valid JSON with invalid fields also falls back and preserves the file as a backup.
  const schemaFile = path.join(dir, "schema.json");
  const badSchema = JSON.stringify({ race: { laps: 999 } });
  fs.writeFileSync(schemaFile, badSchema, "utf8");
  const badStore = new ConfigStore(schemaFile);
  const fallback2 = badStore.load();
  assert.equal(fallback2.race.laps, 3);
  assert.match(badStore.lastLoadError, /race\.laps/);
  const backups2 = fs.readdirSync(dir).filter(n => n.startsWith("schema.json.invalid-"));
  assert.equal(backups2.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, backups2[0]), "utf8"), badSchema);

  // Partial saved files merge over defaults, so old config files keep working.
  const partialFile = path.join(dir, "partial.json");
  fs.writeFileSync(partialFile, JSON.stringify({ overlay: { scale: 1.4 }, tts: { mode: "off" } }), "utf8");
  const partial = new ConfigStore(partialFile);
  const merged = partial.load();
  assert.equal(merged.overlay.scale, 1.4);
  assert.equal(merged.overlay.layout, "rows");
  assert.equal(merged.tts.mode, "off");
  assert.equal(merged.tts.rate, 1);
  assert.equal(merged.pilots.length, 8);
  assert.equal(partial.lastLoadError, null);
});
