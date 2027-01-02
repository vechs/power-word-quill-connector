import test from "node:test";
import assert from "node:assert/strict";
import { inspectPack, packLink, packList } from "../module/packs.mjs";
import { fixture, documentOf, element, leaf, gm, player, markup, MEJ, monk } from "./library-fixture.mjs";

function setup(user = player) {
  const { game, library, page, socket } = fixture(user);
  game.packs = new Map();
  const opened = new Set(), calls = [];
  const run = async (request, rich = true) => {
    const result = await inspectPack(user.isGM, request, opened, rich);
    if (result.op === "pack") {
      opened.clear();
      opened.add(result.pack);
    }
    return result;
  };
  function add(type = "Item", id = "guide.gear", title = "Gear") {
    const docs = new Map();
    const pack = {
      collection: id, documentName: type, title, visible: true, level: 2,
      index: new Map(), getUuid: key => `Compendium.${id}.${type}.${key}`,
      getUserLevel(who) { assert.equal(who, user); return this.level; },
      testUserPermission(who, level) { assert.equal(who, user); return this.level >= level; },
      async getIndex({ fields }) { calls.push([id, fields]); return this.index; },
      async getDocument(key) { calls.push([id, key]); return docs.get(key); },
      getDocuments() { assert.fail("Unexpected bulk fetch"); }
    };
    game.packs.set(id, pack);
    function addDoc(key, name, index = {}, more = {}) {
      const uuid = pack.getUuid(key), _stats = { modifiedTime: 1 };
      pack.index.set(key, { _id: key, uuid, name, _stats, ...index });
      const doc = documentOf(uuid, name, 2, { _stats, pack: id, inCompendium: true, ...more });
      docs.set(key, doc);
      return doc;
    }
    return { pack, addDoc, list: { op: "pack", pack: id } };
  }
  return { add, run, game, opened, calls, library, page, socket };
}

const read = doc => ({ op: "read", uuid: doc.uuid });
const denied = { op: "error", code: "denied" };

test("directory uses only visible supported pack metadata and persistent Observer grants", async () => {
  const { add, calls, game, run } = setup();
  add();
  add("JournalEntry", "adventure-atlas.books", "Atlas");
  add("Actor", "world.folk", "Folk");
  add("Macro", "world.macros");
  add("Scene", "world.maps");
  add("Actor", "world.bad.extra");
  add("Actor", "world.unsafe", "@UUID[Item.private]");
  add("Actor", "world.html", "<b>Private</b>");
  add("Actor", "world.limited").pack.level = 1;
  add("Actor", "world.temp").pack.getUserLevel = () => 0;
  add("Actor", "world.no").pack.testUserPermission = () => false;
  add("Actor", "world.hidden").pack.visible = false;
  assert.deepEqual(packList(false), [
    { id: "guide.gear", name: "Gear", kind: "item" },
    { id: "adventure-atlas.books", name: "Atlas", kind: "journal" },
    { id: "world.folk", name: "Folk", kind: "actor" }
  ]);
  for (const pack of ["world.limited", "world.temp", "world.no", "world.hidden", "world.macros", "bad"]) {
    assert.deepEqual(await run({ op: "pack", pack }), denied);
  }
  for (const uuid of ["Compendium.world.hidden.Actor.key", "Compendium.guide.gear.Actor.key",
    "Compendium.guide.gear.Item.key.", "Compendium.guide.gear.Item.key.Item.extra", "Item.key"]) {
    assert.deepEqual(await run({ op: "read", uuid }), denied);
  }
  game.users.activeGM = undefined;
  assert.deepEqual(packList(false), []);
  assert.deepEqual(calls, []);
});

test("index projects safe names, binds conditional responses to access, and never loads the pack", async () => {
  const { add, calls, run } = setup();
  const { pack, addDoc, list } = add();
  const item = addDoc("key", "Copper key", {
    ownership: { default: 0, reader: 2 }, system: { identification: { status: "identified" } },
    flags: { private: "Hidden" }, img: "private.webp"
  });
  addDoc("hidden", "Secret name", { ownership: { default: 3, reader: 0 } });
  addDoc("limited", "Private", { ownership: { default: 1 } });
  addDoc("temp", "Private", { visible: false });
  addDoc("false", "Private", { system: { identified: false } });
  addDoc("unknown", "Private", { system: { identification: { status: "unidentified" } } });
  addDoc("uncertain", "Private", { system: { identified: "unknown" } });
  addDoc("other", "Private", { uuid: "Compendium.guide.other.Item.key" });
  addDoc("bad", "@Check[DC:20]");
  addDoc("bad.id", "Private");
  addDoc("script", "<img>");
  addDoc("oops", "Private");
  pack.invalidDocumentIds = new Set(["oops"]);
  const result = await run(list);
  assert.deepEqual(calls, [["guide.gear", ["name", "ownership", "_stats.modifiedTime",
    "system.identified", "system.identification.status"]]]);
  assert.match(result.revision, /^[a-f0-9]{64}$/);
  const [row] = result.docs;
  assert.match(row.revision, /^[a-f0-9]{64}$/);
  assert.deepEqual(result.docs, [{ uuid: item.uuid, name: "Copper key", parent: "Gear", kind: "item",
    revision: row.revision, access: "observer", managed: false, audience: [], links: [] }]);
  assert.deepEqual(await run({ ...list, revision: result.revision }), {
    ...result, unchanged: true, docs: []
  });
  const key = pack.index.get("key");
  pack.level = 3;
  assert.equal((await run({ ...list, revision: result.revision })).unchanged, true);
  key.ownership.reader = 3;
  const promoted = await run({ ...list, revision: result.revision });
  assert.equal(promoted.docs[0].access, "owner");
  assert.equal(promoted.unchanged, false);
  pack.level = 2;
  key._stats.modifiedTime++;
  const changed = await run({ ...list, revision: result.revision });
  assert.equal(changed.unchanged, false);
  assert.notEqual(changed.docs[0].revision, row.revision);
  key.ownership.reader = 0;
  const revoked = await run({ ...list, revision: changed.revision });
  assert.deepEqual(revoked.docs, []);
  assert.equal(revoked.unchanged, false);
  assert.deepEqual(await run(read(item)), denied);
  assert.ok(calls.every(([, fields]) => Array.isArray(fields)));
});

