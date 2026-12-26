import assert from "node:assert/strict";
import test from "node:test";
import { Library } from "../module/library.mjs";

function reader() {
  const user = { id: "reader", active: true, isGM: false, name: "Player", getFlag: () => "hash" };
  const notes = [];
  const game = {
    user, world: { id: "table" }, users: { activeGM: {} }, journal: [], actors: [], items: [], scenes: []
  };
  Object.assign(globalThis, {
    game, canvas: { scene: { notes } }, WebSocket: { OPEN: 1 },
    CONST: { DOCUMENT_OWNERSHIP_LEVELS: { OBSERVER: 2, OWNER: 3 } }
  });
  const sent = [];
  const socket = { readyState: 1, send: data => sent.push(JSON.parse(data)), close() { this.readyState = 3; } };
  const library = new Library(socket, false, "hash");
  async function list() {
    sent.length = 0;
    await library.handle({ session: "desktop", request: { op: "list" } });
    return sent.length ? JSON.parse(sent.map(packet => packet.chunk).join("")) : undefined;
  }
  return { game, library, socket, list, notes, sent };
}

test("a changed item only rehashes its revision and every listing still checks access", async t => {
  const { game, library, list } = reader();
  const hashes = t.mock.method(crypto.subtle, "digest");
  let checks = 0;
  game.items = Array.from({ length: 1024 }, (_, i) => ({
    uuid: "Item.item" + i, name: "Item " + i, _stats: { modifiedTime: 1 },
    testUserPermission: (_, level) => level === 2,
    getUserLevel() { checks++; return this.hidden ? 0 : 2; }
  }));
  const before = await list();
  assert.equal(before.docs.length, 1024);
  assert.equal(hashes.mock.callCount(), 1024);
  game.items[0]._stats.modifiedTime++;
  game.items[1].hidden = true;
  const after = await list();
  assert.equal(checks, 2048);
  assert.equal(hashes.mock.callCount(), 1025);
  assert.equal(after.docs.length, 1023);
  assert.notEqual(after.docs[0].revision, before.docs[0].revision);
  assert.deepEqual(after.docs.slice(1), before.docs.slice(2));
  library.close();
  await list();
  assert.equal(hashes.mock.callCount(), 2048);
});

test("sight bursts coalesce, changed pins invalidate once and closing drops queued work", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { notes, library, list, sent } = reader();
  let checks = 0, visible = true;
  for (let i = 0; i < 128; i++) {
    notes.push({ uuid: "Scene.test.Note." + i, entryId: "entry", pageId: "page",
      object: { get isVisible() { checks++; return visible; } } });
  }
  library.checkVisibility();
  t.mock.timers.tick(100);
  assert.equal(checks, 0);
  await list();
  assert.equal(checks, 128);
  sent.length = 0;
  for (let i = 0; i < 1000; i++) library.checkVisibility();
  t.mock.timers.tick(100);
  assert.equal(checks, 256);
  assert.deepEqual(sent, []);
  visible = false;
  library.checkVisibility();
  library.invalidate();
  t.mock.timers.tick(100);
  assert.equal(checks, 384);
  assert.deepEqual(sent, [{ library: 2, session: "desktop", invalidate: true }]);
  library.checkVisibility();
  library.close();
  t.mock.timers.tick(100);
  assert.equal(checks, 384);
});

test("a pending sight change cannot release a stale result while the coalescing timer waits", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { game, notes, library, list, socket } = reader();
  const pin = { isVisible: true };
  notes.push({ uuid: "Scene.map.Note.pin", entryId: "entry", pageId: "page", object: pin });
  const pending = list();
  pin.isVisible = false;
  library.checkVisibility();
  assert.deepEqual(await pending, { op: "error", code: "denied" });
  game.user.getFlag = () => "revoked";
  library.invalidate();
  assert.equal(socket.readyState, 3);
  library.close();
});
