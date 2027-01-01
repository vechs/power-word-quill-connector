// Resolve only inside the active GM's Foundry client. No item sources, IDs
// or pack metadata travel back to the wizard or relay.
const gear = ["equipment", "weapon", "armor", "shield", "consumable", "backpack", "treasure", "book", "ammunition"];
export const noItems = { matched:new Map(), spells:new Map(), lines:[] };

function snapshot(doc) {
  const raw = doc.toObject();
  // Keep native PF2e mechanics, not a source document's identity, permissions,
  // folder, module flags, effects, actor links or embedded container.
  const system = structuredClone(raw.system);
  delete system.containerId;
  delete system.location;
  if (system.description) delete system.description.gm;
  const source = { type:doc.type, name:doc.name, system };
  if (raw.img) source.img = raw.img;
  const origin = doc.inCompendium ? doc.uuid : doc._stats?.compendiumSource;
  if (origin) source._stats = { compendiumSource:origin };
  return source;
}

// Keep the reviewed values (e.g. NPC damage or reaction cost), while carrying
// over uncaptured mechanics such as attack effects, traits and system rules.
export function embedded(base, author, sources) {
  const item = sources.matched.get(author);
  if (!item) return base;
  const original = item.system;
  const system = { ...original, ...base.system };
  if (base.type === "effect" && original.duration) system.duration = original.duration;
  if (base.type === "melee") {
    if (!base.system.range) delete system.range;
    if (original.description?.value && base.system.description) {
      system.description = { value:original.description.value + base.system.description.value };
    }
  } else if (!author.description || author.description.endsWith("…")) {
    if (original.description?.value) system.description = original.description;
  }
  return { ...item, name:base.name, system };
}

export async function resolveItems(d, attacks, lookup) {
  const sources = { matched:new Map(), spells:new Map(), lines:[] };
  const tasks = [];
  for (const [field, types] of [["actions","action"], ["passives","action"], ["items",gear], ["effects","effect"]]) {
    for (const part of d[field] ?? []) tasks.push([part, types]);
  }
  for (const {attack} of attacks) tasks.push([attack, "melee"]);
  for (const row of d.spellcasting ?? []) {
    for (const spell of row.spells ?? []) tasks.push([spell, "spell"]);
  }
  for (let i = 0; i < tasks.length; i += 6) {
    await Promise.all(tasks.slice(i, i + 6).map(async ([part, type]) => {
      const doc = await lookup.item(part.name, type);
      if (doc) sources.matched.set(part, snapshot(doc));
    }));
  }
  for (const row of d.spellcasting ?? []) {
    const ritual = row.mode === "ritual";
    const entry = { id:ritual ? "rituals" : null, items:[] };
    sources.spells.set(row, entry);
    for (const spell of row.spells ?? []) {
      const item = sources.matched.get(spell);
      if (!item || !!item.system.ritual !== ritual) {
        if (item) sources.lines.push("Ritual mismatch · " + spell.name + " · notes only");
        sources.matched.delete(spell);
        continue;
      }
      entry.id ??= foundry.utils.randomID();
      item._id = foundry.utils.randomID();
      const location = item.system.location = { value:entry.id };
      if (row.mode === "innate" && spell.uses) location.uses = { value:spell.uses, max:spell.uses };
      if (spell.rank && (row.mode === "spontaneous" || row.mode === "innate")) location.heightenedLevel = spell.rank;
      entry.items.push(item);
    }
  }
  return sources;
}

export function attachSpells(row, casting, sources) {
  const entry = sources.spells.get(row);
  if (!entry) return [];
  if (casting && entry.items.length) casting._id = entry.id;
  if (row.mode === "prepared") {
    for (const spell of row.spells ?? []) {
      const item = sources.matched.get(spell);
      if (!item) continue;
      const slots = casting.system.slots;
      const slot = slots["slot" + spell.rank] ??= { value:0, max:0, prepared:[] };
      // A spell in the book without a preparation count is not necessarily
      // prepared. Never manufacture extra daily slots beyond the reviewed max.
      const count = spell.uses ?? 0;
      if (count > slot.max - slot.prepared.length) {
        sources.lines.push("Not enough prepared slots at rank " + spell.rank + " · " + spell.name);
      }
      for (let i = 0; i < count && slot.prepared.length < slot.max; i++) {
        slot.prepared.push({ id:item._id, expended:false });
      }
    }
  }
  return entry.items;
}

// Verify prepared references against the created Actor, not just our input.
// Foundry modules may reassign IDs in hooks. An uncertain result is not retried.
export function spellsIntact(actor, expected) {
  if (!expected.length) return true;
  const actual = new Map(Array.from(actor.items?.values() ?? [], item => [item.id ?? item._id, item]));
  return expected.every(row => {
    const item = actual.get(row.id);
    if (item?.type !== row.type) return false;
    if (row.type === "spell") return item.system?.location?.value === row.location;
    return row.slots.every(([key, ids]) =>
      ids.every((id, i) => item.system?.slots?.[key]?.prepared?.[i]?.id === id));
  });
}

export function spellReceipt(items) {
  return items.flatMap(item => {
    if (item.type === "spell") return [{type:item.type,id:item._id,location:item.system.location.value}];
    if (item.type !== "spellcastingEntry" || !item._id) return [];
    return [{type:item.type,id:item._id,slots:Object.entries(item.system.slots)
      .map(([key, slot]) => [key, slot.prepared.map(p => p.id)])}];
  });
}
