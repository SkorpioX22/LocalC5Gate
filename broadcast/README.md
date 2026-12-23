# LocalC5Gate desktop app

Local companion app for turning an FPVGate C5MK receiver (ESP32-C5 over USB) into an OBS-ready FPV race broadcast. It reads the receiver's native USB protocol, runs lap timing with the same detector and session code as the C5MK browser timer, and serves:

- `/overlay`: transparent broadcast overlay for an OBS Browser Source.
- `/config`: operator page for receiver connection, pilot names and channels, race controls, overlay appearance and audio settings.
- `/ws`: local WebSocket state feed used by both pages.

Everything runs on this computer over `127.0.0.1`. No cloud service, internet connection or external font/CDN request is used. Windows speech and beep playback runs on this PC's audio output, separate from OBS.

LocalC5Gate includes receiver protocol and lap timing code from [Louis Hitchcock's FPVGateC5MK](https://github.com/LouisHitchcock/FPVGateC5MK), licensed CC BY-NC-SA 4.0. This fork adds the desktop companion, local control panel, and OBS overlay.

## Requirements

- Node.js 22 or newer for running from source, and for building the Windows app.
- The repository layout must stay intact: `broadcast/src/engine.js` imports `multipilot/web/laps.js` directly.
- Windows 10 or 11 for spoken announcements and generated beeps. These use PowerShell with `System.Speech` and `System.Media.SoundPlayer`.
- A C5MK receiver with native USB firmware and a USB data cable for live timing.
- OBS Studio with a Browser Source, or any Chromium-based browser for previewing pages.

On macOS or Linux the timing, overlay and config pages work, but the audio workers are Windows-only. Start with `--no-audio` there. The page will show audio as unavailable.

## Windows app

Get `LocalC5Gate-Setup-…-x64.exe` from [Releases](https://github.com/SkorpioX22/LocalC5Gate/releases/latest). The per-user installer adds a Start menu shortcut and includes the Windows launcher, Node runtime, and production dependencies. Receiver firmware is installed separately with the [FPVGate web flasher](https://fpvgate.xyz/c5.html#flasher).

If an earlier portable build is still running, choose **Quit** in its tray menu before opening the installed app. The installer uses the same local data folder so your settings carry over.

The launcher window answers three questions in order: is the receiver streaming, what URL goes into OBS, and how do I open the control panel.

- A receiver row, an audio row and an overlay row, each a value plus the detail that explains it.
- The overlay URL as a real field with its own **Copy** button, ready to paste into an OBS Browser Source.
- **Open control panel**, **Overlay preview** and **OBS setup steps** for the three things the operator does next.
- **Simulation mode** to restart with generated test data when no receiver is attached.
- A footer that always states what to do for the current link state, with **Data folder**, **View log**, **Restart** and **Quit**.

Closing the window with **X** hides the app to the notification area (tray) so the overlay and announcements keep running on stream. Double-click the tray icon to bring the window back, or right-click it for Show window, Open control panel, Overlay preview and Quit. Starting the executable again while it is already running brings the existing window back instead of starting a second copy. **Quit** stops the companion and its audio workers.

What the executable writes:

- `%LOCALAPPDATA%\FPVGateBroadcast\app`: the extracted companion. Re-extracted only when the bundled payload changes.
- `%LOCALAPPDATA%\FPVGateBroadcast\data`: `config.json`, generated `beeps\` patterns, and optional `kokoro\` local voice files, passed to the server with `--data-dir`. Settings survive app updates.

The launcher picks the first free port in the `4173` to `4193` range so a second copy, another app, or a Windows excluded port range does not block it. The active URL is always shown in the window and written to `%LOCALAPPDATA%\FPVGateBroadcast\port.txt`.

Build it (needs Node.js and `npm install` already run in `broadcast/`). The stock Windows .NET Framework compiler does the compile, so no extra toolchain is required:

```powershell
powershell -ExecutionPolicy Bypass -File broadcast\build\build.ps1
```

The build produces `broadcast/dist/LocalC5Gate.exe` and runs its packaged self-test against the simulator. Add `-SkipSelfTest` to compile only, or `-Output <path>` to write elsewhere.

To build Setup, install [Inno Setup 6](https://jrsoftware.org/isinfo.php), run `npm ci` in `broadcast/`, and extract the official Windows x64 Node.js ZIP (22 or newer). Use the directory containing `node.exe` and `LICENSE`:

```powershell
powershell -ExecutionPolicy Bypass -File broadcast\build\build-installer.ps1 -NodeDirectory "C:\path\to\node-win-x64"
```

If Inno Setup is installed elsewhere, pass `-InnoCompiler "C:\path\to\ISCC.exe"`. The versioned installer is written to `broadcast/dist/`. Uninstall through Windows Settings. Local race settings in `%LOCALAPPDATA%\FPVGateBroadcast` are retained.

Verify a built executable at any time:

```powershell
Start-Process "broadcast\dist\LocalC5Gate.exe" -ArgumentList "--self-test --result-file `"$env:TEMP\fpvgate-selftest.txt`"" -Wait
Get-Content "$env:TEMP\fpvgate-selftest.txt"
```

Exit code `0` means pass. The self-test extracts into a temporary folder, starts the simulator with audio disabled, and checks `/api/state`, `/config`, `/overlay`, `/api/config` and a static asset before shutting the server down.

## Install and start

From the repository root:

```powershell
Set-Location "broadcast"
npm install
npm start
```

Open:

- Config page: `http://127.0.0.1:4173/config`
- Overlay: `http://127.0.0.1:4173/overlay`

`npm run sim` starts the companion with the built-in receiver simulator, opens the config page and marks the UI as simulated. Simulated data is generated test bytes, not receiver hardware.

To open the config page on a normal start:

```powershell
npm start -- --open
```

### Command line options

| Option | Effect |
| --- | --- |
| `--sim` | Use the built-in simulator instead of USB serial. |
| `--port N` | HTTP port, default `4173`. Use `0` to let the OS pick a port (printed at startup). |
| `--host ADDR` | Bind address, default `127.0.0.1`. Keep local unless you deliberately want LAN access. |
| `--config FILE` | Config file, default `broadcast/data/config.json`. |
| `--data-dir DIR` | Store `config.json` and generated `beeps\` under `DIR`. Used by the Windows app to keep settings in `%LOCALAPPDATA%`. `--config` wins if both are given. |
| `--no-audio` | Do not start the Windows speech or beep workers. |
| `--no-auto-connect` | Do not try to connect to the receiver on startup. |
| `--open` | Open the config page in the default browser. |
| `--help` | Print usage. |

Simulator timing can be adjusted with environment variables before starting: `FPVGATE_SIM_START_S` (first pass delay, default `2.4`) and `FPVGATE_SIM_LAP_S` (lap cadence, default `6.0`).

## Receiver connection

The companion is the only owner of the serial port. Close other serial tools, browser timer tabs, RotorHazard and serial monitors before connecting.

- Auto-detect looks for an Espressif USB serial port (`VID 303A`, `PID 1001`).
- You can also pick a specific COM port and reconnect from the config page. Refresh ports after plugging the receiver in.
- Link settings: `115200` baud, 8N1, DTR and RTS held low so opening the port does not reset the ESP32-C5.
- After connecting, the companion sends the native text commands `status`, `pilots <mhz,...>` (enabled pilot channels, or all eight if none are enabled) and `scan on`. Changing an enabled pilot or its channel while connected resends `pilots ...`.
- Auto-reconnect retries with backoff up to five seconds when the cable is pulled or the board resets. Retry status, disconnects and errors are shown on the config page.
- Receiver frames are decoded with the C5MK framing (`A5 5A`, type, length, payload, CRC-16/X-25). Text, scan and capture frames are supported; malformed or truncated bytes are skipped without breaking the stream.
- An open port is not treated as a working link. Until the receiver actually sends bytes, the launcher, config page and overlay badge report `Port open, no data yet` and `WAITING FOR FEED` instead of a green light, with a note to check the firmware and scan state.
- Only the enabled pilot slots are scanned. If a transmitter's channel is not one of the enabled slots, that channel is never sampled, so nothing can be detected for it.
- Each pilot slot in the control panel shows the received level and the adaptive floor for its channel. A transmitter left sitting next to the receiver is absorbed into the floor after about eight seconds (the detector treats a signal that never leaves as the new room floor), which leaves nothing above the floor and looks like a dead receiver. A lap needs the level to rise and then fall, the way a quad passes the antenna. Sweep the transmitter past the antenna, or fly a lap, rather than holding it still.

Timing uses the receiver's own timestamps. The host clock is only used to extrapolate the live race clock between updates.

## Config page

The page saves edits automatically to the local config file and shows changes immediately in the live overlay preview.

### Receiver connection

Status, serial path, firmware/board info, port list, error text and Connect, Disconnect, Reconnect and Refresh ports buttons. The simulator shows a persistent simulation banner.

### Pilot slots

Eight slots, matching the receiver's eight-pilot limit. For each slot:

- Enable or disable the pilot. Enabled pilots form the receiver channel plan.
- Set a custom name (persisted locally, blank restores `Pilot N`).
- Pick Raceband, Lowband or another supported 5.8 GHz channel, or a custom MHz value in the receiver range.
- See recent activity. A pilot is shown as active for a 30 second hold window after a pass.

The `Hide inactive pilots` overlay option shows only pilots with recent activity or an active race result.

### Race control (local only)

These controls run in the companion. They never command the receiver, change firmware or write to the C5MK.

- Mode: Practice, or Race with a 3-2-1-GO countdown. Race ends automatically when every enabled pilot completes the lap target.
- Laps to win (1-50), gate sensitivity (Low, Medium, High) and minimum lap time (1-30 seconds).
- Start session, End session, Reset session, Clear lap history and Reset stats. Destructive or session-changing actions ask for confirmation.
- Race settings, pilot channels and some reset actions are locked while a session is running or counting down.
- Live pilot table, recent lap history and cumulative stats are updated from the WebSocket state feed. The table has a live lap stopwatch that ticks every frame; it can be hidden with **Live lap stopwatch** above the table.

### Lap numbering

Both the overlay and the control panel count **completed laps**. A pilot who has just crossed the gate for the first time shows 0, and the number becomes 1 only when that first lap is finished, so it always agrees with the **Last** time shown beside it. In a race the column reads `done/target`, for example `2/3`, and a pilot finishes at `3/3`.

The companion keeps the lap in progress separately (`currentLap` in the snapshot), but nothing displays it, so a lap cannot be counted before it is flown. The standalone browser timer in `multipilot/web/timer/` still numbers the lap in progress, because it matches the on-screen lap count racers call out in practice.

### Live lap stopwatch

A ticking current-lap time per pilot, refreshed every animation frame from the last snapshot plus the time since it arrived, so it runs smoothly between updates and keeps the receiver's timestamps authoritative. Finished laps and finished races freeze.

- **Overlay**: the `Now` column. Toggle with **Live lap stopwatch** in Overlay fields (`overlay.showLapTimer`, default on).
- **Control panel**: the `Now / total` column of the live table. Toggle with **Live lap stopwatch** above the table (`dashboard.showLapTimer`, default on).

The two toggles are independent, so the stopwatch can be hidden from viewers while the race director keeps it.

### OBS overlay

- Live preview at 960x540 (half of a 1080p canvas) that scales to the frame, on a neutral stage so transparency is visible.
- Copyable overlay URL for OBS.
- Theme preset: **Classic** timing tower with seven-segment-style numbers, or **Simple** two-column pilot cards with standard numerals.
- Both themes use a black timing panel and white-only race content. The Browser Source canvas stays transparent.
- Anchor: six screen positions.
- Scale `0.5x` to `2.5x`. Layout and spacing are fixed by the selected theme.
- Event title (blank shows `FPV GATE`).
- Field toggles: race header, positions, completed laps, live lap stopwatch, last lap, best lap, pilot state, leader marking, personal best marker, highlight leader row, hide inactive pilots.

### Announcements

- Voice: Off, Every lap, Personal best only, or Every lap with PB callout.
- Windows voice selector, rate `-10` to `10`, volume `0` to `100`.
- Voice engine: Windows built-in speech, or Kokoro ONNX running fully offline.
- Set up Kokoro once in PowerShell with `.\broadcast\workers\setup-kokoro.ps1`. It requires Python 3.12, creates an isolated environment, and installs `kokoro-onnx==0.6.1` plus English model files under `%LOCALAPPDATA%\FPVGateBroadcast\data\kokoro\`. The download is about 355 MB. No account is required.
- For the packaged app, start it once to extract the updated payload, then run `& "$env:LOCALAPPDATA\FPVGateBroadcast\app\broadcast\workers\setup-kokoro.ps1"` in PowerShell.
- Test voice button, worker status and error reporting, and Restart audio workers.
- Beeps: generated multi-note square-wave patterns, volume `0` to `100`, per-event enable, and a Test button for each event. Volume defaults to `75%`.
- Events: lap, personal best, race start, race end, receiver disconnect, receiver reconnect.

Speech and beeps are queued in background workers so serial reading, pass detection and overlay updates never wait for audio. Personal best calls take priority over queued lap calls, duplicate calls are dropped, and repeated PB callouts on the same lap are deduplicated. A missed first lap is not announced as a personal best. Worker startup failure, crashes and missing voices are reported in the page without stopping timing. Speech and beep commands are independent: either can run with the other disabled.

Race mode announces “Racers, arm your quads. Best of N laps. Your timer starts on your first pass.” before its 3-2-1 countdown. The race clock anchors on the first accepted pilot pass after GO. Practice mode keeps its short “Ready” callout.

Kokoro runs locally and writes temporary speech WAV data beneath the local model folder before playing it through Windows audio. Its Python environment and model weights are optional and remain separate from the executable payload. Windows speech remains available as the no-setup fallback.

## OBS Browser Source setup

1. Keep the companion running on the stream PC.
2. In OBS, add a **Browser** source.
3. Paste the Overlay URL shown on `/config`, by default `http://127.0.0.1:4173/overlay`.
4. Set Width `1920` and Height `1080`, or your canvas size. The overlay scales to fit and does not use a fixed pixel layout.
5. Leave **Local file** off and leave **Custom CSS** empty. The page background is transparent; only the timing panel is black. The overlay deliberately does not declare a dark colour scheme, because Chromium would then paint an opaque backdrop behind the source instead of showing the game.
6. Leave **Shutdown source when not visible** off if you want the overlay ready when switching scenes.
7. Enable **Refresh browser when scene becomes active** if you switch scenes often. Otherwise the overlay reconnects to the companion automatically after a disconnect.

Use the config page anchor and scale controls for placement inside the Browser Source, or move and resize the source in OBS. The overlay never needs a browser refresh when config changes.

For audio on stream, capture the streaming PC's desktop audio in OBS, or route speech and beeps through the same output device. The Browser Source itself does not play announcements.

## Overlay contents

The selected theme fixes the panel layout and spacing. Both themes use a black timing panel with white-only text and indicators. The page around the panel remains transparent.

- Header: event title, race format, race state, race clock and feed state (`LIVE`, `SIMULATED FEED`, `WAITING FOR FEED`, or offline states).
- Countdown panel during race grid countdown, then a brief `GO` indicator.
- Classic: timing tower with one shared column strip and rows separated by hairlines. Numeric positions, lap counts, timers, and race countdown use seven-segment-style displays.
- Simple: two-column pilot cards with standard numerals and labels inside each card.
- Both presets show position, pilot, state, completed laps, live lap stopwatch, last lap, best lap, leader marking, and personal-best marker when enabled.
- Lap completion flashes the lap count, and a personal best flashes the best time. Both are disabled under reduced-motion settings.
- Live updates over WebSocket with no page refresh. Connection loss shows a clear state and retries with backoff.

## Architecture

```text
broadcast/
  src/
    protocol.js   C5MK framing, CRC, record decoding, channel helpers
    receiver.js   SerialReceiver (serialport) and SimReceiver (same framed bytes)
    engine.js     RaceEngine: config locks, PassDetector/Session integration, state, cues
    config.js     Defaults, validation, deep merge, atomic local persistence
    audio.js      TtsService, BeepService, generated WAV tones, worker supervision
    app.js        HTTP API, static files, WebSocket broadcast, receiver sync, audio wiring
    server.js     CLI entry point
  public/
    overlay.html  OBS overlay page
    config.html   operator control panel
    js/           overlay.js, config.js, live-time.js (shared stopwatch), fonts
    css/          overlay.css, config.css, fonts.css
  workers/        Windows PowerShell speech and beep workers
  launcher/       C# WinForms desktop launcher and its generated assets
  build/          build.ps1, which packages the payload and compiles the exe
  test/           Protocol, config, engine, audio, receiver, server and browser UI tests
```

- `src/engine.js` imports `PassDetector`, `Session` and `SENSITIVITY` from `multipilot/web/laps.js`, so lap detection thresholds and session rules stay in one place.
- `SimReceiver` emits the same framed protocol bytes as the C5MK, so the production decoder and engine run during simulated sessions.
- State is broadcast on `/ws` as `{ type: "state", state: { pilots, race, history, stats, settings, activePilots, enabledPilots, receiver, audio, capabilities } }`.

### Local API

All endpoints are on the same local origin. There is no authentication; keep the default localhost bind.

- `GET /api/state`, `GET /api/config`, `PATCH /api/config` (JSON merge patch), `PUT /api/config` (full config).
- `GET /api/ports`.
- `POST /api/receiver/connect|disconnect|reconnect`.
- `POST /api/race/start|stop|reset`, `POST /api/race/history/clear`, `POST /api/race/stats/reset`.
- `POST /api/audio/speech/test`, `POST /api/audio/beep/test`, `POST /api/audio/restart`.
- `WS /ws` for live state; accepts text `ping` or JSON `{ "type": "ping" }`.

## Local files

Running from source:

- `broadcast/data/config.json`: saved settings. Created on first change. Invalid or corrupt files are backed up and replaced with defaults.
- `broadcast/data/beeps/`: generated square-wave beep patterns at the configured volume.

Running the Windows app, the same two files live under `%LOCALAPPDATA%\FPVGateBroadcast\data\` and the extracted app under `%LOCALAPPDATA%\FPVGateBroadcast\app\`. Use **Open Data Folder** in the launcher to find them.

Nothing is written to firmware or to the receiver. These folders are ignored by git.

## Testing

See [TESTING.md](TESTING.md) for exact commands, what the simulator and tests cover, and which checks require real receiver hardware, speakers and OBS.

## RSSI diagnostic recorder

`broadcast/tools/rssi-log.mjs` is a bench tool for when the receiver is not seeing a transmitter, or laps are not being counted. It takes the serial port directly (quit the companion first), runs a short guided sequence while you switch a transmitter on and off, and writes a folder of files that can be read back later.

```powershell
broadcast\tools\rssi-log.cmd
```

or, from `broadcast\`:

```powershell
node tools\rssi-log.mjs                  # guided run, Espressif port auto-detected
node tools\rssi-log.mjs --port COM28
node tools\rssi-log.mjs --free 60        # one continuous capture, no prompts
node tools\rssi-log.mjs --self-test      # check the tool itself against a synthetic receiver
```

The guided run has four phases: baseline with the transmitter off, the transmitter on and left still, the transmitter swept past the antenna, then off again. For each phase the report gives, per channel, the level range, the floor, how far the level rose above the floor, and how many passes were accepted or rejected.

Output goes to `broadcast\diagnostics\<timestamp>\`:

| File | Contents |
| --- | --- |
| `report.txt` | Human readable summary with factual observations, small enough to paste into a message. |
| `summary.json` | The same numbers in machine readable form, including the run settings and decode statistics. |
| `samples.csv` | Level, floor and margin per channel, decimated to 100 Hz. |
| `passes.csv` | Every pass the detector accepted or rejected, with its peak and duration. |
| `raw-head.bin` | The first 64 KB of raw receiver bytes, in case the frames need re-decoding. |

The tool uses the same detector as the companion (`multipilot/web/laps.js`), so its pass decisions match what a session would do. It also probes every candidate port for real scan records, because a board with both a native USB link and a JTAG bridge can expose two ports and only one carries the protocol.

`--self-test` runs the whole pipeline against a synthetic receiver with a scripted signal and checks the result, so the tool can be trusted before a bench run.

## User interface notes

The three surfaces share one visual language, and the rules are deliberate:

- One panel per surface, with sections separated by hairlines instead of stacked cards.
- Column names appear once in a header strip, never repeated inside each row.
- The accent colour marks the primary action, live state and the race leader. It is not used as decoration.
- Pilot colour appears only as the channel tag, which matches the lane colours in the control panel.
- Numbers and any value with digits use the monospaced face, so times line up and stopwatches do not jitter.
- No glow, gradient or shadow is used to signal state. State is written in words.

## Troubleshooting

- **Port in use on start:** another instance or program uses `4173`. Stop it or pass `--port 4174`. The Windows app already scans `4173` to `4193` for a free port.
- **Windows app does not start:** run it once with `--self-test --result-file <path>` and read the result file, then use **View Log** in the launcher for the companion output.
- **Overlay URL changed:** the launcher uses the first free port, so the URL can differ between runs. Always use **Copy OBS Overlay URL** rather than retyping an old URL.
- **Receiver not found:** check the USB data cable, close other serial apps, press Refresh ports and select the Espressif COM port explicitly.
- **Port busy error:** another program or browser tab has the COM port open. Close it and reconnect.
- **Audio unavailable:** speech/beeps need Windows PowerShell. Check the notice on the config page, restart workers, or start with `--no-audio` if you do not need them.
- **Overlay not updating:** confirm the companion process is still running and the Browser Source URL matches the overlay URL on the config page. Reconnect or refresh the source.
- **Overlay shows the wrong lap number:** the overlay counts completed laps, so a pilot who has just crossed the gate reads 0 until that lap is finished. This matches the **Last** time beside it. See [Lap numbering](#lap-numbering).
- **Editing config manually:** stop the companion first. It rewrites the file when settings change.

## Firmware scope

Firmware and existing protocols are unchanged. The companion uses the native USB link documented in the repository and does not add commands to the receiver. The existing browser lap timer was extended from four to eight pilot slots in the same change so both local tools match the receiver's eight-channel limit.
