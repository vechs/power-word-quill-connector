import test from "node:test";
import assert from "node:assert/strict";
import { journalBody, journalCoverage } from "../module/library.mjs";
import { gm, fixture, markup, documentOf, element, leaf, MEJ, monk } from "./library-fixture.mjs";

test("inert journal extraction drops unsupported wrappers, hidden text and inline enrichers", () => {
  fixture();
  assert.deepEqual(journalBody("body", false), { text: "Public text", secret: "" });
  assert.deepEqual(journalBody("body", true), { text: "Public text", secret: "Private" });
});

test("GM snapshot responses omit hidden content, targets, permissions and controls before leaving Foundry", async () => {
  const { page, run, scene, writes, openReview } = fixture(gm);
  const snapshot = request => run(request, 1, { sync: 1, snapshot: 1 });
  const read = { op: "read", uuid: page.uuid };
  markup(element("P", [leaf("A map of @UUID[Item.key]"), element("A", [leaf("Compass")],
    { "data-uuid": "Actor.sailor.Item.compass" }), element("A", [leaf("the bay")],
    { href: "https://example.org/private" })]), element("SECTION", [leaf("Hidden")], { class: "secret" }));
  const live = (await run(read, 1, { sync: 1 })).doc;
  assert.equal(live.secret, "Hidden");
  assert.match(live.text, /Copper key/);
  const { doc } = await snapshot(read);
  assert.equal(doc.revision, live.revision);
  assert.equal(doc.text, "A map of the bay");
  assert.equal(doc.secret, "");
  assert.equal(doc.access, "observer");
  assert.deepEqual(doc.links, []);
  assert.doesNotMatch(JSON.stringify(doc), /Hidden|Copper|Compass|Item\.key|Actor\.sailor|https:|href/);
  const { dialog, result } = await openReview(draft);
  dialog.choose("publish");
  const { uuid, revision } = await result;
  const copy = (await snapshot({ op: "read", uuid })).doc;
  assert.equal(copy.revision, revision);
  assert.equal(copy.managed, false);
  assert.deepEqual(copy.audience, []);
  const denied = { op: "error", code: "denied" };
  assert.deepEqual(await snapshot({ op: "read", uuid: scene.uuid }), denied);
  assert.deepEqual(await snapshot(draft), denied);
  assert.deepEqual(await run(read, 1, { snapshot: 1 }), denied);
  assert.equal(writes.length, 1);
});

test("syncing a single child uses keyed lookups and rechecks the parent on every read", async () => {
  const { page, game, run, journal } = fixture();
  const actor = game.actors[0], item = actor.items[0];
  const read = child => run({ op: "read", uuid: child.uuid }, 1, { sync: 1, snapshot: 1 });
  for (const [parent, child, key] of [[journal, page, "pages"], [actor, item, "items"]]) {
    let checks = 0;
    parent[key] = {
      get(id) { checks++; assert.equal(id, child.id); return child; },
      [Symbol.iterator]() { assert.fail("Scanned all siblings"); }
    };
    for (let i = 0; i < 10; i++) {
      const { doc } = await read(child);
      assert.equal(doc.uuid, child.uuid);
      assert.deepEqual(doc.links, []);
    }
    assert.equal(checks, 20); // before projection and again after the revision digest
    const pending = read(child);
    parent.visible = false;
    assert.deepEqual(await pending, { op: "error", code: "denied" });
    assert.deepEqual(await read(child), { op: "error", code: "denied" });
    assert.equal(checks, 21);
  }
});

test("opt-in formatted reads preserve inline styles, list depth, rules, headings and table structure", async () => {
  const { page, run } = fixture();
  markup(
    element("H2", [leaf("The\u00a0Crossing")]),
    element("P", [element("EM", [leaf("A "), element("STRONG", [leaf("storm")])]),
      leaf(" arrives "), element("SPAN", [leaf("tonight")], { style: "text-decoration: underline;" }), leaf(".")]),
    element("HR", []),
    element("OL", [element("LI", [leaf("East"), element("UL", [element("LI", [leaf("Bridge")])])]),
      element("LI", [leaf("West")])], { start: "3" }),
    element("BLOCKQUOTE", [element("P", [element("S", [leaf("North")]), leaf(" "), element("CODE", [leaf("South")])])]),
    element("TABLE", [element("THEAD", [element("TR", [element("TH", [leaf("Route")]), element("TH", [])])]),
      element("TBODY", [element("TR", [element("TD", [leaf("River")], { "data-colwidth": "50" }),
        element("TD", [leaf("One"), element("BR", []), leaf("Two")])])])], { style: "border-collapse: collapse; width:100%;" })
  );
  const read = { op: "read", uuid: page.uuid };
  const { doc } = await run(read);
  assert.deepEqual(doc.blocks, [
    { kind: "heading", level: 2, runs: [{ text: "The Crossing" }] },
    { kind: "paragraph", runs: [{ text: "A ", italic: true }, { text: "storm", italic: true, bold: true },
      { text: " arrives " }, { text: "tonight", underline: true }, { text: "." }] },
    { kind: "rule" },
    { kind: "number", number: 3, level: 0, runs: [{ text: "East" }] },
    { kind: "bullet", level: 1, runs: [{ text: "Bridge" }] },
    { kind: "number", number: 4, level: 0, runs: [{ text: "West" }] },
    { kind: "quote", runs: [{ text: "North", strike: true }, { text: " " }, { text: "South", code: true }] },
    { kind: "table", rows: [
      [{ header: true, runs: [{ text: "Route" }] }, { header: true, runs: [] }],
      [{ runs: [{ text: "River" }] }, { runs: [{ text: "One" }, { text: "\nTwo" }] }]
    ] }
  ]);
  assert.equal(doc.text, "The Crossing\nA storm arrives tonight.\nEast\nBridge\nWest\nNorth South\nRoute\nRiver\nOne\nTwo");
  const legacy = (await run(read, null)).doc;
  assert.equal(legacy.blocks, undefined);
  assert.equal(legacy.text, doc.text);
  assert.ok((await run({ op: "list" })).docs.every(row => !row.blocks && !row.details));
});

