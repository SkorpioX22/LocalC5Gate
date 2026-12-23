// Serial receiver state tests.
//
// These drive a fake SerialPort class so no COM port is opened. They cover the
// distinction between a port that opened and a link that is actually
// delivering bytes, which the launcher and pages use to avoid showing a false
// green light when the receiver firmware is not running.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { SerialReceiver } from "../src/receiver.js";

// Minimal stand-in for the serialport instance surface the receiver uses.
class FakePort extends EventEmitter {
  constructor(options) {
    super();
    this.settings = options;
    this.isOpen = false;
    this.path = options.path;
  }
  open(cb) {
    this.isOpen = true;
    setImmediate(() => cb(null));
  }
  close(cb) {
    this.isOpen = false;
    setImmediate(() => cb && cb(null));
  }
  set(settings, cb) {
    if (typeof settings === "function") { settings(null); return; }
    Object.assign(this.settings, settings);
    if (cb) setImmediate(() => cb(null));
  }
  flush(cb) { if (cb) setImmediate(() => cb(null)); }
  write(data, cb) { if (cb) setImmediate(() => cb(null)); return true; }
  drain(cb) { if (cb) setImmediate(() => cb(null)); }
}

function makeReceiver() {
  const ports = [];
  class PortClass extends FakePort {
    constructor(options) {
      super(options);
      ports.push(this);
    }
  }
  const receiver = new SerialReceiver({
    SerialPortClass: PortClass,
    listFn: async () => [{ path: "COM7", manufacturer: "Espressif", vendorId: "303a", productId: "1001" }],
    logger: { log() {}, warn() {}, error() {} },
  });
  return { receiver, ports };
}

test("serial receiver reports streaming only once the port delivers bytes", async t => {
  const { receiver, ports } = makeReceiver();
  t.after(() => receiver.disconnect());

  assert.equal(receiver.getState().streaming, false, "not streaming before connect");

  const connected = await receiver.connect();
  assert.equal(connected, true);
  const silent = receiver.getState();
  assert.equal(silent.status, "connected");
  assert.equal(silent.connected, true);
  assert.equal(silent.path, "COM7");
  assert.equal(silent.stats.bytes, 0);
  assert.equal(silent.streaming, false, "open port with no bytes is not streaming");

  // One byte of receiver output is enough to mark the link as live.
  ports[0].emit("data", Buffer.from([0x41]));
  const live = receiver.getState();
  assert.equal(live.stats.bytes, 1);
  assert.equal(live.streaming, true, "bytes arriving means streaming");

  // Disconnecting clears the flag as well as the connection.
  await receiver.disconnect();
  const off = receiver.getState();
  assert.equal(off.connected, false);
  assert.equal(off.streaming, false);
});

test("simulator receiver reports streaming while connected", async t => {
  const { SimReceiver } = await import("../src/receiver.js");
  const sim = new SimReceiver({ logger: { log() {}, warn() {}, error() {} } });
  t.after(() => sim.disconnect());
  assert.equal(sim.getState().streaming, false, "no stream before connect");
  await sim.connect();
  assert.equal(sim.getState().streaming, true, "simulator always streams once connected");
});
