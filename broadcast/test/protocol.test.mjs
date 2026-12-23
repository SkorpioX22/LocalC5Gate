import test from "node:test";
import assert from "node:assert/strict";
import {
  encodeFrame, encodeTextFrame, encodeRecordFrame,
  FrameDecoder, RecordDecoder, crc16x25,
  SYNC0, SYNC1, RSSI_HEADER_LEN, RSSI_PILOT_LEN, FLAG,
} from "../src/protocol.js";

const entry = (over = {}) => ({
  tUs: 1_000_000, rawCdb: -4200, filtCdb: -4000, mhz: 5658, gain: 30, clips: 1, flags: 0, ...over,
});

test("text frame layout matches the C5MK link protocol", () => {
  const frame = encodeTextFrame("scan on\n");
  assert.equal(frame[0], SYNC0);
  assert.equal(frame[1], SYNC1);
  assert.equal(frame[2], "T".charCodeAt(0));
  assert.equal(frame.readUInt16LE(3), 8);
  assert.equal(frame.subarray(5, 13).toString("utf8"), "scan on\n");
  const want = crc16x25(frame, 2, 13);
  assert.equal(frame.readUInt16LE(13), want);
  assert.equal(frame.length, 15);
});

test("record frame encodes header and entries in little endian", () => {
  const frame = encodeRecordFrame({
    seq: 7, count: 2, flags: 1, drops: 300, cycleUs: 123456,
    entries: [entry(), entry({ tUs: 1_005_000, rawCdb: 1234, filtCdb: -2345, mhz: 5695, clips: 0, flags: FLAG.FAIL })],
  });
  const payload = frame.subarray(5, frame.length - 2);
  assert.equal(payload.length, RSSI_HEADER_LEN + 2 * RSSI_PILOT_LEN);
  assert.equal(payload.readUInt16LE(0), 7);
  assert.equal(payload[2], 2);
  assert.equal(payload[3], 1);
  assert.equal(payload.readUInt32LE(4), 300);
  assert.equal(payload.readUInt32LE(8), 123456);
  const o = RSSI_HEADER_LEN + RSSI_PILOT_LEN;
  assert.equal(payload.readUInt32LE(o), 1_005_000);
  assert.equal(payload.readInt16LE(o + 4), 1234);
  assert.equal(payload.readInt16LE(o + 6), -2345);
  assert.equal(payload.readUInt16LE(o + 8), 5695);
  assert.equal(payload[o + 10], 30);
  assert.equal(payload[o + 11], 0);
  assert.equal(payload[o + 12], FLAG.FAIL);
  assert.equal(payload[o + 13], 0);
  // CRC over type, length and payload.
  assert.equal(frame.readUInt16LE(frame.length - 2), crc16x25(frame, 2, frame.length - 2));
});

test("record encoder clamps signed values and tolerates missing entries", () => {
  const frame = encodeRecordFrame({ seq: 0, count: 3, drops: 0, cycleUs: 1, entries: [entry({ rawCdb: 999999, filtCdb: -999999, tUs: -1 })] });
  const payload = frame.subarray(5, frame.length - 2);
  assert.equal(payload.length, RSSI_HEADER_LEN + 3 * RSSI_PILOT_LEN);
  assert.equal(payload.readInt16LE(RSSI_HEADER_LEN + 4), 32767);
  assert.equal(payload.readInt16LE(RSSI_HEADER_LEN + 6), -32768);
  assert.equal(payload.readUInt32LE(RSSI_HEADER_LEN), 0xFFFFFFFF);
  const empty = encodeRecordFrame({ seq: 1, count: 0, drops: 0, cycleUs: 10, entries: [] });
  assert.equal(empty.length, 7 + RSSI_HEADER_LEN);
});

