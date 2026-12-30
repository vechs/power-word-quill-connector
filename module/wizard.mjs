import { placementOptions, stageEncounter, notifyStage } from "./staging.mjs";
// This module projects a closed schema. Never spread a proposal into a Document.
const exact = (obj, fields) => obj && typeof obj === "object" && !Array.isArray(obj) &&
  Object.keys(obj).length === fields.length && fields.every(key => Object.hasOwn(obj, key));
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

function valid(d) {
  if (d?.system !== "pf2e" || !plain(d.name) || !plain(d.description, true)) return false;
  if (d.kind === "item") {
    const fields = [...common, "level", "price_gp", "rarity", "bulk"];
    if (Object.hasOwn(d, "item_type")) {
      if (!["equipment", "treasure"].includes(d.item_type)) return false;
      fields.push("item_type");
    }
    return exact(d, fields) &&
      integer(d.level, 0, 30) && integer(d.price_gp, 0, 1000000) &&
      ["common", "uncommon", "rare", "unique"].includes(d.rarity) &&
      ["0", "L", "1", "2", "3", "4", "5"].includes(d.bulk);
  }
  if (d.kind === "monster") {
    const fields = [...common, ...modifiers, "level", "hp", "ac", "speed", "strike", "damage", "damage_type"];
    if (Object.hasOwn(d, "actions")) {
      if (!Array.isArray(d.actions) || !integer(d.actions.length, 1, 3) ||
          !d.actions.every(a => exact(a, ["name", "cost", "description"]) && plain(a.name) &&
            integer(a.cost, 1, 3) && plain(a.description, true) && a.description.trim() &&
            Array.from(a.description).length <= 500)) return false;
      fields.push("actions");
    }
    return exact(d, fields) &&
      integer(d.level, -1, 25) && integer(d.hp, 1, 5000) && integer(d.ac, 1, 80) &&
      integer(d.speed, 0, 200) && modifiers.every(key => integer(d[key], -10, 60)) &&
      plain(d.strike) && typeof d.damage === "string" &&
      /^(?:[1-9]|10)d(?:4|6|8|10|12)(?:\+(?:0|[1-9][0-9]?|100))?$/.test(d.damage) &&
      ["slashing", "piercing", "bludgeoning", "fire", "cold", "electricity"].includes(d.damage_type);
  }
  return d.kind === "encounter" && exact(d, [...common, "party_level", "party_size", "creatures"]) &&
    integer(d.party_level, 1, 20) && integer(d.party_size, 1, 12) &&
    Array.isArray(d.creatures) && integer(d.creatures.length, 1, 12) &&
    d.creatures.every(c => exact(c, ["name", "level", "count"]) && plain(c.name) &&
      integer(c.level, -1, 25) && Math.abs(c.level - d.party_level) <= 4 && integer(c.count, 1, 20));
}

function summary(d) {
  if (d.kind === "item") return [
    "Level " + d.level + " · " + d.rarity, d.price_gp + " gp · Bulk " + d.bulk
  ];
  if (d.kind === "monster") return [
    "Level " + d.level + " · HP " + d.hp + " · AC " + d.ac + " · Speed " + d.speed + " ft",
    "Fort " + d.fortitude + " · Ref " + d.reflex + " · Will " + d.will + " · Perception " + d.perception,
    d.strike + " · Attack " + d.attack + " · " + d.damage + " " + d.damage_type,
    ...(d.actions ?? []).map(a => a.name + " · Cost " + a.cost + "\n" + a.description)
  ];
  const prices = [10, 15, 20, 30, 40, 60, 80, 120, 160];
  const total = d.creatures.reduce((xp, c) => xp + prices[c.level - d.party_level + 4] * c.count, 0);
  return [
    d.party_size + " characters · Level " + d.party_level + " · " + total + " XP",
    ...d.creatures.map(c => c.count + " × " + c.name + " · Level " + c.level)
  ];
}

function documentFor(d, escape) {
  const ownership = { default: CONST.DOCUMENT_OWNERSHIP_LEVELS.NONE };
  const name = d.name;
  const html = text => "<p>" + escape(text).replaceAll("\n", "<br>") + "</p>";
  if (d.kind === "item") return {
    type: "Item", label: d.item_type === "treasure" ? "PF2e treasure" : "PF2e equipment item",
    data: { name, ownership, type: d.item_type ?? "equipment", system: {
      ...(d.item_type === "treasure" ? { category: null } : {}),
      description: { value: html(d.description) }, level: { value: d.level },
      traits: { rarity: d.rarity }, quantity: 1, price: { value: { gp: d.price_gp } },
      bulk: { value: d.bulk === "L" ? 0.1 : Number(d.bulk) }
    } }
  };
  if (d.kind === "monster") return {
    type: "Actor", label: "PF2e NPC", data: { name, ownership, type: "npc", system: {
      details: { level: { value: d.level }, privateNotes: html(d.description) },
      attributes: { hp: { value: d.hp, max: d.hp }, ac: { value: d.ac }, speed: { value: d.speed } },
      perception: { mod: d.perception },
      saves: { fortitude: { value: d.fortitude }, reflex: { value: d.reflex }, will: { value: d.will } }
    }, items: [{ name: d.strike, type: "melee", system: {
      bonus: { value: d.attack }, damageRolls: { primary: { damage: d.damage, damageType: d.damage_type } }
    } }, ...(d.actions ?? []).map(a => ({ name: a.name, type: "action", system: {
      actionType: { value: "action" }, actions: { value: a.cost },
      description: { value: html(a.description) }
    } }))] }
  };
  // A roster contains names, not authoritative actor IDs. Do not resolve them
  // by name, spawn tokens, alter initiative or activate a combat.
  return {
    type: "JournalEntry", label: "PF2e encounter journal", data: { name, ownership,
      pages: [{ name, type: "text", text: {
        format: CONST.JOURNAL_ENTRY_PAGE_FORMATS.HTML,
        content: html(d.description) + html(summary(d).join("\n"))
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
  if (d.item_type === "treasure" || d.actions?.length >= 3) return;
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
    proposal.label = "PF2e treasure";
    data.type = "treasure";
    data.system.category = null;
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
  const proposal = documentFor(d, escape);
  const { type, data } = proposal;
  const preview = { name: d.name, text: [...summary(d), "", d.description].join("\n") };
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