test("opened pack links require a fresh visible index target and never trigger lookups in other packs", async () => {
  const { add, opened, calls, run } = setup();
  const { pack, addDoc, list } = add();
  const key = addDoc("key", "Copper key");
  const resolve = () => packLink(key.uuid, false, opened);
  assert.equal(resolve(), undefined);
  await run(list);
  assert.deepEqual(resolve(), { uuid: key.uuid, name: key.name });
  const pack2 = add("JournalEntry", "world.atlas", "Atlas");
  const book = pack2.addDoc("book", "Map");
  book.pages = [documentOf(book.uuid + ".JournalEntryPage.p", "Place", 2,
    { parent: book, type: "text", text: { content: "Page" } })];
  markup(element("P", [leaf(`See @UUID[${key.uuid}]{this}, @UUID[Compendium.unknown.pack.Item.item]{that} and @UUID[Item.key].`)]));
  const { doc } = await run(read(book));
  assert.deepEqual(doc.blocks[1].runs.filter(run => run.uuid || run.link), [
    { text: "this", uuid: key.uuid }, { text: "that", link: true }, { text: "Copper key", uuid: "Item.key" }
  ]);
  pack.index.get("key").system = { identified: false };
  assert.equal(resolve(), undefined);
  pack.index.get("key").system.identified = true;
  pack.level = 1;
  assert.equal(resolve(), undefined);
  assert.deepEqual(calls.map(([name]) => name), ["guide.gear", "world.atlas", "world.atlas"]);
});

test("GM and player receive only identified item details, never secrets or mutable handouts", async () => {
  for (const user of [gm, player]) {
    const { add, run, calls } = setup(user);
    const { addDoc, list } = add();
    const doc = addDoc("lev", "Levitation", {}, {
      type: "spell", flags: { private: "Secret" }, system: { description: { value: "Spell", gm: "Hidden" }, level: 2 }
    });
    addDoc("unknown", "Private", { system: { identified: { value: false } } });
    const { docs } = await run(list);
    assert.equal(docs.length, 1);
    const { doc: body } = await run(read(doc));
    assert.deepEqual(body, { ...docs[0], text: "Public text", secret: "",
      blocks: [{ kind: "paragraph", runs: [{ text: "Public " }, { text: "text", bold: true }] }],
      details: [{ label: "Type", value: "spell" }, { label: "Level", value: "2" }] });
    assert.equal(calls.filter(([, key]) => key === "lev").length, 1);
    assert.deepEqual((await run(read(doc), false)).doc, { ...docs[0], text: "Public text", secret: "" });
    doc.isIdentified = false;
    assert.deepEqual(await run(read(doc)), denied);
    assert.deepEqual(await run({ op: "publish", uuid: doc.uuid }), denied);
  }
});

test("journal read checks page ownership, order, supported Monk’s sheets and hidden description settings", async () => {
  const { add, run, game, calls } = setup();
  const prefs = monk(game);
  const { addDoc, list } = add("JournalEntry", "atlas.books", "Atlas");
  const doc = addDoc("book", "Log");
  const page = (id, name, extra = {}) => documentOf(`${doc.uuid}.JournalEntryPage.${id}`, name, 2,
    { type: "text", parent: doc, text: { content: "Body" }, sort: 1, ...extra });
  const native = page("port", "First port", { ownership: { default: -1 } });
  const friend = page("friend", "A friend", { sort: 2, flags: { [MEJ]: { type: "person", notes: "Private" } } });
  doc.pages = [friend, native, page("invisible", "Hidden", { visible: false }), page("wrong", "Hidden", { parent: {} }),
    page("temp", "Hidden", { ownership: { default: 0 } }), page("rare", "Hidden", { getUserLevel: () => 1 }),
    page("secret", "Hidden", { testUserPermission: () => false }), page("image", "Hidden", { type: "image" }),
    page("notes", "Hidden", { flags: { [MEJ]: { type: "shop" } } })];
  const { docs } = await run(list);
  assert.deepEqual(calls, [["atlas.books", ["name", "ownership", "_stats.modifiedTime"]]]);
  const { doc: body } = await run(read(doc));
  assert.equal(body.revision, docs[0].revision);
  assert.equal(body.text, "First port\nPublic text\n\nA friend\nPublic text");
  assert.equal(body.secret, "");
  assert.deepEqual(body.blocks.filter(b => b.kind === "heading").map(b => b.runs[0].text), ["First port", "A friend"]);
  assert.doesNotMatch(JSON.stringify(body), /private|hidden|flags|secret page|shop/i);
  prefs["sheet-settings"].person = { tabs: { description: { shown: false } } };
  assert.equal((await run(read(doc))).doc.text, "First port\nPublic text");
  prefs["sheet-settings"] = {};
  prefs["allow-player"] = false;
  native.ownership = { default: 2, reader: 0 };
  assert.deepEqual(await run(read(doc)), denied);
  assert.deepEqual(await run(read(friend)), denied);
});

test("actor summary omits private inventory, statistics and untrusted child records", async () => {
  const { add, run } = setup();
  const doc = add("Actor", "guide.folk").addDoc("crew", "Navigator");
  const gear = (id, name, extra = {}) => documentOf(`${doc.uuid}.Item.${id}`, name, 2, { parent: doc, ...extra });
  doc.items = [gear("chart", "Chart"), gear("map", "Hidden", { testUserPermission: () => false }),
    gear("key", "Hidden", { system: { identified: false } }), gear("food", "Hidden", { parent: null })];
  doc.system = { stats: { health: 17 }, notes: "Private" };
  const result = await run(read(doc));
  assert.equal(result.doc.text, "Chart");
  assert.doesNotMatch(JSON.stringify(result), /Private|Hidden|health|stats/);
});

