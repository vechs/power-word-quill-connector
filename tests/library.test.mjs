import test from "node:test";
import assert from "node:assert/strict";
import { journalBody, Library } from "../module/library.mjs";

const player = { id: "reader", active: true, role: 1, isGM: false, name: "Robin", getFlag: () => "hash" };
const gm = { id: "gm", active: true, role: 4, isGM: true, name: "Guide" };
const levels = { NONE: 0, LIMITED: 1, OBSERVER: 2, OWNER: 3, INHERIT: -1 };
const collection = (...docs) => Object.assign(docs, { contents: docs, get: id => docs.find(d => d.id === id) });
const documentOf = (uuid, name, level = 2, more = {}) => ({
  uuid, name, id: uuid.split(".").at(-1), documentName: uuid.split(".").at(-2), visible: true,
  ownership: { default: level }, canUserModify: user => user === gm,
  testUserPermission(user, needed) { return user === gm || level >= needed; },
  getUserLevel() { return level; }, getFlag() { return this.flags?.["power-word-quill-connector"]?.pwqHandout; },
  ...more
});
const leaf = textContent => ({ nodeType: 3, textContent });
const element = (tagName, childNodes, attrs = {}) => ({
  tagName, childNodes, getAttributeNames: () => Object.keys(attrs),
  classList: { contains: key => (attrs.class ?? "").split(" ").includes(key) }
});
function fixture(user = player) {
  const world = { id: "islands" };
  const journal = documentOf("JournalEntry.book", "Captain’s log");
  const page = documentOf("JournalEntry.book.JournalEntryPage.page", "A letter", 2,
    { type: "text", text: { content: "Letter" }, parent: journal });
  const hidden = documentOf("JournalEntry.book.JournalEntryPage.gm", "Hidden", 0, { type: "text", parent: journal });
  const temporary = documentOf("JournalEntry.book.JournalEntryPage.temp", "Temporarily shown", 2,
    { type: "text", parent: journal, ownership: { default: 0 } });
  journal.pages = collection(page, hidden, temporary);
  const actor = documentOf("Actor.sailor", "Sailor", 2, { items: [
    documentOf("Actor.sailor.Item.compass", "Compass"),
    documentOf("Actor.sailor.Item.private", "Undiscovered", 2, { system: { identification: { status: "unidentified" } } })
  ] });
  const pin = { entryId: "book", pageId: "page", object: { isVisible: true }, x: 250, y: 125 };
  const scene = documentOf("Scene.island", "Secret island", 2, { navName: "Map",
    dimensions: { sceneX: 50, sceneY: 25, sceneWidth: 800, sceneHeight: 200 },
    notes: [pin, { ...pin, pageId: "gm" }, { ...pin, object: { isVisible: false } }] });
  const game = { world, user, users: Object.assign(collection(player, gm), { activeGM: gm }),
    actors: [actor], items: [documentOf("Item.key", "Copper key"), documentOf("Item.hint", "Limited", 1)],
    journal: collection(journal), scenes: [scene] };
  const controls = [], writes = [];
  class DialogV2 {
    constructor(opts) { this.options = opts; }
    addEventListener(name, callback) { this[name + "Event"] = callback; }
    async render() { controls.push(this); }
    async close() { this.closeEvent(); }
    choose(action) { this.options.buttons.find(btn => btn.action === action).callback(); }
  }
  async function create(data) {
    writes.push(data);
    const entry = documentOf("JournalEntry.handouts", data.name, 2, { flags: data.flags });
    const published = documentOf("JournalEntry.handouts.JournalEntryPage.page", "", 0, {
      ...data.pages[0], parent: entry, async update(changes) {
        writes.push(changes);
        this.ownership = { ...this.ownership };
        for (const [key, value] of Object.entries(changes.ownership)) {
          if (key.startsWith("-=")) delete this.ownership[key.slice(2)];
          else this.ownership[key] = value;
        }
        this.text = changes.text;
        this.name = changes.name;
        return this;
      }
    });
    entry.pages = collection(published);
    game.journal.push(entry);
    return entry;
  }
  Object.assign(globalThis, {
    game, canvas: { scene }, WebSocket: { OPEN: 1 },
    foundry: { applications: { api: { DialogV2 } }, documents: { JournalEntry: { create } } },
    CONST: { USER_ROLES: { GAMEMASTER: 4 }, DOCUMENT_OWNERSHIP_LEVELS: levels, JOURNAL_ENTRY_PAGE_FORMATS: { HTML: 1 } },
    document: { createElement(tag) {
      assert.equal(tag, "template");
      return { content: { childNodes: [
        element("P", [leaf("Public "), element("STRONG", [leaf("text")])]),
        element("SECTION", [element("P", [leaf("Private")])], { class: "secret" }),
        element("P", [leaf("Hidden by a module")], { style: "display:none" }),
        element("A", [leaf("Clickable")]),
        element("SCRIPT", [leaf("Script")]),
        element("P", [leaf("@UUID[Actor.private]")]),
        element("P", [leaf("[[1d20]]")])
      ] } };
    } }
  });
  const sent = [];
  const socket = { readyState: 1, send(data) { sent.push(JSON.parse(data)); }, close() { this.readyState = 3; } };
  const library = new Library(socket, user.isGM, "hash");
  async function run(request) {
    sent.length = 0;
    await library.handle({ session: "desktop", request });
    return sent.length ? JSON.parse(sent.map(packet => packet.chunk).join("")) : undefined;
  }
  return { library, controls, writes, game, page, journal, hidden, scene, socket, run };
}