test("frame decoder handles single byte feeds and garbage between frames", () => {
  const frames = [];
  const errors = [];
  const dec = new FrameDecoder({ onFrame: (type, payload) => frames.push({ type, payload }), onError: e => errors.push(e) });
  const a = encodeTextFrame("hello");
  const b = encodeRecordFrame({ seq: 1, count: 1, drops: 0, cycleUs: 5, entries: [entry()] });
  const garbage = Buffer.from([0x00, 0x11, 0x22, 0x5A, 0x00]);
  const bytes = Buffer.concat([garbage, a, Buffer.from([0x99]), b]);
  for (const byte of bytes) dec.push(Buffer.from([byte]));
  assert.equal(frames.length, 2);
  assert.equal(frames[0].type, "T");
  assert.equal(frames[0].payload.toString("utf8"), "hello");
  assert.equal(frames[1].type, "R");
  assert.equal(frames[1].payload.length, RSSI_HEADER_LEN + RSSI_PILOT_LEN);
  assert.equal(errors.length, 0);
  assert.deepEqual({ frames: dec.stats.frames, text: dec.stats.text, records: dec.stats.records, crc: dec.stats.crcErrors }, { frames: 2, text: 1, records: 1, crc: 0 });
  assert.equal(dec.stats.bytes, bytes.length);
  assert.equal(dec.buf.length, 0);
});

test("frame decoder skips corrupt frames, then resyncs on the next valid frame", () => {
  const frames = [];
  const errors = [];
  const dec = new FrameDecoder({ onFrame: (type, payload) => frames.push({ type, payload }), onError: e => errors.push(e) });
  const bad = encodeTextFrame("corrupt me");
  bad[6] ^= 0xFF; // flip payload byte so CRC fails
  const good = encodeTextFrame("ok");
  // A second corrupt frame between them must be skipped without hiding the good one.
  const hidden = encodeTextFrame("hidden");
  hidden[8] ^= 0xFF;
  dec.push(Buffer.concat([bad, hidden, good]));
  assert.equal(frames.length, 1);
  assert.equal(frames[0].payload.toString("utf8"), "ok");
  assert.equal(dec.stats.crcErrors, 2);
  assert.ok(errors.every(e => e.kind === "crc"));
});

test("frame decoder rejects an absurd length field and recovers", () => {
  const frames = [];
  const dec = new FrameDecoder({ onFrame: (type, payload) => frames.push({ type, payload }) });
  const bogus = Buffer.from([SYNC0, SYNC1, 0x54, 0xFF, 0xFF, 0, 0, 0]);
  dec.push(Buffer.concat([bogus, encodeTextFrame("back")]));
  assert.equal(frames.length, 1);
  assert.equal(frames[0].payload.toString("utf8"), "back");
});

test("frame decoder waits for a complete payload before emitting", () => {
  const frames = [];
  const dec = new FrameDecoder({ onFrame: (type, payload) => frames.push(payload.toString("utf8")) });
  const frame = encodeTextFrame("partial");
  dec.push(frame.subarray(0, 5));
  assert.equal(frames.length, 0);
  dec.push(frame.subarray(5, 9));
  assert.equal(frames.length, 0);
  dec.push(frame.subarray(9));
  assert.deepEqual(frames, ["partial"]);
});

function decodeRecords(payloads) {
  const rd = new RecordDecoder();
  return payloads.map(p => rd.decode(p));
}

test("record decoder parses entries and flags failed raw readings", () => {
  const frame = encodeRecordFrame({
    seq: 10, count: 2, drops: 4, cycleUs: 5000,
    entries: [
      entry({ tUs: 2_500_000, rawCdb: -4100, filtCdb: -4000, mhz: 5658 }),
      entry({ tUs: 2_500_100, rawCdb: 777, filtCdb: -3900, mhz: 5695, flags: FLAG.FAIL }),
    ],
  });
  const payload = frame.subarray(5, frame.length - 2);
  const [rec] = decodeRecords([payload]);
  assert.equal(rec.seq, 10);
  assert.equal(rec.drops, 4);
  assert.equal(rec.cycleUs, 5000);
  assert.equal(rec.reset, false);
  assert.equal(rec.entries.length, 2);
  assert.equal(rec.entries[0].t, 2.5);
  assert.equal(rec.entries[0].raw, -41);
  assert.equal(rec.entries[0].filt, -40);
  assert.equal(rec.entries[0].mhz, 5658);
  assert.ok(Number.isNaN(rec.entries[1].raw));
  assert.equal(rec.entries[1].filt, -39);
});