test("combined journal layouts degrade to complete plain text and exclude secrets for the GM", async () => {
  const { add, run } = setup(gm);
  const book = add("JournalEntry", "atlas.books").addDoc("book", "Atlas");
  book.pages = Array.from({ length: 1025 }, (_, i) => documentOf(
    `${book.uuid}.JournalEntryPage.p${i}`, "Chapter " + i, 2,
    { type: "text", parent: book, text: { content: "Page" } }
  ));
  const { doc } = await run(read(book));
  assert.equal(doc.blocks, undefined);
  assert.equal(doc.secret, "");
  assert.equal(doc.text.split("\n\n").length, 1025);
  assert.ok(doc.text.endsWith("Chapter 1024\nPublic text"));
  assert.doesNotMatch(doc.text, /Private/);
});

test("dense books retain page turns when the combined block budget is exceeded", async () => {
  const { add } = setup();
  const book = add("JournalEntry", "atlas.books").addDoc("book", "Atlas");
  book.pages = [3, 1, 2, 4].map(sort => documentOf(
    book.uuid + ".JournalEntryPage.p" + sort, "Chapter " + sort, 2,
    { type: "text", sort, visible: sort !== 2, parent: book, text: { content: "Page" } }
  ));
  Object.defineProperty(book.pages[2], "sort", { get() { assert.fail("Hidden page inspected"); } });
  markup(...Array.from({ length: 1024 }, () => element("P", [leaf("Dawn")])));
  const template = document.createElement;
  let parsed = 0;
  document.createElement = tag => { parsed++; return template(tag); };
  const fetch = async (page, bookPages = true) => (await inspectPack(false,
    { ...read(book), page }, new Set(), true, () => true, { layout: true, bookPages })).doc;
  const first = await fetch();
  assert.equal(parsed, 2, "stop at overflow and reuse the already projected first page");
  assert.deepEqual([first.page, first.pageName, first.pageCount, first.blocks.length], [1, "Chapter 1", 3, 1024]);
  assert.equal(first.pages, undefined);
  assert.equal((await fetch(2)).pageName, "Chapter 3");
  book.pages[0].visible = false;
  assert.equal((await fetch(2)).pageName, "Chapter 4");
  const legacy = await fetch(undefined, false);
  assert.equal(legacy.page, undefined);
  assert.equal(legacy.blocks, undefined);
  assert.match(legacy.text, /Chapter 4/);
});

test("late document and index results cannot cross a revoked permission or a replacement pack", async () => {
  const { add, run, game, opened } = setup();
  const { pack, addDoc, list } = add();
  const doc = addDoc("key", "Copper key");
  const pending = run(list);
  pack.level = 1;
  assert.deepEqual(await pending, denied);
  assert.equal(opened.size, 0);
  pack.level = 2;
  pack.getDocument = async () => { doc.visible = false; return doc; };
  assert.deepEqual(await run(read(doc)), denied);
  doc.visible = true;
  pack.getDocument = async () => { pack.index.get("key").system = { identified: false }; return doc; };
  assert.deepEqual(await run(read(doc)), denied);
  delete pack.index.get("key").system;
  pack.getDocument = async () => { game.packs.set(pack.collection, { ...pack }); return doc; };
  assert.deepEqual(await run(read(doc)), denied);
});

test("oversize index truncates before wire limits and keeps unrequested document bodies in Foundry", async () => {
  const { add, run, calls } = setup();
  const { pack, list } = add();
  for (let i = 0; i < 10001; i++) pack.index.set(String(i), { _id: String(i), name: "Map " + i });
  const result = await run(list);
  assert.equal(result.docs.length, 10000);
  assert.equal(result.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < 4 * 1024 * 1024);
  assert.equal(calls.length, 1);
});

test("escaped and multibyte pack titles use the exact wire budget on fresh and conditional reads", async () => {
  const { add, run } = setup();
  const { pack, list } = add("JournalEntry", "guide.charts", "海".repeat(120));
  pack.level = 3;
  const name = '灯"\\🌙'.repeat(39);
  let expected = 0, bytes = 0;
  for (let i = 0; i < 8000; i++) {
    const key = String(i);
    pack.index.set(key, { _id: key, name, ownership: { default: i % 2 ? 3 : 2 } });
    const row = { uuid: pack.getUuid(key), kind: "journal", name, parent: pack.title,
      access: i % 2 ? "owner" : "observer", managed: false, audience: [], links: [], revision: "a".repeat(64) };
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    if (bytes <= 4 * 1024 * 1024 - 131072) expected++;
  }
  const result = await run(list);
  assert.ok(expected > 0 && expected < pack.index.size);
  assert.equal(result.docs.length, expected);
  assert.equal(result.truncated, true);
  const hit = await run({ ...list, revision: result.revision });
  assert.deepEqual(hit, { ...result, docs: [], unchanged: true });
});

test("a large visible pack directory reports truncation and fits the reserved UTF-8 budget", () => {
  const { add, calls } = setup();
  for (let i = 0; i < 513; i++) add("Actor", "world.people-" + i);
  let truncated = false;
  assert.equal(packList(false, () => { truncated = true; }).length, 512);
  assert.equal(truncated, true);
  for (const pack of game.packs.values()) pack.title = "海".repeat(160);
  truncated = false;
  const long = packList(false, () => { truncated = true; });
  assert.equal(truncated, true);
  assert.ok(long.length > 0 && Buffer.byteLength(JSON.stringify(long)) <= 65536);
  assert.deepEqual(calls, []);
});

// Exercise the real Library session/chunk boundary and its negotiated
// capability alongside the existing world reads.
function bridge() {
  const { add, calls, library, page, socket } = setup();
  const { addDoc, pack, list } = add();
  const item = addDoc("key", "Copper key");
  const frames = [];
  socket.send = raw => frames.push(JSON.parse(raw));
  async function send(request, sync = 1, session = "first", snapshot) {
    frames.length = 0;
    await library.handle({ session, request, sync, rich: 1, snapshot });
    const chunks = frames.filter(frame => typeof frame.chunk === "string");
    if (!chunks.length) return;
    assert.ok(chunks.every(frame => frame.session === session && frame.library === 2));
    assert.equal(chunks.at(-1).last, true);
    return JSON.parse(chunks.map(frame => frame.chunk).join(""));
  }
  return { item, list, page, pack, library, calls, send, frames };
}

