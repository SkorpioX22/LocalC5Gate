// Native USB protocol for the C5MK receiver: framing, CRC, record decoding
// and frame encoding for tests and the simulator.
//
// Frame layout (multipilot/src/frame.h):
//   A5 5A | type | length (u16 LE) | payload | CRC-16/X-25 (u16 LE)
// Types: 'T' UTF-8 text, 'R' one scan cycle, 'C' capture chunk.
//
// The channel tables, CRC and flag constants come from the browser link so
// the companion and the existing timer stay on the same definitions.
import { crc16x25, FLAG, BANDS, BAND_LABEL, MIN_MHZ, MAX_MHZ, channelName } from "../../multipilot/web/c5mk-link.js";

export { crc16x25, FLAG, BANDS, BAND_LABEL, MIN_MHZ, MAX_MHZ, channelName };

export const SYNC0 = 0xA5;
export const SYNC1 = 0x5A;
export const MAX_FRAME_LEN = 4096;
export const RSSI_HEADER_LEN = 12;
export const RSSI_PILOT_LEN = 14;

export function encodeFrame(type, payload = Buffer.alloc(0)) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const out = Buffer.alloc(7 + body.length);
  out[0] = SYNC0;
  out[1] = SYNC1;
  out[2] = typeof type === "number" ? type : type.charCodeAt(0);
  out.writeUInt16LE(body.length, 3);
  body.copy(out, 5);
  const crc = crc16x25(out, 2, 5 + body.length);
  out.writeUInt16LE(crc, 5 + body.length);
  return out;
}

export function encodeTextFrame(text) {
  return encodeFrame("T", Buffer.from(String(text), "utf8"));
}

// entries: [{ tUs, rawCdb, filtCdb, mhz, gain, clips, flags }]
export function encodeRecordFrame({ seq = 0, count, flags = 0, drops = 0, cycleUs = 0, entries = [] }) {
  const n = count ?? entries.length;
  const payload = Buffer.alloc(RSSI_HEADER_LEN + n * RSSI_PILOT_LEN);
  payload.writeUInt16LE(seq & 0xFFFF, 0);
  payload[2] = n & 0xFF;
  payload[3] = flags & 0xFF;
  payload.writeUInt32LE(drops >>> 0, 4);
  payload.writeUInt32LE(cycleUs >>> 0, 8);
  for (let k = 0; k < n && k < entries.length; k++) {
    const e = entries[k];
    const o = RSSI_HEADER_LEN + k * RSSI_PILOT_LEN;
    payload.writeUInt32LE((e.tUs ?? 0) >>> 0, o);
    payload.writeInt16LE(clampInt16(e.rawCdb ?? e.raw ?? 0), o + 4);
    payload.writeInt16LE(clampInt16(e.filtCdb ?? e.filt ?? 0), o + 6);
    payload.writeUInt16LE((e.mhz ?? 0) & 0xFFFF, o + 8);
    payload[o + 10] = (e.gain ?? 0) & 0xFF;
    payload[o + 11] = (e.clips ?? 0) & 0xFF;
    payload[o + 12] = (e.flags ?? 0) & 0xFF;
    payload[o + 13] = 0;
  }
  return encodeFrame("R", payload);
}

function clampInt16(v) {
  const n = Math.round(Number(v) || 0);
  return n > 32767 ? 32767 : n < -32768 ? -32768 : n;
}

// Incremental byte stream decoder. Feed arbitrary chunks; complete frames
// go to onFrame(type, payload). Bad sync or CRC bytes are skipped.
export class FrameDecoder {
  constructor({ onFrame, onError } = {}) {
    this.onFrame = onFrame || (() => {});
    this.onError = onError || (() => {});
    this.buf = Buffer.alloc(0);
    this.stats = { frames: 0, text: 0, records: 0, crcErrors: 0, bytes: 0 };
  }

  reset() {
    this.buf = Buffer.alloc(0);
  }

