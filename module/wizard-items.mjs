// Resolve only inside the active GM's Foundry client. No item sources, IDs
// or pack metadata travel back to the wizard or relay.
import { selectNative, applyNative, selectCasting, restoreCasting } from "./wizard-native-items.mjs";

const gear = ["equipment", "weapon", "armor", "shield", "consumable", "backpack", "treasure", "book", "ammunition"];
export const noItems = { matched:new Map(), spells:new Map(), lines:[] };

// Match a fixed profile in either direction without copying arbitrary nested
// fields. Native JSON key order varies, but array order and types matter.
function matches(value, pattern) {
  if (!pattern || typeof pattern !== "object") return value === pattern;
  return value && typeof value === "object" && Array.isArray(value) === Array.isArray(pattern) &&
    (!Array.isArray(pattern) || value.length === pattern.length) &&
    Object.keys(value).length === Object.keys(pattern).length &&
    Object.keys(pattern).every(k => Object.hasOwn(value, k) && matches(value[k], pattern[k]));
}

// undefined delegates to the ordinary rules. null means this profile has
// unsupported details and must never be flattened into a simpler rule.
export function ruleProfile(rule) {
  const key = rule?.key;
  let profile;
  if (key === "Aura") {
    if (!Number.isInteger(rule.radius) || rule.radius < 1 || rule.radius > 240) return null;
    profile = {key, radius:rule.radius, slug:"frightful-presence", traits:["emotion","fear","mental"]};
  } else if (key === "AdjustDegreeOfSuccess") {
    if (!["fortitude", "reflex", "will"].includes(rule.selector)) return null;
    profile = {key, selector:rule.selector, adjustment:{all:"one-degree-better"}};
  } else if (key === "ActiveEffectLike") {
    profile = {key, mode:"override", path:"system.attributes.hp.negativeHealing", value:true};
  } else if (key === "Resistance" && rule.type === "physical") {
    if (!Number.isInteger(rule.value) || rule.value < 1 || rule.value > 50) return null;
    profile = {key, type:"physical", value:rule.value, exceptions:[{
      definition:["item:magical","damage:type:bludgeoning"], label:"PF2E.IWR.Custom.MagicalBludgeoning"
    }]};
  } else return undefined;
  return matches(rule, profile) ? profile : null;
}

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

// The same native item can provide defaults shared by many creatures. Keep
// other rules from that item, but let the reviewed radius, resistance and
// individual save profiles supersede their defaults exactly once.
function inheritedRules(native, reviewed) {
  const profiles = reviewed.map(ruleProfile).filter(Boolean);
  if (!profiles.length) return [];
  return native.filter(rule => {
    // A generic compendium Frightful Presence can have a zero-radius
    // placeholder. Replace only the exact placeholder for the reviewed aura.
    if (rule?.key === "Aura" && rule.radius === 0 &&
        profiles.some(p => p.key === "Aura" && matches(rule, {...p, radius:0}))) return false;
    const profile = ruleProfile(rule);
    if (profile) return !profiles.some(p => p.key === profile.key && p.selector === profile.selector);
    return !reviewed.some(r => matches(rule, r));
  });
}

// Both projections accept only complete rule sets. If the template set is
// editable, the GM can remove the last rule as well as change a value. Never
// silently merge a removed rule back from the native source.
function editable(rules, validRule) {
  if (!validRule || !Array.isArray(rules) || !rules.length || rules.length > 32) return false;
  return rules.every(rule => {
    if (ruleProfile(rule) !== undefined) return validRule(rule);
    const value = {...rule};
    for (const key of ["type", "selector"]) {
      if (Array.isArray(value[key]) && value[key].length === 1) value[key] = value[key][0];
    }
    if (Array.isArray(value.predicate) && !value.predicate.length) delete value.predicate;
    return validRule(value);
  });
}