test("live pack navigation reuses the current index but refreshes each grant and body", async () => {
  const { item, list, pack, library, calls, send } = bridge();
  const indexes = () => calls.filter(([, fields]) => Array.isArray(fields)).length;
  const bodies = () => calls.filter(([, key]) => key === item.id).length;
  await send({ op: "list" });
  const index = await send(list);
  for (let i = 0; i < 20; i++) assert.equal((await send(read(item))).doc.uuid, item.uuid);
  assert.equal(indexes(), 1);
  assert.equal(bodies(), 20);
  pack.index.get(item.id).ownership = { default: 0 };
  assert.deepEqual(await send(read(item)), denied);
  assert.equal(bodies(), 20);
  pack.index.get(item.id).ownership.default = 2;
  pack.index = new Map(pack.index);
  assert.equal((await send(read(item))).doc.uuid, item.uuid);
  assert.equal(indexes(), 2);
  assert.equal((await send({ ...list, revision: index.revision })).unchanged, true);
  assert.equal(indexes(), 3);
  library.invalidate();
  await send(read(item));
  assert.equal(indexes(), 4);
  library.close();
});

test("a pack change during an async validator cannot confirm a stale cache hit", async () => {
  const { pack, list, send } = bridge();
  const cached = await send(list);
  for (const change of ["insert", "remove", "rename", "role", "hide", "replace", "timestamp", "ownership"]) {
    const old = new Map(pack.index);
    const pending = send({ ...list, revision: cached.revision });
    await Promise.resolve();
    const entry = pack.index.get("key");
    if (change === "insert") pack.index.set("other", { _id: "other", name: "Other" });
    if (change === "remove") pack.index.delete("key");
    if (change === "rename") pack.index.set("key", { ...entry, name: "Changed" });
    if (change === "role") pack.level = 3;
    if (change === "timestamp") pack.index.set("key", { ...entry, _stats: { modifiedTime: 2 } });
    if (change === "ownership") pack.index.set("key", { ...entry, ownership: { default: 0 } });
    if (change === "replace") pack.index = new Map(pack.index);
    if (change === "hide") pack.index.set("key", { ...entry, visible: false });
    assert.deepEqual(await pending, denied, change);
    pack.index = old;
    pack.level = 2;
  }
});

test("background copies use one current pack index, preserve navigation and recheck each grant", async () => {
  const { item, list, page, pack, library, calls, send } = bridge();
  const background = request => send(request, 1, "first", 1);
  const indexes = () => calls.filter(([, fields]) => Array.isArray(fields)).length;
  markup(element("P", [leaf(`@UUID[${item.uuid}]{The key}`)]));
  await send({ op: "list" });
  const index = await background(list);
  assert.deepEqual((await send(read(page))).doc.blocks[0].runs, [{ text: "The key", link: true }]);
  item.system = { description: "Description", level: 5 };
  markup(element("P", [leaf("Safe @UUID[Item.key]")]), element("SECTION", [leaf("Hidden")], { class: "secret" }));
  for (let i = 0; i < 10; i++) {
    const copy = (await background(read(item))).doc;
    assert.equal(copy.revision, index.docs[0].revision);
    assert.equal(copy.text, "Safe");
    assert.deepEqual(copy.details, [{ label: "Level", value: "5" }]);
    assert.doesNotMatch(JSON.stringify(copy.blocks), /Hidden|Copper key|uuid|href/);
    assert.equal(copy.secret, "");
  }
  assert.equal(indexes(), 1);
  pack.index.get(item.id).ownership = { default: 0 };
  assert.deepEqual(await background(read(item)), denied);
  assert.equal(calls.filter(([, id]) => id === item.id).length, 10);
  pack.index.get(item.id).ownership.default = 2;
  pack.level = 1;
  assert.deepEqual(await background(read(item)), denied);
  pack.level = 2;
  library.invalidate();
  assert.equal((await background(read(item))).doc.text, "Safe");
  assert.equal(indexes(), 2);
});

test("only a negotiated session browses packs, activates links and revalidates a cached index", async () => {
  const { item, list, page, pack, library, calls, send } = bridge();
  markup(element("P", [leaf(`@UUID[${item.uuid}]{The key}`)]));
  const inert = [{ text: "The key", link: true }];
  const worldLink = async (session = "first") => (await send(read(page), 1, session)).doc.blocks[0].runs;
  assert.equal((await send({ op: "list" }, 0)).packs, undefined);
  assert.deepEqual(await send(list, 0), denied);
  assert.deepEqual(await send(read(item), 0), denied);
  const world = await send({ op: "list" });
  assert.deepEqual(world.packs, [{ id: pack.collection, name: "Gear", kind: "item" }]);
  assert.ok(world.docs.every(doc => !doc.uuid.startsWith("Compendium.")));
  assert.deepEqual(await worldLink(), inert);
  assert.deepEqual(calls, []);
  const index = await send(list);
  assert.equal(index.docs.length, 1);
  assert.deepEqual(await worldLink(), [{ text: "The key", uuid: item.uuid }]);
  assert.equal((await send(read(item))).doc.revision, index.docs[0].revision);
  const cached = { ...list, revision: index.revision };
  assert.deepEqual(await send(cached), { ...index, unchanged: true, docs: [] });
  library.invalidate();
  assert.deepEqual(await worldLink(), inert);
  await send(cached);
  await library.handle({ session: "first", close: true });
  assert.deepEqual(await worldLink("second"), inert);
  assert.deepEqual(await send(cached, 1, "second"), { ...index, unchanged: true, docs: [] });
  await send({ op: "list" }, 1, "second");
  assert.deepEqual(await worldLink("second"), inert);
  await send(cached, 1, "second");
  pack.level = 0;
  assert.deepEqual(await worldLink("second"), inert);
  assert.deepEqual(await send(cached, 1, "second"), denied);
  assert.deepEqual(await send(read(item), 1, "second"), denied);
  assert.deepEqual((await send({ op: "list" }, 1, "second")).packs, []);
  library.close();
});