  push(chunk) {
    if (!chunk || !chunk.length) return;
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.stats.bytes += data.length;
    this.buf = this.buf.length ? Buffer.concat([this.buf, data]) : data;
    const b = this.buf;
    let i = 0;
    for (;;) {
      while (i + 1 < b.length && !(b[i] === SYNC0 && b[i + 1] === SYNC1)) i++;
      if (i + 5 > b.length) break;
      const len = b.readUInt16LE(i + 3);
      if (len > MAX_FRAME_LEN) {
        i += 2;
        continue;
      }
      if (i + 7 + len > b.length) break;
      const want = b.readUInt16LE(i + 5 + len);
      const got = crc16x25(b, i + 2, i + 5 + len);
      if (got !== want) {
        this.stats.crcErrors++;
        this.onError({ kind: "crc", at: i });
        i += 2;
        continue;
      }
      const type = String.fromCharCode(b[i + 2]);
      const payload = Buffer.from(b.subarray(i + 5, i + 5 + len));
      i += 7 + len;
      this.stats.frames++;
      if (type === "T") this.stats.text++;
      if (type === "R") this.stats.records++;
      this.onFrame(type, payload);
    }
    this.buf = i >= b.length ? Buffer.alloc(0) : Buffer.from(b.subarray(i));
  }
}

// Decodes 'R' payloads into scan cycles. Handles the 32-bit chip clock
// rollover and detects receiver restarts (dropped-frame counter falls, the
// sequence restarts, or the 32-bit clock jumps backwards outside a rollover).
export class RecordDecoder {
  constructor() {
    this.reset();
  }

  reset() {
    this._lastSeq = -1;
    this._dropsRaw = 0;
    this._tOffset = 0;
    this._tPrevUs = -1;
    this._seen = false;
    this.stats = { records: 0, lost: 0 };
  }

  decode(payload) {
    if (!payload || payload.length < RSSI_HEADER_LEN) return null;
    const seq = payload.readUInt16LE(0);
    const count = payload[2];
    const flags = payload[3];
    const drops = payload.readUInt32LE(4);
    const cycleUs = payload.readUInt32LE(8);

    let reset = false;
    if (this._seen) {
      const dropsFell = drops < this._dropsRaw;
      const seqRestart = seq === 0 && this._lastSeq > 0 && this._lastSeq < 0xFFFF && drops <= this._dropsRaw;
      if (dropsFell || seqRestart) reset = true;
    }

    if (reset) {
      this._lastSeq = -1;
      this._tOffset = 0;
      this._tPrevUs = -1;
    }

    if (!reset && this._lastSeq >= 0) {
      const run = ((seq - this._lastSeq) & 0xFFFF) - 1;
      if (run > 0) this.stats.lost += run;
    }
    this._lastSeq = seq;
    this._dropsRaw = drops;
    this.stats.records++;

    const entries = [];
    for (let k = 0; k < count && RSSI_HEADER_LEN + RSSI_PILOT_LEN * (k + 1) <= payload.length; k++) {
      const o = RSSI_HEADER_LEN + RSSI_PILOT_LEN * k;
      const tUs = payload.readUInt32LE(o);
      const rawFlags = payload[o + 12];
      if (this._tPrevUs >= 0 && tUs < this._tPrevUs) {
        const nearWrap = this._tPrevUs > 0xF0000000 && tUs < 0x10000000;
        if (nearWrap) {
          this._tOffset += 2 ** 32;
        } else {
          // The receiver restarted without the header showing it: the chip
          // clock jumped back. Start a fresh clock domain and flag the record
          // so the engine can anchor it to the previous timeline.
          reset = true;
          this._tOffset = 0;
        }
      }
      this._tPrevUs = tUs;
      entries.push({
        t: (tUs + this._tOffset) / 1e6,
        raw: rawFlags & FLAG.FAIL ? NaN : payload.readInt16LE(o + 4) / 100,
        filt: payload.readInt16LE(o + 6) / 100,
        mhz: payload.readUInt16LE(o + 8),
        gain: payload[o + 10],
        clips: payload[o + 11],
        flags: rawFlags,
      });
    }
    this._seen = true;
    return { seq, count, flags, drops, cycleUs, reset, entries };
  }
}
