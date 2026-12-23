// Local broadcast companion: HTTP API, static pages and WebSocket state feed.
// One process owns the receiver, the race engine and the audio workers.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { ConfigStore, ConfigError } from "./config.js";
import { RaceEngine, EngineError } from "./engine.js";
import { SerialReceiver, SimReceiver } from "./receiver.js";
import { BEEP_PATTERNS, TtsService, BeepService } from "./audio.js";

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(SRC_DIR, "..");
const PUBLIC_DIR = path.join(ROOT_DIR, "public");
const WORKERS_DIR = path.join(ROOT_DIR, "workers");
const DEFAULT_CONFIG_PATH = path.join(ROOT_DIR, "data", "config.json");
const DEFAULT_WAV_DIR = path.join(ROOT_DIR, "data", "beeps");
const MAX_BODY_BYTES = 256 * 1024;
const DEFAULT_TEST_SPEECH = "Lap call test. Pilot one, lap two, six point four seconds.";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

const STATIC_DIRS = new Set(["assets", "css", "js"]);

export class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.name = "HttpError";
    this.statusCode = statusCode;
  }
}

function silentLogger() {
  return { log() {}, info() {}, warn() {}, error() {} };
}

// Used when audio is disabled (tests, headless use). Same surface as the real
// services so the app does not branch on every call.
function stubAudioService(extra = {}) {
  const status = {
    ready: false,
    available: false,
    disabled: true,
    error: "",
    voices: [],
    speaking: false,
    queued: 0,
    current: null,
    lastError: "",
    lastPlayed: null,
    lastPlayedAt: null,
    ...extra,
  };
  return {
    start() {},
    async stop() {},
    speak() { return false; },
    playTone() { return false; },
    clearQueue() {},
    async prewarm() {},
    getStatus() { return structuredClone(status); },
  };
}

