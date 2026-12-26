// Only project a narrow public schema. Never send a ChatMessage document,
// arbitrary flags, roll formulas, target data or the HTML of a chat card.
const LABELS = {
  roll: "Roll", attack: "Attack", damage: "Damage", spell: "Spell",
  check: "Check", save: "Saving throw", initiative: "Initiative",
  healing: "Healing", action: "Action", hero_point: "Reroll with Hero Point"
};

export const FILTERS = { chat: "Public chat", ...LABELS, encounter: "PF2E encounter markers" };

export function enabled(event, filters) {
  const category = ["encounter_start", "round", "turn", "encounter_end"].includes(event.kind)
    ? "encounter" : event.kind;
  return Object.hasOwn(FILTERS, category) && filters[category] !== false;
}

function publicName(token) {
  const always = globalThis.CONST?.TOKEN_DISPLAY_MODES?.ALWAYS;
  if (token.playersCanSeeName === true || (always !== undefined && token.displayName === always)) {
    return clean(token.name, 100);
  }
}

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

// One unambiguous, kept d20. Never infer a face from a total, read discarded
// alternatives or transmit the formula. A second die term can affect the sum.
function keptD20(roll) {
  const dice = roll.dice;
  if (!Array.isArray(dice) || dice.length !== 1) return;
  const die = dice[0];
  if (die?.faces !== 20 || !Array.isArray(die.results)) return;
  const kept = die.results.filter(r => r?.active === true && !r.discarded && !r.rerolled);
  if (kept.length !== 1 || (kept[0].count != null && kept[0].count !== kept[0].result)) return;
  const face = kept[0].result;
  if (Number.isInteger(face) && face >= 1 && face <= 20) return face;
}

// Dice So Nice's custom player colours are stored in appearance.global,
// with a per-die override. Resolve named colours locally where the installed
// version exposes its factory. No theme name, URL, actor or flag object goes
// on the wire. In particular, do not ask the factory to pick random variants.
function rgb(value) {
  if (typeof value !== "string" || !/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(value)) return;
  const hex = value.slice(1);
  return Number.parseInt(hex.length === 3 ? [...hex].map(c => c + c).join("") : hex, 16);
}

function dieStyle(game, sender, roll) {
  try {
    if (!game.modules?.get("dice-so-nice")?.active || !game.dice3d) return;
    const appearance = sender.getFlag("dice-so-nice", "appearance");
    const global = appearance?.global;
    const die = appearance?.d20;
    const term = roll.dice[0].options;
    const override = roll.options?.appearance;
    const local = term?.appearance;
    const colorset = term?.colorset || override?.colorset || local?.colorset ||
      die?.colorset || global?.colorset || "custom";
    let background, foreground, edge;
    if (colorset === "custom") {
      background = die?.diceColor || global?.diceColor || sender.color?.toString();
      foreground = die?.labelColor || global?.labelColor;
      edge = die?.edgeColor || global?.edgeColor;
    } else {
      if (typeof colorset !== "string" || !/^[a-z0-9_-]{1,100}$/i.test(colorset) ||
          colorset === "random" || Object.hasOwn(Object.prototype, colorset)) return;
      const theme = game.dice3d.DiceFactory?.getAppearanceForDice?.({ global: { colorset } }, "d20");
      background = theme?.background;
      foreground = theme?.foreground;
      edge = theme?.edge;
    }
    const body = rgb(override?.background ?? local?.background ?? background);
    if (body === undefined) return;
    const style = { body };
    const ink = rgb(override?.foreground ?? local?.foreground ?? foreground);
    const rim = rgb(override?.edge ?? local?.edge ?? edge);
    if (ink !== undefined) style.label = ink;
    if (rim !== undefined) style.edge = rim;
    return style;
  } catch {
    // Cosmetic module failures must never interrupt the event feed.
    return;
  }
}