test("closing while getIndex is pending stops the document fetch and discards stale pack responses", async () => {
  const { send, pack, library, item, calls, frames } = bridge();
  let release;
  pack.getIndex = () => new Promise(resolve => { release = resolve; });
  const pending = send(read(item));
  await library.handle({ session: "first", close: true });
  release(pack.index);
  assert.equal(await pending, undefined);
  assert.deepEqual(calls, []);
  assert.deepEqual(frames, []);
});

test("negotiated pack page indexes count only permitted headings in book order", async () => {
  const { add } = setup();
  const { addDoc } = add("JournalEntry", "atlas.books", "Atlas");
  const book = addDoc("volume", "Volume");
  book.pages = [3, 1, 2].map(sort => documentOf(book.uuid + ".JournalEntryPage.p" + sort,
    "Page " + sort, 2, { parent: book, sort, visible: sort !== 2, type: "text", text: { content: "Body" } }));
  const { doc } = await inspectPack(false, read(book), new Set(), true, () => true, { layout: true });
  assert.deepEqual(doc.pages.map(i => doc.blocks[i].runs[0].text), ["Page 1", "Page 3"]);
});

test("v14 pack journals order inherited text pages and omit hidden siblings", async () => {
  const { add } = setup();
  const book = add("JournalEntry", "atlas.books", "Atlas").addDoc("volume", "Volume");
  book.categories = [{id:"first",sort:1}];
  book.pages = ["Last", "Hidden", "First"].map((name,i) => documentOf(
    book.uuid + ".JournalEntryPage.p" + i, name, 2, {parent:book, sort:i, type:"text",
      category:i ? "first" : null, ownership:{default:i === 1 ? 0 : -1},
      getUserLevel:() => -1, text:{content:"Body"}}));
  const { doc } = await inspectPack(false, read(book), new Set(), true, () => true, { layout: true });
  assert.deepEqual(doc.pages.map(i => doc.blocks[i].runs[0].text), ["First", "Last"]);
});

test("native compendium pages with appendix metadata keep combined and paged navigation", async () => {
  const { add } = setup();
  const book = add("JournalEntry", "atlas.books").addDoc("volume", "Volume");
  book.flags = { [MEJ]: { pagetype: "text" } };
  book.pages = [2, 1].map(i => documentOf(book.uuid + ".JournalEntryPage.p" + i, "Part " + i, 2,
    { parent:book, type:"text", sort:i, text:{content:"Story"}, flags:{[MEJ]:{appendix:false}} }));
  const fetch = request => inspectPack(false, request, new Set(), true, () => true, {layout:true, bookPages:true});
  const { doc } = await fetch(read(book));
  assert.deepEqual(doc.pages.map(i => doc.blocks[i].runs[0].text), ["Part 1", "Part 2"]);
  const second = {...read(book), page:2};
  assert.equal((await fetch(second)).doc.pageName, "Part 2");
  book.pages[0].ownership.reader = 0;
  assert.deepEqual(await fetch(second), denied);
});

test("media-only pack books keep their headings while media stays in Foundry", async () => {
  const { add } = setup();
  const book = add("JournalEntry", "atlas.books").addDoc("volume", "Volume");
  book.pages = ["pdf", "video", "image"].map(type => documentOf(
    book.uuid + ".JournalEntryPage." + type, type, 2,
    {parent:book, type, src:"/private/map.pdf", image:{caption:"GM note"}}));
  const { doc } = await inspectPack(false, read(book), new Set(), true, () => true, { layout:true });
  assert.equal(doc.pages.length,3);
  assert.doesNotMatch(JSON.stringify(doc), /private|map.pdf|GM note/);
});

test("negotiated large books parse one current authorised page at a time without exposing siblings", async t => {
  const { add, library, socket } = setup();
  const book = add("JournalEntry", "atlas.books").addDoc("volume", "Volume");
  book.pages = Array.from({length: 301}, (_, i) => documentOf(
    book.uuid + ".JournalEntryPage.p" + i, i === 1 ? "Hidden" : "Page " + i, 2,
    { parent: book, sort: i, visible: i !== 1, type: "text", text: { content: "a".repeat(16384) } }
  )).reverse();
  // Native page bodies can be lazy. No sibling text should be read while
  // opening the large book or jumping to one current visible ordinal.
  const sibling = book.pages[0];
  Object.defineProperty(sibling, "text", { get() { assert.fail("Read an unrequested page"); } });
  const parse = t.mock.method(document, "createElement");
  let answer;
  socket.send = data => { answer = JSON.parse(JSON.parse(data).chunk); };
  const fetch = async (page, extra = {}) => {
    const request = read(book);
    if (page !== undefined) request.page = page;
    answer = undefined;
    await library.handle({ session:"live", request, rich:1, layout:1, bookPages:1, sync:1, ...extra });
    return answer;
  };
  const first = (await fetch()).doc;
  assert.deepEqual([first.name, first.pageName, first.page, first.pageCount], ["Volume", "Page 0", 1, 300]);
  assert.equal(first.pages, undefined);
  assert.equal(parse.mock.callCount(), 1);
  const second = (await fetch(2)).doc;
  assert.equal(second.pageName, "Page 2");
  assert.doesNotMatch(JSON.stringify(second), /Private|Hidden|Page 0/);
  assert.equal(parse.mock.callCount(), 2);
  assert.deepEqual(await fetch(301), denied);
  book.pages[0].visible = false;
  assert.deepEqual(await fetch(300), denied);
  for (const page of [0, -1, null, false, 1.2, "1", 10001]) assert.deepEqual(await fetch(page), denied);
  for (const extra of [{ bookPages:0 }, { layout:0 }, { sync:0 }, { snapshot:1 }]) {
    assert.deepEqual(await fetch(2, extra), denied);
  }
  assert.equal(parse.mock.callCount(), 2);
  book.pages = book.pages.slice(-3);
  const small = (await fetch()).doc;
  assert.equal(small.page, undefined);
  assert.equal(small.pages.length, 2);
  book.pages[0].text.content = "a".repeat(270000);
  assert.equal((await fetch()).doc.pageCount, 2);
  const snapshot = (await fetch(undefined, { snapshot:1 })).doc;
  assert.equal(snapshot.page, undefined);
  assert.ok(snapshot.text.includes("Page 0") && snapshot.text.includes("Page 2"));
});

