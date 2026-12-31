// Synthetic paired browser. No world, filesystem data or network needed.
// Run with "node tests/bench-packs.mjs". Results describe connector work on
// this JS runtime, not a Foundry browser, GPU, wall power, or a real relay.
import assert from "node:assert/strict";
import { createHook } from "node:async_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { documentOf, fixture } from "./library-fixture.mjs";

const { game, run, socket, library } = fixture();
let indexes = 0, bodies = 0, bytes = 0, closes = 0;
const N = 10000, id = "test.index";
const index = new Map();
const pack = {
  collection: id, documentName: "Item", title: "Market", visible: true, index,
  getUserLevel: () => 2, testUserPermission: (_, level) => level <= 2,
  getUuid: key => `Compendium.${id}.Item.${key}`,
  async getIndex() { indexes++; return index; },
  async getDocument(key) {
    bodies++;
    return documentOf(this.getUuid(key), index.get(key).name, 2, { pack: id, inCompendium: true });
  }
};
game.packs = new Map([[id, pack]]);
for (let i = 0; i < N; i++) {
  const key = String(i);
  index.set(key, { _id: key, name: "Item " + key, ownership: { default: i % 5 ? 2 : 0 } });
}
const send = socket.send.bind(socket);
socket.send = msg => { bytes += Buffer.byteLength(msg); send(msg); };
const close = socket.close.bind(socket);
socket.close = () => { closes++; close(); };
const request = data => run(data, 1, { sync: 1 });
async function measure(operation, iterations) {
  indexes = bodies = bytes = closes = 0;
  const start = performance.now(), cpu = process.cpuUsage();
  for (let i = 0; i < iterations; i++) await operation(i);
  const elapsed = performance.now() - start;
  const { user, system } = process.cpuUsage(cpu);
  return { iterations, wallMs: Math.round(elapsed), cpuMs: Math.round((user + system) / 1000),
    indexes, bodies, outboundBytes: bytes, closes };
}
await request({ op: "list" });
let revision;
const open = { op: "pack", pack: id };
const cold = await measure(async () => {
  const data = await request(open);
  assert.equal(data.docs.length, N * 0.8);
  revision = data.revision;
}, 1);
const hit = await measure(async () => {
  const data = await request({ ...open, revision });
  assert.ok(data.unchanged);
  assert.equal(data.docs.length, 0);
}, 10);
// One catalogue mutation invalidates the page, not every row hash.
const delta = await measure(async i => {
  index.get("1").name = "Changed item " + i;
  const data = await request({ ...open, revision });
  assert.equal(data.unchanged, false);
  assert.equal(data.docs.length, N * 0.8);
  assert.notEqual(revision, data.revision);
  revision = data.revision;
}, 5);
assert.equal(delta.bodies + delta.closes, 0);
const reads = await measure(async i => {
  const data = await request({ op: "read", uuid: pack.getUuid(String(i)) });
  assert.equal(data.op, i % 5 ? "read" : "error");
}, 100);
assert.equal(bodies, 80);
assert.equal(hit.bodies, 0);
assert.equal(reads.indexes, 0);
assert.equal(cold.closes + hit.closes + reads.closes, 0);

// A clean reader reconnect should reload index metadata before reading.
// Count Node timers only in this phase to leave the timing runs above alone.
library.close();
let timerCallbacks = 0;
const timers = new Set();
const hook = createHook({
  init(id, type) { if (type === "Timeout") timers.add(id); },
  before(id) { if (timers.has(id)) timerCallbacks++; },
  destroy(id) { timers.delete(id); }
});
const done = sleep(1000); // Exclude the benchmark timer itself.
hook.enable();
const reopen = await measure(async () => {
  const data = await request({ op: "read", uuid: pack.getUuid("1") });
  assert.equal(data.op, "read");
}, 1);
assert.equal(reopen.indexes, 1);
assert.equal(reopen.bodies, 1);
assert.equal(reopen.closes, 0);
const idle = await measure(() => done, 1);
hook.disable();
library.close();
console.table({ cold, hit, delta, reads, reopen, idle: { ...idle, timerCallbacks } });
assert.equal(idle.indexes + idle.bodies + idle.outboundBytes + idle.closes + timerCallbacks, 0);
