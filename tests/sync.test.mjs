import assert from "node:assert/strict";
import test from "node:test";
import { FILTERS } from "../module/events.mjs";
import { digest, Library } from "../module/library.mjs";
import { documentOf, fixture, player } from "./library-fixture.mjs";

let instance = 0;
const list = { op: "list" };
const sync = since => ({ op: "sync", since });
const read = ({ uuid }) => ({ op: "read", uuid });
const full = { library: 2, session: "desktop", invalidate: true };
const ready = { ...full, delta: true };

// Exercise the real connector listeners on a synthetic enrolled player's tab.
async function reader(t) {
  const token = "a".repeat(64);
  const hash = await digest("cn-v1:islands:reader:" + token);
  const context = fixture({ ...player, getFlag: () => hash });
  const hooks = {}, sent = [];
  const on = (key, fn) => hooks[key] = fn;
  let socket, menu;
  let saved = { url: "https://relay.example.org", token, library: true };
  game.ready = true;
  game.settings = {
    register() {}, registerMenu(_, key, options) { menu = options.type; },
    get: (_, key) => key.startsWith("registration-") ? saved : {},
    async set(_, key, value) { if (key.startsWith("registration-")) saved = value; }
  };
  game.user.unsetFlag = async () => {};
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { removeItem() {} } });
  document.querySelector = () => null;
  Object.assign(globalThis, {
    window: { addEventListener: on }, ui: { notifications: { info() {}, warn: assert.fail, error: assert.fail } },
    Hooks: { on, once: on, off(key) { delete hooks[key]; } },
    fetch: async () => ({ ok: true, headers: new Headers(), json: async () => ({ protocol: 1, ticket: token }) }),
    WebSocket: class {
      static OPEN = 1;
      readyState = 1;
      constructor() { socket = this; }
      send(value) { sent.push(JSON.parse(value)); }
      close() { this.readyState = 3; }
    }
  });
  const handle = t.mock.method(Library.prototype, "handle");
  await import("../module/main.mjs?sync=" + ++instance);
  hooks.init();
  await hooks.ready();
  const send = value => socket.onmessage({ data: JSON.stringify(value) });
  send({ ready: true, library: 2, listening: false });
  assert.deepEqual(sent.pop(), { library: 2, enable: true });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => hooks.pagehide());
  const tick = () => t.mock.timers.tick(100);
  async function run(request, session = "desktop", version = 1) {
    send({ session, library: 2, sync: version, rich: 1, ...(request ? { request } : { close: true }) });
    await handle.mock.calls.at(-1).result;
    const chunks = sent.filter(frame => frame.session === session && frame.chunk);
    if (!chunks.length) return;
    assert.ok(chunks.at(-1).last);
    for (const frame of chunks) sent.splice(sent.indexOf(frame), 1);
    return JSON.parse(chunks.map(frame => frame.chunk).join(""));
  }
  return { ...context, run, hooks, socket, sent, tick, buttons: () => new menu().options.buttons };
}

test("a burst of item edits performs one scoped lookup and sends only the final metadata", async t => {
  const { hooks, tick, sent, run } = await reader(t);
  const items = Array.from({ length: 2048 }, (_, i) => documentOf("Item.key" + i, "Key " + i));
  const byId = new Map(items.map(item => [item.id, item]));
  game.items = { get: id => byId.get(id), [Symbol.iterator]: () => byId.values() };
  const initial = await run(list);
  assert.equal(initial.seq, 1);
  assert.equal(initial.docs.length, 2052);
  const lookup = t.mock.method(game.items, "get");
  const unrelated = () => assert.fail("visited an unrelated collection");
  for (const collection of [game.journal, game.actors, game.scenes, game.items]) collection[Symbol.iterator] = unrelated;
  const key = items.at(-1);
  const permitted = t.mock.method(key, "getUserLevel");
  for (let i = 0; i < 1000; i++) {
    key.name = "Changed " + i;
    hooks.updateItem(key, { name: key.name });
  }
  assert.deepEqual(sent, []);
  tick();
  assert.deepEqual(sent, [ready]);
  const delta = await run(sync(1));
  const row = initial.docs.find(row => row.uuid === key.uuid);
  const revision = delta.upsert[0].revision;
  assert.match(revision, /^[a-f0-9]{64}$/);
  assert.notEqual(revision, row.revision);
  assert.deepEqual(delta, { op: "delta", base: 1, seq: 2, upsert: [{ ...row, name: key.name, revision }], remove: [] });
  assert.equal(lookup.mock.callCount(), 1);
  assert.equal(permitted.mock.callCount(), 1);
  assert.deepEqual(await run(sync(2)), { op: "delta", base: 2, seq: 3, upsert: [], remove: [] });
});

