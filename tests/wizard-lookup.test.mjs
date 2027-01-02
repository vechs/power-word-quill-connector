import test from "node:test";
import assert from "node:assert/strict";
import { fixture, documentOf, gm, player } from "./library-fixture.mjs";
import { validWiki, wizardLookup } from "../module/wizard-lookup.mjs";

const active = () => true;

function setup(user = gm) {
  const { game } = fixture(user);
  game.system = { id:"pf2e" };
  game.items = new Map();
  game.modules = new Map();
  game.packs = new Map();
  const calls = [];
  function world(id, name, type, extra = {}) {
    const doc = documentOf("Item." + id, name, 2, { type, ...extra });
    game.items.set(id, doc);
    return doc;
  }
  function pack(collection = "pf2e.spells-srd") {
    const docs = new Map();
    const p = {
      collection, documentName:"Item", visible:true, index:new Map(),
      testUserPermission:(who, needed) => who === gm && needed === CONST.DOCUMENT_OWNERSHIP_LEVELS.OBSERVER,
      getUuid:id => "Compendium." + collection + ".Item." + id,
      async getIndex({ fields }) {
        assert.ok(fields.includes("type") && fields.includes("system.slug"));
        calls.push(collection);
        return this.index;
      },
      async getDocument(id) { calls.push(id); return docs.get(id); },
      getDocuments() { assert.fail("Never bulk load a compendium"); },
      put(id, name, type, extra = {}) {
        const uuid = this.getUuid(id), _stats = { modifiedTime:1 };
        const doc = documentOf(uuid, name, 2, { type, pack:collection, inCompendium:true, _stats, ...extra });
        docs.set(id, doc);
        this.index.set(id, { _id:id, uuid, name, type, _stats:{ ..._stats }, ...extra });
        return doc;
      }
    };
    game.packs.set(collection, p);
    return p;
  }
  return { world, pack, calls, game };
}

test("bounded wiki tokens allow PF2e names, never roll syntax, labels or nesting", () => {
  for (const text of ["", "Hello", "[[Fireball]] [[Fireball|Spell]]", "[[Fée’s curse: Part 2 (elite)|effect]]",
    "[[Foo-Bar & Son, Inc.]] [[A ‘piercing’ gaze]]", "[[A]][[B]]", "[[" + "Ä".repeat(80) + "]]"]) assert.equal(validWiki(text), true, text);
  for (const text of ["[[1d20]]", "[[d20]]", "[[/r 1d20]]", "[[Fireball]]{override}", "[[a|b|c]]",
    "[[a|Spell ]]", "[[a\nb]]", "[[ foo]]", "[[foo ]]", "[[[Fireball]]]", "[[[a]]", "[[a]]]",
    "[[@UUID[Item.x]]]", "[[a|Spell{a}]]", "[[a", "a]]", "[[]]", "[[" + "A".repeat(81) + "]]"]) {
    assert.equal(validWiki(text), false, text);
  }
});

test("resolve links from lightweight indexes, preserve existing tags and fetch selected spells once", async () => {
  const { calls, pack } = setup();
  const spells = pack(), fireball = spells.put("spell1", "Fireball", "spell");
  const lookup = await wizardLookup(active);
  const existing = "@UUID[Item.known]{[[My label]]} [[1d20]]";
  assert.equal(lookup.link(existing), existing);
  const expected = "@UUID[" + fireball.uuid + "]";
  assert.equal(lookup.link("Use [[Fireball]] or [[Fireball|Spell]]"), "Use " + expected + " or " + expected);
  assert.equal(lookup.link("[[Fireball]]"), expected);
  assert.equal(lookup.notes().length, 1);
  assert.deepEqual(calls, [spells.collection]);
  assert.deepEqual(await Promise.all([lookup.item("fireball", "spell"), lookup.item("Fireball", "Spell")]),
    [fireball, fireball]);
  assert.equal(lookup.current(), true);
  assert.deepEqual(calls, [spells.collection, "spell1"]);
  fireball._stats.modifiedTime++;
  assert.equal(lookup.current(), false);
  await assert.rejects(lookup.item("Fireball", "spell"));
});

test("world Items work without packs and never search embedded inventory", async () => {
  const { game, world } = setup();
  delete game.packs;
  const sword = world("longsword", "Longsword", "weapon");
  const lookup = await wizardLookup(active);
  assert.equal(await lookup.item("Longsword", ["armor", "equipment", "weapon"]), sword);
  assert.equal(await lookup.item("Longsword", "spell"), null);
  assert.equal(lookup.link("[[Longsword]] and [[Compass]]"), "@UUID[Item.longsword] and Compass");
  game.items.set(sword.id, { ...sword });
  assert.equal(lookup.current(), false);
});

