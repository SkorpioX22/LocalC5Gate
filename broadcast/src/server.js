// Command line entry for the FPVGate C5MK broadcast companion.
//
//   node src/server.js            real receiver over USB serial
//   node src/server.js --sim      generated receiver data, no hardware
//   node src/server.js --sim --open
// Options: --port N --host ADDR --config FILE --data-dir DIR --no-audio --no-auto-connect
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createBroadcastApp } from "./app.js";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function usage() {
  return [
    "FPVGate C5MK broadcast companion",
    "",
    "Usage: node src/server.js [options]",
    "",
    "  --sim                 Use the built-in receiver simulator (no hardware)",
    "  --port N              HTTP port (default 4173)",
    "  --host ADDR           Bind address (default 127.0.0.1)",
    "  --config FILE         Config file (default data/config.json)",
    "  --data-dir DIR        Store config.json and generated beeps under DIR",
    "  --no-audio            Do not start Windows speech or beep workers",
    "  --no-auto-connect     Do not connect to the receiver on startup",
    "  --open                Open the config page in the default browser",
    "  --help                Show this help",
  ].join("\n");
}

function parseArgs(argv) {
  const opts = {
    sim: false,
    port: 4173,
    host: "127.0.0.1",
    configPath: path.join(ROOT_DIR, "data", "config.json"),
    wavDir: path.join(ROOT_DIR, "data", "beeps"),
    configExplicit: false,
    dataDir: "",
    audio: true,
    autoConnect: undefined,
    open: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const need = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${arg} needs a value`);
      return v;
    };
    if (arg === "--sim") opts.sim = true;
    else if (arg === "--open") opts.open = true;
    else if (arg === "--no-audio") opts.audio = false;
    else if (arg === "--no-auto-connect") opts.autoConnect = false;
    else if (arg === "--port") {
      const v = Number(need());
      if (!Number.isInteger(v) || v < 0 || v > 65535) throw new Error("--port must be an integer from 0 to 65535");
      opts.port = v;
    } else if (arg === "--host") opts.host = need();
    else if (arg === "--config") {
      opts.configPath = path.resolve(need());
      opts.configExplicit = true;
    } else if (arg === "--data-dir") {
      opts.dataDir = path.resolve(need());
    } else if (arg === "--help" || arg === "-h") {
      console.log(usage());
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  if (opts.dataDir) {
    if (!opts.configExplicit) opts.configPath = path.join(opts.dataDir, "config.json");
    opts.wavDir = path.join(opts.dataDir, "beeps");
  }
  return opts;
}

function openBrowser(url) {
  try {
    if (process.platform === "win32") {
      const child = spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore", windowsHide: true });
      child.on("error", () => {});
      child.unref();
    } else if (process.platform === "darwin") {
      const child = spawn("open", [url], { detached: true, stdio: "ignore" });
      child.on("error", () => {});
      child.unref();
    } else {
      const child = spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
      child.on("error", () => {});
      child.unref();
    }
  } catch {
    // The printed URL is always available if the browser cannot be opened.
  }
}

let opts;
try {
  opts = parseArgs(process.argv.slice(2));
} catch (err) {
  console.error(err.message);
  console.error("");
  console.error(usage());
  process.exit(2);
}

const app = await createBroadcastApp({
  sim: opts.sim,
  port: opts.port,
  host: opts.host,
  configPath: opts.configPath,
  wavDir: opts.wavDir,
  audio: opts.audio,
  autoConnect: opts.autoConnect,
  logger: console,
});

try {
  await app.listen(opts.port, opts.host);
} catch (err) {
  console.error(`Could not start the companion on ${opts.host}:${opts.port}: ${err.message}`);
  if (err.code === "EADDRINUSE") {
    console.error("Another program is using that port. Stop it or start with --port 4174.");
  }
  process.exit(1);
}

if (opts.open) openBrowser(`${app.url}/config`);

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  try { await app.close(); } catch { /* ignore */ }
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("SIGBREAK", shutdown);
process.on("uncaughtException", err => {
  console.error("Unexpected error:", err);
});
process.on("unhandledRejection", err => {
  console.error("Unhandled rejection:", err);
});
