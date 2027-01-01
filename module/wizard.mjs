import { placementOptions, stageEncounter, notifyStage } from "./staging.mjs";
// This module projects a closed schema. Never spread a proposal into a Document.
const exact = (obj, fields, optional = []) => obj && typeof obj === "object" && !Array.isArray(obj) &&
  Object.keys(obj).every(key => fields.includes(key) || optional.includes(key)) &&
  fields.every(key => Object.hasOwn(obj, key));
const integer = (n, low, high) => Number.isInteger(n) && n >= low && n <= high;
const common = ["system", "kind", "name", "description"];
const modifiers = ["fortitude", "reflex", "will", "perception", "attack"];

function plain(text, description = false) {
  if (typeof text !== "string" ||
      /[<>]|@[\p{L}\p{N}_.:-]+\s*\[|\[\[|\]\]|\{\{|[a-fA-F0-9]{64}/u.test(text) ||
      /[\p{Cc}\p{Cf}\p{Cs}]/u.test(description ? text.replaceAll("\n", "") : text)) return false;
  const size = Array.from(text).length;
  return description ? size <= 3000 : size > 0 && size <= 80 && text.trim() === text;
}

const damageTypes = ["slashing", "piercing", "bludgeoning", "fire", "cold", "electricity"];
const optionalList = (obj, key, max, check) => !Object.hasOwn(obj, key) ||
  (Array.isArray(obj[key]) && integer(obj[key].length, 1, max) && obj[key].every(value => check(value)));

function validRule(r) {
  if (r?.key === "FlatModifier") {
    return exact(r, ["key", "selector", "type", "value"]) &&
      ["ac", "fortitude", "reflex", "will", "perception", "attack-roll", "damage"].includes(r.selector) &&
      ["status", "circumstance", "item", "untyped"].includes(r.type) &&
      integer(r.value, -20, 20) && r.value !== 0;
  }
  return exact(r, ["key", "type", "value"]) && ["Resistance", "Weakness"].includes(r.key) &&
    damageTypes.includes(r.type) && integer(r.value, 1, 50);
}

function validFeature(f, action = false) {
  const required = action ? ["name", "cost", "description"] : ["name", "description"];
  return exact(f, required, ["rules"]) && plain(f.name) && plain(f.description, true) &&
    Array.from(f.description).length <= 500 && (!action || (integer(f.cost, 1, 3) && f.description.trim())) &&
    optionalList(f, "rules", 6, validRule);
}

function validStrike(s) {
  return exact(s, ["name", "attack", "damage", "damage_type"]) && plain(s.name) &&
    integer(s.attack, -10, 60) && typeof s.damage === "string" &&
    /^(?:[1-9]|10)d(?:4|6|8|10|12)(?:\+(?:0|[1-9][0-9]?|100))?$/.test(s.damage) &&
    damageTypes.includes(s.damage_type);
}

function primaryStrike(d) {
  return { name: d.strike, attack: d.attack, damage: d.damage, damage_type: d.damage_type };
}

function valid(d) {
  if (d?.system !== "pf2e" || !plain(d.name) || !plain(d.description, true)) return false;
  if (d.kind === "item") {
    return exact(d, [...common, "level", "price_gp", "rarity", "bulk"], ["item_type", "traits", "rules"]) &&
      (!Object.hasOwn(d, "item_type") || ["equipment", "treasure"].includes(d.item_type)) &&
      optionalList(d, "traits", 16, plain) && optionalList(d, "rules", 6, validRule) &&
      integer(d.level, 0, 30) && integer(d.price_gp, 0, 1000000) &&
      ["common", "uncommon", "rare", "unique"].includes(d.rarity) &&
      ["0", "L", "1", "2", "3", "4", "5"].includes(d.bulk);
  }
  if (d.kind === "monster") {
    const fields = [...common, ...modifiers, "level", "hp", "ac", "speed", "strike", "damage", "damage_type"];
    return exact(d, fields, ["adjustment", "traits", "languages", "skills", "attacks", "actions", "items", "passives", "effects"]) &&
      integer(d.level, -1, 25) && integer(d.hp, 1, 5000) && integer(d.ac, 1, 80) &&
      integer(d.speed, 0, 200) && modifiers.every(key => integer(d[key], -10, 60)) &&
      validStrike(primaryStrike(d)) && optionalList(d, "attacks", 6, validStrike) &&
      (!Object.hasOwn(d, "adjustment") || ["weak", "normal", "elite"].includes(d.adjustment)) &&
      optionalList(d, "traits", 16, plain) && optionalList(d, "languages", 16, plain) &&
      optionalList(d, "skills", 12, s => exact(s, ["name", "modifier"]) && plain(s.name) && integer(s.modifier, -10, 60)) &&
      optionalList(d, "actions", 8, a => validFeature(a, true)) &&
      ["items", "passives", "effects"].every(key => optionalList(d, key, 8, validFeature));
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
  for (const { name, modifier } of d.skills ?? []) {
    const slug = knownSlug(config?.skills, name);
    if (slug && !skills.has(slug)) skills.set(slug, { base:modifier });
    else custom.push("Skill · " + name + " · " + modifier);
  }
  return { traits:[...traits], languages:[...languages], skills:Object.fromEntries(skills), custom };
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
    "  Rule · " + [r.key, r.selector, r.type, r.value].filter(v => v !== undefined).join(" · "));
}

function summary(d, labels) {
  const labelLines = [];
  if (labels.traits.length) labelLines.push("Traits · " + labels.traits.join(", "));
  if (labels.languages.length) labelLines.push("Languages · " + labels.languages.join(", "));
  for (const [name, skill] of Object.entries(labels.skills)) labelLines.push("Skill · " + name + " · " + skill.base);
  for (const text of labels.custom) labelLines.push("Text only · " + text);
  if (d.kind === "item") return [
    "Level " + d.level + " · " + d.rarity, d.price_gp + " gp · Bulk " + d.bulk,
    ...labelLines, ...ruleSummary(d)
  ];
  if (d.kind === "monster") return [
    "Base level " + d.level + " · HP " + d.hp + " · AC " + d.ac + " · Speed " + d.speed + " ft",
    "Adjustment · " + (d.adjustment ?? "normal") + " · Starting HP " + currentHP(d),
    "Fort " + d.fortitude + " · Ref " + d.reflex + " · Will " + d.will + " · Perception " + d.perception,
    ...labelLines,
    ...[primaryStrike(d), ...(d.attacks ?? [])].map(a =>
      a.name + " · Attack " + a.attack + " · " + a.damage + " " + a.damage_type),
    ...Object.entries({ actions:"Action", items:"Equipment", passives:"Passive", effects:"Unlimited effect" })
      .flatMap(([field, label]) => (d[field] ?? []).flatMap(f => [
        label + " · " + f.name + (f.cost ? " · Cost " + f.cost : "") + "\n" + f.description,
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
  // PF2e v14 expects lists for FlatModifier selectors and IWR types.
  return { rules: feature.rules.map(({ key, type, selector, value }) => key === "FlatModifier" ?
    { key, type, selector:[selector], value } : { key, type:[type], value }) };
}

function npcItems(d, html) {
  const items = [primaryStrike(d), ...(d.attacks ?? [])].map(a => ({
    name: a.name, type: "melee", system: {
      bonus: { value: a.attack }, damageRolls: { primary: { damage: a.damage, damageType: a.damage_type } }
    }
  }));
  for (const field of ["actions", "items", "passives", "effects"]) {
    for (const feature of d[field] ?? []) {
      const system = { description:{ value:html(feature.description) }, ...ruleFields(feature) };
      let type;
      if (field === "items") {
        type = "equipment";
        system.quantity = 1;
      } else if (field === "effects") {
        type = "effect";
        system.duration = { unit:"unlimited", value:-1, expiry:null, sustained:false };
      } else {
        type = "action";
        system.actionType = { value:field === "actions" ? "action" : "passive" };
        system.actions = { value:feature.cost ?? null };
      }
      items.push({ name:feature.name, type, system });
    }
  }
  return items;
}

function documentFor(d, escape, labels) {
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
      attributes: { hp: { value: currentHP(d), max: d.hp }, ac: { value: d.ac }, speed: { value: d.speed },
        adjustment: d.adjustment === "normal" ? null : d.adjustment ?? null },
      traits: { value: labels.traits }, skills: labels.skills, perception: { mod: d.perception },
      saves: { fortitude: { value: d.fortitude }, reflex: { value: d.reflex }, will: { value: d.will } }
    }, items: npcItems(d, html) }
  };
  // A roster contains names, not authoritative actor IDs. Do not resolve them
  // by name, spawn tokens, alter initiative or activate a combat.
  return {
    type: "JournalEntry", label: "PF2e encounter journal", data: { name, ownership,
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
  if (d.item_type === "treasure" || d.actions?.length >= 8) return;
  if (d.kind === "item") return {
    content: '<label>Item type <select name="gear"><option value="equipment">Equipment</option>' +
      '<option value="treasure">Treasure</option></select></label>',
    select: fields => fields?.gear?.value === "treasure" ? { treasure:true } : true
  };
  if (d.kind === "monster") return {
    content: `<details><summary>Add an action</summary>
      <label>Action name <input name="ability" maxlength="80"></label>
      <label>Cost <select name="cost"><option>1</option><option>2</option><option>3</option></select></label>
      <label>Description <textarea name="description" maxlength="1000"></textarea></label></details>`,
    select(fields) {
      const name = fields?.ability?.value.trim(), text = fields?.description?.value.trim();
      return name || text ? { action:{ name, text, cost:Number(fields?.cost?.value) } } : true;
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
      Create approves only the private journal.</p>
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
    if (!plain(name) || !text || text.length > 1000 || !plain(text, true) || !integer(cost, 1, 3)) return false;
    data.items.push({ name, type:"action", system:{
      actionType:{ value:"action" }, actions:{ value:cost },
      description:{ value:"<p>" + escape(text).replaceAll("\n", "<br>") + "</p>" }
    } });
    preview.text += "\n\nAdditional action · " + name + " · Cost " + cost + "\n" + text;
  } else if (d.kind === "encounter" && selection.refs) {
    if (!selection.refs.every(ref => ref.actor)) return false;
    preview.text += "\n\nWorld NPCs · Journal links only";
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

export async function createWizard(request, active, signal, review, escape) {
  const result = status => ({ op: "result", status });
  const { user, world, system } = game;
  const current = () => active() && game.user === user && game.world === world &&
    game.system === system && system?.id === "pf2e";
  if (!current()) return result("conflict");
  if (!exact(request, ["op", "draft"]) || request.op !== "wizard" || !valid(request.draft)) return result("failed");
  const d = structuredClone(request.draft);
  // Build the inert preview and exact source before yielding to the reviewer.
  const labels = resolveLabels(d);
  const proposal = documentFor(d, escape, labels);
  const { type, data } = proposal;
  const preview = { name: d.name, text: [...summary(d, labels), "", d.description].join("\n") };
  const selection = await review(preview, null, "Game masters only", signal, proposal.label, localOptions(d, escape));
  if (!selection) return result("rejected");
  if (!current()) return result("conflict");
  if (selection !== true) {
    if (!customise(d, proposal, preview, selection, escape)) return result("failed");
    if (!referencesCurrent(d, selection)) return result("conflict");
    if (!await review(preview, null, "Game masters only", signal, proposal.label)) return result("rejected");
    if (!current() || !referencesCurrent(d, selection)) return result("conflict");
  }
  const created = await foundry.documents[type].implementation.create(data);
  if (!created) return result("failed");
  if (!current() || created.name !== preview.name ||
      created.ownership?.default !== CONST.DOCUMENT_OWNERSHIP_LEVELS.NONE ||
      Object.entries(created.ownership).some(([id, level]) => level > 0 && !game.users.get(id)?.isGM)) {
    return result("conflict");
  }
  if (selection.stage) {
    // A new, independent GM action. Close the relay request immediately and
    // never let token placement affect the journal creation receipt.
    void stageEncounter(d, selection, created, () => referencesCurrent(d, selection), escape)
      .then(notifyStage);
  }
  return result("created");
}