test("prefer exact names, same-type world overrides, then unique slugs from enabled modules", async () => {
  const { game, world, pack } = setup();
  const p = pack("optional.spells");
  p.metadata = { packageType:"module", packageName:"optional" };
  game.modules.set("optional", { active:true });
  const translated = p.put("spell1", "Boule de feu", "spell", { system:{ slug:"fireball" } });
  const magic = p.put("spell2", "Arc", "spell");
  const effect = world("effect1", "Arc", "effect");
  const spell = world("spell3", "Arc", "spell", { _stats:{ compendiumSource:magic.uuid } });
  const lookup = await wizardLookup(active);
  assert.equal(lookup.link("[[Arc]]"), "Arc");
  assert.ok(lookup.ambiguous("Arc"));
  assert.equal(lookup.ambiguous("Unknown"), false);
  assert.equal(lookup.link("[[Arc|Spell]]"), "@UUID[" + spell.uuid + "]");
  assert.equal(await lookup.item("Arc", "effect"), effect);
  assert.equal(await lookup.item("Fireball", "spell"), translated);
  assert.equal(lookup.current(), true);
  game.modules.get("optional").active = false;
  assert.equal(lookup.current(), false);
});

test("do not guess between packs or duplicate world entries; an eligible source can break a tie", async () => {
  const { pack, world, calls } = setup();
  const first = pack().put("fire", "Fireball", "spell");
  const other = pack("optional.spells").put("flame", "Fireball", "spell");
  world("a", "Spark", "spell");
  const spark = world("b", "Spark", "spell", { flags:{ core:{ sourceId:first.uuid } } });
  const lookup = await wizardLookup(active);
  assert.equal(lookup.link("[[Fireball|Spell]]"), "Fireball");
  assert.equal(await lookup.item("Fireball", "spell", "Item.unknown"), null);
  assert.equal(await lookup.item("Spark", "spell"), null);
  assert.ok(lookup.ambiguous("Fireball", "spell"));
  assert.equal(lookup.notes().filter(n => n.includes("Fireball")).length, 1);
  assert.deepEqual(calls, ["pf2e.spells-srd", "optional.spells"]);
  assert.equal(await lookup.item("Fireball", "spell", other.uuid), other);
  assert.equal(await lookup.item("Spark", "spell", first.uuid), spark);
  assert.equal(await lookup.item("Fireball", "effect", other.uuid), null);
});

test("skip disabled, inaccessible, invalid and unrelated indexes, entries and document identifiers", async () => {
  const { pack, world, calls } = setup();
  pack("hidden.spells").visible = false;
  pack("private.spells").testUserPermission = () => false;
  pack("disabled.spells").metadata = { packageType:"module", packageName:"disabled" };
  pack("optional.actors").documentName = "Actor";
  const p = pack();
  p.put("a", "Hidden", "spell", { visible:false });
  p.put("b", "Masked", "effect", { system:{ identification:{ status:"unidentified" } } });
  p.put("c", "Bad", "spell", { uuid:"Compendium.pf2e.spells-srd.Item.c]{label}" });
  p.put("d", "Invalid", "spell");
  p.invalidDocumentIds = new Set(["d"]);
  world("x", "Wrong", "spell", { uuid:"Actor.forged" });
  world("y", "Invisible", "spell", { testUserPermission:() => false });
  const lookup = await wizardLookup(active);
  assert.equal(lookup.link("[[Wrong]] [[Invisible]] [[Hidden]] [[Masked]] [[Bad]] [[Invalid]]"),
    "Wrong Invisible Hidden Masked Bad Invalid");
  assert.deepEqual(calls, ["pf2e.spells-srd"]);
});

test("a player, assistant GM or expired session cannot index or reuse documents", async () => {
  for (const user of [player, { ...gm, role:3 }]) {
    const { calls, pack } = setup(user);
    pack();
    await assert.rejects(wizardLookup(active));
    assert.deepEqual(calls, []);
  }
  const { game, pack } = setup();
  const p = pack();
  p.getIndex = async () => { game.users.activeGM = null; return p.index; };
  await assert.rejects(wizardLookup(active));
});

