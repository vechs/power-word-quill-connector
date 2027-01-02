// Opt in with PWQ_PF2E_SOURCE pointing to a v14 PF2e checkout and PWQ_PF2E_CACHE
// to PWQ's projection of the same checkout. Never commit the source, cache or
// generated Actor. Report counts and structural checks only, including on failure.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { createWizard } from "../module/wizard.mjs";
import { fixture, gm, documentOf } from "./library-fixture.mjs";

const { PWQ_PF2E_SOURCE: source, PWQ_PF2E_CACHE: cache } = process.env;
const skip = source && cache ? false : "Set PWQ_PF2E_SOURCE and PWQ_PF2E_CACHE to test a local v14 checkout";
const escape = text => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;").replaceAll("'", "&#39;");

function read(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error("Expected readable PF2e v14 JSON");
  }
}

function spellPack(root) {
  const collection = "pf2e.spells-srd", paths = new Map(), loaded = new Map();
  const pack = {
    collection, documentName:"Item", metadata:{ packageName:"pf2e", packageType:"system" },
    index:new Map(), visible:true, testUserPermission:user => user === gm,
    getUuid:id => "Compendium." + collection + ".Item." + id,
    async getIndex({fields}) { this.fields=fields;return this.index; },
    async getDocument(id) {
      const item = read(paths.get(id));
      const uuid = this.getUuid(id);
      const row={_id:id,uuid};
      for(const field of this.fields){
        const parts=field.split("."),last=parts.pop();
        const obj=parts.reduce((r,p)=>r[p]??={},row);
        obj[last]=field.split(".").reduce((r,p)=>r?.[p],item);
      }
      row._stats.modifiedTime ??= null;
      this.index.set(id,row);
      loaded.set(uuid, item);
      return documentOf(uuid, item.name, 2, { type:item.type, system:item.system, pack:collection,
        inCompendium:true, toObject:() => structuredClone(item) });
    }
  };
  for (const file of readdirSync(root, { recursive:true })) {
    if (!file.endsWith(".json")) continue;
    const path = join(root, file);
    const { _id, name, type, system } = read(path);
    if (type !== "spell") continue;
    pack.index.set(_id, { _id, name, type, system:{ slug:system.slug }, uuid:pack.getUuid(_id) });
    paths.set(_id, path);
  }
  return { pack, loaded };
}

test("cached v14 Mythic Lich keeps its description, projected rules, 26 spells and 28 prepared placements", { skip }, async () => {
  const root = join(source, "packs", "pf2e");
  const npc = read(join(root, "war-of-immortals-bestiary", "mythic-lich.json"));
  const original = npc.items.filter(i => i.type === "spell");
  const slots = npc.items.find(i => i.type === "spellcastingEntry").system.slots;
  const entry = read(cache).entries.find(e => e.kind === "monster" && e.title === npc.name);
  assert.ok(entry?.draft?.description?.trim(), "The index must project the NPC description");
  // Match the server's wire boundary. Preserved records never go to Foundry.
  const draft = structuredClone(entry.draft);
  delete draft.preserved;
  draft.name = "Synthetic caster";
  const { game } = fixture(gm);
  const { pack, loaded } = spellPack(join(root, "spells"));
  game.system = { id:"pf2e" };
  game.items = new Map();
  game.packs = new Map([[pack.collection, pack]]);
  let reviews = 0, writes = 0, actor;
  let sequence = 0;
  foundry.utils = { randomID:() => (++sequence).toString(36).padStart(16, "0") };
  foundry.documents.Actor = { implementation:{ async create(data, options) {
    assert.equal(options.keepEmbeddedIds, true, "Foundry must preserve embedded IDs on creation");
    writes++;
    actor = structuredClone(data);
    return data;
  } } };
  const review = async () => {
    reviews++;
    assert.equal(writes, 0, "Review must precede creation");
    return true;
  };
  const result = await createWizard({ op:"wizard", draft }, () => true, new AbortController().signal, review, escape);
  assert.equal(result.status, "created");
  assert.equal(reviews, 1);
  assert.equal(writes, 1);
  assert.ok(actor.system.details.privateNotes.includes(escape(draft.description)), "Description did not survive export");

  // Older caches carry just the modifier. As soon as the index emits any
  // extended profile, require all five to survive on their original features.
  const profiles = draft.passives.some(p => p.rules?.some(r => r.key !== "FlatModifier"));
  const count = profiles ? 6 : 1;
  const passives = npc.items.filter(i => i.type === "action" && i.system.rules?.length &&
    (profiles || i.system.rules.some(r => r.key === "FlatModifier")));
  const created = actor.items.filter(i => i.type === "action" && i.system.rules?.length);
  assert.equal(passives.flatMap(i => i.system.rules).length, count);
  assert.equal(created.flatMap(i => i.system.rules).length, count);
  const normalise = rules => rules?.map(r => r.key === "FlatModifier" &&
    Array.isArray(r.selector) && r.selector.length === 1 ? {...r, selector:r.selector[0]} : r);
  assert.ok(passives.every(i => {
    const item = created.find(c => c.name === i.name);
    return item && isDeepStrictEqual(normalise(i.system.rules), normalise(item.system.rules));
  }), "Exported Rule Elements differ from their native v14 features");

  const spells = actor.items.filter(i => i.type === "spell");
  const entries = actor.items.filter(i => i.type === "spellcastingEntry");
  assert.equal(entries.length, 1);
  assert.equal(spells.length, 26);
  assert.equal(loaded.size, 26);
  assert.ok(original.every(i => loaded.has(i._stats.compendiumSource)), "A different compendium spell was fetched");
  assert.ok(spells.every(i => {
    const item = loaded.get(i._stats?.compendiumSource);
    return item && item.name === i.name && item.system.level.value === i.system.level.value &&
      item.system.description.value === i.system.description.value;
  }), "Imported spells must use their compendium sources and retain their rules text");
  const byId = new Map(spells.map(i => [i._id, i]));
  assert.equal(byId.size, 26);
  const [casting] = entries;
  assert.ok(casting._id && !byId.has(casting._id));
  assert.ok(spells.every(i => i._id && i.system.location.value === casting._id), "Orphan spellcasting reference");
  const prepared = new Set(), counts = [];
  for (const slot of Object.keys(slots).sort()) {
    const row = slots[slot];
    const actual = casting.system.slots[slot];
    assert.equal(actual.max, row.max);
    counts.push(actual.prepared.length);
    const names = actual.prepared.map(({ id }) => {
      assert.ok(byId.has(id), "Prepared slot does not refer to an embedded spell");
      prepared.add(id);
      return byId.get(id).name;
    }).sort();
    const expected = row.prepared.map(({ id }) => original.find(i => i._id === id).name).sort();
    assert.ok(names.length === expected.length && names.every((name, i) => name === expected[i]),
      "Prepared spells differ from the v14 source at " + slot);
  }
  assert.deepEqual(counts, [5, 4, 4, 4, 4, 4, 3]);
  assert.equal(counts.reduce((a, b) => a + b), 28);
  assert.equal(prepared.size, 26, "Orphan spell outside the prepared slots");
});