export async function createBroadcastApp(options = {}) {
  const sim = !!options.sim;
  const audioEnabled = options.audio !== false && options.audioDisabled !== true;
  const logger = options.logger || silentLogger();
  const configPath = options.configPath || DEFAULT_CONFIG_PATH;
  const wavDir = options.wavDir || DEFAULT_WAV_DIR;

  const store = options.store || new ConfigStore(configPath);
  const loaded = store.load();
  if (store.lastLoadError) {
    logger.warn?.(`Config file was invalid and reset to defaults: ${store.lastLoadError}`);
  }

  const receiver = options.receiver || (sim
    ? new SimReceiver({ logger, ...(options.simOptions || {}) })
    : new SerialReceiver({ logger, ...(options.serialOptions || {}) }));
  receiver.configure(loaded.receiver);

  const engine = new RaceEngine({ store });

  const kokoroDir = path.join(path.dirname(configPath), "kokoro");
  const kokoroPython = path.join(kokoroDir, "venv", "Scripts", "python.exe");
  const createTts = config => {
    if (!audioEnabled) return stubAudioService({ voices: [] });
    const kokoro = config.tts.engine === "kokoro";
    const service = new TtsService({
      workerPath: path.join(WORKERS_DIR, kokoro ? "tts_kokoro.py" : "tts.ps1"),
      workerArguments: kokoro
        ? [path.join(WORKERS_DIR, "tts_kokoro.py"), path.join(kokoroDir, "kokoro-v1.0.onnx"), path.join(kokoroDir, "voices-v1.0.bin")]
        : null,
      command: kokoro ? (fs.existsSync(kokoroPython) ? kokoroPython : options.python || "python") : options.powershell || "powershell.exe",
      logger,
      onChange: () => scheduleBroadcast(false),
      spawnFn: options.spawnFn,
    });
    service.on("speechError", message => logger.warn?.(`Speech error: ${message}`));
    return service;
  };
  let tts = createTts(engine.getConfig());

  const beeps = audioEnabled
    ? new BeepService({
      workerPath: path.join(WORKERS_DIR, "beep.ps1"),
      wavDir,
      command: options.powershell || "powershell.exe",
      logger,
      onChange: () => scheduleBroadcast(false),
      spawnFn: options.spawnFn,
    })
    : stubAudioService();

  let closed = false;
  let started = false;
  let broadcastTimer = null;
  let pendingImmediate = false;
  let syncTimer = null;
  const clients = new Set();

  const buildSnapshot = () => {
    const snap = engine.getSnapshot();
    snap.audio = {
      speech: tts.getStatus(),
      beeps: beeps.getStatus(),
      disabled: !audioEnabled,
    };
    snap.capabilities = {
      simulation: receiver.mode === "sim",
      audio: audioEnabled,
      maxPilots: 8,
    };
    return snap;
  };

  function broadcastNow() {
    if (!clients.size) return;
    const message = JSON.stringify({ type: "state", state: buildSnapshot() });
    for (const ws of clients) {
      if (ws.readyState !== 1) continue;
      if (ws.bufferedAmount > 2_000_000) continue;
      try { ws.send(message); } catch { /* the close handler removes dead sockets */ }
    }
  }

  function scheduleBroadcast(immediate = false) {
    if (closed) return;
    if (immediate) {
      pendingImmediate = true;
      if (broadcastTimer) {
        clearTimeout(broadcastTimer);
        broadcastTimer = null;
      }
    }
    if (broadcastTimer) return;
    const delay = pendingImmediate ? 12 : 140;
    broadcastTimer = setTimeout(() => {
      broadcastTimer = null;
      pendingImmediate = false;
      broadcastNow();
    }, delay);
    broadcastTimer.unref?.();
  }

  function channelPlan() {
    const cfg = engine.getConfig();
    const enabled = cfg.pilots.filter(p => p.enabled).map(p => p.mhz);
    const list = enabled.length ? enabled : cfg.pilots.map(p => p.mhz);
    return [...new Set(list)];
  }

  function sendChannelPlan() {
    if (!receiver.state.connected) return;
    receiver.send(`pilots ${channelPlan().join(",")}`).catch(() => {});
  }

  let receiverWasConnected = false;
  function onReceiverState(state) {
    engine.setReceiverState(state);
    const connected = !!state.connected;
    if (connected && !receiverWasConnected) {
      // Native USB link: ask for status, apply the pilot list, then scan.
      receiver.send("status").catch(() => {});
      receiver.send(`pilots ${channelPlan().join(",")}`).catch(() => {});
      receiver.send("scan on").catch(() => {});
    }
    receiverWasConnected = connected;
  }

  function syncReceiverState() {
    const state = receiver.getState();
    engine.setReceiverState(state);
    return state;
  }

  receiver.on("state", onReceiverState);
  receiver.on("record", record => engine.handleRecord(record));
  receiver.on("text", text => {
    engine.setReceiverState(receiver.getState());
    if (typeof text === "string" && text.trim()) {
      logger.log?.(`receiver: ${text.trim().slice(0, 200)}`);
    }
  });

  engine.on("change", ({ immediate } = {}) => scheduleBroadcast(!!immediate));
  engine.on("channelsChanged", () => sendChannelPlan());
  engine.on("cue", cue => {
    if (!cue) return;
    const cfg = engine.config;
    if (cue.type === "beep") {
      if (!audioEnabled || !cfg.beeps.enabled) return;
      const ev = cfg.beeps.events[cue.event];
      if (!ev || !ev.enabled) return;
      beeps.playPattern(BEEP_PATTERNS[cue.event] || BEEP_PATTERNS.lap, {
        volume: cfg.beeps.volume,
        label: cue.event,
      });
    } else if (cue.type === "tts") {
      if (!audioEnabled || cfg.tts.mode === "off") return;
      tts.speak(cue.text, {
        priority: cue.priority,
        key: cue.key,
        voice: cfg.tts.voice,
        rate: cfg.tts.rate,
        volume: cfg.tts.volume,
      });
    }
  });
  engine.setReceiverState(receiver.getState());

  function prewarmBeeps(config) {
    if (!audioEnabled) return Promise.resolve();
    return beeps.prewarm(config.beeps, BEEP_PATTERNS).catch(err => logger.warn?.(`Beep prewarm failed: ${err.message}`));
  }

  async function handleApi(req, res, pathname, method) {
    const sendJson = (status, payload) => {
      const body = Buffer.from(JSON.stringify(payload), "utf8");
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": body.length,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(body);
    };
    const requireMethod = (...allowed) => {
      if (!allowed.includes(method)) {
        res.setHeader("Allow", allowed.join(", "));
        throw new HttpError(405, `Use ${allowed.join(" or ")} for this endpoint.`);
      }
    };
    const readJson = () => new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      let tooLarge = false;
      req.on("data", chunk => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          tooLarge = true;
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => {
        if (tooLarge) return reject(new HttpError(413, "Request body is too large."));
        if (!chunks.length) return resolve({});
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch {
          reject(new HttpError(400, "Request body must be valid JSON."));
        }
      });
      req.on("error", err => reject(err));
    });
    const snapshotResponse = (extra = {}) => ({ ...buildSnapshot(), ...extra });

    if (pathname === "/api/state") {
      requireMethod("GET");
      syncReceiverState();
      return sendJson(200, buildSnapshot());
    }

    if (pathname === "/api/config") {
      requireMethod("GET", "PATCH", "PUT");
      if (method === "GET") return sendJson(200, engine.getConfig());
      const patch = await readJson();
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
        throw new HttpError(400, "Config patch must be a JSON object.");
      }
      const previousTtsEngine = engine.getConfig().tts.engine;
      const config = engine.updateConfig(patch);
      if (audioEnabled && config.tts.engine !== previousTtsEngine) {
        await tts.stop();
        tts = createTts(config);
        tts.start();
      }
      receiver.configure(config.receiver);
      prewarmBeeps(config);
      syncReceiverState();
      return sendJson(200, snapshotResponse({ ok: true, config }));
    }

    if (pathname === "/api/ports") {
      requireMethod("GET");
      const ports = await receiver.listPorts();
      syncReceiverState();
      return sendJson(200, snapshotResponse({ ports }));
    }

    if (pathname === "/api/receiver/connect" || pathname === "/api/receiver/reconnect") {
      requireMethod("POST");
      const body = await readJson();
      if (body === null || typeof body !== "object" || Array.isArray(body)) {
        throw new HttpError(400, "Request body must be a JSON object.");
      }
      if (typeof body.path === "string") {
        const current = engine.getConfig();
        if (current.receiver.path !== body.path) {
          const config = engine.updateConfig({ receiver: { path: body.path } });
          receiver.configure(config.receiver);
        }
      }
      if (pathname === "/api/receiver/connect") {
        await receiver.connect();
      } else {
        await receiver.reconnect();
      }
      const state = syncReceiverState();
      return sendJson(200, snapshotResponse({ ok: !!state.connected }));
    }

    if (pathname === "/api/receiver/disconnect") {
      requireMethod("POST");
      await readJson();
      await receiver.disconnect();
      syncReceiverState();
      return sendJson(200, snapshotResponse({ ok: true }));
    }

    if (pathname === "/api/race/start") {
      requireMethod("POST");
      await readJson();
      engine.startSession();
      return sendJson(200, snapshotResponse({ ok: true }));
    }

    if (pathname === "/api/race/stop") {
      requireMethod("POST");
      await readJson();
      engine.endSession();
      return sendJson(200, snapshotResponse({ ok: true }));
    }

    if (pathname === "/api/race/reset") {
      requireMethod("POST");
      await readJson();
      engine.resetSession();
      return sendJson(200, snapshotResponse({ ok: true }));
    }

    if (pathname === "/api/race/history/clear") {
      requireMethod("POST");
      await readJson();
      engine.clearLapHistory();
      return sendJson(200, snapshotResponse({ ok: true }));
    }

    if (pathname === "/api/race/stats/reset") {
      requireMethod("POST");
      await readJson();
      engine.resetStats();
      return sendJson(200, snapshotResponse({ ok: true }));
    }

    if (pathname === "/api/audio/speech/test") {
      requireMethod("POST");
      const body = await readJson();
      if (body === null || typeof body !== "object" || Array.isArray(body)) {
        throw new HttpError(400, "Request body must be a JSON object.");
      }
      if (body.text !== undefined && typeof body.text !== "string") {
        throw new HttpError(400, "text must be a string.");
      }
      const text = (typeof body.text === "string" && body.text.trim() ? body.text.trim() : DEFAULT_TEST_SPEECH).slice(0, 300);
      const cfg = engine.config;
      const ok = audioEnabled && tts.speak(text, {
        priority: "high",
        key: `speech-test:${Date.now()}`,
        voice: cfg.tts.voice,
        rate: cfg.tts.rate,
        volume: cfg.tts.volume,
      });
      return sendJson(200, snapshotResponse({ ok: !!ok }));
    }

    if (pathname === "/api/audio/beep/test") {
      requireMethod("POST");
      const body = await readJson();
      if (body === null || typeof body !== "object" || Array.isArray(body)) {
        throw new HttpError(400, "Request body must be a JSON object.");
      }
      const cfg = engine.getConfig();
      const event = body.event;
      if (typeof event !== "string" || !Object.prototype.hasOwnProperty.call(cfg.beeps.events, event)) {
        throw new HttpError(400, `Unknown beep event. Use one of: ${Object.keys(cfg.beeps.events).join(", ")}.`);
      }
      const ev = cfg.beeps.events[event];
      const ok = audioEnabled && beeps.playPattern(BEEP_PATTERNS[event] || BEEP_PATTERNS.lap, {
        volume: cfg.beeps.volume,
        label: `test:${event}`,
      });
      return sendJson(200, snapshotResponse({ ok: !!ok }));
    }

    if (pathname === "/api/audio/restart") {
      requireMethod("POST");
      await readJson();
      if (audioEnabled) {
        const speech = tts.getStatus();
        if (!speech.ready) tts.start();
        const beepStatus = beeps.getStatus();
        if (!beepStatus.ready) beeps.start();
      }
      return sendJson(200, snapshotResponse({ ok: true }));
    }

    throw new HttpError(404, "Unknown API endpoint.");
  }

  function serveFile(req, res, filePath, cacheControl) {
    let stat;
    try {
      stat = fs.statSync(filePath);
      if (!stat.isFile()) throw new Error("not a file");
    } catch {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not found");
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME[ext] || "application/octet-stream",
      "Content-Length": stat.size,
      "Cache-Control": cacheControl,
      "X-Content-Type-Options": "nosniff",
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    const stream = fs.createReadStream(filePath);
    stream.on("error", () => {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Could not read file");
      } else {
        res.destroy();
      }
    });
    stream.pipe(res);
  }

  function handleStatic(req, res, pathname) {
    const method = req.method || "GET";
    if (method !== "GET" && method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8", Allow: "GET, HEAD" });
      res.end("Method not allowed");
      return;
    }
    const clean = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
    if (clean === "/") {
      res.writeHead(302, { Location: "/config" });
      res.end();
      return;
    }
    if (clean === "/config" || clean === "/config.html") {
      return serveFile(req, res, path.join(PUBLIC_DIR, "config.html"), "no-store");
    }
    if (clean === "/overlay" || clean === "/overlay.html") {
      return serveFile(req, res, path.join(PUBLIC_DIR, "overlay.html"), "no-store");
    }
    if (clean === "/favicon.ico") {
      return serveFile(req, res, path.join(PUBLIC_DIR, "assets", "favicon.svg"), "public, max-age=86400");
    }
    const m = /^\/(assets|css|js)\/([A-Za-z0-9._-]+)$/.exec(clean);
    if (m && STATIC_DIRS.has(m[1])) {
      const name = m[2];
      if (name.includes("..")) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Not found");
        return;
      }
      const cache = /\.(woff2|png|svg|txt)$/.test(name) ? "public, max-age=86400" : "no-store";
      return serveFile(req, res, path.join(PUBLIC_DIR, m[1], name), cache);
    }
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
  }

  const server = http.createServer((req, res) => {
    const method = req.method || "GET";
    let url;
    try {
      url = new URL(req.url || "/", "http://127.0.0.1");
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Bad request");
      return;
    }
    const pathname = url.pathname;
    if (pathname.startsWith("/api/")) {
      handleApi(req, res, pathname, method).catch(err => {
        if (res.headersSent) {
          try { res.end(); } catch { /* ignore */ }
          return;
        }
        let status = 500;
        let payload = { error: "Internal server error." };
        if (err instanceof HttpError) {
          status = err.statusCode;
          payload = { error: err.message };
        } else if (err instanceof ConfigError) {
          status = 400;
          payload = { error: err.message, errors: err.errors };
        } else if (err instanceof EngineError) {
          status = err.statusCode || 409;
          payload = { error: err.message };
        } else {
          logger.error?.("API failure", err);
          payload = { error: err instanceof Error ? err.message : String(err) };
        }
        const body = Buffer.from(JSON.stringify(payload), "utf8");
        res.writeHead(status, {
          "Content-Type": "application/json; charset=utf-8",
          "Content-Length": body.length,
          "Cache-Control": "no-store",
        });
        res.end(body);
      });
      return;
    }
    handleStatic(req, res, pathname);
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  server.on("upgrade", (req, socket, head) => {
    let pathname = "";
    try {
      pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
    } catch {
      socket.destroy();
      return;
    }
    if (pathname !== "/ws") {
      socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => wss.emit("connection", ws, req));
  });
  wss.on("connection", ws => {
    clients.add(ws);
    ws.on("close", () => clients.delete(ws));
    ws.on("error", () => clients.delete(ws));
    ws.on("message", data => {
      let text = "";
      try { text = data.toString("utf8"); } catch { return; }
      if (text === "ping" || text === "\"ping\"") {
        try { ws.send("pong"); } catch { /* ignore */ }
        return;
      }
      try {
        const msg = JSON.parse(text);
        if (msg && msg.type === "ping") ws.send(JSON.stringify({ type: "pong" }));
      } catch { /* ignore unknown client messages */ }
    });
    if (ws.readyState === 1) {
      try {
        ws.send(JSON.stringify({ type: "state", state: buildSnapshot() }));
      } catch { /* ignore */ }
    }
  });

  const app = {
    server,
    wss,
    store,
    receiver,
    engine,
    tts,
    beeps,
    logger,
    url: "",
    buildSnapshot,
    syncReceiverState,
    get clients() { return clients.size; },
    async connectNow() {
      const connected = await receiver.connect();
      syncReceiverState();
      return connected;
    },
    async listen(port = options.port ?? 4173, host = options.host ?? "127.0.0.1") {
      if (started) throw new Error("Broadcast app is already listening.");
      started = true;
      await new Promise((resolve, reject) => {
        const onError = err => {
          server.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          server.off("error", onError);
          resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, host);
      });
      const addr = server.address();
      const actualPort = addr && typeof addr === "object" ? addr.port : port;
      app.url = `http://${host}:${actualPort}`;
      logger.log?.(`Broadcast companion listening on ${app.url}`);
      logger.log?.(`Operator config: ${app.url}/config`);
      logger.log?.(`OBS overlay:    ${app.url}/overlay`);
      if (sim) logger.log?.("Mode: SIMULATOR (generated readings, no hardware attached)");

      if (audioEnabled) {
        tts.start();
        beeps.start();
      }
      await prewarmBeeps(engine.getConfig());

      syncTimer = setInterval(() => {
        if (!closed) syncReceiverState();
      }, 750);
      syncTimer.unref?.();

      const autoConnect = options.autoConnect !== undefined ? options.autoConnect : engine.getConfig().receiver.autoConnect;
      if (autoConnect) {
        // Let the caller attach to the returned app before a slow connect resolves.
        queueMicrotask(() => {
          if (closed) return;
          app.connectNow().catch(err => logger.warn?.(`Auto connect failed: ${err.message}`));
        });
      }
      return app.url;
    },
    async close() {
      if (closed) return;
      closed = true;
      clearTimeout(broadcastTimer);
      clearInterval(syncTimer);
      broadcastTimer = null;
      syncTimer = null;
      for (const ws of [...clients]) {
        try { ws.terminate(); } catch { /* ignore */ }
      }
      clients.clear();
      await new Promise(resolve => {
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(); } };
        try {
          wss.close(finish);
        } catch {
          finish();
        }
        const fallback = setTimeout(finish, 250);
        fallback.unref?.();
      });
      if (started) {
        await new Promise(resolve => {
          try {
            server.close(() => resolve());
            server.closeAllConnections?.();
          } catch {
            resolve();
          }
        });
      }
      try { await receiver.disconnect(); } catch { /* ignore */ }
      if (audioEnabled) {
        await Promise.allSettled([tts.stop(), beeps.stop()]);
      }
    },
  };

  return app;
}

export { silentLogger };
