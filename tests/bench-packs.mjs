// Synthetic paired browser. No world, filesystem data or network needed.
// Run with "node tests/bench-packs.mjs". Results describe connector work on
// this JS runtime, not a Foundry browser, GPU, wall power, or a real relay.
import assert from "node:assert/strict";
import { documentOf, fixture } from "./library-fixture.mjs";

const { game, run, socket, library } = fixture();
let indexes = 0, bodies = 0, bytes = 0;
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
const request = data => run(data, 1, { sync: 1 });
async function measure(operation, iterations) {
  indexes = bodies = bytes = 0;
  const start = performance.now(), cpu = process.cpuUsage();
  for (let i = 0; i < iterations; i++) await operation(i);
  const elapsed = performance.now() - start;
  const { user, system } = process.cpuUsage(cpu);
  return { iterations, wallMs: Math.round(elapsed), cpuMs: Math.round((user + system) / 1000),
    indexes, bodies, outboundBytes: bytes };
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
const reads = await measure(async i => {
  const data = await request({ op: "read", uuid: pack.getUuid(String(i)) });
  assert.equal(data.op, i % 5 ? "read" : "error");
}, 100);
assert.equal(bodies, 80);
library.close();
console.table({ cold, hit, reads });