test("links keep surrounding prose and recheck the target, carrier and module permissions on every read", async () => {
  const { game, run, page, journal } = fixture();
  const prefs = monk(game);
  const person = documentOf("JournalEntry.book.JournalEntryPage.friend", "Guide", 2,
    { type: "text", text: { content: "Guide" }, flags: { [MEJ]: { type: "person" } }, parent: journal });
  journal.pages.push(person);
  markup(element("P", [
    leaf("Bring @UUID[Actor.sailor.Item.compass]{a compass} and @UUID[Item.key]. "),
    element("A", [leaf("Meet")], { "data-uuid": person.uuid, class: "content-link" }),
    leaf(" @UUID[Compendium.anonymous.pack.Item.id]{Somebody}. "),
    leaf("Avoid @UUID[Actor.sailor.Item.private]{Undiscovered} @UUID[Item.hint]{Limited} @UUID[Missing.item]{Unknown} "),
    leaf("@Check[dc:19]{DC 19} [[1d20]] @Damage[1d6[fire]] at dusk."),
    leaf(" Read @UUID[JournalEntry.book#top]{the log}.")
  ]));
  const read = { op: "read", uuid: page.uuid };
  const { doc } = await run(read);
  assert.equal(doc.text, "Bring a compass and Copper key. Meet Somebody. Avoid at dusk. Read the log.");
  const links = doc.blocks[0].runs.filter(r => r.uuid || r.link);
  assert.deepEqual(links, [
    { text: "a compass", uuid: "Actor.sailor.Item.compass" },
    { text: "Copper key", uuid: "Item.key" },
    { text: "Meet", uuid: person.uuid },
    { text: "Somebody", link: true },
    { text: "the log", uuid: page.uuid }
  ]);
  assert.doesNotMatch(JSON.stringify(doc), /anonymous|private|Undiscovered|Limited|Unknown|Check|DC 19|1d20|1d6/);
  game.actors[0].visible = false;
  prefs["allow-player"] = false;
  game.items[0].system = { identified: false };
  assert.doesNotMatch(JSON.stringify(await run(read)), /compass|Copper|Meet|friend|Item\.key/);
});

test("rich projections never include secrets, inline attributes, private URLs or active markup", async () => {
  const { page, run } = fixture(gm);
  const href = "https://manual.example/guide#basics";
  markup(
    element("A", [leaf("Manual")], { href, target: "_blank", title: "Private" }),
    ...["http://manual.example", "javascript:attack()", "https://127.0.0.1/", "https://localhost/",
      "https://user:password@manual.example", "https://manual.example/?token=secret", "https://internal.lan", "https://manual.example:0"]
      .map(href => element("A", [leaf("Invalid")], { href })),
    element("SECTION", [element("H2", [leaf("Secret")])], { class: "secret" }),
    element("P", [leaf("Hidden")], { style: "font-weight:bold; opacity:0" }),
    element("DIV", [leaf("Hidden")], { class: "gm-only" }),
    element("A", [leaf("Hidden")], { href, onclick: "run()" }),
    element("P", [leaf("Hidden")], { "data-visibility": "gm" })
  );
  const { doc } = await run({ op: "read", uuid: page.uuid });
  assert.equal(doc.secret, "Secret");
  assert.equal(doc.text, "Manual");
  assert.deepEqual(doc.blocks, [{ kind: "paragraph", runs: [{ text: "Manual", href }] }]);
});

test("rich item reads project identified descriptions and a small set of public display fields only", async () => {
  const { game, run } = fixture();
  const item = game.actors[0].items[0];
  item.type = "equipment";
  item.flags = { private: "A note" };
  item.system = {
    description: { value: "<p>Find north</p>", gm: "Hidden", unidentified: "False" },
    level: { value: 4 }, traits: { rarity: "rare", value: ["magical", "water"] },
    price: { value: { gp: 10, sp: 2, notes: "Private" } }, quantity: 1, bulk: { value: 0.1 },
    rules: [{ name: "Private" }], formula: "[[1d20]]", notes: "Private", category: "<script>"
  };
  const input = markup(element("P", [leaf("Find "), element("B", [leaf("north")])]),
    element("SECTION", [leaf("Hidden")], { class: "secret" }));
  const read = { op: "read", uuid: item.uuid };
  const { doc } = await run(read);
  assert.equal(input(), item.system.description.value);
  assert.equal(doc.text, "Find north");
  assert.deepEqual(doc.blocks, [{ kind: "paragraph", runs: [{ text: "Find " }, { text: "north", bold: true }] }]);
  assert.deepEqual(Object.fromEntries(doc.details.map(d => [d.label, d.value])), {
    Type: "equipment", Level: "4", Rarity: "rare", Traits: "magical, water", Quantity: "1", Bulk: "0.1", Price: "10 gp, 2 sp"
  });
  assert.doesNotMatch(JSON.stringify(doc), /private|hidden|false description|1d20|script|<p>/i);
  const legacy = (await run(read, null)).doc;
  assert.equal(legacy.text, "Sailor");
  assert.equal(legacy.details, undefined);
  assert.equal(legacy.blocks, undefined);
  item.system.identification = { status: "unidentified" };
  assert.equal((await run(read)).code, "denied");
  item.system.identification.status = "identified";
  game.actors[0].visible = false;
  assert.equal((await run(read)).code, "denied");
  game.items[0].system = { description: "Description", price: { value: 3, denomination: "sp" } };
  const world = (await run({ op: "read", uuid: "Item.key" })).doc;
  assert.equal(input(), "Description");
  assert.deepEqual(world.details, [{ label: "Price", value: "3 sp" }]);
});

test("layout limits degrade to plain text without dropping the end of the document", () => {
  fixture();
  for (const node of [
    element("DIV", Array.from({ length: 2049 }, () => element("P", [leaf("Line")]))),
    element("P", Array.from({ length: 1025 }, () => element("B", [leaf("Z")]))),
    element("TABLE", [element("TR", Array.from({ length: 25 }, () => element("TD", [leaf("Cell")])))]),
    element("TABLE", Array.from({ length: 257 }, () => element("TR", [element("TD", [leaf("Cell")])])))
  ]) {
    markup(node, element("P", [leaf("Last")]));
    const doc = journalBody("Content", false, true);
    assert.equal(doc.blocks, undefined);
    assert.ok(doc.text.endsWith("\nLast"));
  }
});

