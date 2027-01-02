// Local-only enrichment from a verified PF2e NPC pack. Never accept these
// documents or their embedded IDs over the wire. The reviewed draft still
// selects the components to create, even when the pack has additional items.
import { identified } from "./library.mjs";

const gear = new Set(["equipment","weapon","armor","shield","consumable","backpack","treasure","book","ammo","ammunition"]);
function group(item) {
  if (item.type === "action") return item.system.actionType?.value === "passive" ? "passives" : "actions";
  if (item.type === "melee") return "attacks";
  if (item.type === "effect") return "effects";
  if (gear.has(item.type)) return "items";
}

function copy(item) {
  const system = structuredClone(item.system);
  delete system.containerId;
  delete system.location;
  if (system.description) delete system.description.gm;
  // Scrolls and wands contain an actual spell with its own source, rather
  // than a link to a casting entry. Give the nested copy a new identity too.
  if (item.type === "consumable" && system.spell) {
    const spell = system.spell;
    delete system.spell;
    if (spell.type === "spell" && spell.system && identified(spell)) {
      delete spell.system.spell;
      system.spell = copy(spell);
      system.spell._id = foundry.utils.randomID();
      system.spell.system.location = { ...spell.system.location, value:null };
    }
  }
  const result = { name:item.name, type:item.type, system };
  if (item.img) result.img = item.img;
  if (Number.isSafeInteger(item.sort)) result.sort = item.sort;
  const source = item._stats?.compendiumSource;
  if (source) result._stats = { compendiumSource:source };
  return result;
}

// Preserve occurrence order only when all namesakes are still selected.
// Otherwise require a unique discriminator, e.g. a melee vs ranged weapon.
function pairs(parts, candidates, distinguish) {
  const result = [];
  for (const name of new Set(parts.map(part => part.name))) {
    const selected = parts.filter(p => p.name === name);
    const pool = candidates.filter(i => i.name === name);
    if (pool.length === selected.length) {
      selected.forEach((part, i) => result.push([part, pool[i]]));
    } else {
      for (const part of selected) {
        const exact = pool.filter(i => distinguish?.(part, i));
        if (exact.length !== 1) continue;
        result.push([part, exact[0]]);
        pool.splice(pool.indexOf(exact[0]), 1);
      }
    }
  }
  return result;
}

// The printed deity placeholder is text. Keep it recognisable in both
// directions without allowing markup through the catalogue boundary.
export function loreLabel(name) {
  return name === "<Deity> Lore" ? "‹Deity› Lore" : name;
}

// Only an installed, verified system NPC can supply local Lore details.
// Keep the reviewed name and modifier authoritative. Never import an
// unrelated namesake from the world or restore a deselected item.
export function loreItems(parts, template) {
  if (!parts.length) return [];
  const originals = (template?.actor.items ?? [])
    .filter(i => i.type === "lore" && i.system && identified(i))
    .map(i => ({...i, name:loreLabel(i.name)}));
  const matches = new Map(pairs(parts, originals, (part,i) => part.modifier === i.system.mod?.value));
  return parts.map(part => {
    const original = matches.get(part);
    const item = {name:part.name,type:"lore",system:{mod:{value:part.modifier},proficient:{value:0}}};
    if (original) {
      if (original.img) item.img = original.img;
      for (const key of ["slug","traits","proficient","variants","rules"]) {
        if (original.system[key] != null) item.system[key] = structuredClone(original.system[key]);
      }
    }
    return item;
  });
}

function sameStrike(part, item) {
  const s = item.system;
  const hit = Object.values(s.damageRolls ?? {})[0];
  return part.attack === s.bonus?.value && part.damage_type === hit?.damageType &&
    (part.range_increment ?? null) === (s.range?.increment ?? null) &&
    (part.range_max ?? null) === (s.range?.max ?? null);
}

export function selectNative(d, attacks, template, sources) {
  const items = (template.actor.items ?? []).filter(i => i?.system && identified(i));
  const selected = new Map(), restored = new Set();
  for (const field of ["actions","passives","items","effects","attacks"]) {
    const parts = field === "attacks" ? attacks.map(a => a.attack) : d[field] ?? [];
    const originals = items.filter(i => group(i) === field);
    for (const [part, original] of pairs(parts, originals, field === "attacks" ? sameStrike : null)) {
      const item = copy(original);
      if (field !== "attacks" && item.system.description?.value &&
          (part.description || originals.filter(i => i.name === part.name).length === 1) &&
          template.unchanged(field, part, original)) {
        restored.add(part);
        if (!part.description) sources.lines.push("Restore original Item links · " + part.name);
      }
      sources.matched.set(part, item);
      selected.set(original, item);
    }
  }
  const omitted = new Set(items.filter(i => i.type === "action" && !selected.has(i))
    .map(i => i.system.slug).filter(Boolean));
  const containers = new Map();
  for (const [i, copy] of selected) {
    if (i.type === "action") omitted.delete(i.system.slug);
    if (i.type === "backpack" && i._id) containers.set(i._id, copy);
  }
  for (const [i, item] of selected) {
    const effects = item.system.attackEffects;
    if (i.type === "melee" && Array.isArray(effects?.value)) {
      effects.value = effects.value.filter(slug => !omitted.has(slug));
    }
    const container = containers.get(i.system.containerId);
    if (container && container !== item) {
      container._id ??= foundry.utils.randomID();
      item.system.containerId = container._id;
    }
  }
  if (selected.size) sources.lines.push("Template components · " + selected.size +
    " · Original descriptions · " + restored.size);
  return { restored, selected:new Set(selected.values()), items };
}

