// Synthetic Foundry documents shared by the unit and module-to-relay tests.
import assert from "node:assert/strict";
import { Library } from "../module/library.mjs";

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
  tagName, childNodes, getAttributeNames: () => Object.keys(attrs), getAttribute: key => attrs[key] ?? null,
  classList: { contains: key => (attrs.class ?? "").split(" ").includes(key) }
});
function fixture(user = player, worldId = "islands") {
  const world = { id: worldId };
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
  let nextDialog = Promise.withResolvers();
  class DialogV2 {
    constructor(opts) { this.options = opts; }
    addEventListener(name, callback) { this[name + "Event"] = callback; }
    async render() {
      controls.push(this);
      nextDialog.resolve(this);
      nextDialog = Promise.withResolvers();
    }
    async close() { this.closeEvent(); }
    choose(action) { this.options.buttons.find(btn => btn.action === action).callback(); }
  }
  async function create(data) {
    writes.push(data);
    const suffix = game.journal.length > 1 ? game.journal.length : "";
    const entry = documentOf("JournalEntry.handouts" + suffix, data.name, 2, { flags: data.flags, ownership: data.ownership });
    const published = documentOf(entry.uuid + ".JournalEntryPage.page", "", 0, {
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
      return { content: { textContent: "Public text", childNodes: [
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
  async function run(request, rich = 1, envelope = {}) {
    sent.length = 0;
    await library.handle({ session: "desktop", request, rich, ...envelope });
    return sent.length ? JSON.parse(sent.map(packet => packet.chunk).join("")) : undefined;
  }
  // Updates await a revision digest before opening the dialog. Subscribe before
  // dispatch so an immediate render or an early rejection is also observed.
  async function openReview(request) {
    const rendered = nextDialog.promise;
    const result = run(request);
    const dialog = await Promise.race([rendered, result]);
    assert.ok(dialog instanceof DialogV2, "Publication ended before opening a review dialog");
    return { dialog, result };
  }
  return { library, controls, writes, game, page, journal, hidden, scene, socket, run, openReview };
}

function markup(...childNodes) {
  let content;
  document.createElement = tag => {
    assert.equal(tag, "template");
    return { set innerHTML(value) { content = value; }, content: { childNodes } };
  };
  return () => content;
}

const MEJ = "monks-enhanced-journal";

function monk(game) {
  const prefs = { "allow-player": true, "sheet-settings": {} };
  game.modules = new Map([[MEJ, { active: true }]]);
  game.settings = { get: (module, key) => module === MEJ ? prefs[key] : undefined };
  return prefs;
}

export { player, gm, fixture, markup, documentOf, element, leaf, MEJ, monk };
