import { localTemplate, restoreActor, restoreToken } from "./wizard-template.mjs";
import { loreItems } from "./wizard-native-items.mjs";
import { validArtwork, downloadArtwork, uploadArtwork, tokenizer, matchArtwork } from "./wizard-art.mjs";
import { wizardLookup, worldMatch, validWiki } from "./wizard-lookup.mjs";
import { ruleProfile, resolveItems, noItems, embedded, attachSpells, spellReceipt, spellsIntact } from "./wizard-items.mjs";
import { currentFolder, exportFolder, inFolder, refreshExports } from "./exports.mjs";
import { createEncounter, enhancedEncounter, privateDocument } from "./encounter.mjs";
import { placementOptions } from "./staging.mjs";
// This module projects a closed schema. Never spread a proposal into a Document.
const exact = (obj, fields, optional = []) => obj && typeof obj === "object" && !Array.isArray(obj) &&
  Object.keys(obj).every(key => fields.includes(key) || optional.includes(key)) &&
  fields.every(key => Object.hasOwn(obj, key));
const integer = (n, low, high) => Number.isInteger(n) && n >= low && n <= high;
const common = ["system", "kind", "name", "description"];
const modifiers = ["fortitude", "reflex", "will", "perception"];

function plain(text, description = false, links = false, limit = 80) {
  if (typeof text !== "string" || (links ? !validWiki(text) : /\[\[|\]\]/.test(text)) ||
      /[<>]|@[\p{L}\p{N}_.:-]+\s*\[|\{\{|[a-fA-F0-9]{64}/u.test(text) ||
      /[\p{Cc}\p{Cf}\p{Cs}]/u.test(description ? text.replaceAll("\n", "") : text)) return false;
  const size = Array.from(text).length;
  return description ? size <= 3000 : size > 0 && size <= limit && text.trim() === text;
}

const damageTypes = ["slashing", "piercing", "bludgeoning", "bleed", "acid", "cold", "electricity", "fire",
  "sonic", "force", "vitality", "void", "mental", "poison", "spirit", "untyped"];
const frequencies = { turn:"turn", round:"round", minute:"PT1M", "10-minutes":"PT10M", hour:"PT1H",
  day:"day", week:"P1W", month:"P1M", year:"P1Y" };
const optionalList = (obj, key, max, check) => !Object.hasOwn(obj, key) ||
  (Array.isArray(obj[key]) && integer(obj[key].length, 1, max) && obj[key].every(value => check(value)));
const optional = (obj, key, check) => !Object.hasOwn(obj, key) || check(obj[key]);
const detail = text => plain(text, true) && Array.from(text).length <= 500;
const slug = text => plain(text) && /^[a-z0-9][a-z0-9:_-]*$/.test(text);

function validRule(r) {
  if (!r || !optionalList(r, "predicate", 16, slug)) return false;
  const profile = ruleProfile(r);
  if (profile !== undefined) return !!profile;
  const shape = (...fields) => exact(r, ["key", ...fields], ["predicate"]);
  if (r.key === "RollOption") {
    return shape("domain", "option") && ["all", "attack-roll", "damage", "skill-check"].includes(r.domain) &&
      slug(r.option);
  }
  if (r.key === "DamageDice") {
    return shape("selector", "diceNumber", "dieSize", "damageType") &&
      ["damage", "strike-damage"].includes(r.selector) && integer(r.diceNumber, 1, 20) &&
      ["d4", "d6", "d8", "d10", "d12"].includes(r.dieSize) && damageTypes.includes(r.damageType);
  }
  if (r.key === "FlatModifier") {
    return shape("selector", "type", "value") &&
      ["ac", "fortitude", "reflex", "will", "perception", "attack-roll", "damage", "saving-throw",
        "skill-check", "initiative", "speed", "strike-attack-roll", "strike-damage"].includes(r.selector) &&
      ["status", "circumstance", "item", "untyped"].includes(r.type) &&
      (r.value === "@actor.level" || (integer(r.value, -20, 20) && r.value !== 0));
  }
  return shape("type", "value") && ["Resistance", "Weakness"].includes(r.key) &&
    damageTypes.includes(r.type) && r.type !== "untyped" && (r.value === "@actor.level" || integer(r.value, 1, 50));
}

export const FREE_ACTION = "◇ Free action";
export const REACTION = "↩︎ Reaction";

function validCost(cost) {
  return cost === "reaction" || integer(cost, 0, 3);
}

function costLabel(cost) {
  if (cost === "reaction") return REACTION;
  return cost === 0 ? FREE_ACTION : "Cost " + cost;
}

// In PF2e v14 the type carries the distinction between free, reaction and passive.
// A null action count alone never identifies a free action.
function abilityFields(cost) {
  if (cost === undefined) return { actionType:{ value:"passive" }, actions:{ value:null } };
  if (cost === 0) return { actionType:{ value:"free" }, actions:{ value:null } };
  if (cost === "reaction") return { actionType:{ value:"reaction" }, actions:{ value:null } };
  return { actionType:{ value:"action" }, actions:{ value:cost } };
}

function validFeature(f, action = false) {
  const required = action ? ["name", "cost", "description"] : ["name", "description"];
  return exact(f, required, action ? ["rules", "trigger", "requirements", "frequency"] : ["rules"]) &&
    plain(f.name) && plain(f.description, true, true) && Array.from(f.description).length <= 500 && (!action || (validCost(f.cost) && f.description.trim())) &&
    optional(f, "trigger", detail) && optional(f, "requirements", detail) &&
    optional(f, "frequency", freq => exact(freq, ["max", "per"]) && integer(freq.max, 1, 100) &&
      typeof freq.per === "string" && Object.hasOwn(frequencies, freq.per)) &&
    optionalList(f, "rules", 32, validRule);
}

const condition = text => detail(text) && text.trim() && Array.from(text).length <= 160;
const category = value => ["persistent", "precision", "splash"].includes(value);
const validDamage = row => typeof row.damage === "string" && damageTypes.includes(row.damage_type) &&
  /^(?:[1-9][0-9]{0,2}|(?:[1-9]|[1-4][0-9]|50)d(?:4|6|8|10|12)(?:[+-](?:0|[1-9][0-9]?|100))?)$/.test(row.damage);
const primary = ["strike", "attack", "damage", "damage_type"];
const strikeOptions = ["attack_traits", "damage_category", "damage_condition", "extra_damage", "range_increment", "range_max"];

function validStrike(s) {
  return exact(s, ["name", "attack", "damage", "damage_type"], strikeOptions) && plain(s.name) &&
    integer(s.attack, -10, 60) && validDamage(s) && optional(s, "damage_category", category) &&
    optional(s, "damage_condition", condition) &&
    !(Object.hasOwn(s, "range_increment") && Object.hasOwn(s, "range_max")) &&
    optional(s, "range_increment", n => integer(n, 1, 10000)) && optional(s, "range_max", n => integer(n, 1, 10000)) &&
    optionalList(s, "attack_traits", 256, trait => slug(trait) && !trait.includes(":")) &&
    optionalList(s, "extra_damage", 256, row => exact(row, ["damage", "damage_type"], ["category", "condition"]) &&
      validDamage(row) && optional(row, "category", category) && optional(row, "condition", condition));
}

function strikes(d) {
  const result = [];
  if ([...primary, ...strikeOptions].some(key => Object.hasOwn(d, key))) {
    const strike = { name:d.strike, attack:d.attack, damage:d.damage, damage_type:d.damage_type };
    for (const key of strikeOptions) if (Object.hasOwn(d, key)) strike[key] = d[key];
    result.push(strike);
  }
  return result.concat(d.attacks ?? []);
}

function validCasting(row) {
  return exact(row, ["name", "mode", "dc", "attack"], ["tradition", "slots", "spells"]) && plain(row.name) &&
    ["prepared", "spontaneous", "innate", "focus", "ritual"].includes(row.mode) &&
    ((row.mode === "ritual" && !Object.hasOwn(row, "tradition")) ||
      ["arcane", "divine", "occult", "primal"].includes(row.tradition)) &&
    integer(row.dc, 0, 100) && integer(row.attack, -10, 60) &&
    optionalList(row, "slots", 11, n => integer(n, 0, 99)) &&
    optionalList(row, "spells", 256, spell => exact(spell, ["name", "rank"], ["uses"]) && plain(spell.name) &&
      integer(spell.rank, 0, 10) && optional(spell, "uses", n => integer(n, 1, 100)));
}

function validOrigin(origin) {
  return exact(origin,["name","text"],["publication"]) && plain(origin.name) &&
    optional(origin,"publication",t => plain(t,true) && !/[\r\n]/.test(t) &&
      t.trim() === t && integer(Array.from(t).length,1,200)) &&
    Array.isArray(origin.text) && origin.text.length <= 256 &&
    origin.text.every(h => typeof h === "string" && /^[a-f0-9]{64}$/.test(h));
}

function valid(d) {
  if (d?.system !== "pf2e" || !plain(d.name) || !plain(d.description, true, true) ||
      new TextEncoder().encode(JSON.stringify(d)).length > 30000) return false;
  if (d.kind === "item") {
    return exact(d, [...common, "level", "price_gp", "rarity", "bulk"], ["item_type", "traits", "rules"]) &&
      (!Object.hasOwn(d, "item_type") || ["equipment", "treasure"].includes(d.item_type)) &&
      optionalList(d, "traits", 256, plain) && optionalList(d, "rules", 32, validRule) &&
      integer(d.level, 0, 30) && integer(d.price_gp, 0, 1000000) &&
      ["common", "uncommon", "rare", "unique"].includes(d.rarity) &&
      ["0", "L", "1", "2", "3", "4", "5"].includes(d.bulk);
  }
  if (d.kind === "monster") {
    const fields = [...common, ...modifiers, "level", "hp", "ac", "speed"];
    const options = [...primary, ...strikeOptions, "adjustment", "traits", "languages", "skills", "attacks",
      "actions", "items", "passives", "effects", "immunities", "resistances", "weaknesses", "speeds",
      "senses", "skill_modifiers", "spellcasting", "template_origin"];
    const list = (key, check) => optionalList(d, key, 256, check);
    return exact(d, fields, options) && optional(d,"template_origin",validOrigin) &&
      integer(d.level, -1, 25) && integer(d.hp, 1, 5000) && integer(d.ac, 1, 80) &&
      integer(d.speed, 0, 200) && modifiers.every(key => integer(d[key], -10, 60)) &&
      optional(d, "attacks", rows => Array.isArray(rows) && integer(rows.length, 1, 10)) &&
      strikes(d).length <= 10 && strikes(d).every(validStrike) &&
      optional(d, "adjustment", n => ["weak", "normal", "elite"].includes(n)) &&
      list("traits", plain) && list("languages", plain) &&
      list("skills", s => exact(s, ["name", "modifier"], ["kind"]) &&
        (Object.hasOwn(s, "kind") ? s.kind === "lore" && plain(s.name, false, false, 160) && integer(s.modifier, -10, 200)
          : plain(s.name) && integer(s.modifier, -10, 60))) &&
      list("actions", a => validFeature(a, true)) &&
      ["items", "passives", "effects"].every(key => list(key, validFeature)) &&
      list("immunities", r => exact(r, ["name"]) && plain(r.name)) &&
      ["resistances", "weaknesses"].every(key => list(key, r => exact(r, ["name", "value"]) &&
        plain(r.name) && integer(r.value, 1, 999))) &&
      list("speeds", r => exact(r, ["name", "value"]) && ["fly", "swim", "climb", "burrow"].includes(r.name) &&
        integer(r.value, 1, 500)) &&
      list("senses", r => exact(r, ["name", "acuity"], ["range"]) && plain(r.name) &&
        ["precise", "imprecise", "vague"].includes(r.acuity) && optional(r, "range", n => integer(n, 1, 5000))) &&
      list("skill_modifiers", r => exact(r, ["name", "modifier", "condition"]) && plain(r.name) &&
        integer(r.modifier, -50, 100) && condition(r.condition)) &&
      list("spellcasting", validCasting);
  }
  return d.kind === "encounter" && exact(d, [...common, "party_level", "party_size", "creatures"]) &&
    integer(d.party_level, 1, 20) && integer(d.party_size, 1, 12) &&
    Array.isArray(d.creatures) && integer(d.creatures.length, 1, 12) &&
    d.creatures.every(c => exact(c, ["name", "level", "count"]) && plain(c.name) &&
      integer(c.level, -1, 25) && Math.abs(c.level - d.party_level) <= 4 && integer(c.count, 1, 20));
}

// Only known, own PF2e slugs can become keys. Preserve homebrew labels as
// inert text so an unrecognised skill or trait is never silently discarded.
function knownSlug(dictionary, name) {
  const slug = name.toLowerCase().replaceAll(" ", "-");
  return /^[a-z][a-z0-9-]*$/.test(slug) && slug !== "constructor" &&
    Object.hasOwn(dictionary ?? {}, slug) ? slug : null;
}

// Compare multisets after Foundry hooks, independent of assigned IDs and order.
function loreReceipt(items) {
  return Array.from(items).filter(i => i.type === "lore")
    .map(i => JSON.stringify([i.name, i.system?.mod?.value])).sort();
}

function resolveLabels(d) {
  const config = globalThis.CONFIG?.PF2E;
  const traitKeys = d.kind === "monster" ? config?.creatureTraits :
    d.item_type === "treasure" ? { precious:true } : config?.equipmentTraits;
  const traits = new Set(), languages = new Set(), skills = new Map(), custom = [];
  for (const name of d.traits ?? []) {
    const slug = knownSlug(traitKeys, name);
    if (slug) traits.add(slug);
    else custom.push("Trait · " + name);
  }
  for (const name of d.languages ?? []) {
    const slug = knownSlug(config?.languages, name);
    if (slug) languages.add(slug);
    else custom.push("Language · " + name);
  }
  const lore = [];
  for (const skill of d.skills ?? []) {
    if (skill.kind === "lore") {
      lore.push(skill);
      continue;
    }
    const { name, modifier } = skill;
    const slug = knownSlug(config?.skills, name);
    if (slug && !skills.has(slug)) skills.set(slug, { base:modifier });
    else custom.push("Skill · " + name + " · " + modifier);
  }
  const attributes = {}, senses = [], lines = [];
  for (const { name, modifier, condition } of d.skill_modifiers ?? []) {
    const slug = knownSlug(config?.skills, name);
    const text = "Conditional skill · " + name + " · " + modifier + " · " + condition;
    if (!slug) custom.push(text);
    else {
      if (!skills.has(slug)) skills.set(slug, { base:null });
      (skills.get(slug).special ??= []).push({ base:modifier, label:condition });
      lines.push(text);
    }
  }
  for (const [key, dictionary] of [["immunities", config?.immunityTypes], ["resistances", config?.resistanceTypes],
    ["weaknesses", config?.weaknessTypes]]) {
    for (const { name, value } of d[key] ?? []) {
      const type = knownSlug(dictionary, name);
      const text = [key, name, value].filter(v => v !== undefined).join(" · ");
      if (!type || type === "custom") custom.push(text);
      else {
        (attributes[key] ??= []).push(value === undefined ? { type } : { type, value });
        lines.push(text);
      }
    }
  }
  for (const { name, acuity, range } of d.senses ?? []) {
    const type = knownSlug(config?.senses, name);
    const text = "Sense · " + name + " · " + acuity + (range ? " · " + range + " ft" : "");
    if (!type) custom.push(text);
    else {
      senses.push({ type, acuity, range:range ?? null });
      lines.push(text);
    }
  }
  const speed = { value:d.speed };
  for (const { name, value } of d.speeds ?? []) {
    (speed.otherSpeeds ??= []).push({ type:name, value });
    lines.push("Speed · " + name + " · " + value + " ft");
  }
  const attacks = strikes(d).map(attack => {
    const values = [];
    for (const trait of attack.attack_traits ?? []) {
      const slug = knownSlug(config?.npcAttackTraits, trait);
      if (slug) values.push(slug);
      else custom.push(attack.name + " · Attack trait · " + trait);
    }
    return { attack, values };
  });
  return { traits:[...traits], languages:[...languages], skills:Object.fromEntries(skills), lore, custom,
    attributes, speed, senses, lines, attacks };
}

function spellLabels(d, labels, sources, template) {
  const {custom, lines} = labels;
  // The NPC has a single ritual DC. Older drafts used zero for unknown.
  // Honour removal and explicit edits. Never choose between conflicting DCs.
  const rituals = (d.spellcasting ?? []).filter(row => row.mode === "ritual");
  if (rituals.length) {
    const dcs = new Set(rituals.map(row => row.dc).filter(Boolean));
    const original = template?.actor.system.spellcasting?.rituals?.dc;
    if (dcs.size === 1) labels.ritualDC = [...dcs][0];
    else if (!dcs.size && integer(original, 1, 100)) labels.ritualDC = original;
    else if (dcs.size > 1) custom.push("Conflicting ritual DCs · Set one DC on the NPC sheet");
  }
  for (const row of d.spellcasting ?? []) {
    const ritual = row.mode === "ritual";
    const dc = ritual ? labels.ritualDC ?? row.dc : row.dc;
    const text = [row.name, row.mode, row.tradition, ritual && !dc ? "DC unspecified" : "DC " + dc,
      (!ritual || row.attack) && "Attack " + row.attack,
      row.slots && "Slots by rank 0+ " + row.slots.join("/")].filter(Boolean).join(" · ");
    if (!ritual) lines.push("Spellcasting entry · " + text);
    else if (labels.ritualDC && !row.attack && !row.slots) lines.push("Rituals · " + text);
    else custom.push("Ritual plan · " + text);
    for (const spell of row.spells ?? []) {
      const target = sources.matched.has(spell) ? lines : custom;
      target.push(row.name + " · Rank " + spell.rank + " · " + spell.name +
        (spell.uses ? " · Uses " + spell.uses : ""));
    }
  }
}

// PF2e derives maximum HP, level and modifiers from the base NPC. As in
// NPCPF2e.applyAdjustment, only current HP needs adjusting in the source.
function currentHP({ hp, level, adjustment }) {
  if (adjustment === "elite") return hp + (level >= 20 ? 30 : level >= 5 ? 20 : level >= 2 ? 15 : 10);
  if (adjustment === "weak") return Math.max(0, hp - (level >= 21 ? 30 : level >= 6 ? 20 : level >= 3 ? 15 : level >= 1 ? 10 : 0));
  return hp;
}

function ruleSummary(feature) {
  return (feature.rules ?? []).map(r =>
    "  Rule · " + [r.key, r.selector, r.type, r.slug, r.radius && r.radius + " ft", r.traits?.join(", "),
      r.adjustment?.all, r.path, r.mode, r.value, r.exceptions && "except magical bludgeoning",
      r.domain, r.option, r.diceNumber, r.dieSize, r.damageType,
      r.predicate && "When all · " + r.predicate.join(" AND ")].filter(v => v !== undefined).join(" · "));
}

function components(a) {
  return [{ damage:a.damage, damage_type:a.damage_type, category:a.damage_category, condition:a.damage_condition },
    ...(a.extra_damage ?? [])];
}

function damageLabel(row) {
  const text = [row.damage, row.damage_type, row.category].filter(Boolean).join(" ");
  return row.condition ? "Manual damage · " + text + " · Only when " + row.condition : text;
}

function actionNotes(f) {
  return [f.trigger && "Trigger · " + f.trigger, f.requirements && "Requirements · " + f.requirements].filter(Boolean);
}

function summary(d, labels, sources = noItems) {
  const labelLines = [];
  if (labels.traits.length) labelLines.push("Traits · " + labels.traits.join(", "));
  if (labels.languages.length) labelLines.push("Languages · " + labels.languages.join(", "));
  for (const [name, skill] of Object.entries(labels.skills)) if (skill.base !== null) labelLines.push("Skill · " + name + " · " + skill.base);
  for (const skill of labels.lore) labelLines.push("Lore · " + skill.name + " · " + skill.modifier);
  for (const text of labels.custom) labelLines.push("Text only · " + text);
  if (d.kind === "item") return [
    "Level " + d.level + " · " + d.rarity, d.price_gp + " gp · Bulk " + d.bulk,
    ...labelLines, ...ruleSummary(d)
  ];
  if (d.kind === "monster") return [
    "Base level " + d.level + " · HP " + d.hp + " · AC " + d.ac + " · Speed " + d.speed + " ft",
    "Adjustment · " + (d.adjustment ?? "normal") + " · Starting HP " + currentHP(d),
    "Fort " + d.fortitude + " · Ref " + d.reflex + " · Will " + d.will + " · Perception " + d.perception,
    ...labels.lines, ...labelLines,
    ...labels.attacks.map(({attack, values}) =>
      attack.name + " · Attack " + attack.attack + " · " + components(attack).map(damageLabel).join(" + ") +
      (attack.range_increment ? " · Range increment " + attack.range_increment + " ft" :
        attack.range_max ? " · Maximum range " + attack.range_max + " ft" : "") +
      (values.length ? " · " + values.join(", ") : "")),
    ...Object.entries({ actions:"Action", items:"Equipment", passives:"Passive", effects:"Unlimited effect" })
      .flatMap(([field, label]) => (d[field] ?? []).flatMap(f => [
        (field === "effects" && sources.matched.has(f) ? "Effect" : label) + " · " + f.name + (field === "actions" ? " · " + costLabel(f.cost) : "") + "\n" + f.description,
        ...actionNotes(f),
        ...(f.frequency ? ["Frequency · " + f.frequency.max + " per " + f.frequency.per] : []),
        ...ruleSummary(f)
      ]))
  ];
  const prices = [10, 15, 20, 30, 40, 60, 80, 120, 160];
  const total = d.creatures.reduce((xp, c) => xp + prices[c.level - d.party_level + 4] * c.count, 0);
  return [
    d.party_size + " characters · Level " + d.party_level + " · " + total + " XP",
    ...d.creatures.map(c => c.count + " × " + c.name + " · Level " + c.level)
  ];
}

function ruleFields(feature) {
  if (!feature.rules) return {};
  return { rules: feature.rules.map(r => {
    const profile = ruleProfile(r);
    if (profile) return profile;
    const { key, type, selector, value } = r;
    const fields = r.predicate ? { key, predicate:[...r.predicate] } : { key };
    if (key === "RollOption") return { ...fields, domain:r.domain, option:r.option };
    if (key === "DamageDice") return { ...fields, selector:[selector], diceNumber:r.diceNumber,
      dieSize:r.dieSize, damageType:r.damageType };
    if (key === "FlatModifier") return { ...fields, type, selector:[selector], value };
    return { ...fields, type:[type], value };
  }) };
}

function npcItems(d, html, labels, sources) {
  const items = labels.attacks.map(({attack, values}) => {
    const damageRolls = {}, notes = [];
    let i = 0;
    for (const row of components(attack)) {
      // A free-text condition must never be turned into an unconditional roll.
      if (row.condition) notes.push(html(damageLabel(row)));
      else {
        const roll = { damage:row.damage, damageType:row.damage_type };
        if (row.category) roll.category = row.category;
        damageRolls[i === 0 ? "primary" : "part" + i] = roll;
        i++;
      }
    }
    const system = { bonus:{ value:attack.attack }, damageRolls };
    // PF2e v14 stores ranged NPC strikes as melee documents with a range.
    if (attack.range_increment || attack.range_max) {
      system.range = { increment:attack.range_increment ?? null, max:attack.range_max ?? null };
    }
    if (values.length) system.traits = { value:values };
    if (notes.length) system.description = { value:notes.join("") };
    return embedded({ name:attack.name, type:"melee", system }, attack, sources);
  });
  for (const field of ["actions", "items", "passives", "effects"]) {
    for (const feature of d[field] ?? []) {
      const value = html(feature.description);
      const system = { description:{ value }, ...ruleFields(feature) };
      if (feature.frequency) {
        const { max, per } = feature.frequency;
        system.frequency = { value:max, max, per:frequencies[per] };
      }
      let type;
      if (field === "items") {
        type = "equipment";
        system.quantity = 1;
      } else if (field === "effects") {
        type = "effect";
        system.duration = { unit:"unlimited", value:-1, expiry:null, sustained:false };
      } else {
        type = "action";
        Object.assign(system, abilityFields(field === "actions" ? feature.cost : undefined));
      }
      const item = embedded({ name:feature.name, type, system }, feature, sources);
      // Trigger and requirements are independent GM fields. Prefix them
      // after choosing the body so restoring a native link keeps both.
      const prefix = actionNotes(feature).map(html).join("");
      if (prefix) item.system.description = {value:prefix + item.system.description.value};
      items.push(item);
    }
  }
  for (const row of d.spellcasting ?? []) {
    if (row.mode === "ritual") {
      items.push(...attachSpells(row, null, sources));
      continue;
    }
    const slots = {};
    for (const [rank, max] of (row.slots ?? []).entries()) {
      slots["slot" + rank] = { value:max, max, prepared:[] };
    }
    const entry = { type:"spellcastingEntry", name:row.name, system:{
      prepared:{ value:row.mode }, tradition:{ value:row.tradition }, spelldc:{ dc:row.dc, value:row.attack }, slots
    } };
    items.push(entry, ...attachSpells(row, entry, sources));
  }
  return items;
}

function documentFor(d, escape, labels, sources = noItems) {
  const ownership = { default: CONST.DOCUMENT_OWNERSHIP_LEVELS.NONE };
  const name = d.name;
  const html = text => "<p>" + escape(text).replaceAll("\n", "<br>") + "</p>";
  const description = html(d.description) + labels.custom.map(html).join("");
  if (d.kind === "item") return {
    type: "Item", label: d.item_type === "treasure" ? "PF2e treasure" : "PF2e equipment item",
    data: { name, ownership, type: d.item_type ?? "equipment", system: {
      ...(d.item_type === "treasure" ? { category: null } : {}),
      description: { value: description }, level: { value: d.level },
      traits: { rarity: d.rarity, value: labels.traits }, quantity: 1, price: { value: { gp: d.price_gp } },
      bulk: { value: d.bulk === "L" ? 0.1 : Number(d.bulk) }, ...ruleFields(d)
    } }
  };
  if (d.kind === "monster") return {
    type: "Actor", label: "PF2e NPC", data: { name, ownership, type: "npc", system: {
      details: { level: { value: d.level }, privateNotes: description,
        languages: { value: labels.languages, details: "" } },
      attributes: { hp: { value: currentHP(d), max: d.hp }, ac: { value: d.ac }, speed: labels.speed,
        ...labels.attributes,
        adjustment: d.adjustment === "normal" ? null : d.adjustment ?? null },
      ...(labels.ritualDC ? {spellcasting:{rituals:{dc:labels.ritualDC}}} : {}),
      traits: { value: labels.traits }, skills: labels.skills, perception: { mod: d.perception, senses:labels.senses },
      saves: { fortitude: { value: d.fortitude }, reflex: { value: d.reflex }, will: { value: d.will } }
    }, items: npcItems(d, html, labels, sources) }
  };
  // A roster contains names, not authoritative actor IDs. Do not resolve them
  // by name, spawn tokens, alter initiative or activate a combat.
  return {
    type: "JournalEntry", label: "PF2e encounter", data: { name, ownership,
      pages: [{ name, type: "text", text: {
        format: CONST.JOURNAL_ENTRY_PAGE_FORMATS.HTML,
        content: html(d.description) + html(summary(d, labels).join("\n"))
      } }]
    }
  };
}

// The relay never chooses a Foundry actor or sends a custom Document.
// These options are local to the reviewing GM. Any change is shown in
// another review before the single create call.
function candidate(actor, level) {
  return actor?.type === "npc" && !actor.isToken && !actor.inCompendium &&
    actor.visible === true && actor.system?.details?.level?.value === level &&
    typeof actor.id === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(actor.id) &&
    actor.uuid === "Actor." + actor.id && plain(actor.name) &&
    actor.testUserPermission?.(game.user, CONST.DOCUMENT_OWNERSHIP_LEVELS.OBSERVER) === true;
}

function localOptions(d, escape) {
  if (d.item_type === "treasure" || d.actions?.length >= 256) return;
  if (d.kind === "item") return {
    content: '<label>Item type <select name="gear"><option value="equipment">Equipment</option>' +
      '<option value="treasure">Treasure</option></select></label>',
    select: fields => fields?.gear?.value === "treasure" ? { treasure:true } : true
  };
  if (d.kind === "monster") return {
    content: `<details><summary>Add an action</summary>
      <label>Action name <input name="ability" maxlength="80"></label>
      <label>Cost <select name="cost"><option>1</option><option>2</option><option>3</option><option value="0">${FREE_ACTION}</option>
        <option value="reaction">${REACTION}</option></select></label>
      <label>Description <textarea name="description" maxlength="1000"></textarea></label></details>`,
    select(fields) {
      const name = fields?.ability?.value.trim(), text = fields?.description?.value.trim();
      const raw = fields?.cost?.value;
      const cost = ["0", "1", "2", "3"].includes(raw) ? Number(raw) : raw;
      return name || text ? { action:{ name, text, cost } } : true;
    }
  };
  const choices = d.creatures.map(c => {
    const entries = new Map();
    for (const actor of game.actors) {
      if (candidate(actor, c.level)) entries.set(actor.id, { actor, name:actor.name });
      if (entries.size === 256) break;
    }
    return entries;
  });
  if (choices.some(rows => !rows.size)) return;
  const placement = placementOptions(d, escape);
  return {
    content: `<details><summary>Stage linked encounter</summary>
      <p>Optional. Select a world NPC for every group, or leave all blank.
      Create approves a private journal, a new inactive scene and an unstarted encounter.</p>
      ${choices.map((rows,i) => `<label>${escape(d.creatures[i].name)} · Level ${d.creatures[i].level}
        <select name="npc${i}"><option value="">No link</option>
        ${Array.from(rows, ([id, row]) => `<option value="${id}">${escape(row.name)} · ${id}</option>`).join("")}
        </select></label>`).join("")}
      ${placement?.content ?? ""}</details>`,
    select(fields) {
      const ids = choices.map((_, i) => fields?.["npc" + i]?.value);
      const stage = placement?.select(fields);
      return ids.some(Boolean) || stage ? { refs:ids.map((id, i) => ({ id, ...choices[i].get(id) })), stage } : true;
    }
  };
}

function customise(d, proposal, preview, selection, escape) {
  const { data } = proposal;
  if (d.kind === "item" && selection.treasure) {
    d.item_type = "treasure";
    const labels = resolveLabels(d);
    const treasure = documentFor(d, escape, labels);
    proposal.label = treasure.label;
    Object.assign(data, treasure.data);
    preview.text = [...summary(d, labels), "", d.description].join("\n");
  } else if (d.kind === "monster" && selection.action) {
    const { name, text, cost } = selection.action;
    if (!plain(name) || !text || text.length > 1000 || !plain(text, true) || !validCost(cost)) return false;
    data.items.push({ name, type:"action", system:{
      ...abilityFields(cost),
      description:{ value:"<p>" + escape(text).replaceAll("\n", "<br>") + "</p>" }
    } });
    preview.text += "\n\nAdditional action · " + name + " · " + costLabel(cost) + "\n" + text;
  } else if (d.kind === "encounter" && selection.refs) {
    if (!selection.refs.every(ref => ref.actor)) return false;
    preview.text += enhancedEncounter() ? "\n\nWorld NPCs · Journal links and hidden Encounter roster" :
      "\n\nWorld NPCs · Journal links only";
    for (const [i, ref] of selection.refs.entries()) {
      const group = d.creatures[i];
      const line = group.count + " × " + group.name;
      preview.text += "\n" + line + " → " + ref.name + " (" + ref.id + ")";
      // Only ids selected from current world actors reach this enricher.
      data.pages[0].text.content += "<p>" + escape(line) + " → @UUID[Actor." + ref.id + "]</p>";
    }
  } else return false;
  return true;
}

function referencesCurrent(d, selection) {
  return !selection.refs || selection.refs.every(({ actor, id, name }, i) =>
    game.actors.get(id) === actor && actor.id === id && actor.name === name && candidate(actor, d.creatures[i].level));
}

// Server-selected notices are inert data. Never interpolate a licence into
// a UUID reference, inline roll or HTML attribute.
async function verifyNotices(bundle, rows) {
  if (!bundle || Array.isArray(bundle) || typeof bundle !== "object" ||
      !Array.isArray(rows) || !globalThis.crypto?.subtle) return false;
  const used = new Set(rows.filter(r => r && Object.hasOwn(r,"notice_id")).map(r => r.notice_id));
  if (!used.size || used.size !== Object.keys(bundle).length) return false;
  for (const [id, text] of Object.entries(bundle)) {
    if (!used.has(id) || typeof text !== "string" || !text.trim()) return false;
    const bytes = new TextEncoder().encode(text);
    if (bytes.length > 131072) return false;
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    if (Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2,"0")).join("") !== id) return false;
  }
  return true;
}

function reviewedSources(rows, bundle) {
  const keys = ["id","system","revision","publication","license","notice","ai","export"];
  return Array.isArray(rows) && rows.length > 0 && rows.length <= 32 &&
    rows.every(row => exact(row,row?.notice_id ? keys.map(k => k === "notice" ? "notice_id" : k) : keys) && typeof row.id === "string" && /^[a-f0-9]{64}$/.test(row.id) &&
      row.system === "pf2e" && typeof row.revision === "string" && row.revision.length > 0 &&
      row.revision.length <= 100 && typeof row.publication === "string" &&
      row.publication.trim() && row.publication.length <= 320 &&
      typeof row.ai === "boolean" && row.export === true &&
      row.license === rows[0].license && ["ORC","OGL"].includes(row.license) &&
      (row.notice_id ? typeof row.notice_id === "string" && !!bundle && Object.hasOwn(bundle,row.notice_id) :
        typeof row.notice === "string" && row.notice.trim() && row.notice.length <= 21000)) &&
    new Set(rows.map(r => r.id)).size === rows.length &&
    new TextEncoder().encode(JSON.stringify(rows)).length <= 24000;
}

export async function createWizard(request, active, signal, review, escape, artworkOrigin) {
  const result = status => ({ op: "result", status });
  const { user, world, system } = game;
  const current = () => active() && game.user === user && game.world === world &&
    game.system === system && system?.id === "pf2e";
  if (!current()) return result("conflict");
  if (!exact(request, ["op", "draft"]) || request.op !== "wizard" || !request.draft) return result("failed");
  const d = structuredClone(request.draft);
  const notices = d.attribution;
  const registry = d.game_notices;
  if (new TextEncoder().encode(JSON.stringify(request)).length > (registry ? 196608 : 32768)) return result("failed");
  if (Object.hasOwn(d,"game_notices")) {
    if (!await verifyNotices(registry, notices)) return result("failed");
    if (!current() || signal?.aborted) return result("conflict");
    delete d.game_notices;
  }
  if (Object.hasOwn(d,"attribution")) {
    if (!reviewedSources(notices,registry)) return result("failed");
    delete d.attribution;
  }
  const artwork = d.artwork;
  if (Object.hasOwn(d,"artwork")) {
    if (!["monster","item"].includes(d.kind) || !validArtwork(artwork, artworkOrigin)) return result("failed");
    delete d.artwork;
  }
  if (!valid(d)) return result("failed");
  // Build the inert preview and exact source before yielding to the reviewer.
  const labels = resolveLabels(d);
  let lookup, existing, template, sources = noItems;
  if (d.template_origin) {
    try {
      template = await localTemplate(d, current);
    } catch { return result("conflict"); }
    if (!current() || signal?.aborted || (template && !template.current())) return result("conflict");
  }
  const needsLinks = JSON.stringify(d).includes("[[");
  const hasParts = d.kind === "monster" && (labels.attacks.length || d.actions || d.passives ||
    d.effects || d.items || d.spellcasting?.some(row => row.spells?.length));
  const hasLibrary = game.packs?.size || Array.from(game.items?.values() ?? []).some(item => item.type);
  if (needsLinks || ((hasParts || d.kind === "item") && hasLibrary)) {
    try {
      lookup = await wizardLookup(current);
      if (d.kind === "item") existing = await lookup.item(d.name, d.item_type ?? "equipment");
      if (hasParts) sources = await resolveItems(d, labels.attacks, lookup, template, validRule);
    } catch {
      return result("conflict");
    }
    if (!lookup.current()) return result("conflict");
  }
  let artMatch;
  const encounter = d.kind === "encounter";
  const enhanced = encounter && enhancedEncounter();
  const live = () => current() && (!template || template.current()) && (!lookup || lookup.current()) && (!artMatch || artMatch.current()) &&
    (!encounter || enhancedEncounter() === enhanced);
  // A requested standalone item must never silently replace a GM document
  // or make a second copy. No document identifiers leave this client.
  const reuse = async doc => {
    const text = [doc.type + " · " + (doc.pack || "World items"),
      "Keep this item unchanged. The wizard edits will not be applied. Rename the proposal to create a separate item."].join("\n");
    if (!await review({name:doc.name, text}, null, "Existing permissions", signal, "PF2e item", {reuse:true})) {
      return result("rejected");
    }
    if (!live()) return result("conflict");
    doc.sheet?.render?.({force:true});
    return result("reused");
  };
  if (existing) return reuse(existing);
  if (d.kind === "item" && lookup?.ambiguous(d.name, d.item_type ?? "equipment")) return result("conflict");
  const format = text => escape(lookup && text.includes("[[") ? lookup.link(text) : text);
  spellLabels(d, labels, sources, template);
  const proposal = documentFor(d, format, labels, sources);
  const { type, data } = proposal;
  if (labels.lore.length) data.items.push(...loreItems(labels.lore, template));
  const preview = { name: d.name, text: [...summary(d, labels, sources), "", d.description].join("\n") };
  const visibilityPrompt = "Original public notes can be shown on the Actor sheet or kept in GM notes.";
  if (template) {
    const extra = labels.custom.map(text => "<p>" + format(text) + "</p>").join("");
    const additions = restoreActor(data, d, template, extra);
    if (additions.length) preview.text = additions.join("\n") + "\n" + preview.text;
    const note = data.system.details.publicNotes ? visibilityPrompt :
      "The wizard description stays in GM notes.";
    preview.text = "Restore native details from " + template.actor.name + " · " + template.pack +
      "\nUse local statistics, selected item details and unedited rich text. " + note + "\n\n" + preview.text;
  } else if (d.template_origin) {
    preview.text = "No unique installed PF2e source for " + d.template_origin.name +
      ". Only wizard fields and individually matched items are available. Cancel to check your packs.\n\n" + preview.text;
  }
  if (notices) {
    data.flags = {"power-word-quill-connector":{gameSources:notices,...(registry ? {gameNotices:registry} : {})}};
    const credit = [...notices.map(s => s.publication + " · " + s.license + (s.notice ? "\n" + s.notice : "")),
      ...Object.values(registry ?? {})].join("\n\n");
    preview.text += "\n\nGame content\n" + credit;
    const html = "<hr><p>" + escape(credit).replaceAll("@","&#64;").replaceAll("[","&#91;")
      .replaceAll("\n","<br>") + "</p>";
    if (encounter) data.pages[0].text.content += html;
    else if (type === "Actor") data.system.details.privateNotes += html;
    else data.system.description.value += html;
  }
  if (lookup) {
    const notes = [...lookup.notes(), ...sources.lines];
    if (notes.length) preview.text = ["Foundry references", ...notes, "", preview.text].join("\n");
  }
  if (enhanced) preview.text = "Use Monk’s Enhanced Journal · Encounter. Only selected NPCs enter its roster.\n" + preview.text;
  if (encounter) preview.text = "Create a private journal and matching blank 40 × 40 square scene, " +
    "hidden from navigation. Link a new inactive, unstarted Combat named PWQ Encounter to that scene. " +
    "The current scene and active combat stay unchanged.\n\n" + preview.text;
  const audience = encounter ? "Game masters only for scene and journal. The combat tracker may show PWQ Encounter." : "Game masters only";
  let image;
  if (artwork) {
    try {
      image = await downloadArtwork(artwork, artworkOrigin, signal);
    } catch {
      return result("failed");
    }
    if (!live()) return result("conflict");
  }
  if (!artwork && type === "Actor" && !data.img && game.modules?.size) {
    try {
      artMatch = await matchArtwork(d.name, current, signal);
    } catch { /* Optional packs must never block creation. */ }
    if (!live()) return result("conflict");
    if (artMatch) {
      // Foundry can normalize nested prototype token fields during creation.
      // Keep the approved pack snapshot independent for the post-write check.
      Object.assign(data,structuredClone(artMatch.data));
      preview.text = "Use matching artwork from " + artMatch.label + ".\n" + preview.text;
    }
  }
  if (template) restoreToken(data,d,template,!!image);
  const ring = type === "Actor" && image ? tokenizer() : undefined;
  // Never re-encode publisher artwork into the public uploads directory.
  const confirm = !image ? options => review(preview, null, audience, signal, proposal.label, options) : async options => {
    const previewURL = URL.createObjectURL(image);
    const text = "Save the portrait to Foundry’s public data directory" +
      (ring ? " and create a token ring with " + ring.label : "") + ".\n" + preview.text;
    try {
      return await review({ ...preview, previewURL, text }, null, audience, signal, proposal.label, options);
    } finally {
      URL.revokeObjectURL(previewURL);
    }
  };
  const options = localOptions(d, escape);
  const details = template && data.system.details;
  let keepPrivate = false;
  const selection = await confirm(!details?.publicNotes ? options : {
    content: '<label>Original public notes <select name="noteVisibility">' +
      '<option value="sheet">Show on Actor sheet</option><option value="private">GM notes only</option>' +
      '</select></label>' + (options?.content ?? ""),
    select(fields) {
      keepPrivate = fields?.noteVisibility?.value === "private";
      return options?.select(fields) ?? true;
    }
  });
  if (!selection) return result("rejected");
  if (!live()) return result("conflict");
  if (keepPrivate) {
    details.privateNotes = details.publicNotes + details.privateNotes;
    delete details.publicNotes;
  }
  if (selection !== true) {
    if (keepPrivate || details?.publicNotes) {
      preview.text = preview.text.replace(visibilityPrompt, keepPrivate ?
        "Original notes will be visible to GMs only." : "Original public notes will be visible on the sheet.");
    }
    if (!customise(d, proposal, preview, selection, format)) return result("failed");
    if (!referencesCurrent(d, selection)) return result("conflict");
    if (selection.treasure && lookup) {
      let treasure;
      try {
        treasure = await lookup.item(d.name, "treasure");
      } catch {
        return result("conflict");
      }
      if (!live() || lookup.ambiguous(d.name, "treasure")) return result("conflict");
      if (treasure) return reuse(treasure);
    }
    if (!await confirm()) return result("rejected");
    if (!live() || !referencesCurrent(d, selection)) return result("conflict");
  }
  const allowed = () => live() && referencesCurrent(d, selection) &&
    (d.kind !== "item" || !worldMatch(d.name, data.type));
  if (encounter) return result(await createEncounter(d, data, selection, allowed,
    () => referencesCurrent(d, selection), escape));
  if (!allowed()) return result("conflict");
  const folder = await exportFolder(type, allowed);
  if (!folder || !allowed() || !currentFolder(folder, type)) return result("conflict");
  data.folder = folder.id;
  if (image) {
    try {
      data.img = await uploadArtwork(image, () => allowed() && currentFolder(folder, type));
    } catch {
      return result("partial");
    }
    if (!allowed() || !currentFolder(folder, type)) return result("partial");
  }
  if (type === "Actor" && data.img) (data.prototypeToken ??= {}).texture ??= {src:data.img};
  const directory = type === "Actor" ? game.actors : game.items;
  let created;
  const expected = spellReceipt(data.items ?? []);
  const expectedLore = loreReceipt(data.items ?? []);
  try {
    created = await foundry.documents[type].implementation.create(data, data.items?.some(item => item._id) ? { keepEmbeddedIds:true } : {});
  } finally {
    refreshExports(directory);
  }
  if (!created) return result("failed");
  if (!live() || !inFolder(created, folder) || created.name !== preview.name || !privateDocument(created)) {
    return result("conflict");
  }
  if (!spellsIntact(created, expected) ||
      (expectedLore.length && JSON.stringify(loreReceipt(created.items?.values() ?? [])) !== JSON.stringify(expectedLore)) ||
      (data.img && created.img !== data.img)) return result("partial");
  if (ring) {
    // A failed third-party write is ambiguous. Never retry with another
    // provider, and never tokenize a matching existing Actor or placed token.
    if (game.actors.get(created.id) !== created || tokenizer()?.module !== ring.module) return result("partial");
    try {
      const receipt = await ring.run(created);
      if (!live() || receipt === false || receipt === null ||
          game.actors.get(created.id) !== created || created.img !== data.img ||
          !inFolder(created, folder) || !privateDocument(created)) return result("partial");
    } catch {
      return result("partial");
    }
  }
  return result("created");
}