test("recheck the same GM, document identity, index, grant and world before and after loading", async () => {
  for (const change of [
    (p, doc) => { doc.id = "changed"; },
    (p, doc) => { doc._stats.modifiedTime++; },
    (p, doc) => { doc.type = "effect"; },
    (p, doc) => { doc.uuid = "Item.bogus"; },
    (p, doc) => { doc.visible = false; },
    p => { p.testUserPermission = () => false; },
    p => { p.index = new Map(p.index); },
    p => { p.index.get("bolt").name = "Other"; },
    () => { game.user = { ...gm }; },
    () => { game.world = { ...game.world }; }
  ]) {
    const { pack } = setup();
    const p = pack(), doc = p.put("bolt", "Bolt", "spell");
    p.getDocument = async () => { change(p, doc); return doc; };
    const lookup = await wizardLookup(active);
    await assert.rejects(lookup.item("Bolt", "spell"));
  }
});

test("fetch may repopulate a row in the same index with the same identity and version", async () => {
  const { pack } = setup();
  const p = pack(), spell = p.put("arc", "Arc", "spell");
  p.getDocument = async id => {
    p.index.set(id, structuredClone(p.index.get(id)));
    return spell;
  };
  const lookup = await wizardLookup(active);
  assert.equal(await lookup.item("Arc", "spell"), spell);
  assert.equal(lookup.current(), true);
  p.index.get("arc")._stats.modifiedTime++;
  assert.equal(lookup.current(), false);
});

test("v14 GM lookup rechecks nonphysical items against a regenerated index and a full document", async () => {
  for (const type of ["spell","action","melee","effect"]) {
    const {pack}=setup(), p=pack(), doc=p.put("arc","Arc",type);
    p.getDocument=async id=>{
      p.index.get(id).system={identification:{status:undefined}};
      return doc;
    };
    const lookup=await wizardLookup(active);
    assert.equal(await lookup.item("Arc",type),doc);
    assert.equal(lookup.current(),true);
    assert.equal(await (await wizardLookup(active)).item("Arc",type),doc);
    p.index.get("arc").system.identification.status="unidentified";
    assert.equal(lookup.current(),false);
    assert.equal(await (await wizardLookup(active)).item("Arc",type),null);
  }
});
test("v14 lookup keeps actual identification, visibility, and item grants", async () => {
  for(const fields of [
    {type:"equipment",system:{identification:{status:undefined}}},
    {system:{identification:{status:null}}},
    {system:{identification:{}}},
    {system:{identification:{status:undefined},identified:false}},
    {system:{identification:{status:undefined}},isIdentified:false},
    {system:{identification:{status:undefined}},visible:false}]) {
    const {pack}=setup(), p=pack();
    p.put("x","Hidden","spell",fields);
    assert.equal(await (await wizardLookup(active)).item("Hidden"),null);
  }
  const {pack}=setup(), p=pack(), doc=p.put("arc","Arc","spell");
  p.index.get("arc").system={identification:{status:undefined}};
  doc.system={identification:{status:"unidentified"}};
  const lookup=await wizardLookup(active);
  await assert.rejects(lookup.item("Arc","spell"));
});

test("v14 compendium timestamps can be absent before load and null afterwards, but real changes invalidate the lookup", async () => {
  for (const [before,after] of [[undefined,null],[null,undefined],[null,null],[10,10]]) {
    const {pack}=setup(), p=pack(), doc=p.put("test","Sample","spell");
    const row = p.index.get("test");
    row._stats.modifiedTime = before;
    p.getDocument = async id => {
      p.index.set(id,{...row,system:{identification:{status:undefined}},_stats:{modifiedTime:after}});
      doc._stats.modifiedTime=after;
      return doc;
    };
    const lookup=await wizardLookup(active);
    assert.equal(await lookup.item("Sample","spell"),doc);
    assert.equal(lookup.current(),true);
    p.index.get("test")._stats.modifiedTime=11;
    assert.equal(lookup.current(),false);
  }
  for (const [before,after] of [[10,null],[10,undefined],[10,11],[undefined,10],[null,0],[null,{}]]) {
    const {pack}=setup(), p=pack(), doc=p.put("test","Sample","spell");
    const row=p.index.get("test");
    row._stats.modifiedTime=before;
    p.getDocument=async () => {
      row._stats.modifiedTime=after;
      doc._stats.modifiedTime=after;
      return doc;
    };
    const lookup=await wizardLookup(active);
    await assert.rejects(lookup.item("Sample","spell"));
  }
});