test("inert journal extraction drops unsupported wrappers, hidden text and inline enrichers", () => {
  fixture();
  assert.deepEqual(journalBody("body", false), { text: "Public text", secret: "" });
  assert.deepEqual(journalBody("body", true), { text: "Public text", secret: "Private" });
});

test("player documents are projected again for each request, including links and scene pins", async () => {
  const { page, journal, hidden, scene, run } = fixture();
  const data = await run({ op: "list" });
  assert.equal(data.gm, false);
  assert.deepEqual(data.players, []);
  assert.deepEqual(data.docs.map(d => d.name), ["A letter", "Sailor", "Compass", "Copper key", "Map"]);
  assert.deepEqual(data.docs[1].links, ["Actor.sailor.Item.compass"]);
  assert.deepEqual(data.docs[4].links, [page.uuid]);
  assert.ok(data.docs.every(d => !d.managed && d.audience.length === 0));
  assert.deepEqual((await run({ op: "read", uuid: scene.uuid })).doc.pins, [{ uuid: page.uuid, x: 0.25, y: 0.5 }]);
  assert.equal((await run({ op: "read", uuid: page.uuid })).doc.secret, "");
  assert.equal((await run({ op: "read", uuid: hidden.uuid })).code, "denied");
  journal.visible = false;
  assert.equal((await run({ op: "read", uuid: page.uuid })).code, "denied");
  assert.deepEqual((await run({ op: "read", uuid: scene.uuid })).doc.pins, []);
  assert.equal((await run({ op: "publish" })).code, "denied");
});

const draft = { op: "publish", name: "Clue", text: "Harbour <script> & tide", audience: ["reader"], uuid: "", revision: "" };
const tick = () => new Promise(resolve => setImmediate(resolve));

test("GM review escapes input, publishes explicit ownership and revokes former recipients on update", async () => {
  const { run, page, controls, writes } = fixture(gm);
  assert.equal((await run({ op: "read", uuid: page.uuid })).doc.secret, "Private");
  assert.equal((await run({ ...draft, uuid: page.uuid, revision: "native" })).code, "denied");
  assert.equal((await run({ ...draft, audience: ["unknown"] })).code, "denied");
  assert.equal((await run({ ...draft, text: "@UUID[Actor.private]" })).code, "invalid");
  const rejected = run(draft);
  controls.at(-1).choose("reject");
  assert.equal((await rejected).code, "rejected");
  const creating = run(draft);
  assert.equal(writes.length, 0);
  assert.match(controls.at(-1).options.content, /Robin \(reader\)/);
  assert.doesNotMatch(controls.at(-1).options.content, /<script>/);
  controls.at(-1).choose("publish");
  const { uuid, revision } = await creating;
  assert.equal(writes.length, 1);
  assert.match(writes[0].pages[0].text.content, /&lt;script&gt;/);
  assert.deepEqual(writes[0].pages[0].ownership, { default: 0, reader: 2 });
  const data = (await run({ op: "read", uuid })).doc;
  assert.deepEqual(data.audience, ["reader"]);
  assert.equal(data.managed, true);
  assert.equal(data.revision, revision);
  const next = run({ ...draft, uuid, revision, audience: [] });
  for (let i = 0; i < 100 && controls.length < 3; i++) await tick();
  assert.equal(controls.length, 3);
  controls.at(-1).choose("publish");
  assert.equal((await next).op, "published");
  assert.deepEqual(writes[1].ownership, { default: 0, "-=reader": null });
  assert.equal((await run({ ...draft, uuid, revision })).code, "conflict");
});

