// Renders the launcher logo and Windows icon from the repository's C5MK
// waveform so the desktop app matches the browser tools. Run from broadcast/
// after npm install when the artwork changes:
//   node launcher/make-assets.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const ASSETS = path.join(DIR, "assets");
const WAVE_PATH =
  "M 34 137 H 94 C 123 137 128 96 157 96 C 194 96 196 204 231 204 C 264 204 284 34 317 34 C 351 34 357 183 384 183 C 409 183 413 115 439 115 C 457 115 467 137 489 137 H 551";

const candidates = [
  process.env.FPVGATE_BROWSER,
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
].filter(Boolean);
const executablePath = candidates.find(p => fs.existsSync(p));
if (!executablePath) {
  console.error("No Chromium-based browser found. Set FPVGATE_BROWSER.");
  process.exit(1);
}

fs.mkdirSync(ASSETS, { recursive: true });
const browser = await chromium.launch({ executablePath, headless: true });
try {
  const logoPage = await browser.newPage({
    viewport: { width: 585, height: 240 },
    deviceScaleFactor: 2,
  });
  await logoPage.setContent(
    `<body style="margin:0;background:transparent"><svg xmlns="http://www.w3.org/2000/svg" width="585" height="240" viewBox="0 0 585 240" fill="none"><path d="${WAVE_PATH}" stroke="#FFFFFF" stroke-width="17" stroke-linecap="round" stroke-linejoin="round"/></svg></body>`
  );
  await logoPage.screenshot({ path: path.join(ASSETS, "logo.png"), omitBackground: true });
  await logoPage.close();

  const sizes = [16, 24, 32, 48, 64, 128, 256];
  const pngs = [];
  for (const size of sizes) {
    const page = await browser.newPage({
      viewport: { width: size, height: size },
      deviceScaleFactor: 1,
    });
    const radius = Math.round(size * 0.22);
    const stroke = size <= 24 ? 46 : 30;
    await page.setContent(
      `<body style="margin:0;background:transparent"><div style="width:${size}px;height:${size}px;border-radius:${radius}px;background:#10141b;display:flex;align-items:center;justify-content:center;overflow:hidden"><svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 80 585 260" fill="none"><path d="${WAVE_PATH}" stroke="#7fbcf4" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round"/></svg></div></body>`
    );
    const buffer = await page.screenshot({ omitBackground: true });
    pngs.push({ size, buffer });
    if (size === 256) fs.writeFileSync(path.join(ASSETS, "icon-256.png"), buffer);
    await page.close();
  }

  // ICO container with PNG entries (supported since Windows Vista).
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(pngs.length, 4);
  const entries = Buffer.alloc(16 * pngs.length);
  let offset = header.length + entries.length;
  pngs.forEach((png, i) => {
    const e = 16 * i;
    entries.writeUInt8(png.size >= 256 ? 0 : png.size, e);
    entries.writeUInt8(png.size >= 256 ? 0 : png.size, e + 1);
    entries.writeUInt8(0, e + 2);
    entries.writeUInt8(0, e + 3);
    entries.writeUInt16LE(1, e + 4);
    entries.writeUInt16LE(32, e + 6);
    entries.writeUInt32LE(png.buffer.length, e + 8);
    entries.writeUInt32LE(offset, e + 12);
    offset += png.buffer.length;
  });
  fs.writeFileSync(
    path.join(ASSETS, "app.ico"),
    Buffer.concat([header, entries, ...pngs.map(p => p.buffer)])
  );
  console.log(`Wrote ${path.relative(process.cwd(), ASSETS)} assets using ${path.basename(executablePath)}`);
} finally {
  await browser.close();
}