test("changes reproject carriers and journal siblings but omit unchanged and hidden rows", async t => {
  const { journal, page, hidden, run, hooks, sent, tick } = await reader(t);
  const actor = game.actors[0], compass = actor.items[0];
  const second = documentOf(actor.uuid + ".Item.charm", "Charm");
  actor.items.push(second);
  const sibling = documentOf(journal.uuid + ".JournalEntryPage.sign", "Sign", 2, { parent: journal, type: "text" });
  journal.pages.push(sibling);
  const initial = await run(list);
  const rows = new Map(initial.docs.map(row => [row.uuid, row]));
  const update = async since => {
    const delta = await run(sync(since));
    assert.equal(delta.op, "delta");
    assert.equal(delta.base, since);
    for (const id of delta.remove) assert.ok(rows.delete(id));
    for (const row of delta.upsert) rows.set(row.uuid, row);
    assert.doesNotMatch(JSON.stringify(delta), /Hidden|Undiscovered|private|\.temp|\.gm|Letter|\"text\"|content|secret/);
    return delta;
  };
  compass.name = "Silver compass";
  page.text.content = "Letter";
  hooks.updateItem(compass, { name: compass.name });
  hooks.updateJournalEntryPage(page, { text: page.text });
  hooks.updateJournalEntryPage(hidden, { name: "Hidden" });
  hooks.deleteItem(documentOf("Item.unknown", "Hidden", 0));
  const edited = await update(1);
  assert.deepEqual(edited.upsert.map(row => row.uuid), [page.uuid, actor.uuid, compass.uuid]);
  const summary = (await run(read(actor))).doc;
  assert.equal(summary.text, "Silver compass\nCharm");
  assert.equal(summary.revision, rows.get(actor.uuid).revision);
  assert.notEqual(summary.revision, initial.docs.find(row => row.uuid === actor.uuid).revision);
  tick();
  assert.deepEqual(sent, []);
  actor.name = "Guide";
  journal.name = "Ledger";
  hooks.updateActor(actor, { name: actor.name });
  hooks.updateJournalEntry(journal, { name: journal.name });
  const renamed = await update(2);
  assert.deepEqual(renamed.upsert.map(row => row.uuid), [page.uuid, sibling.uuid, actor.uuid, compass.uuid, second.uuid]);
  actor.items.shift();
  hooks.deleteItem(compass);
  journal.pages.pop();
  hooks.deleteJournalEntryPage(sibling);
  const removed = await update(3);
  assert.deepEqual(removed.remove, [compass.uuid, sibling.uuid]);
  assert.deepEqual(removed.upsert.map(row => row.links), [[second.uuid]]);
  game.actors.pop();
  hooks.deleteActor(actor);
  assert.deepEqual((await update(4)).remove, [actor.uuid, second.uuid]);
  const newItem = documentOf("Item.beacon", "Beacon");
  game.items.push(newItem);
  hooks.createItem(newItem);
  assert.equal((await update(5)).upsert[0].uuid, newItem.uuid);
  assert.deepEqual(rows, new Map((await run(list)).docs.map(row => [row.uuid, row])));
});

test("pin and permission changes take precedence over queued edits, even during a sync", async t => {
  const { scene, hooks, page, journal, run, sent, tick } = await reader(t);
  await run(list);
  hooks.updateScene(scene, { navName: "Island" });
  hooks.updateNote({ parent: scene }, { x: 500 });
  const pins = await run(sync(1));
  assert.deepEqual(pins.upsert.map(row => row.links), [[page.uuid]]);
  hooks.updateItem(game.items[0], { name: "New" });
  tick();
  assert.deepEqual(sent.pop(), ready);
  const pending = run(sync(2));
  journal.visible = false;
  hooks.updateJournalEntry(journal, { "ownership.reader": 0 });
  assert.deepEqual(sent.pop(), full);
  assert.deepEqual(await pending, { op: "error", code: "stale" });
  const restored = await run(sync(2));
  assert.equal(restored.op, "list");
  assert.doesNotMatch(JSON.stringify(restored), /JournalEntry/);
  assert.deepEqual((await run(read(scene))).doc.pins, []);
  assert.equal((await run(read(page))).code, "denied");
  journal.visible = true;
  hooks.createJournalEntryPage(page);
  assert.deepEqual(sent.pop(), full);
  const before = await run(sync(restored.seq));
  assert.equal(before.op, "list");
  scene.notes[0].object.isVisible = false;
  hooks.sightRefresh();
  tick();
  assert.deepEqual(sent, [ready]);
  const after = await run(sync(before.seq));
  assert.equal(after.op, "delta");
  assert.deepEqual(after.upsert.map(row => row.uuid), [scene.uuid]);
  assert.deepEqual(after.upsert[0].links, []);
  assert.deepEqual((await run(read(scene))).doc.pins, []);
});

test("switching the visible canvas refreshes only affected scenes, with no full eviction", async t => {
  const { run, scene, page, hooks, sent, tick } = await reader(t);
  const other = documentOf("Scene.port", "Port", 2, { dimensions: scene.dimensions, notes: scene.notes });
  game.scenes.push(other);
  const initial = await run(list);
  canvas.scene = other;
  hooks.canvasReady();
  tick();
  assert.deepEqual(sent, [ready]);
  const delta = await run(sync(initial.seq));
  assert.equal(delta.op, "delta");
  assert.deepEqual(delta.upsert.map(({ uuid, links }) => [uuid, links]), [[scene.uuid, []], [other.uuid, [page.uuid]]]);
});

test("stale requests keep the queue, confirmed access loss denies reads, and invalid bases relist", async t => {
  const { run, page, hooks, sent, tick } = await reader(t);
  const item = game.items[0];
  const initial = run(list);
  hooks.updateItem(item, { name: item.name });
  assert.equal((await initial).code, "stale");
  assert.deepEqual(sent.pop(), full);
  assert.equal((await run(sync(1))).op, "list");
  const reading = run(read(page));
  hooks.updateItem(item, { name: item.name });
  assert.equal((await reading).code, "stale");
  const syncing = run(sync(1));
  hooks.updateJournalEntryPage(page, { name: page.name });
  assert.equal((await syncing).code, "stale");
  const both = await run(sync(1));
  assert.deepEqual(both.upsert.map(row => row.uuid), [page.uuid, item.uuid]);
  const revoking = run(read(page));
  page.visible = false;
  hooks.updateJournalEntryPage(page, { ownership: { default: 0 } });
  assert.equal((await revoking).code, "denied");
  assert.deepEqual(sent.pop(), full);
  const fresh = await run(list);
  assert.equal((await run(sync(fresh.seq - 1))).op, "list");
  tick();
  assert.deepEqual(sent, []);
});

test("unknown changes and identification changes force full eviction, legacy clients stay compatible", async t => {
  const { run, hooks, sent, tick, socket } = await reader(t);
  await run(list);
  const item = game.items[0];
  for (const change of [{ "system.identification.status": "unidentified" },
    { system: { identified: false } }, { flags: {} }, { newField: true }]) {
    hooks.updateItem(item, { name: "new" });
    hooks.updateItem(item, change);
    assert.deepEqual(sent.pop(), full);
    await run(list);
  }
  hooks.updateItem(item, { name: "queued" });
  const earlier = run(sync(5));
  await run(null);
  assert.equal(await earlier, undefined);
  assert.equal(hooks.updateItem, undefined);
  tick();
  assert.deepEqual(sent, []);
  const replacement = await run(sync(5), "new");
  assert.equal(replacement.op, "list");
  assert.equal(replacement.seq, 1);
  await run(null, "new");
  assert.equal((await run(list, "old", null)).seq, undefined);
  hooks.updateItem(item, { name: "legacy" });
  tick();
  assert.deepEqual(sent.pop(), { ...full, session: "old" });
  assert.equal((await run(sync(1), "old", null)).code, "denied");
  game.user.getFlag = () => "revoked";
  hooks.updateItem(item, { name: "revoked" });
  assert.equal(socket.readyState, 3);
});

test("a truncated inventory cannot seed a delta", async t => {
  const { run, hooks, sent } = await reader(t);
  const actor = game.actors[0];
  actor.items.push(...Array.from({ length: 512 }, (_, i) => documentOf(actor.uuid + ".Item.id" + i, "Gear")));
  const first = await run(list);
  assert.equal(first.truncated, true);
  hooks.updateActor(actor, { name: actor.name });
  assert.deepEqual(sent.pop(), full);
  assert.equal((await run(sync(first.seq))).op, "list");
});

test("pack settings and user changes force full eviction only for active readers", async t => {
  const { run, hooks, sent } = await reader(t);
  assert.equal(hooks.updateCompendium, undefined);
  for (const change of [
    () => hooks.updateCompendium({}),
    () => hooks.updateItem({ inCompendium: true }, { name: "Changed" }),
    () => hooks.updateSetting({ key: "core.compendiumConfiguration" }),
    () => hooks.updateSetting({ key: "monks-enhanced-journal.allow-player" }),
    () => hooks.updateUser(game.user, { permissions: {} })
  ]) {
    await run(list);
    change();
    assert.deepEqual(sent.pop(), full);
  }
  await run(null);
  assert.equal(hooks.updateCompendium, undefined);
  hooks.pagehide();
  assert.deepEqual(sent, []);
});

for (const action of ["opt out", "forget", "role change", "token rotation"]) {
  test(action + " revokes the enrolled grant even without an active reader", async t => {
    const { buttons, hooks, sent, socket } = await reader(t);
    if (action === "opt out") {
      const elements = { relay: { value: "https://relay.example.org" }, secret: { value: "" }, library: { checked: false } };
      for (const key of Object.keys(FILTERS)) elements["event-" + key] = { checked: true };
      await buttons().find(b => b.action === "save").callback(null, { form: { elements } });
    } else if (action === "forget") await buttons().find(b => b.action === "forget").callback();
    else if (action === "role change") await hooks.updateUser(game.user, { role: 2 });
    else {
      game.user.getFlag = () => "rotated";
      hooks.updateUser(game.user, { "flags.power-word-quill-connector.verifier": "rotated" });
    }
    assert.deepEqual(sent, [{ library: 2, revoke: true }]);
    assert.equal(socket.readyState, 3);
  });
}

test("page order and sight changes recheck entry-only map notes", async t => {
  const { scene, hooks, page, run, sent, tick } = await reader(t);
  scene.notes[0].pageId = null;
  await run(list);
  hooks.updateJournalEntryPage(page, { sort: 4 });
  assert.deepEqual(sent.pop(), full);
  const restored = await run(sync(1));
  assert.equal(restored.op, "list");
  scene.notes[0].object.isFilteredOut = true;
  hooks.sightRefresh();
  tick();
  assert.deepEqual(sent.pop(), ready);
  const delta = await run(sync(restored.seq));
  assert.deepEqual(delta.upsert.map(row => row.links), [[]]);
});

test("v14 book reordering invalidates even without scene pins", async t => {
  const { journal, scene, hooks, page, run, sent } = await reader(t);
  scene.notes = [];
  await run(list);
  for (const [event, doc, changes] of [
    ["updateJournalEntryPage", page, {sort: 2}],
    ["createJournalEntryPage", page, {}],
    ["updateJournalEntryPage", page, {category: "c"}],
    ["createJournalEntryCategory", {parent:journal}, {}],
    ["updateJournalEntryCategory", {parent:journal}, {sort: 3}],
    ["deleteJournalEntryCategory", {parent:journal}, {}],
  ]) {
    hooks[event](doc, changes);
    assert.deepEqual(sent.pop(), full, event);
    await run(list);
  }
});

test("world directory tokens resume exactly once in-session and paging disables deltas", async () => {
  const { game, run, library } = fixture();
  game.scenes = [];
  game.journal = Array.from({length: 9999}, (_, i) => {
    const book = documentOf("JournalEntry.id" + i, "Guide");
    book.pages = [documentOf(book.uuid + ".JournalEntryPage.chapter", "Page", 2,
      {parent:book, type:"text", text:{content:"Body"}})];
    return book;
  });
  const fetch = request => run(request, 1, {sync:1, directoryCursor:1});
  const first = await fetch(list);
  assert.equal(first.docs.length, 10000);
  assert.equal(first.truncated, true);
  assert.match(first.next, /^[0-9a-f]{64}$/);
  assert.equal(first.docs.at(-1).uuid, "Actor.sailor");
  const req = { ...list, cursor:first.next };
  assert.equal((await run(req, 1, {sync:1})).code, "denied");
  assert.equal((await fetch({...req, cursor:"0".repeat(64)})).code, "denied");
  const last = await fetch(req);
  assert.equal(last.cursor, first.next);
  assert.equal(last.next, undefined);
  assert.equal(last.truncated, false);
  assert.deepEqual(last.docs.map(row => row.uuid), ["Actor.sailor.Item.compass","Item.key"]);
  assert.equal(library.snapshot, undefined);
  assert.equal((await fetch(req)).code, "denied");
  const next = (await fetch(list)).next;
  library.changed("Item.key");
  assert.equal((await fetch({...list, cursor:next})).code, "denied");
  library.close();
});