test("record decoder ignores short or truncated records safely", () => {
  const rd = new RecordDecoder();
  assert.equal(rd.decode(Buffer.alloc(4)), null);
  assert.equal(rd.decode(null), null);
  const frame = encodeRecordFrame({ seq: 1, count: 2, drops: 0, cycleUs: 10, entries: [entry(), entry()] });
  const payload = frame.subarray(5, frame.length - 2);
  // Cut the second entry in half; only the complete first entry is returned.
  const cut = payload.subarray(0, RSSI_HEADER_LEN + RSSI_PILOT_LEN + 5);
  const rec = new RecordDecoder().decode(cut);
  assert.equal(rec.entries.length, 1);
  assert.equal(rec.count, 2);
});

test("record decoder counts missing cycles from sequence gaps", () => {
  const rd = new RecordDecoder();
  const mk = seq => encodeRecordFrame({ seq, count: 1, drops: 0, cycleUs: 10, entries: [entry()] }).subarray(5, -2);
  rd.decode(mk(0));
  rd.decode(mk(1));
  rd.decode(mk(4));
  rd.decode(mk(5));
  assert.equal(rd.stats.records, 4);
  assert.equal(rd.stats.lost, 2);
  // Wrap around the 16 bit sequence space is not a loss.
  const rd2 = new RecordDecoder();
  rd2.decode(mk(65534));
  rd2.decode(mk(65535));
  rd2.decode(mk(0));
  assert.equal(rd2.stats.lost, 0);
});

test("record decoder reports a restart when the drops counter falls", () => {
  const rd = new RecordDecoder();
  const payload = (seq, drops, tUs) => encodeRecordFrame({
    seq, count: 1, drops, cycleUs: 10, entries: [entry({ tUs })],
  }).subarray(5, -2);
  const first = rd.decode(payload(50, 1000, 10_000_000));
  assert.equal(first.reset, false);
  const second = rd.decode(payload(51, 1001, 10_005_000));
  assert.equal(second.reset, false);
  const restart = rd.decode(payload(0, 0, 5_000));
  assert.equal(restart.reset, true);
  assert.equal(restart.entries[0].t, 0.005);
  assert.equal(rd.stats.lost, 0);
});

test("record decoder reports a restart when the sequence restarts even if drops match", () => {
  const rd = new RecordDecoder();
  const payload = (seq, drops, tUs) => encodeRecordFrame({
    seq, count: 1, drops, cycleUs: 10, entries: [entry({ tUs })],
  }).subarray(5, -2);
  rd.decode(payload(20, 0, 1_000_000));
  const restart = rd.decode(payload(0, 0, 50_000));
  assert.equal(restart.reset, true);
  assert.equal(restart.entries[0].t, 0.05);
});

test("record decoder extends the clock across the 32 bit microsecond rollover", () => {
  const rd = new RecordDecoder();
  const payload = (seq, tUs) => encodeRecordFrame({
    seq, count: 1, drops: 0, cycleUs: 10, entries: [entry({ tUs })],
  }).subarray(5, -2);
  const before = rd.decode(payload(1, 0xFFFFF000));
  assert.equal(before.reset, false);
  assert.ok(Math.abs(before.entries[0].t - 0xFFFFF000 / 1e6) < 1e-6);
  const after = rd.decode(payload(2, 0x00001000));
  assert.equal(after.reset, false);
  // 4294.967296 s + 0.004096 s
  assert.ok(Math.abs(after.entries[0].t - (2 ** 32 / 1e6 + 0.004096)) < 1e-6);
});

test("record decoder flags a clock jump backwards that is not a rollover", () => {
  const rd = new RecordDecoder();
  const payload = (seq, tUs) => encodeRecordFrame({
    seq, count: 1, drops: 0, cycleUs: 10, entries: [entry({ tUs })],
  }).subarray(5, -2);
  rd.decode(payload(1, 10_000_000));
  const jump = rd.decode(payload(2, 2_000_000));
  assert.equal(jump.reset, true);
  assert.equal(jump.entries[0].t, 2.0);
});

test("record frame round trips through the byte stream decoder", () => {
  const frames = [];
  const records = [];
  const fd = new FrameDecoder({ onFrame: (type, payload) => frames.push({ type, payload }) });
  const rd = new RecordDecoder();
  const raw = encodeRecordFrame({ seq: 3, count: 1, drops: 0, cycleUs: 100, entries: [entry({ mhz: 5732 })] });
  fd.push(raw);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].type, "R");
  records.push(rd.decode(frames[0].payload));
  assert.equal(records[0].entries[0].mhz, 5732);
  assert.equal(fd.stats.records, 1);
});