test("pack cursors are scoped, single-use and reject a revoked boundary or closing the reader", async () => {
  const { add, library, socket } = setup();
  const { pack, list } = add();
  for (let i = 0; i < 10002; i++) pack.index.set(String(i), { _id: String(i), name: "Map " + i });
  const fetch = async request => {
    const messages = [];
    socket.send = msg => messages.push(JSON.parse(msg).chunk);
    await library.handle({ session:"live", request, sync:1, directoryCursor:1 });
    return JSON.parse(messages.join(""));
  };
  const first = await fetch(list);
  assert.equal(first.docs.length, 10000);
  assert.match(first.next, /^[0-9a-f]{64}$/);
  assert.equal(first.truncated, true);
  const req = {...list, cursor:first.next };
  assert.deepEqual(await fetch({...req, pack:"other.gear"}), denied);
  const last = await fetch(req);
  assert.equal(last.cursor, first.next);
  assert.equal(last.truncated, false);
  assert.equal(last.next, undefined);
  assert.deepEqual(last.docs.map(row => row.name), ["Map 10000", "Map 10001"]);
  assert.deepEqual(await fetch(req), denied);
  const check = await fetch({...list, revision:first.revision});
  assert.equal(check.unchanged, true);
  assert.notEqual(check.next, first.next);
  pack.index.get("9999").ownership = { default: 0 };
  assert.deepEqual(await fetch({...req, cursor:check.next}), denied);
  library.close();
  assert.deepEqual(await fetch({...req, cursor:check.next}), denied);
});

test("browser relay negotiation projects the authorised catalogue, indexed pages and no stale grants", async () => {
  const { add, socket, library } = setup();
  const { pack, addDoc, list } = add("JournalEntry", "atlas.books", "Atlas");
  add("Actor", "atlas.private").pack.level = 0;
  const book = addDoc("volume", "Book");
  book.pages = Array.from({length: 80}, (_, i) => documentOf(
    book.uuid + ".JournalEntryPage.p" + i, "Chapter " + i, 2,
    {parent:book,type:"text",text:{content:"Body"}, visible:i !== 1}
  ));
  const fetch = async request => {
    const chunks = [];
    socket.send = message => chunks.push(JSON.parse(message).chunk);
    await library.handle({session:"browser", request, sync:1, directoryCursor:1,
      ...(request.op === "read" ? {bookPages:1,layout:1,rich:1} : {})});
    return JSON.parse(chunks.join(""));
  };
  assert.deepEqual((await fetch({op:"list"})).packs, [{id:"atlas.books",name:"Atlas",kind:"journal"}]);
  const index = await fetch(list);
  const selected = (await fetch({...read(book), page:2})).doc;
  assert.equal(selected.revision, index.docs[0].revision);
  assert.equal(selected.pageName, "Chapter 2");
  assert.equal(selected.pageCount, 79);
  pack.level = 0;
  assert.deepEqual(await fetch(read(book)), denied);
  assert.deepEqual(await fetch(list), denied);
  assert.deepEqual((await fetch({op:"list"})).packs, []);
});

test("changed pack pages reuse only exact current row revisions in the same reader", async () => {
  const { add, calls, opened } = setup();
  const { pack, addDoc, list } = add();
  for (const id of ["a", "b", "c", "d"]) addDoc(id, "Entry " + id);
  const indexes = new WeakMap();
  const page = revision => inspectPack(false, { ...list, revision }, opened, true, undefined, { indexes });
  const first = await page();
  first.docs[0].revision = "corrupted by caller";
  assert.ok((await page(first.revision)).unchanged);
  pack.index.get("b").name = "Revised";
  pack.index.get("c")._stats.modifiedTime++;
  pack.index.get("d").ownership = { default: 0 };
  const updated = await page(first.revision);
  assert.equal(updated.docs.length, 3);
  assert.deepEqual(updated, await inspectPack(false, list, opened));
  assert.notEqual(updated.docs[1].revision, first.docs[1].revision);
  assert.notEqual(updated.docs[2].revision, first.docs[2].revision);
  assert.ok(calls.every(([, fields]) => Array.isArray(fields)));
});

test("delta hashing never crosses denied reads or offline snapshots", async t => {
  const { add, opened } = setup();
  const { pack, addDoc, list } = add();
  addDoc("a", "First");
  addDoc("b", "Second");
  const indexes = new WeakMap();
  const hashes = t.mock.method(crypto.subtle, "digest");
  const refresh = async (snapshot = false) => {
    hashes.mock.resetCalls();
    const result = await inspectPack(false, list, opened, true, undefined, { indexes, snapshot });
    assert.equal(result.docs.length, 2);
    return hashes.mock.callCount();
  };
  assert.equal(await refresh(), 3);
  pack.index.get("a").name = "Revised";
  assert.equal(await refresh(), 2);
  const level = pack.level;
  pack.level = 0;
  assert.deepEqual(await inspectPack(false, list, opened, true, undefined, { indexes }), denied);
  pack.level = level;
  assert.equal(await refresh(), 3);
  assert.equal(await refresh(), 1);
  assert.equal(await refresh(true), 3);
  assert.equal(await refresh(), 3);
});

test("in-place reader identity changes cancel delayed document and index reads", async () => {
  const { add, run, game } = setup({ ...player });
  const { addDoc, list } = add();
  const doc = addDoc("a", "Key");
  const pending = run(list);
  game.world.id = "next";
  assert.deepEqual(await pending, denied);
  const detail = run(read(doc));
  game.user.id = "next";
  assert.deepEqual(await detail, denied);
});