export function project(game, message, filters = {}, gmRecorder = false, styledRolls = false) {
  const gm = gmRecorder && game.user?.isGM === true && game.users?.activeGM?.id === game.user.id;
  if ((!gm && game.user?.isGM !== false) || !game.user.active ||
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

  const rolled = message.isRoll === true;
  const kind = kindOf(message, pf, rolled);
  if (!enabled({ kind }, filters) || rolled !== Boolean(message.rolls?.length)) return null;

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
    if (sender.character?.id === actor.id) {
      const name = publicName(token);
      if (name) event.token = name;
    }
  } else if (speaker.actor) {
    actor = game.actors.get(speaker.actor);
    if (!actor || game.combat?.combatants?.some(c => c.actorId === speaker.actor && c.hidden)) return null;
  }
  if (actor && (actor.hasPlayerOwner !== true || actor.type === "npc")) return null;

  if (kind === "chat") {
    const text = plainChat(message.content);
    return text ? { ...event, kind, text } : null;
  }
  // No creature statistics, even if system-specific settings reveal only
  // some parts of a GM's otherwise public card.
  if (sender.isGM && (!gm || !sender.id || sender.id !== game.user.id || actor)) return null;
  if (!rolled && !actor) return null;
  let text = LABELS[kind];
  if (context?.isReroll && kind !== "hero_point") text = "Reroll · " + text;
  if (rolled) {
    const totals = [];
    if (message.rolls.length > 10) return null;
    for (const roll of message.rolls) {
      const mode = roll.options?.rollMode;
      if (roll.dice?.some(die => die?.options?.secret || die?.hidden || die?.secret ||
          die?.results?.some(r => r?.hidden || r?.secret))) return null;
      if (roll.options?.secret || (mode != null && !["publicroll", "public"].includes(mode)) ||
          !Number.isInteger(roll.total) || Math.abs(roll.total) > 2147483647) return null;
      totals.push(roll.total);
    }
    if (totals.length === 1) {
      event.total = totals[0];
      const face = keptD20(message.rolls[0]);
      if (face !== undefined) {
        event.d20 = face;
        if (styledRolls) {
          const style = dieStyle(game, sender, message.rolls[0]);
          if (style) event.dieStyle = style;
        }
        const modifier = event.total - face;
        text += ` · ${face} ${modifier < 0 ? "−" : "+"} ${Math.abs(modifier)} = ${event.total}`;
      } else text += " · " + event.total;
    } else text += " · " + totals.join(", ");
  }
  return { ...event, kind, text };
}

function visibleCharacter(member) {
  return member?.visible === true && member.hidden === false && member.token?.hidden === false
    && member.actor?.type === "character" && member.actor.hasPlayerOwner === true
    && member.actor.id && member.actor.id === member.token.actor?.id;
}

// Keep references only in this browser. A marker has a fresh local ID so
// neither the combat ID nor gaps in the initiative order leave the table.
export class Encounters {
  #combat;
  #round;
  #turn;

  observe(game, combat, { deleted = false, baseline = false } = {}) {
    const events = [];
    if (game.system.id !== "pf2e" || game.user.isGM !== false || !game.user.active || !combat) return events;
    if (deleted ? combat !== this.#combat : combat !== game.combat) return events;
    const same = combat === this.#combat;
    const previous = same ? this.#round : 0;
    const previousTurn = same ? this.#turn : null;
    const round = deleted ? 0 : combat.round;
    const eligible = combat.visible === true && combat.active === true
      && Number.isInteger(round) && round >= 0 && round <= 99999
      && combat.combatants.some(visibleCharacter);
    const turn = visibleCharacter(combat.combatant) ? combat.combatant : null;
    this.#combat = eligible && !deleted ? combat : null;
    this.#round = round;
    this.#turn = turn;
    if (!eligible || baseline) return events;

    const marker = (kind, text, user = "Encounter") => {
      const event = { id: crypto.randomUUID(), kind, user, text };
      events.push(event);
      return event;
    };
    if (!round) {
      if (previous > 0) marker("encounter_end", "Encounter ended");
      return events;
    }
    if (!previous && round === 1) marker("encounter_start", "Encounter started");
    if (previous !== round) marker("round", `Round ${round}`);
    if (turn && (turn !== previousTurn || previous !== round)) {
      const players = game.users.filter(u => u.isGM === false && u.character?.id === turn.actor.id);
      const name = players.length === 1 && clean(players[0].name, 100);
      if (name) {
        const event = marker("turn", "Player turn", name);
        const token = publicName(turn.token);
        if (token) event.token = token;
      }
    }
    return events;
  }
}
