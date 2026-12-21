// Only project a narrow public schema. Never send a ChatMessage document,
// arbitrary flags, roll formulas, target data or the HTML of a chat card.
const LABELS = {
  roll: "Roll", attack: "Attack", damage: "Damage", spell: "Spell",
  check: "Check", save: "Saving throw", initiative: "Initiative",
  healing: "Healing", action: "Action", hero_point: "Reroll with Hero Point"
};

export function clean(value, limit) {
  if (typeof value !== "string") return "";
  const text = value.replace(/\s+/gu, " ").trim();
  return text.length <= limit && !/[a-fA-F0-9]{64}/u.test(text) && !/[<>\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/u.test(text) ? text : "";
}

function plainChat(content) {
  if (typeof content !== "string" || content.length > 4096) return "";
  // Accept only unadorned paragraphs, line breaks and plain text. Do not
  // flatten arbitrary HTML, inline rolls, enriched UUIDs or hidden spans.
  const text = clean(content.replace(/<\/?p>|<br\s*\/?>/gi, " "), 1000);
  if (/@\w+\[|\[\[|\]\]|&#\d|&#x/i.test(text)) return "";
  return text.replaceAll("&amp;", "&").replaceAll("&quot;", '"').replaceAll("&apos;", "'");
}

function kindOf(message, pf, rolled) {
  const context = pf?.context;
  const options = context?.options;
  if (rolled && context?.isReroll === true && Array.isArray(options) && options.includes("check:hero-point")) {
    return "hero_point";
  }
  if (rolled && message.flags?.core?.initiativeRoll === true) return "initiative";
  if (pf) {
    switch (context?.type) {
      case "attack-roll": return "attack";
      case "damage-roll": return context.sourceType === "healing" ? "healing" : "damage";
      case "saving-throw": return "save";
      case "initiative": return "initiative";
      case "skill-check": case "perception-check": case "flat-check": case "check": return "check";
    }
    if (pf.origin?.type === "spell") return "spell";
    if (pf.origin?.type === "action") return "action";
  }
  return rolled ? "roll" : "chat";
}

export function project(game, message) {
  if (game.user?.isGM !== false || !game.user.active ||
      message.visible !== true || message.isContentVisible !== true ||
      message.blind !== false || !Array.isArray(message.whisper) || message.whisper.length ||
      !/^[a-zA-Z0-9_-]{1,64}$/.test(message.id ?? "")) return null;
  const author = message.author ?? message.user;
  const sender = typeof author === "string" ? game.users.get(author) : author;
  const user = clean(sender?.name, 100);
  if (!user || typeof sender.isGM !== "boolean") return null;

  const pf = game.system.id === "pf2e" ? message.flags?.pf2e : null;
  const context = pf?.context;
  if (context?.secret || context?.options?.includes?.("secret") ||
      [message.rollMode, context?.rollMode].some(mode => mode != null && !["publicroll", "public"].includes(mode))) {
    return null;
  }

  const speaker = message.speaker ?? {};
  const event = { id: message.id, user };
  let actor;
  if (speaker.token) {
    const token = game.scenes.get(speaker.scene)?.tokens.get(speaker.token);
    if (!token || token.hidden !== false || token.combatant?.hidden ||
        game.combat?.combatants?.some(c => c.tokenId === speaker.token && c.hidden)) return null;
    actor = token.actor;
    if (!actor || (speaker.actor && actor.id !== speaker.actor)) return null;
    // An assigned player character's name is eligible. Never use speaker
    // aliases, hidden token names or the names of GM-controlled creatures.
    const always = globalThis.CONST?.TOKEN_DISPLAY_MODES?.ALWAYS;
    if (sender.character?.id === actor.id && (token.playersCanSeeName === true ||
        (always !== undefined && token.displayName === always))) {
      const name = clean(token.name, 100);
      if (name) event.token = name;
    }
  } else if (speaker.actor) {
    actor = game.actors.get(speaker.actor);
    if (!actor || game.combat?.combatants?.some(c => c.actorId === speaker.actor && c.hidden)) return null;
  }
  if (actor && (actor.hasPlayerOwner !== true || actor.type === "npc")) return null;

  const rolled = message.isRoll === true;
  if (rolled !== Boolean(message.rolls?.length)) return null;
  const kind = kindOf(message, pf, rolled);
  if (kind === "chat") {
    const text = plainChat(message.content);
    return text ? { ...event, kind, text } : null;
  }
  // No creature statistics, even if system-specific settings reveal only
  // some parts of a GM's otherwise public card.
  if (sender.isGM || (!rolled && !actor)) return null;
  let text = LABELS[kind];
  if (context?.isReroll && kind !== "hero_point") text = "Reroll · " + text;
  if (rolled) {
    const totals = [];
    if (message.rolls.length > 10) return null;
    for (const roll of message.rolls) {
      const mode = roll.options?.rollMode;
      if (roll.options?.secret || (mode != null && !["publicroll", "public"].includes(mode)) ||
          !Number.isInteger(roll.total) || Math.abs(roll.total) > 2147483647) return null;
      totals.push(roll.total);
    }
    if (totals.length === 1) event.total = totals[0];
    text += " · " + totals.join(", ");
  }
  return { ...event, kind, text };
}