test("PF2e GM families use a narrow index with exact list revision and no offline or player projection", async () => {
  for (const user of [gm, player]) {
    const { add, calls, game, opened } = setup(user);
    game.system = { id:"pf2e" };
    const { list, pack, addDoc } = add();
    addDoc("strike", "Snap", {type:"melee"});
    addDoc("shell", "Shell", {type:"action", system:{actionType:{value:"passive"}}});
    addDoc("frost", "Frost", {type:"effect"});
    const project = options => inspectPack(user.isGM, list, opened, true, () => true, options);
    const typed = await project({pf2e:true});
    assert.deepEqual(typed.docs.map(row => row.pf2eKind), user === gm ?
      ["attacks", "passives", "effects"] : [undefined, undefined, undefined]);
    assert.equal(calls[0][1].includes("system.actionType.value"), user === gm);
    pack.index.get("shell").system.actionType.value = "action";
    if (user === gm) assert.notEqual((await project({pf2e:true})).revision, typed.revision);
    for (const opts of [{pf2e:true, snapshot:true}, {}]) {
      assert.ok((await project(opts)).docs.every(row => !("pf2eKind" in row)));
    }
    assert.ok(calls.every(([, fields]) => Array.isArray(fields)));
  }
});

import { Catalogue } from "../module/catalogue.mjs";
test("catalogue only indexes approved sources and loads one current template", async () => {
  const {game,add,calls}=setup(gm);
  const listeners=new Map();
  globalThis.Hooks={on:(name,fn)=>listeners.set(name,fn),off:name=>listeners.delete(name)};
  game.system={id:"pf2e"};
  const {pack,addDoc}=add("Actor","guide.tests");
  const details={level:{value:2},publication:{title:"Book",remaster:true},privateNotes:"secret"};
  const system={details,traits:{value:["river"]},attributes:{hp:{max:20},ac:{value:10},speed:{value:30}},perception:{mod:3},
    saves:{fortitude:{value:1},reflex:{value:2},will:{value:3}}};
  const doc={type:"npc",system,name:"Sample",items:[],flags:{secret:"secret"}};
  addDoc("a","Sample",doc,{id:"a",...doc,toObject:()=>doc});
  addDoc("legacy","Legacy",{type:"npc",system:{}});
  add("Actor","private.other").addDoc("secret","Private",{type:"npc",system});
  game.settings = { get: () => ({ ids: ["guide.tests"] }) };
  const c = new Catalogue({});
  try {
    const scope="1".repeat(64), {lease}=await c.query({op:"open",scope});
    const q={lease,scope,op:"search",kind:"monster",page:0,q:"",remaster:true};
    await assert.rejects(c.query({...q,scope:"2".repeat(64)}));
    const {templates}=await c.query(q);
    assert.equal(templates.length,1);
    assert.equal(templates[0].publication,"Book");
    assert.equal((await c.query({...q,remaster:false})).templates.length,2);
    assert.equal(calls.length,1);
    const read={...q,op:"read",...templates[0]};
    assert.equal((await c.query({...read,op:"verify"})).current,true);
    assert.equal(calls.length,1);
    const result=await c.query(read);
    assert.equal(result.source.hp,20);
    assert.doesNotMatch(JSON.stringify(result),/secret|privateNotes|flags/);
    assert.equal(calls.length,2);
    listeners.get("updateActor")({pack:pack.collection});
    await assert.rejects(c.query(read));
    assert.equal(calls.length,3);
    const terms=await c.query({...q,component:"traits",remaster:false});
    assert.deepEqual(terms.templates.map(t=>t.title),["river"]);
    assert.equal(calls.filter(([,arg])=>typeof arg==="string").length,1);
    pack.visible=false;
    await assert.rejects(c.query(q));
    pack.visible=true;
    await assert.rejects(c.query(q));
  } finally { c.close(); }
  assert.equal(listeners.size,0);
});

test("v14 Actor preview remains selectable when Foundry rebuilds the pack index", async () => {
  const {game, add, calls} = setup(gm);
  globalThis.Hooks = {on() {}, off() {}};
  game.system = {id:"pf2e"};
  const {pack, addDoc} = add("Actor", "guide.tests");
  const system = {
    details:{level:{value:2}}, attributes:{hp:{max:20}, ac:{value:10}, speed:{value:30}},
    perception:{mod:3}, saves:{fortitude:{value:1}, reflex:{value:2}, will:{value:3}}
  };
  const npc = {name:"Sample", type:"npc", system, items:[]};
  addDoc("a", npc.name, npc, {id:"a", ...npc, toObject:() => npc});
  const items = add("Item", "guide.gear");
  items.addDoc("b", "Unknown", {type:"equipment", system:{identification:{status:"unidentified"}}});
  game.settings = {get:() => ({ids:[pack.collection, items.pack.collection]})};
  const read = pack.getDocument.bind(pack);
  pack.getDocument = async id => {
    const doc = await read(id);
    // v14 reconstructs paths even when a requested field has no source value.
    const row = {_id:id, uuid:doc.uuid, name:doc.name};
    const [, fields] = calls.find(([id, fields]) => id === pack.collection && Array.isArray(fields));
    for (const field of fields) {
      const keys = field.split(".");
      const last = keys.pop();
      const parent = keys.reduce((obj, key) => obj[key] ??= {}, row);
      parent[last] = field.split(".").reduce((obj, key) => obj?.[key], npc);
    }
    pack.index.set(id, row);
    return doc;
  };
  const catalogue = new Catalogue({});
  try {
    const scope = "1".repeat(64);
    const open = {scope, op:"open"};
    const {lease} = await catalogue.query(open);
    const query = {scope, lease, op:"search", kind:"monster", page:0, q:"Sample"};
    const {templates:[selection]} = await catalogue.query(query);
    await catalogue.query({...query, ...selection, op:"read"});
    assert.equal((await catalogue.query({...query, ...selection, op:"verify"})).current, true);
    assert.ok(calls.some(([id, fields]) => id === items.pack.collection && fields.includes("system.identification.status")));
    assert.deepEqual((await catalogue.query({...query, kind:"item", q:""})).templates, []);
    const next = await catalogue.query(open);
    assert.equal((await catalogue.query({...query, lease:next.lease})).templates.length, 1);
  } finally { catalogue.close(); }
});

