# Testing the broadcast companion

All commands run from `broadcast/` unless stated otherwise:

```powershell
Set-Location "broadcast"
npm install
npm test
```

Individual suites:

```powershell
npm run test:unit
npm run test:ui
node --test test/protocol.test.mjs
node --test test/engine.test.mjs
node --test test/config.test.mjs
node --test test/audio.test.mjs
node --test test/server.test.mjs
node --test test/ui.test.mjs
```

The browser lap timer shares `multipilot/web/laps.js`. Run its unit checks from `multipilot/`:

```powershell
Set-Location "multipilot"
node --test test/test_laps.mjs
```

## RSSI diagnostic recorder (`tools/rssi-log.mjs`)

A bench tool, not part of the app payload. It takes the serial port directly and records what the receiver reports while a transmitter is switched on and off.

Self test, which needs no hardware:

```powershell
Set-Location "broadcast"
node tools/rssi-log.mjs --self-test
```

It runs the whole pipeline (port selection, framing, decoding, the detector, phase aggregation, the report and every output file) against a synthetic receiver whose signal follows the phases, and checks eleven things: samples recorded, records decoded, no CRC errors, receiver text captured, the transmitter seen in the hold phase, the stationary signal absorbed into the floor, passes accepted from the sweep, only the transmitter's channel seen, and all four output files written. It exits non-zero if any check fails.

Real run, which is what to send back when the overlay is not counting laps:

```powershell
node tools\rssi-log.mjs                     # guided, about a minute
node tools\rssi-log.mjs --port COM28 --seconds 20
node tools\rssi-log.mjs --free 60
```