export function applyNative(author, item, system, native) {
  const original = item.system;
  if (native.restored.has(author) || (!original.description?.value && !author.description && system.description?.value === "<p></p>" && original.description)) {
    system.description = original.description;
  }
  if (gear.has(item.type) && original.quantity != null) system.quantity = original.quantity;
  // Only active abilities expose frequency controls. A passive can have
  // a native use limit too, which must not be dropped as an apparent edit.
  if (item.type === "action" && Object.hasOwn(author,"cost") && system.frequency) {
    if (!author.frequency) delete system.frequency;
    else if (original.frequency?.max === system.frequency.max && original.frequency.per === system.frequency.per) {
      system.frequency = original.frequency;
    }
  }
}

function rankOf(spell) {
  const s = spell.system;
  return s.traits?.value?.includes("cantrip") ? 0 : s.location?.heightenedLevel || s.level?.value;
}

function preparedAt(entry, rank) {
  const prepared = entry?.system.slots?.["slot" + rank]?.prepared;
  return Array.isArray(prepared) ? prepared : [];
}

// Bind spells inside their own original entry. A single embedded spell may
// occur at several ranks or repeatedly in one rank. Keep its item identity
// shared inside the new Actor, without reusing the old embedded ID.
export function selectCasting(d, sources) {
  const {items} = sources.native;
  const entries = items.filter(i => i.type === "spellcastingEntry" && i._id);
  const originals = new Map();
  for (const row of d.spellcasting ?? []) {
    const ritual = row.mode === "ritual";
    const entry = entries.filter(i => i.name === row.name &&
      i.system.prepared?.value === row.mode && i.system.tradition?.value === row.tradition);
    if (!ritual && entry.length !== 1) continue;
    const raw = entry[0];
    const spells = items.filter(i => i.type === "spell" && i._id &&
      (ritual ? !!i.system.ritual || i.system.location?.value === "rituals" :
        !i.system.ritual && i.system.location?.value === raw._id));
    const casting = raw ? copy(raw) : null;
    const shared = new Map();
    const parts = row.spells ?? [];
    // Spontaneous and innate entries can retain stale prepared IDs from
    // previous casting modes. Only prepared casters project by slot identity.
    const assigned = new Set();
    if (row.mode === "prepared") {
      for (let rank = 0; rank <= 10; rank++) {
        for (const slot of preparedAt(raw,rank)) if (slot?.id) assigned.add(slot.id);
      }
    }
    for (const rank of new Set(parts.map(p => p.rank))) {
      const prepared = row.mode === "prepared" ? preparedAt(raw, rank) : [];
      const ranked = spells.filter(i => assigned.has(i._id) ?
        prepared.some(p => p?.id === i._id) : rankOf(i) === rank);
      for (const [part, spell] of pairs(parts.filter(p => p.rank === rank), ranked, (p, i) =>
        prepared.some(slot => slot?.id === i._id))) {
        if (!shared.has(spell)) {
          const item = copy(spell);
          item.system.location = structuredClone(spell.system.location ?? {});
          delete item.system.location.value;
          shared.set(spell, item);
        }
        sources.matched.set(part, shared.get(spell));
      }
    }
    originals.set(row,{casting,shared});
  }
  return originals;
}

export function restoreCasting(casting, original) {
  const {casting:source, shared} = original;
  const {prepared, tradition, spelldc, slots} = casting.system;
  const native = source.system;
  casting.img = source.img;
  if (source._stats) casting._stats = source._stats;
  if (source.sort != null) casting.sort = source.sort;
  casting.system = {...native, prepared:{...native.prepared,...prepared},
    tradition:{...native.tradition,...tradition}, spelldc:{...native.spelldc,...spelldc}, slots};
  const ids = new Map(Array.from(shared, ([spell, copy]) => [spell._id, copy._id]));
  for (const [key, slot] of Object.entries(slots)) {
    const old = native.slots?.[key];
    if (!old) continue;
    if (old.max === slot.max && Number.isInteger(old.value) && old.value >= 0 && old.value <= slot.max) {
      slot.value = old.value;
    }
    // Consume only reviewed placements, preserving the native sequence and
    // expended flags where possible. Never re-add an excluded preparation.
    if (!Array.isArray(old.prepared)) continue;
    const remaining = slot.prepared.slice();
    const placed = [];
    for (const previous of old.prepared) {
      const id = ids.get(previous?.id);
      const index = remaining.findIndex(p => p.id === id);
      if (index < 0) continue;
      const [p] = remaining.splice(index,1);
      placed.push({...p,expended:previous.expended === true});
    }
    slot.prepared = placed.concat(remaining);
  }
}