test("a read retains plain text if sending the layout too would exceed four MiB", async () => {
  const { page, run } = fixture();
  const paragraph = "Voice ".repeat(360000).trim();
  markup(element("P", [leaf(paragraph)]));
  const { doc } = await run({ op: "read", uuid: page.uuid });
  assert.equal(doc.blocks, undefined);
  assert.equal(doc.text.length, paragraph.length);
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

test("GM review escapes input, publishes explicit ownership and revokes former recipients on update", async () => {
  const { run, openReview, page, controls, writes } = fixture(gm);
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
  const { dialog, result } = await openReview({ ...draft, uuid, revision, audience: [] });
  assert.equal(controls.length, 3);
  assert.match(dialog.options.content, /Visibility will change/);
  assert.match(dialog.options.content, /In Foundry.*Robin \(reader\).*Proposed handout.*GM only/s);
  dialog.choose("publish");
  assert.equal((await result).op, "published");
  assert.deepEqual(writes[1].ownership, { default: 0, "-=reader": null });
  assert.equal((await run({ ...draft, uuid, revision })).code, "conflict");
});

test("a write receipt must still match the approved page and audience after Foundry hooks", async () => {
  for (const mutation of ["edited", "removed", "audience", "wrong parent", "duplicate", "in flight"]) {
    const { run, game, controls, writes } = fixture(gm);
    const api = foundry.documents.JournalEntry;
    const create = api.create;
    api.create = async data => {
      const entry = await create(data);
      const page = entry.pages[0];
      if (mutation === "edited") page.name = "Edited";
      if (mutation === "removed") game.journal.pop();
      if (mutation === "audience") page.ownership = { default: 2 };
      if (mutation === "wrong parent") page.parent = game.journal[0];
      if (mutation === "duplicate") entry.pages.push(page);
      if (mutation === "in flight") {
        const get = entry.pages.get;
        entry.pages.get = id => {
          // After dispatch, while the final revision digest is pending.
          queueMicrotask(() => { page.text.content = "<p>Edited</p>"; });
          return get(id);
        };
      }
      return entry;
    };
    const pending = run(draft);
    controls.at(-1).choose("publish");
    assert.deepEqual(await pending, { op: "error", code: "conflict" }, mutation);
    assert.equal(writes.length, 1);
  }
});

test("adding a managed handout never treats a sibling as the new page", async () => {
  const { run, game, controls, writes } = fixture(gm);
  const first = run(draft);
  controls.at(-1).choose("publish");
  const original = await first;
  const entry = game.journal.at(-1);
  const sibling = entry.pages[0];
  entry.createEmbeddedDocuments = async () => [sibling];
  const duplicate = run(draft);
  controls.at(-1).choose("publish");
  assert.deepEqual(await duplicate, { op: "error", code: "conflict" });
  entry.createEmbeddedDocuments = async (kind, [data]) => {
    assert.equal(kind, "JournalEntryPage");
    const page = documentOf(entry.uuid + ".JournalEntryPage.new", "", 2, { ...data, parent: entry });
    entry.pages.push(page);
    return [page];
  };
  const second = run({ ...draft, name: "Other handout" });
  controls.at(-1).choose("publish");
  const added = await second;
  assert.equal(added.op, "published");
  assert.notEqual(added.uuid, original.uuid);
  assert.equal((await run({ op: "read", uuid: original.uuid })).doc.revision, original.revision);
  assert.equal(writes.length, 1);
});

test("the review compares inert before and after text and pins both audiences", async () => {
  const { openReview, game, writes } = fixture(gm);
  const creating = await openReview(draft);
  creating.dialog.choose("publish");
  const { uuid, revision } = await creating.result;
  const user = { ...game.users[0] };
  game.users[0] = user;
  document.createElement = tag => {
    assert.equal(tag, "template");
    return { content: { textContent: "Harbour <script> & tide" } };
  };
  const { dialog, result } = await openReview({ ...draft, uuid, revision, text: "Next <action>", audience: ["*"] });
  const content = dialog.options.content;
  assert.match(content, /Harbour &lt;script&gt; &amp; tide.*Next &lt;action&gt;/s);
  assert.doesNotMatch(content, /<script>|<action>/);
  assert.match(content, /All players, including future players/);
  user.name = "Different reader";
  dialog.choose("publish");
  assert.equal((await result).code, "conflict");
  assert.equal(writes.length, 1);
});

test("cancelled, disconnected or stale reviews never write", async () => {
  const { run, openReview, library, controls, writes, game } = fixture(gm);
  const creating = run(draft);
  controls.at(-1).choose("publish");
  const { uuid, revision } = await creating;
  const { dialog, result } = await openReview({ ...draft, uuid, revision });
  assert.equal(controls.length, 2);
  game.journal.at(-1).pages[0].text.content = "<p>A native edit</p>";
  dialog.choose("publish");
  assert.equal((await result).code, "conflict");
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
    assert.deepEqual(doc.blocks, [{ kind: "paragraph", runs: [{ text: "Public " }, { text: "text", bold: true }] }]);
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
  // The synthetic create call initially shares the parent's flags object.
  handout.flags = { ...handout.flags, [MEJ]: { appendix: false } };
  const native = (await run({ op: "read", uuid })).doc;
  assert.equal(native.subtype, undefined);
  assert.equal(native.managed, false);
  assert.equal((await run({ ...draft, uuid, revision:native.revision })).code, "denied");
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

test("native books with an empty opening page and appendix metadata work without enhanced sheets", async () => {
  const { game, journal, run } = fixture();
  journal.flags = { [MEJ]: { pagetype: "text", img: "private.webp" } };
  const pages = Array.from({ length: 6 }, (_, i) => documentOf(
    journal.uuid + ".JournalEntryPage.part" + i, "Part " + i, 2, {
      parent: journal, type: "text", sort: i * 100000,
      ownership: { default: -1 }, getUserLevel: () => -1,
      text: i ? { format: 1, content: "Chapter " + i } : { format: 1 },
      flags: i ? { [MEJ]: { appendix: false } } : {}
    }));
  journal.pages.splice(0, journal.pages.length, ...pages.slice().reverse());
  const list = async () => (await run({op:"list"})).docs.filter(row => row.kind === "journal");
  const rows = await list();
  assert.deepEqual(rows.map(row => row.uuid), pages.map(page => page.uuid));
  assert.ok(rows.every(row => !row.subtype && !row.managed));
  assert.equal(journalCoverage().text, 6);
  const input = markup(element("P", [leaf("Story")]));
  for (const [i, page] of pages.entries()) {
    const {doc} = await run({op:"read", uuid:page.uuid});
    assert.equal(doc.text, i ? "Story" : "");
    if (i) assert.equal(input(), page.text.content);
  }
  monk(game)["allow-player"] = false;
  assert.deepEqual(await list(), rows);
  const read = {op:"read", uuid:pages[1].uuid};
  assert.equal((await run(read, 1, {sync:1, snapshot:1})).doc.text, "Story");
  pages[1].ownership.reader = 0;
  assert.equal((await run(read)).code, "denied");
  assert.equal((await list()).length, 5);
  assert.equal((await run({op:"read", uuid:pages[2].uuid})).doc.text, "Story");
});

test("appendix metadata never turns special sheets or unknown flags into native content", async () => {
  const { game, page, journal, run } = fixture();
  const read = {op:"read", uuid:page.uuid};
  for (const extra of [{type:"person"}, {"sheet-settings":{}}, {unknown:true}, {appendix:"false"}]) {
    page.flags = { [MEJ]: { appendix:false, ...extra } };
    assert.equal((await run(read)).code, "denied");
  }
  page.flags = { [MEJ]: { appendix:false }, core:{sheetClass:"monks-enhanced-journal.PersonSheet"} };
  assert.equal((await run(read)).code, "denied");
  delete page.flags.core;
  journal.flags = { [MEJ]: { type:"person" } };
  assert.equal((await run(read)).code, "denied");
  const prefs = monk(game);
  assert.equal((await run(read)).doc.subtype, "person");
  prefs["sheet-settings"].person = { tabs:{description:{shown:false}} };
  assert.equal((await run(read)).code, "denied");
});

test("pasted paragraph spacing and fonts preserve prose without trusting hidden content", () => {
  fixture();
  const paragraph = {dir:"ltr", style:"line-height:1.38;margin-top:0pt;margin-bottom:0pt"};
  const font = {style:"font-family:Arial,sans-serif"};
  markup(element("P", [
    element("SPAN", [leaf("A ship "), element("STRONG", [leaf("arrives")])], font),
    element("BR", []), leaf("At dawn.")
  ], paragraph),
  element("P", [leaf("Hidden")], {...paragraph, style:paragraph.style + ";display:none"}),
  element("SPAN", [leaf("Hidden")], {style:font.style + ";opacity:0"}),
  element("P", [leaf("Hidden")], {style:"line-height:0"}),
  element("SECTION", [element("P", [leaf("GM only")], paragraph)], {class:"secret"}));
  const result = journalBody("body", false, true);
  assert.equal(result.text, "A ship arrives\nAt dawn.");
  assert.deepEqual(result.blocks[0].runs, [{text:"A ship "}, {text:"arrives", bold:true}]);
  assert.equal(result.secret, "");
  assert.equal(journalBody("body", true).secret, "GM only");
});

test("world journals preserve page order and independently authorise every read", async () => {
  const { journal, page, run } = fixture();
  page.sort = 30;
  const first = documentOf(journal.uuid + ".JournalEntryPage.prologue", "Prelude", 2,
    { sort: 20, parent: journal, type: "text", text: { content: "Visible" }, ownership: { default: -1 } });
  journal.pages.push(first);
  const books = (await run({ op: "list" })).docs.filter(row => row.kind === "journal");
  assert.deepEqual(books.map(row => row.uuid), [first.uuid, page.uuid]);
  assert.equal((await run({ op: "read", uuid: first.uuid })).doc.text, "Public text");
  first.ownership.reader = 0;
  assert.equal((await run({ op: "read", uuid: first.uuid })).code, "denied");
  assert.equal((await run({ op: "read", uuid: page.uuid })).doc.uuid, page.uuid);
});

test("live reads recheck the book, page, actor and permitted inventory after hashing", async () => {
  for (const revoke of [
    ({ journal }) => { journal.visible = false; },
    ({ page }) => { page.ownership.reader = 0; },
    ({ journal, page }) => { journal.pages[0] = { ...page }; },
    ({ game, journal }) => { game.journal[0] = { ...journal }; }
  ]) {
    const state = fixture();
    const pending = state.run({ op: "read", uuid: state.page.uuid });
    revoke(state);
    assert.deepEqual(await pending, { op: "error", code: "denied" });
  }
  for (const revoke of [
    actor => { actor.visible = false; },
    actor => { actor.items[0].visible = false; },
    actor => { actor.items[0].name = "Hidden"; }
  ]) {
    const { game, run } = fixture();
    const actor = game.actors[0];
    const pending = run({ op: "read", uuid: actor.uuid });
    revoke(actor);
    assert.deepEqual(await pending, { op: "error", code: "denied" });
  }
});

test("actor values are numeric, owned, live and negotiated", async () => {
  const { game, run } = fixture();
  const actor = game.actors[0], read = { op: "read", uuid: actor.uuid };
  actor.system = { attributes: { hp: { value: 21, max: 30 }, ac: 16, speed: "Secret" },
    details: { level: { value: 5 }, biography: "Private" }, abilities: { str: { mod: -2 } } };
  assert.equal((await run(read, 1, { layout: 1 })).doc.details, undefined);
  actor.testUserPermission = () => true;
  // A temporary effective Owner permission cannot override persistent Observer.
  assert.equal((await run(read, 1, { layout: 1 })).doc.details, undefined);
  actor.getUserLevel = () => 3;
  assert.equal((await run(read)).doc.details, undefined);
  const live = await run(read, 1, { layout: 1 });
  assert.deepEqual(live.doc.details.map(d => d.value), ["5", "21 / 30", "16", "-2"]);
  assert.doesNotMatch(JSON.stringify(live), /Secret|Private/);
  assert.equal((await run(read, 1, { sync: 1, layout: 1, snapshot: 1 })).doc.details, undefined);
  const pending = run(read, 1, { layout: 1 });
  actor.getUserLevel = () => 2;
  assert.equal((await pending).code, "denied");
});

test("scene preview is GM-only, explicit and rechecks access after rendering", async () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+nRi0AAAAASUVORK5CYII=";
  const request = { op: "read", uuid: "Scene.island" };
  const player = fixture();
  let renders = 0;
  const render = async ({ format, width, height }) => {
    renders++;
    assert.equal(format, "image/png");
    assert.equal(width / height, 4);
    return { thumb: "data:image/png;base64," + png };
  };
  player.scene.createThumbnail = render;
  assert.equal((await player.run(request, 1, { layout: 1 })).doc.map, undefined);
  const { run, scene } = fixture(gm);
  scene.createThumbnail = render;
  scene.tiles = [{texture:{src:"modules/example/paid.webp"}}];
  assert.equal((await run(request, 1, {layout:1})).doc.map, undefined);
  scene.tiles = [];
  assert.equal((await run(request)).doc.map, undefined);
  await run({ op: "list" }, 1, { layout: 1 });
  assert.equal(renders, 0);
  assert.equal((await run(request, 1, { layout: 1 })).doc.map, png);
  assert.equal(renders, 1);
  scene.createThumbnail = async options => { scene.visible = false; return render(options); };
  assert.equal((await run(request, 1, { layout: 1 })).code, "denied");
});

test("a GM selects one available scene level, including its own pins, without changing the canvas", async () => {
  const envelope = { layout: 1, levels: 1, sync: 1 };
  const request = { op: "read", uuid: "Scene.island" };
  const denied = { op: "error", code: "denied" };
  const player = fixture();
  player.scene.availableLevels = new Set();
  player.scene.createThumbnail = () => assert.fail("attempted player render");
  assert.deepEqual(await player.run({ ...request, level: "quay" }, 1, envelope), denied);
  const visible = (await player.run(request, 1, envelope)).doc;
  assert.equal(visible.levels, undefined);
  assert.equal(visible.level, undefined);
  assert.equal(visible.map, undefined);
  assert.equal(visible.pins.length, 1);

  const { scene, run } = fixture(gm);
  const quay = { parent: scene, name: "Quay", id: "quay" };
  const attic = { parent: scene, name: "Attic", id: "attic" };
  const cellar = { parent: scene, name: "Private cellar", id: "cellar" };
  scene.initialLevel = quay;
  scene.levels = new Map([quay, attic, cellar].map(l => [l.id, l]));
  scene.availableLevels = new Set([quay, attic]);
  scene.notes = [null, new Set(["quay"]), new Set([attic]), new Set(["cellar"])]
    .map((levels, i) => ({ ...scene.notes[0], x: 50 + i * 80, levels }));
  const renders = [];
  scene.createThumbnail = async ({ level }) => {
    renders.push(level?.id);
    return { thumb: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+nRi0AAAAASUVORK5CYII=" };
  };
  await run({ op: "list" }, 1, envelope);
  assert.deepEqual(renders, []);
  const first = (await run(request, 1, envelope)).doc;
  assert.deepEqual(first.levels, [{ name: "Quay", id: "quay" }, { name: "Attic", id: "attic" }]);
  assert.equal(first.level, "quay");
  assert.deepEqual(first.pins.map(pin => pin.x), [0, 0.1]);
  const next = { ...request, level: "attic" };
  const second = (await run(next, 1, envelope)).doc;
  assert.equal(second.level, "attic");
  assert.deepEqual(second.pins.map(pin => pin.x), [0, 0.2]);
  assert.equal(scene.initialLevel, quay);
  assert.deepEqual(await run({ ...next, level: "cellar" }, 1, envelope), denied);
  assert.deepEqual(await run(next, 1, { layout: 1 }), denied);
  assert.deepEqual(await run(next, 1, { ...envelope, snapshot: 1 }), denied);
  assert.deepEqual(renders, ["quay", "attic"]);
  const older = (await run(request, 1, { layout: 1 })).doc;
  assert.equal(older.level, undefined);
  assert.equal(older.levels, undefined);
  const pending = run(next, 1, envelope);
  scene.availableLevels.delete(attic);
  assert.deepEqual(await pending, denied);
  scene.availableLevels.clear();
  const deniedArtwork = (await run(request, 1, envelope)).doc;
  assert.equal(deniedArtwork.map, undefined);
  assert.equal(deniedArtwork.levels, undefined);
});

test("system stat adapters are numeric and limited to the appropriate game and grant", async () => {
  const { game, run } = fixture();
  const item = game.items[0], actor = game.actors[0];
  const read = async doc => (await run({ op: "read", uuid: doc.uuid }, 1, { layout: 1 })).doc;
  const values = async doc => Object.fromEntries((await read(doc)).details.map(d => [d.label, d.value]));
  item.system = { range: { value: 20, long: 60, reach: 5, units: "ft" }, armor: { value: 15 },
    hp: { value: 10, max: 20 }, hardness: 5, actions: { value: 2 }, description: { gm: "Private" } };
  actor.system = { attributes: { prof: 3, classDC: { value: 18 }, movement: { fly: 30, swim: 0, climb: "Private" } },
    skills: { prc: { passive: 14 } }, resources: { focus: { value: 1, max: 2 } } };
  assert.equal((await read(item)).details, undefined);
  game.system = { id: "dnd5e" };
  assert.deepEqual(await values(item), { Range: "20 / 60 ft", Reach: "5 ft", "Armour class": "15" });
  assert.equal((await read(actor)).details, undefined);
  actor.testUserPermission = () => true;
  actor.getUserLevel = () => 3;
  assert.deepEqual(await values(actor), { Proficiency: "3", "Passive perception": "14", Fly: "30" });
  item.system.range.units = "Private";
  item.system.range.long = "@formula";
  item.system.armor.value = "[[1d20]]";
  assert.deepEqual(await values(item), { Range: "20", Reach: "5" });
  game.system.id = "pf2e";
  assert.deepEqual(await values(item), { Hardness: "5", "Hit points": "10 / 20", Actions: "2" });
  item.system.actions.value = null;
  item.system.actionType = { value:"free" };
  assert.equal((await values(item)).Actions, "◇ Free action");
  item.system.actionType.value = "reaction";
  assert.equal((await values(item)).Actions, "↩︎ Reaction");
  for (const value of ["passive", "action", undefined]) {
    item.system.actionType.value = value;
    assert.equal((await values(item)).Actions, undefined);
  }
  assert.deepEqual(await values(actor), { "Class DC": "18", Focus: "1 / 2" });
  for (const uncertain of [{ identification: {} }, { identified: "unknown" }, { identified: { value: null } }]) {
    Object.assign(item.system, uncertain);
    assert.equal((await run({ op: "read", uuid: item.uuid })).code, "denied");
    assert.ok(!(await run({ op: "list" })).docs.some(row => row.uuid === item.uuid));
    delete item.system.identification;
    delete item.system.identified;
  }
});

test("relative, classic and embedded journal links require a visible target and never execute embeds", async () => {
  const { game, journal, page, hidden, run } = fixture();
  const sibling = documentOf(journal.uuid + ".JournalEntryPage.next", "Ferry", 2,
    { parent: journal, type: "text", text: { content: "Body" } });
  journal.pages.push(sibling);
  const parsed = [];
  foundry.utils = { fromUuidSync(id, { relative }) {
    parsed.push(id);
    assert.equal(relative, page);
    return id === ".next" ? sibling : hidden;
  } };
  markup(element("P", [
    leaf("Read @UUID[.next#arrival], @UUID[.gm]{Secret}, @Actor[sailor] and @Embed[Item.key]. "),
    element("A", [leaf("Island")], { "data-type": "Scene", "data-id": "island" }),
    leaf(" @UUID[.Actor.sailor.Item.private]{Secret} @Embed[Item.key inline]{Private} @Macro[payload]{Execute}"),
    element("A", [leaf("Hidden")], { "data-type": "Item", "data-id": "hint" }),
    element("A", [leaf("Mixed")], { "data-uuid": "Item.key", "data-pack": "other.pack" })
  ]));
  const read = { op: "read", uuid: page.uuid };
  const { doc } = await run(read);
  assert.deepEqual(parsed, [".next", ".gm"]);
  assert.deepEqual(doc.blocks[0].runs.filter(row => row.uuid).map(row => row.uuid),
    [sibling.uuid, "Actor.sailor", "Item.key", "Scene.island"]);
  assert.doesNotMatch(JSON.stringify(doc), /Secret|Private|Execute|Hidden|Mixed/);
  sibling.visible = false;
  game.items[0].system = { identified: false };
  const changed = await run(read);
  assert.doesNotMatch(JSON.stringify(changed), /Ferry|Copper key/);
  parsed.length = 0;
  const copy = await run(read, 1, { sync: 1, snapshot: 1 });
  assert.deepEqual(parsed, []);
  assert.doesNotMatch(JSON.stringify(copy.doc.blocks), /uuid|Island|Sailor/);
});

test("captions and definition lists render without images, embedded media or hidden wrappers", () => {
  fixture();
  markup(element("FIGURE", [element("IMG", [], { src: "https://invalid.test/private" }),
    element("FIGCAPTION", [leaf("View from the pier")])]),
    element("DL", [element("DT", [leaf("Bow")]), element("DD", [leaf("Front of a vessel")])]),
    element("FIGURE", [leaf("Secret")], { class: "gm-only" }));
  assert.deepEqual(journalBody("body", false, true).blocks, [
    { kind: "paragraph", runs: [{ text: "View from the pier", italic: true }] },
    { kind: "paragraph", runs: [{ text: "Bow", bold: true }] },
    { kind: "quote", runs: [{ text: "Front of a vessel" }] }
  ]);
});

test("entry-only map notes open the first readable page in book order and keep explicit denials", async () => {
  const { scene, run, journal, page } = fixture();
  const first = documentOf("JournalEntry.book.JournalEntryPage.first", "Arrival", 2,
    { type: "text", sort: 2, parent: journal });
  page.sort = 3;
  journal.pages.push(first);
  scene.notes[0].pageId = null;
  const list = await run({ op: "list" });
  assert.deepEqual(list.docs.find(d => d.uuid === scene.uuid).links, [first.uuid]);
  const read = () => run({ op: "read", uuid: scene.uuid });
  const { doc } = await read();
  assert.deepEqual(doc.pins, [{ uuid: first.uuid, x: 0.25, y: 0.5 }]);
  assert.equal(doc.text, "Arrival");
  first.visible = false;
  assert.equal((await read()).doc.pins[0].uuid, page.uuid);
  scene.notes[0].pageId = "first";
  assert.deepEqual((await read()).doc.pins, []);
  scene.notes[0].pageId = null;
  const pending = read();
  scene.notes[0].object.isVisible = false;
  assert.equal((await pending).code, "denied");
  assert.equal((await read()).doc.text, "");
});

test("item reads recheck holders, identification and replacement after revision hashing", async () => {
  for (const user of [gm, undefined]) {
    for (const change of [
      (actor, item) => { item.visible = false; },
      actor => { actor.visible = false; },
      actor => { actor.name = "Different"; },
      (actor, item) => { item.system.identified = false; },
      (actor, item) => { item._stats.modifiedTime++; },
      (actor, item) => { actor.items[0] = { ...item }; },
      (actor, item, game) => { game.actors[0] = { ...actor }; },
    ]) {
      const { game, run } = fixture(user);
      const actor = game.actors[0], item = actor.items[0];
      item.system = { identified: true, quantity: 4 };
      item._stats = { modifiedTime: 1 };
      const request = { op: "read", uuid: item.uuid };
      assert.ok((await run(request)).doc.details.length);
      const pending = run(request);
      change(actor, item, game);
      assert.deepEqual(await pending, { op: "error", code: "denied" });
    }
    const { game, run } = fixture(user);
    const pending = run({ op: "read", uuid: "Item.key" });
    game.items.length = 0;
    assert.equal((await pending).code, "denied");
  }
});

test("v14 journal categories order authorised pages and inherit only permanent access", async () => {
  const { journal, page, run } = fixture();
  journal.categories = [{id:"end", sort:20}, {id:"start", sort:10}];
  const add = (name, category, sort, options = {}) => {
    const child = documentOf(journal.uuid + ".JournalEntryPage." + name, name, 2,
      {parent:journal, type:"text", text:{content:"Letter"}, category, sort, ...options});
    journal.pages.push(child);
    return child;
  };
  add("Second", "end", 1);
  const inherited = {ownership:{default:-1}, getUserLevel:() => -1};
  const first = add("First", "start", 20, inherited);
  add("Denied", "start", 10, {...inherited, ownership:{default:-1,reader:0}});
  add("Temporary", "start", 5, {...inherited, getUserLevel:() => 0});
  add("Hidden", "start", 0, {...inherited, testUserPermission:() => false});
  const list = async () => (await run({op:"list"})).docs.filter(d => d.kind === "journal").map(d => d.name);
  assert.deepEqual(await list(), ["First", "Second", page.name]);
  assert.equal((await run({op:"read",uuid:first.uuid})).doc.name, "First");
  journal.getUserLevel = () => 0;
  assert.deepEqual(await list(), []);
  assert.equal((await run({op:"read",uuid:first.uuid})).code, "denied");
});

test("mixed Adventure Books keep every readable media page without exporting assets", async () => {
  const { journal, run, page } = fixture();
  journal.flags = { [MEJ]: { pagetype: "image", img: "Private" } };
  for (const type of ["image", "pdf", "video", "unknown"]) {
    journal.pages.push(documentOf(journal.uuid + ".JournalEntryPage." + type, type, 2, {
      type, src: "https://example.org/private.webp", parent: journal, text: {content: "Private"},
      image: {caption:"Private"}, sort:2
    }));
  }
  const names = async () => (await run({op:"list"})).docs.filter(d => d.kind === "journal").map(d => d.name);
  assert.deepEqual(await names(), [page.name, "image", "pdf", "video"]);
  for (const media of journal.pages.slice(-4,-1)) {
    const read = {op:"read",uuid:media.uuid};
    const {doc} = await run(read);
    assert.match(doc.text, /Open in Foundry/);
    assert.deepEqual(doc.blocks[0].runs, [{text:doc.text}]);
    assert.doesNotMatch(JSON.stringify(doc), /private|https:|Public text/i);
    media.ownership.reader = 0;
    assert.equal((await run(read)).code, "denied");
  }
  assert.deepEqual(await names(), [page.name]);
  journal.flags[MEJ]["sheet-settings"] = {tabs:{description:{shown:false}}};
  assert.deepEqual(await names(), []);
});


test("local visibility checks count only supported current world pages without reading denied bodies", async () => {
  const { journal, hidden, page, run } = fixture();
  Object.defineProperty(hidden, "text", { get() { assert.fail("denied content"); } });
  hidden.flags = { [MEJ]: { type: "place" } };
  const media = documentOf(journal.uuid + ".JournalEntryPage.map", "Map", 2,
    { type:"image", src:"/private/path", parent:journal });
  journal.pages.push(media, { ...page, parent:{...journal} },
    { ...page, id:"wrong", uuid:"JournalEntry.different.JournalEntryPage.wrong" });
  assert.deepEqual(journalCoverage(), {journals:1, text:1, media:1, enhanced:0});
  const list = await run({op:"list"});
  assert.deepEqual(list.docs.filter(row => row.kind === "journal").map(row => row.uuid), [page.uuid,media.uuid]);
  media.visible = false;
  page.ownership.reader = 0;
  assert.deepEqual(journalCoverage(), {journals:0, text:0, media:0, enhanced:0});
});

test("only allowlisted numeric PF2e and dnd5e metrics reach live projections", async () => {
  const { game, run } = fixture(gm);
  const item = game.items[0], actor = game.actors[0];
  const inspect = async doc => (await run({op:"read", uuid:doc.uuid}, 1, {layout:1})).doc;
  const metrics = async doc => Object.fromEntries((await inspect(doc)).details.map(d => [d.label, d.value]));
  game.system = {id:"pf2e"};
  actor.system = { resources:{heroPoints:{value:1, max:3}}, skills:{
    athletics:{mod:9, note:"Private"}, acrobatics:{mod:"Private"}, stealth:{mod:12, visible:false},
    survival:{mod:-1}, secret:{mod:70}
  } };
  item.type = "weapon";
  item.system = {range:60, reload:{value:1}, acBonus:5, uses:{max:6, spent:2}};
  assert.deepEqual(await metrics(actor), {"Hero points":"1 / 3", Athletics:"9", Survival:"-1"});
  assert.deepEqual(await metrics(item), {Type:"weapon", "Range increment":"60 ft", Reload:"1"});
  item.type = "armor";
  assert.deepEqual(await metrics(item), {Type:"armor", "AC bonus":"5"});
  game.system.id = "dnd5e";
  actor.system = {attributes:{spelldc:14},skills:{ins:{passive:11}, inv:{passive:"Private"}}};
  assert.deepEqual(await metrics(actor), {"Spell save DC":"14", "Passive insight":"11"});
  assert.deepEqual(await metrics(item), {Type:"armor", "Uses left":"4 / 6"});
});

test("moving a pin between permitted levels while rendering invalidates the selected subset", async () => {
  const { scene, run } = fixture(gm);
  const levels = ["deck","hold"].map(id => ({ parent:scene, name:id, id }));
  scene.levels = new Map(levels.map(level => [level.id, level]));
  scene.availableLevels = new Set(levels);
  scene.notes = [{...scene.notes[0], levels:new Set(["deck"])}];
  scene.createThumbnail = async () => {
    scene.notes[0].levels = new Set(["hold"]);
    return {};
  };
  const result = await run({op:"read",uuid:scene.uuid,level:"deck"}, 1, {layout:1,levels:1});
  assert.deepEqual(result, {op:"error",code:"denied"});
});

test("negotiated world categories require a readable page and fresh visible parent category", async () => {
  const { run, journal, page } = fixture();
  const category = { id:"port", parent:journal, name:"Harbour", visible:true };
  journal.categories = Object.assign([category], {get:id => category.id === id ? category : undefined});
  page.category = "port";
  const request = {op:"read",uuid:page.uuid}, caps = {directoryCursor:1};
  assert.equal((await run(request)).doc.category, undefined);
  assert.equal((await run(request, 1, caps)).doc.category, category.name);
  const listing = await run({op:"list"}, 1, caps);
  assert.equal(listing.docs.find(row => row.uuid === page.uuid).category, category.name);
  const stale = run(request,1,caps);
  category.visible = false;
  assert.equal((await stale).code, "denied");
  assert.equal((await run(request,1,caps)).doc.category, undefined);
  category.visible = true;
  category.name = "@UUID[Actor.hidden]";
  assert.equal((await run(request,1,caps)).doc.category, undefined);
  category.name = "Wharf";
  assert.equal((await run(request,1,{...caps,sync:1,snapshot:1})).doc.category, undefined);
});

test("only a negotiated live GM image read can generate a bounded same-world PNG", async t => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+nRi0AAAAASUVORK5CYII=";
  const source = "worlds/islands/art/Chart%20A.png";
  const request = {op:"read",uuid:"JournalEntry.book.JournalEntryPage.page"};
  const caps = {layout:1,journalPreview:1};
  const saved = { location:globalThis.location, bitmap:globalThis.createImageBitmap };
  t.after(() => Object.assign(globalThis, {location:saved.location, createImageBitmap:saved.bitmap}));
  let count = 0, released = 0, oversized = false, revoke;
  const player = fixture();
  Object.assign(player.page, {type:"image", src:source});
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    count++;
    assert.equal(url.href, "https://example.org/" + source);
    assert.equal(opts.credentials, "omit");
    assert.equal(opts.redirect, "error");
    const bytes = Buffer.from(png, "base64");
    if (oversized) bytes.writeUInt32BE(65535,16);
    revoke?.();
    return new Response(bytes, {headers:{"Content-Type":"image/png"}});
  });
  globalThis.location = new URL("https://example.org/game");
  globalThis.createImageBitmap = async () => ({ width:1, height:1, close:() => released++ });
  assert.equal((await player.run(request,1,caps)).doc.map, undefined);
  const { page, run } = fixture(gm);
  t.mock.method(document,"createElement", tag => {
    assert.equal(tag,"canvas");
    return { getContext:() => ({drawImage() {}}), toDataURL:() => "data:image/png;base64," + png };
  });
  Object.assign(page, {type:"image",src:source});
  for (const options of [{layout:1}, {journalPreview:1}, {...caps,snapshot:1,sync:1}]) {
    assert.equal((await run(request,1,options)).doc.map, undefined);
  }
  for (const path of ["https://example.org/file.png", "//remote.example/map.png", "worlds/other/map.png",
      "worlds/islands/../map.png", "worlds/islands/map.svg", "worlds/islands/%2e%2e/map.png",
      "worlds/islands/map.png?token=secret", "data:image/png;base64," + png]) {
    page.src = path;
    assert.equal((await run(request,1,caps)).doc.map, undefined);
  }
  assert.equal(count,0);
  page.src = source;
  const result = await run(request,1,caps);
  assert.equal(result.doc.map, png);
  assert.equal(released,1);
  assert.ok(!JSON.stringify(result).includes(source));
  oversized = true;
  assert.equal((await run(request,1,caps)).doc.map, undefined);
  assert.equal(released,1);
  oversized = false;
  revoke = () => { page.src = "worlds/islands/other.png"; };
  assert.equal((await run(request,1,caps)).code,"denied");
  assert.equal(released,2);
  assert.equal(count,3);
});

test("v14 PF2e movement, defensive equipment, weapon dice and skills stay bounded and permission scoped", async () => {
  const { game, run } = fixture();
  const item = game.items[0], actor = game.actors[0];
  const inspect = async doc => (await run({op:"read", uuid:doc.uuid}, 1, {layout:1})).doc;
  const metrics = async doc => Object.fromEntries((await inspect(doc)).details.map(d => [d.label, d.value]));
  game.system = {id:"pf2e"};
  actor.system = {
    movement:{speeds:{land:{value:30,source:"Private"},fly:{value:20},swim:{value:"Private"}}},
    attributes:{reach:{base:10},wounded:{value:1},shield:{name:"Private",hardness:3,hp:{value:7,max:8}}},
    skills:{arcana:{mod:-2},religion:{mod:8,visible:false},society:{mod:8,lore:true}}
  };
  assert.equal((await inspect(actor)).details, undefined);
  actor.getUserLevel = () => 3;
  actor.testUserPermission = () => true;
  assert.deepEqual(await metrics(actor), {Speed:"30", Fly:"20", Reach:"10", Wounded:"1", "Shield HP":"7",
    "Shield hardness":"3", Arcana:"-2"});
  actor.system.abilities = Object.fromEntries(["str","dex","con","int","wis","cha"].map(k => [k,{mod:2}]));
  actor.system.skills = Object.fromEntries(["athletics", "acrobatics", "stealth", "survival", "medicine",
    "diplomacy","arcana","crafting","deception","intimidation","nature","occultism","performance",
    "religion","society","thievery"].map(k => [k,{mod:3}]));
  const dense = (await inspect(actor)).details;
  assert.ok(dense.length <= 24);
  assert.match(JSON.stringify(dense), /Thievery 3/);
  assert.doesNotMatch(JSON.stringify(dense), /Private/);
  item.type = "weapon";
  item.system = {damage:{dice:2,die:"d8",modifier:-1,persistent:"Private"},runes:{potency:2,striking:1,property:["Private"]}};
  assert.deepEqual(await metrics(item), {Type:"weapon","Weapon dice":"2d8 − 1",Potency:"2",Striking:"1"});
  item.system.damage.die = "[[1d6]]";
  assert.equal((await metrics(item))["Weapon dice"], undefined);
  item.type = "armor";
  item.system = {acBonus:4,dexCap:1,strength:3,checkPenalty:-2,speedPenalty:-5,runes:{resilient:2}};
  assert.deepEqual(await metrics(item), {Type:"armor","AC bonus":"4","Dexterity cap":"1",Strength:"3",
    "Check penalty":"-2","Speed penalty":"-5 ft",Resilient:"2"});
  item.type = "shield";
  item.system = {acBonus:1,runes:{reinforcing:2}};
  assert.deepEqual(await metrics(item), {Type:"shield","AC bonus":"1",Reinforcing:"2"});
  item.system.identification = {status:"unidentified"};
  assert.equal(await inspect(item), undefined);
});

test("Monk’s shop and encounter project only inert, explicitly visible GM descriptions", async () => {
  for (const kind of ["shop","encounter"]) {
    for (const user of [gm,undefined]) {
      const { game, run, page } = fixture(user);
      const prefs = monk(game);
      page.type = MEJ + "." + kind;
      page.flags = {[MEJ]:{type:kind, monsters:["Private NPC"], items:["Secret treasure"], dcs:[15], notes:"Private"}};
      const read = () => run({op:"read",uuid:page.uuid});
      assert.equal((await read()).code,"denied");
      const defaults = {[kind]:{tabs:{description:{shown:true}}}};
      game.settings.settings = new Map([[MEJ+".sheet-settings",{default:defaults}]]);
      if (!user) {
        assert.equal((await read()).code,"denied");
        continue;
      }
      const {doc} = await read();
      assert.equal(doc.subtype,"journalentry");
      assert.equal(doc.text,"Public text");
      assert.equal(doc.secret,"");
      assert.equal(doc.managed,false);
      assert.doesNotMatch(JSON.stringify(doc), /Private|Secret|monsters|items|notes|dcs/);
      assert.equal((await run({op:"read",uuid:page.uuid},1,{sync:1,snapshot:1})).code, "denied");
      prefs["sheet-settings"][kind]={tabs:{description:{shown:false}}};
      assert.equal((await read()).code,"denied");
      delete prefs["sheet-settings"][kind];
      page.flags[MEJ]["sheet-settings"] = {tabs:{description:{shown:false}}};
      assert.equal((await read()).code,"denied");
      delete page.flags[MEJ]["sheet-settings"];
      page.flags[MEJ].type = "loot";
      assert.equal((await read()).code,"denied");
    }
  }
});

test("PWQ Exports keeps new pages together while managed edits respect moved journals", async () => {
  const { game, openReview, writes } = fixture(gm);
  const publish = async request => {
    const { dialog, result } = await openReview(request);
    if (!request.uuid) assert.match(dialog.options.content, /PWQ Exports/);
    dialog.choose("publish");
    return result;
  };
  const original = await publish(draft);
  const root = game.folders[0], journal = game.journal.at(-1);
  assert.equal(original.op, "published");
  assert.equal(root.name, "PWQ Exports");
  assert.equal(root.type, "JournalEntry");
  assert.equal(root.color, "#281925");
  assert.equal(journal.folder, root);
  root.color = "#112233";
  journal.folder = null;
  const result = await publish({ ...draft, uuid:original.uuid, revision:original.revision, name:"Moved" });
  assert.equal(result.op, "published");
  assert.equal(journal.folder, null);
  assert.equal((await publish({ ...draft, name:"Another" })).op, "published");
  assert.equal(writes.length, 3);
  assert.notEqual(game.journal.at(-1), journal);
  assert.equal(game.journal.at(-1).folder, root);
  assert.equal(game.folders.length, 1);
  assert.equal(root.color, "#112233");
});

test("ambiguous or stale root folder receipts never publish a handout", async () => {
  for (const variant of ["ambiguous", "demote", "move", "wrong type"]) {
    const { game, openReview, writes } = fixture(gm);
    const api = foundry.documents.Folder.implementation, create = api.create;
    if (variant === "ambiguous") {
      for (let n = 0; n < 2; n++) await create({name:"PWQ Exports",type:"JournalEntry"});
    } else {
      api.create = async data => {
        const f = await create(data);
        if (variant === "demote") game.users.activeGM = null;
        if (variant === "move") f.folder = "parent";
        if (variant === "wrong type") f.type = "Actor";
        return f;
      };
    }
    const { dialog, result } = await openReview(draft);
    dialog.choose("publish");
    assert.notEqual((await result)?.op, "published");
    assert.equal(writes.length, 0);
  }
});

test("only the active GM sees aggregate reasons for omitted readable pages", async () => {
  const { game, journal, page, hidden, run } = fixture(gm);
  page.sort = 3;
  hidden.visible = false;
  Object.defineProperty(hidden, "flags", { get() { assert.fail("denied page inspected"); } });
  const copy = (id, properties) => documentOf(journal.uuid + ".JournalEntryPage." + id,
    "Private " + id, 2, { parent:journal, ...properties });
  const map = copy("map", {type:"image", src:" ", sort:1});
  journal.pages.push(map, copy("sheet", {type:"text", flags:{[MEJ]: {type:"person"}}}),
    copy("addon", {type:"other"}));
  assert.deepEqual(journalCoverage(), {journals:1, text:2, media:0, enhanced:0,
    omitted:{missingMedia:1, enhanced:1, unsupported:1}});
  map.src = "/private/example.webp";
  assert.equal(journalCoverage().omitted.missingMedia, 0);
  const rows = async () => (await run({op:"list"})).docs.filter(d=>d.kind==="journal").map(d=>d.uuid);
  assert.deepEqual((await rows()).slice(-2), [map.uuid, page.uuid]);
  map.sort = 4;
  assert.deepEqual((await rows()).slice(-2), [page.uuid, map.uuid]);
  map.visible = false;
  assert.equal((await run({op:"read", uuid:map.uuid})).code, "denied");
  assert.equal(journalCoverage().media, 0);
  game.users.activeGM = null;
  assert.equal(journalCoverage(), undefined);
  game.user = game.users[0];
  assert.deepEqual(journalCoverage(), {journals:1, text:1, media:0, enhanced:0});
});