Writes `broadcast\diagnostics\<timestamp>\` with `report.txt`, `summary.json`, `samples.csv`, `passes.csv` and `raw-head.bin`. The report names, for each phase, the strongest channel, the level range, the floor movement, the maximum margin above the floor, and the accepted and rejected passes, then states what those numbers mean.

The tool is not covered by `npm test`: it is run by hand on the bench, and its own `--self-test` is the check.

## Windows app checks
Build the executable and let the build run its packaged self-test:

```powershell
powershell -ExecutionPolicy Bypass -File broadcast\build\build.ps1
```

Or test an already built executable:

```powershell
& "broadcast\dist\FPVGateBroadcast.exe" --self-test --result-file "$env:TEMP\fpvgate-selftest.txt"
Get-Content "$env:TEMP\fpvgate-selftest.txt"
```

Exit code `0` means pass. The self-test extracts the embedded payload into a temporary folder, starts the bundled Node runtime with the simulator and audio disabled, and checks:

- payload extraction (`node.exe`, the `serialport` dependency and both shared `multipilot/web` modules),
- `/api/state` reporting a connected simulated receiver,
- the startup log naming the served URL,
- `/config` and `/overlay` HTML,
- `/api/config` JSON and a static asset,
- the data directory created outside the extracted app.

`--port N` pins the self-test port. `--sim` starts the normal launcher window in simulation mode.

The GUI launcher was verified on Windows by driving the real window with UI Automation and mouse input:

- `--sim` starts the companion in simulation and the receiver, audio and overlay rows fill in with the live URL.
- **OBS setup steps** opens the guided dialog with the overlay URL field and its copy button.
- The **Simulation mode** checkbox restarts the companion, switching between simulated and receiver (serial) modes.
- Clicking window **X** hides the launcher to the tray while the companion keeps serving; launching the executable a second time restores the hidden window and exits the new process.
- **Quit** stops the companion, leaves no orphan `node.exe`, and removes the port file.

## What the automated tests cover

### Protocol (`test/protocol.test.mjs`)

Frame encoding and decoding (`A5 5A`, type, little-endian length, payload, CRC-16/X-25), resynchronisation after bad bytes, truncation and invalid checksum handling, text and scan/capture frame types, record decoding, 32-bit timestamp rollover and channel helpers. Fixtures assert compatibility with the existing C5MK link definitions.

### Config (`test/config.test.mjs`)

Default configuration, merge and patch behavior, unknown field stripping, trimming, eight pilot slots, unique MHz validation and bounds, race, overlay (including `overlay.showLapTimer` and `dashboard.showLapTimer`), speech and beep limits, deep copy isolation, persistence round trip, and fallback with backup when the saved file is corrupt or schema-invalid.

### Engine (`test/engine.test.mjs`)

- Practice start, lap detection, best and personal-best handling, rejected short passes and ignored disabled slots.
- A transmitter left sitting at the gate: the floor absorbs it, nothing is left above the floor, and no lap is produced. Two passes above that parked floor then count one lap, which is the sweep a quad makes.
- Race countdown, holeshot, finish conditions, eight-pilot race, manual end and reset.
- TTS callout modes (`off`, `every`, `pb`, `both`) and text, cue order, and deduplication behavior.
- Clock anchoring across receiver sessions, cable blips and reset, using injected timers and host/clock offsets.
- Config locks during active sessions, `channelsChanged` emission on channel or enabled changes, history and stat reset restrictions.
- Receiver connect/disconnect and reconnect cue transitions and the active-pilot hold window.

### Audio (`test/audio.test.mjs`)

Worker spawning and handshake, voices reported from the worker, serialized speech queue with high-priority insertion, dedupe keys, fallback voice, clamping, queue limits, error continuation, fatal events, worker exit and restart, stop and quit behavior. Beep patterns are generated as multi-note square-wave WAVs, prewarmed before receiver connection, queued through one worker, and tested for format, volume and silence gaps. The Kokoro worker selection and argument protocol are covered with fake child processes.

These tests use fake child processes for the workers. They verify control flow, file generation and protocol exchanges, not whether a speaker is audible.

### Serial receiver (`test/receiver.test.mjs`)

Not-a-COM-port tests using a fake `SerialPort` class: an open port with no incoming bytes reports `streaming: false` while staying `connected`, one received byte flips it to `streaming: true`, disconnecting clears both, and the simulator always counts as streaming once connected. This is what stops the launcher and pages showing a live feed for a port that is only open.

### Server and API (`test/server.test.mjs`)

- Simulator auto-connect and native init sequence (`status`, `pilots ...`, `scan on`) captured at the receiver boundary.
- HTTP API, static routes, redirects, HEAD, 405 methods, 404s and path traversal rejection.
- Config PATCH and PUT persistence, validation errors, and plan resend when enabled pilots change.
- Race start, stop, reset, blocked history clear during a session, history clear and stats reset after a session.
- Receiver disconnect and reconnect re-initialization.
- Audio test and restart endpoints with audio disabled and with fake audio workers, verifying speech and beep writes and test endpoints.
- WebSocket initial snapshot, ping/pong, config and receiver broadcasts, and rejection of non-`/ws` upgrades.
- End-to-end simulated lap flow through framed simulator bytes, decoder, engine and state endpoint.
- CLI help, unknown option handling and invalid port handling.
- CLI `--data-dir` storage and the printed config and overlay URLs.

### Browser UI (`test/ui.test.mjs`)

Headless Chromium through `playwright-core` against the installed Edge or Chrome. The tests skip with a clear message if no supported browser is found. Set `FPVGATE_BROWSER` to an explicit executable path if needed.

- Config page renders eight pilot rows and six beep rows, simulation and audio-disabled notices, live preview iframe and overlay URL.
- Editing a pilot name, disabling a pilot, changing theme, event title, scale and field toggles saves through the API, persists to the temp config file and updates the preview iframe without reload.
- Race start and end confirmation dialogs, control locking while running, simulated laps appearing in history and preview, then clear history and reset stats.
- Overlay transparency, feed and mode badges, initial pilot details, live config restyle, empty state with hide-inactive, race countdown and countdown cancel, receiver offline badge, and fit at a small viewport.
- Overlay Classic and Simple presets: fixed rows/cards layouts, seven-segment digit punctuation, black panel, monochrome indicators, and transparent page in a dark colour-scheme context.
- Overlay transparency is asserted with the page in a dark colour-scheme context, because a dark scheme would make Chromium paint an opaque canvas behind the source. The page remains transparent outside the black panel.
- A silent serial port (open, no bytes) shows `Port open, no data yet`, the amber notice and the `WAITING FOR FEED` overlay state in a real browser.
- Completed-lap numbering and the live stopwatch: both surfaces read 0 after a pilot's first gate crossing and 1 only after that lap is done, the overlay `Now` value ticks between frames, and the overlay and dashboard stopwatch toggles hide only their own column and survive a reload.
- No page errors or console errors during any test.

## What is not covered automatically

The following need bench hardware or manual checks. Simulated bytes prove the decoder, engine, API and page logic, not the physical path.

- Real ESP32-C5 USB CDC enumeration, serial open, DTR/RTS handling and auto-detect by Espressif VID/PID on Windows.
- End-to-end receiver timing. On the bench machine used for this work, an Espressif C5MK board enumerated (as `COM24`, then `COM28` after a reconnect) and the companion opened the port, held DTR/RTS low and reported firmware `1.3.1+c5mkaio` with live records streaming. That confirms enumeration, port ownership, the native text commands and frame decoding on real hardware, but no quad has flown through a gate yet, so lap accuracy, RF sensitivity and real gate-pass timing remain unverified. When a board enumerates but sends nothing, the companion reports `Port open, no data` instead of a healthy link.
- Long-running USB stability and reconnect while a real race is active.
- Audible output from the actual speakers and the naturalness of Windows or Kokoro voices. Automated coverage verifies worker protocols and generated files, not audibility. Kokoro's optional Python environment and model download were not installed during this run.
- OBS Studio rendering, scene transitions, source refresh behavior and desktop-audio routing. Overlay transparency was verified in headless Chromium with pixel sampling, not inside OBS itself.
- The launcher window's tray icon click paths on a real desktop (double-click restore, balloon tip rendering, right-click menu items) other than the hide, restore, OBS dialog, simulation toggle and Quit paths verified with UI Automation.
- The eight-pilot browser timer layout in a real browser with a receiver. The shared lap engine tests pass, and the timer page was updated to eight slots, but no automated browser test drives the timer's setup screen.

## Manual hardware checklist

Run these on the stream PC with a receiver and OBS:

1. Start `npm start`. Confirm the config page shows the Espressif port and receiver info.
2. Check the signal column in Pilot slots: with no transmitter on a channel it shows the level sitting on the floor with about zero above it. Turn a transmitter on for an enabled slot and confirm that slot's level rises well above its floor. If nothing rises on any slot, the transmitter is on a channel that is not enabled, or the receiver is not seeing it.
3. With the transmitter on, sweep it past the antenna (or fly a lap) rather than holding it still: the level must rise and then fall for a pass. Confirm the level readout and then a counted lap. If the level is high but nothing is above the floor, the floor has absorbed a stationary transmitter, which is expected after about eight seconds.
4. Start a practice session, fly or trigger gate passes, and compare overlay laps with the receiver's own timing. Confirm the overlay counts completed laps (0 until the first lap is done) and that the `Now` stopwatch runs smoothly between updates. Confirm last and best laps update without refresh.
5. Start a race session with at least two enabled pilots. Confirm the 3-2-1-GO countdown, countdown speech when enabled, and automatic finish when all pilots complete the lap target.
6. Pull the USB cable during a session. Confirm the disconnect beep, offline status, reconnect retry and resumed reading after reconnecting. Confirm the reconnect beep on return.
7. Test speech modes and beep/voice priority with several queued passes. Confirm no overlap, PB priority and no repeated PB callout for the same lap.
8. Add the overlay to OBS and confirm transparency, scaling, placement changes from `/config`, and scene switch behavior.
9. Confirm audio comes through the intended PC output device and is captured in OBS if required.

## Simulator runs

```powershell
npm run sim
# or
node src/server.js --sim --no-audio --port 4199
```

The config page shows a simulation banner. Simulated data is deterministic synthetic gate activity encoded in the same frames the firmware uses. Never present simulated readings as hardware results.

For scripted fast runs:

```powershell
$env:FPVGATE_SIM_START_S = "0.3"
$env:FPVGATE_SIM_LAP_S = "1.25"
node src/server.js --sim --no-audio --port 4199
```

Use a minimum lap of 1 second in the page for that cadence. The UI test does this through the API before starting a session.
