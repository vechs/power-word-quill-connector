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
    return exact(d, [...common, "level", "price_gp", "rarity", "bulk"]) &&
      integer(d.level, 0, 30) && integer(d.price_gp, 0, 1000000) &&
      ["common", "uncommon", "rare", "unique"].includes(d.rarity) &&
      ["0", "L", "1", "2", "3", "4", "5"].includes(d.bulk);
  }
  if (d.kind === "monster") {
    return exact(d, [...common, ...modifiers, "level", "hp", "ac", "speed", "strike", "damage", "damage_type"]) &&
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
    d.strike + " · Attack " + d.attack + " · " + d.damage + " " + d.damage_type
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
    type: "Item", label: "PF2e equipment item", data: { name, ownership, type: "equipment", system: {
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
    } }] }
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

export async function createWizard(request, active, signal, review, escape) {
  const result = status => ({ op: "result", status });
  const { user, world, system } = game;
  const current = () => active() && game.user === user && game.world === world &&
    game.system === system && system?.id === "pf2e";
  if (!current()) return result("conflict");
  if (!exact(request, ["op", "draft"]) || request.op !== "wizard" || !valid(request.draft)) return result("failed");
  const d = request.draft;
  // Build the inert preview and exact source before yielding to the reviewer.
  const { type, label, data } = documentFor(d, escape);
  const preview = { name: d.name, text: [...summary(d), "", d.description].join("\n") };
  if (!await review(preview, null, "Game masters only", signal, label)) return result("rejected");
  if (!current()) return result("conflict");
  const created = await foundry.documents[type].implementation.create(data);
  if (!created) return result("failed");
  if (!current() || created.name !== preview.name ||
      created.ownership?.default !== CONST.DOCUMENT_OWNERSHIP_LEVELS.NONE ||
      Object.entries(created.ownership).some(([id, level]) => level > 0 && !game.users.get(id)?.isGM)) {
    return result("conflict");
  }
  return result("created");
}