test("Configure Compendiums persists GM choices and invalidates old reads without pairing or a timer", async t => {
  const {registerCatalogueSettings} = await import("../module/catalogue.mjs");
  const {game,add,calls} = setup(gm);
  game.system = {id: "pf2e"};
  const {addDoc, pack} = add("Actor", "guide.beasts", "Beasts & Monsters");
  add("Item", "guide.items", "Equipment");
  add("JournalEntry", "guide.journals", "Not offered");
  add("Item", "guide.hidden", "Hidden").pack.visible = false;
  const doc = {type: "npc", name: "Frog", items: [], system: {
    details: {level: {value: 1}, publicNotes: "Marsh dweller."},
    attributes: {hp:{max: 10}, ac:{value: 11}, speed:{value: 25}}, perception:{mod: 3}, saves:{fortitude:{value:3}, reflex:{value:4}, will:{value:1}}
  }};
  addDoc("a", "Frog", doc, {id:"a", ...doc, toObject: () => doc});
  let stored, menu, setting;
  const events = new Map(), notices = [];
  game.settings = {
    register(_, key, data) { assert.equal(key, "wizardSources"); setting = data; },
    registerMenu(_, key, data) { assert.equal(key, "wizardSources"); menu = data; },
    get: () => stored ?? setting.default,
    async set(_, key, value) {
      assert.equal(key, "wizardSources");
      stored = structuredClone(value);
      setting.onChange();
    }
  };
  globalThis.Hooks = {on: (name,fn) => events.set(name,fn), off: name => events.delete(name)};
  globalThis.ui = {notifications: {info() {}, warn: text => notices.push(text), error: assert.fail}};
  t.mock.timers.enable({apis:["Date", "setTimeout"], now: 1000});
  const c = new Catalogue({});
  t.after(() => c.close());
  registerCatalogueSettings(() => c.clear());
  assert.equal(setting.scope, "user");
  assert.equal(setting.config, false);
  assert.equal(menu.label, "Configure Compendiums");
  assert.equal(menu.restricted, true);
  const scope = "1".repeat(64);
  const open = () => c.query({op: "open", scope});
  const start = await open();
  assert.equal(start.count, 0);
  assert.equal("until" in start, false);
  const dialog = new menu.type();
  assert.match(dialog.options.content, /Beasts &amp; Monsters/);
  assert.doesNotMatch(dialog.options.content, /checked|Hidden|Not offered|pairing|minutes/i);
  assert.equal(calls.length, 0);
  const fields = Object.fromEntries(["source0","source1","source2","source3","prose"].map(k => [k, {checked:false}]));
  const handlers = {};
  dialog.element = {
    querySelector: selector => ({addEventListener: (_,cb) => { handlers[selector] = cb; }}),
    querySelectorAll: selector => {
      assert.equal(selector, "[data-pwq-packs] input");
      return [fields.source2, fields.source3];
    }
  };
  dialog.renderEvent();
  handlers["[data-pwq-select]"]();
  assert.deepEqual(Object.values(fields).map(f => f.checked), [false,false,true,true,false]);
  handlers["[data-pwq-deselect]"]();
  assert.ok(Object.values(fields).every(f => !f.checked));
  assert.equal(stored, undefined);
  fields.source2.checked = true;
  const save = () => dialog.options.buttons.find(b => b.action === "save").callback(null, {form: {elements: fields}});
  await save();
  assert.deepEqual(stored, {ids:["guide.beasts"], prose:false});
  assert.match(new menu.type().options.content, /name="source2" checked/);
  const q = {scope, op:"search", kind:"monster", page:0, q:"", lease:start.lease};
  await assert.rejects(c.query(q));
  q.lease = (await open()).lease;
  t.mock.timers.tick(24 * 3600 * 1000);
  events.get("updateSetting")({key:"other.unrelated"});
  const [row] = (await c.query(q)).templates;
  assert.equal(row.title, "Frog");
  const read = {...q, op:"read", ...row};
  const off = await c.query(read);
  assert.equal(off.source.description, "");
  assert.equal(off.public_descriptions, undefined);
  const pending = Promise.withResolvers();
  const getDocument = pack.getDocument;
  pack.getDocument = async id => { await pending.promise; return getDocument(id); };
  const loading = c.query(read);
  await Promise.resolve();
  fields.prose.checked = true;
  await save();
  assert.match(new menu.type().options.content, /name="prose" checked/);
  pending.resolve();
  await assert.rejects(loading);
  await assert.rejects(c.query(q));
  const reconnected = new Catalogue({});
  q.lease = (await reconnected.query({op:"open",scope})).lease;
  const [fresh] = (await reconnected.query(q)).templates;
  document.createElement = () => ({content:{querySelectorAll:() => [], textContent: "Marsh dweller."}});
  const readFresh = () => reconnected.query({...q, op:"read", ...fresh});
  const moduleRead = await readFresh();
  assert.equal(moduleRead.source.description, "Marsh dweller.");
  assert.equal(moduleRead.public_descriptions, undefined);
  pack.metadata = {packageType:"system", packageName:"pf2e"};
  assert.equal((await readFresh()).public_descriptions, true);
  game.users.activeGM = undefined;
  await assert.rejects(reconnected.query(q));
  assert.equal(events.size, 0);
  fields.source2.checked = false;
  await save();
  assert.deepEqual(stored, {ids:["guide.beasts"], prose:true});
  assert.equal(notices.length, 1);
  assert.doesNotMatch(new menu.type().options.content, /Beasts/);
  game.users.activeGM = gm;
  await assert.rejects(reconnected.query(q));
  reconnected.close();
  await assert.rejects(reconnected.query({op:"open",scope}));
});