// Keep the reviewed values (e.g. NPC damage or reaction cost), while carrying
// over uncaptured mechanics such as attack effects, traits and system rules.
export function embedded(base, author, sources) {
  const item = sources.matched.get(author);
  if (!item) return base;
  const original = item.system;
  const system = { ...original, ...base.system };
  const native = sources.native?.selected.has(item);
  if (native && base.type !== "melee" && editable(original.rules, sources.native.validRule)) {
    system.rules = base.system.rules ?? [];
  } else if (Array.isArray(original.rules) && base.system.rules) {
    const kept = inheritedRules(original.rules, base.system.rules);
    if (kept.length) {
      system.rules = [...base.system.rules, ...kept];
      sources.lines.push("Additional native rules · " + base.name + " · " + kept.length);
    }
  }
  if (base.type === "effect" && original.duration) system.duration = original.duration;
  if (base.type === "melee") {
    if (native && original.traits) {
      system.traits = {...original.traits, value:base.system.traits?.value ?? []};
    }
    if (!base.system.range) delete system.range;
    if (original.description?.value && base.system.description) {
      system.description = { value:original.description.value + base.system.description.value };
    }
  } else if (native) {
    applyNative(author, item, system, sources.native);
  } else if (!sources.fromTemplate && (!author.description || author.description.endsWith("…"))) {
    if (original.description?.value) system.description = original.description;
  }
  return { ...item, name:base.name, system };
}

export async function resolveItems(d, attacks, lookup, template, validRule) {
  // A template fallback may find an unrelated namesake. Neither a cleared
  // field nor a trailing ellipsis authorises overwriting the editor body.
  const sources = { matched:new Map(), spells:new Map(), lines:[], fromTemplate:!!d.template_origin };
  if (template) {
    sources.native = selectNative(d, attacks, template, sources);
    sources.native.validRule = validRule;
  }
  const casters = sources.native ? selectCasting(d, sources) : null;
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
      if (sources.matched.has(part)) return;
      const doc = await lookup.item(part.name, type);
      if (doc) sources.matched.set(part, snapshot(doc));
    }));
  }
  for (const row of d.spellcasting ?? []) {
    const ritual = row.mode === "ritual";
    const original = casters?.get(row);
    const entry = { id:ritual ? "rituals" : null, items:[], original };
    sources.spells.set(row, entry);
    for (const spell of row.spells ?? []) {
      const item = sources.matched.get(spell);
      // Local spell matching handles both ritual markers, including a native
      // location of "rituals". Ordinary Item lookups require the ritual flag.
      const local = !!item?.system.location;
      if (!item || (!local && !!item.system.ritual !== ritual)) {
        if (item) sources.lines.push("Ritual mismatch · " + spell.name + " · notes only");
        sources.matched.delete(spell);
        continue;
      }
      if (entry.items.includes(item)) continue;
      entry.id ??= foundry.utils.randomID();
      item._id = foundry.utils.randomID();
      const location = item.system.location = { ...item.system.location, value:entry.id };
      if (row.mode === "innate") {
        if (!spell.uses) delete location.uses;
        else if (location.uses?.max !== spell.uses) location.uses = { value:spell.uses, max:spell.uses };
      }
      if (spell.rank && (row.mode === "spontaneous" || row.mode === "innate") &&
          (!local || (location.heightenedLevel || item.system.level?.value) !== spell.rank)) location.heightenedLevel = spell.rank;
      entry.items.push(item);
    }
  }
  if (d.template_origin) {
    const spells = Array.from(sources.spells.values()).flatMap(entry => entry.items);
    const snapshots = new Set(Array.from(casters?.values() ?? []).flatMap(entry => [...entry.shared.values()]));
    const restored = spells.filter(item => snapshots.has(item)).length;
    if (restored) sources.lines.push("Original spell snapshots · " + restored +
      " · Uses the NPC’s own text and heightening, even if standalone spells differ.");
    if (spells.length > restored) sources.lines.push("Standalone spell matches · " + (spells.length - restored) +
      " · Check their ranks and heightening against the original NPC.");
    for (const part of d.items ?? []) {
      if (!sources.matched.has(part)) sources.lines.push("Generic equipment · " + part.name +
        " · No matching item. Check the type and any embedded spell before creating.");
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
  if (casting && entry.original?.casting) restoreCasting(casting, entry.original);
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