test("cancelled, disconnected or stale reviews never write", async () => {
  const { run, library, controls, writes, game } = fixture(gm);
  const creating = run(draft);
  controls.at(-1).choose("publish");
  const { uuid, revision } = await creating;
  const next = run({ ...draft, uuid, revision });
  for (let i = 0; i < 100 && controls.length < 2; i++) await tick();
  assert.equal(controls.length, 2);
  game.journal.at(-1).pages[0].text.content = "<p>A native edit</p>";
  controls.at(-1).choose("publish");
  assert.equal((await next).code, "conflict");
  const cancelled = run(draft);
  await library.handle({ session: "desktop", close: true });
  controls.at(-1).choose("publish");
  assert.equal(await cancelled, undefined);
  const switched = run(draft);
  game.users.activeGM = null;
  controls.at(-1).choose("publish");
  assert.equal(await switched, undefined);
  assert.equal(writes.length, 1);
});

const MEJ = "monks-enhanced-journal";

function monk(game) {
  const prefs = { "allow-player": true, "sheet-settings": {} };
  game.modules = new Map([[MEJ, { active: true }]]);
  game.settings = { get: (module, key) => module === MEJ ? prefs[key] : undefined };
  return prefs;
}

test("native text and permitted Monk's descriptions coexist, regardless of runtime sheet conversion", async () => {
  const { game, run, page, journal } = fixture();
  const prefs = monk(game);
  const types = ["journalentry", "person", "place", "poi", "organization", "quest", "event"];
  for (const type of [...types, "shop", "loot", "list", "picture", "slideshow", "encounter", "unknown"]) {
    journal.pages.push(documentOf("JournalEntry.book.JournalEntryPage." + type, type, 2, {
      type: type === "person" ? MEJ + ".person" : "text",
      text: { content: "<p>Public text</p>", markdown: "private alternate content" },
      parent: journal, flags: { [MEJ]: { type, reader: { notes: "Private note" }, objectives: ["Hidden objective"],
        relationships: ["Private relationship"], purchasing: "closed" } }
    }));
  }
  const docs = (await run({ op: "list" })).docs.filter(d => d.kind === "journal");
  assert.equal(docs[0].uuid, page.uuid);
  assert.equal(docs[0].subtype, undefined);
  assert.deepEqual(docs.slice(1).map(d => d.subtype), types);
  for (const d of docs.slice(1)) {
    const { doc } = await run({ op: "read", uuid: d.uuid });
    assert.equal(doc.subtype, d.subtype);
    assert.equal(doc.text, "Public text");
    assert.equal(doc.secret, "");
    assert.equal(doc.managed, false);
    assert.doesNotMatch(JSON.stringify(doc), /private|objective|relationship|alternate|purchasing/i);
  }
  const read = { op: "read", uuid: docs[2].uuid };
  const person = journal.pages.get("person");
  person.flags[MEJ]["sheet-settings"] = { tabs: { description: { shown: false } } };
  assert.equal((await run(read)).code, "denied");
  delete person.flags[MEJ]["sheet-settings"];
  prefs["sheet-settings"].person = { tabs: { description: { shown: false } } };
  assert.equal((await run(read)).code, "denied");
  prefs["sheet-settings"] = {};
  prefs["allow-player"] = false;
  assert.equal((await run(read)).code, "denied");
  assert.equal((await run({ op: "read", uuid: page.uuid })).doc.name, page.name);
  prefs["allow-player"] = true;
  game.modules.get(MEJ).active = false;
  assert.equal((await run(read)).code, "denied");
  assert.equal((await run({ op: "read", uuid: page.uuid })).doc.name, page.name);
});

test("Monk's parent metadata cannot expose special pages or leave converted handouts writable", async () => {
  const { game, run, page, journal, controls, writes } = fixture(gm);
  monk(game);
  const read = { op: "read", uuid: page.uuid };
  journal.flags = { [MEJ]: { pagetype: "shop" } };
  assert.equal((await run(read)).code, "denied");
  journal.flags[MEJ].pagetype = "place";
  const place = (await run(read)).doc;
  assert.equal(place.subtype, "place");
  assert.equal(place.secret, "");
  page.flags = { [MEJ]: { type: "loot" } };
  assert.equal((await run(read)).code, "denied");

  const created = run(draft);
  controls.at(-1).choose("publish");
  const { uuid, revision } = await created;
  const handout = game.journal.at(-1).pages[0];
  assert.equal(handout.type, "text");
  assert.equal((await run({ op: "read", uuid })).doc.managed, true);
  handout.flags[MEJ] = { type: "event" };
  assert.equal((await run({ op: "read", uuid })).doc.managed, false);
  assert.equal((await run({ ...draft, uuid, revision })).code, "denied");
  assert.equal(writes.length, 1);
  const other = run(draft);
  controls.at(-1).choose("publish");
  assert.equal((await other).op, "published");
  assert.equal(writes[1].pages[0].type, "text");
  assert.equal(writes[1].flags[MEJ], undefined);
});
