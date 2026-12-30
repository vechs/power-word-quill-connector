import test from "node:test";
import assert from "node:assert/strict";
import { EventHistory, project } from "../module/events.mjs";

const actor = { id: "A", type: "character", hasPlayerOwner: true };
const token = { actor, hidden: false, name: "Kelemvor", playersCanSeeName: true };
const user = { active: true, isGM: false, name: "Archie", character: actor };
const game = {
  user, system: { id: "pf2e" },
  scenes: new Map([["scene", { tokens: new Map([["token", token]]) }]]),
  actors: new Map([["A", actor]])
};
const chat = {
  visible: true, isContentVisible: true, whisper: [], blind: false,
  id: "ABCDEFG", author: user, speaker: { actor: "A", token: "token", scene: "scene" },
  content: "<p>Hello!</p>", rolls: [], isRoll: false
};
const roll = { ...chat, isRoll: true, rolls: [{ total: 17, formula: "SECRET" }], flavor: "SECRET", content: "SECRET" };
const contextRoll = context => ({ ...roll, flags: { pf2e: { context } } });

test("plain public chat and dice expose only allowlisted fields", () => {
  assert.deepEqual(project(game, chat), { id: "ABCDEFG", user: "Archie", token: "Kelemvor", kind: "chat", text: "Hello!" });
  assert.deepEqual(project(game, roll), { id: "ABCDEFG", user: "Archie", token: "Kelemvor", kind: "roll", text: "Roll · 17", total: 17 });
  assert.equal(project(game, { ...roll, rolls: [{ total: 14 }, { total: 5 }] }).text, "Roll · 14, 5");
});

test("private chat, hidden speakers, secret checks, formulas and HTML are excluded", () => {
  for (const patch of [
    { visible: false }, { isContentVisible: false }, { blind: true }, { whisper: ["gm"] },
    { whisper: undefined }, { rollMode: "gmroll" }, { speaker: { token: "unknown" } },
    { author: { ...user, isGM: true } }, { rolls: [{ total: 2, options: { secret: true } }] }
  ]) assert.equal(project(game, { ...roll, ...patch }), null);
  for (const content of ["<p><span hidden>SECRET</span></p>", "@UUID[Actor.X]", "[[1d20+12]]"])
    assert.equal(project(game, { ...chat, content }), null);
  for (const patch of [{ secret: true }, { options: ["secret"] }, { rollMode: "blindroll" }])
    assert.equal(project(game, contextRoll(patch)), null);
  assert.equal(project({ ...game, user: { ...user, isGM: true } }, roll), null);
  assert.equal(project({ ...game, combat: { combatants: [{ hidden: true, tokenId: "token" }] } }, roll), null);
  for (const patch of [{ hidden: true }, { actor: { ...actor, type: "npc" } }, { actor: { ...actor, hasPlayerOwner: false } }]) {
    const scenes = new Map([["scene", { tokens: new Map([["token", { ...token, ...patch }]]) }]]);
    assert.equal(project({ ...game, scenes }, roll), null);
  }
});

test("PF2E categories and paid Hero Point rerolls use explicit flags", () => {
  for (const [type, kind] of [["attack-roll", "attack"], ["saving-throw", "save"], ["skill-check", "check"], ["damage-roll", "damage"], ["initiative", "initiative"]])
    assert.equal(project(game, contextRoll({ type })).kind, kind);
  for (const type of ["action", "spell"]) {
    const message = { ...chat, content: "<section>SECRET</section>", flags: { pf2e: { origin: { type } } } };
    assert.equal(project(game, message).kind, type);
    assert.doesNotMatch(project(game, message).text, /SECRET/);
  }
  const ctx = { isReroll: true, options: ["check:reroll", "check:hero-point"], type: "attack-roll" };
  const paid = project(game, contextRoll(ctx));
  assert.equal(paid.kind, "hero_point");
  assert.equal(paid.text, "Reroll with Hero Point · 17");
  assert.equal(project(game, contextRoll({ ...ctx, options: ["check:reroll"] })).kind, "attack");
  assert.equal(project(game, contextRoll({ ...ctx, isReroll: false })).kind, "attack");
});

test("v14 core token visibility and credential-like text", () => {
  globalThis.CONST = { TOKEN_DISPLAY_MODES: { ALWAYS: 50, HOVER: 30 } };
  const scene = mode => ({ ...game, scenes: new Map([["scene", { tokens: new Map([["token",
    { ...token, playersCanSeeName: undefined, displayName: mode }]]) }]]) });
  assert.equal(project(scene(50), roll).token, "Kelemvor");
  assert.equal(project(scene(0), roll).token, undefined);
  assert.equal(project(game, { ...chat, content: "a".repeat(64) }), null);
});

test("kept d20 is distinct from the total, including penalties and rerolls", () => {
  const die = { faces: 20, results: [{ result: 4, active: false, discarded: true }, { result: 19, active: true }] };
  const check = { ...contextRoll({ type: "skill-check" }), rolls: [{ dice: [die], total: 43 }] };
  assert.deepEqual(project(game, check), { id: "ABCDEFG", user: user.name, token: token.name,
    kind: "check", text: "Check · 19 + 24 = 43", total: 43, d20: 19 });
  assert.equal(project(game, { ...check, rolls: [{ dice: [die], total: 13 }] }).text, "Check · 19 − 6 = 13");
  for (const secret of [{ ...die, options: { secret: true } },
                        { ...die, results: [{ result: 7, active: true, hidden: true }] }]) {
    assert.equal(project(game, { ...check, rolls: [{ dice: [secret], total: 43 }] }), null);
  }
  for (const dice of [[die, die], [{ ...die, faces: 100 }], [{ ...die, results: [{ result: 21, active: true }] }],
                      [{ ...die, results: [{ result: 1, active: true, discarded: true }] }],
                      [{ ...die, results: [{ result: 7, active: true }, { result: 20, active: true }] }]]) {
    const event = project(game, { ...check, rolls: [{ dice, total: 43 }] });
    assert.equal(event.d20, undefined);
    assert.equal(event.text, "Check · 43");
  }
});

test("an enrolled GM can record public player and plain GM rolls without NPCs or private material", () => {
  const gm = { active: true, isGM: true, name: "Host", id: "gm" };
  const table = { ...game, user: gm, users: { activeGM: gm } };
  const own = { ...roll, author: gm, speaker: {} };
  assert.equal(project(table, roll, {}, true).total, 17);
  assert.equal(project(table, own, {}, true).total, 17);
  assert.equal(project(game, own), null);
  assert.equal(project(table, own), null);
  for (const patch of [{ author: gm }, { blind: true }, { whisper: ["gm"] }, { isContentVisible: false },
                       { rolls: [{ total: 14, options: { rollMode: "gmroll" } }] }]) {
    assert.equal(project(table, { ...roll, ...patch }, {}, true), null);
  }
});

test("only public kept d20s read the rolling player's negotiated Dice So Nice colours", () => {
  let reads = 0;
  const author = { ...user, id: "roller", getFlag(namespace, key) {
    assert.equal(namespace, "dice-so-nice");
    assert.equal(key, "appearance");
    reads++;
    return { global: { diceColor: "#000000", edgeColor: "#123", texture: "PRIVATE" },
      d20: { diceColor: "#abcdef", labelColor: "#000", systemSettings: { key: "PRIVATE" } } };
  } };
  const die = { faces: 20, results: [{ result: 11, active: true }] };
  const check = { ...roll, author: "roller", rolls: [{ dice: [die], total: 39 }] };
  const table = { ...game, users: new Map([["roller", author]]), dice3d: {},
    modules: new Map([["dice-so-nice", { active: true }]]) };
  const styled = (msg, filters = {}) => project(table, msg, filters, false, true);
  assert.equal(project(table, check).dieStyle, undefined);
  assert.equal(styled(check, { roll: false }), null);
  assert.equal(styled({ ...check, blind: true }), null);
  assert.equal(styled({ ...check, rolls: [{ dice: [die, die], total: 39 }] }).dieStyle, undefined);
  assert.equal(styled({ ...check, author, rolls: [{ dice: [{ ...die, hidden: true }], total: 39 }] }), null);
  assert.equal(reads, 0);
  const event = styled(check);
  assert.equal(reads, 1);
  assert.deepEqual(event.dieStyle, { body: 0xabcdef, label: 0, edge: 0x112233 });
  assert.equal(event.d20, 11);
  assert.doesNotMatch(JSON.stringify(event), /PRIVATE|SECRET|roller/);
  die.options = { appearance: { background: "#111", foreground: "#fff" } };
  assert.deepEqual(styled(check).dieStyle, { body: 0x111111, label: 0xffffff, edge: 0x112233 });
  check.rolls[0].options = { appearance: { background: "#222" } };
  assert.equal(styled(check).dieStyle.body, 0x222222);
  table.modules.clear();
  assert.equal(styled(check).dieStyle, undefined);
  assert.equal(reads, 3);
});

test("actor colour overlays require a visible assigned speaker and both grants, including unlinked tokens", () => {
  const previous = globalThis.CONST;
  globalThis.CONST = { DOCUMENT_OWNERSHIP_LEVELS: { OBSERVER: 2 } };
  try {
    let reads = 0;
    const author = { ...user, getFlag: () => ({
      global: { diceColor: "#111", labelColor: "#777" }, d20: { edgeColor: "#89a" }
    }) };
    const base = { ...actor, visible: true, testUserPermission: () => true, getUserLevel: () => 2,
      getFlag() { return { global: { diceColor: "#456" } }; } };
    const synthetic = { ...base, getFlag(ns, key) {
      assert.equal(ns, "dice-so-nice");
      assert.equal(key, "appearance");
      reads++;
      return { global: { labelColor: "#def", edgeColor: "#f00" },
        d20: { diceColor: "#123", texture: "PRIVATE" } };
    } };
    const speaker = { ...token, actor: synthetic };
    const die = { faces: 20, results: [{ result: 17, active: true }] };
    const check = { ...roll, author, rolls: [{ dice: [die], total: 25 }] };
    const table = { ...game, actors: new Map([[base.id, base]]), dice3d: {},
      scenes: new Map([["scene", { tokens: new Map([["token", speaker]]) }]]),
      modules: new Map([["dice-so-nice", { active: true }]]) };
    const styled = (msg = check) => project(table, msg, {}, false, true);
    const fallback = { body: 0x111111, label: 0x777777, edge: 0x8899aa };
    assert.equal(styled({ ...check, blind: true }), null);
    assert.equal(project(table, check).dieStyle, undefined);
    for (const options of [{ ghost: true }, { isGhost: true }, { appearance: { isGhost: true } }]) {
      die.options = options;
      assert.equal(styled(), null);
    }
    delete die.options;
    for (const patch of [{ visible: false }, { getUserLevel: () => 1 }, { testUserPermission: () => false }]) {
      speaker.actor = { ...synthetic, ...patch };
      assert.deepEqual(styled().dieStyle, fallback);
    }
    speaker.actor = synthetic;
    speaker.playersCanSeeName = false;
    assert.deepEqual(styled().dieStyle, fallback);
    speaker.playersCanSeeName = true;
    assert.deepEqual(styled({ ...check, author: { ...author, character: null } }).dieStyle, fallback);
    assert.equal(reads, 0);
    const event = styled();
    assert.deepEqual(event.dieStyle, { body: 0x112233, label: 0xddeeff, edge: 0x8899aa });
    assert.doesNotMatch(JSON.stringify(event), /PRIVATE/);
    assert.equal(reads, 1);
    assert.equal(styled({ ...check, speaker: { actor: base.id } }).dieStyle.body, 0x445566);
    die.options = { appearance: { background: "#789" } };
    assert.equal(styled().dieStyle.body, 0x778899);
    delete die.options;
    synthetic.getFlag = () => { throw Error(); };
    assert.deepEqual(styled().dieStyle, fallback);
  } finally {
    globalThis.CONST = previous;
  }
});

test("optional theme resolution projects only RGB and leaves the roll intact on failure", () => {
  const author = { ...user, getFlag: () => ({ global: { colorset: "midnight" } }) };
  const die = { faces: 20, results: [{ result: 1, active: true }] };
  const check = { ...roll, author, rolls: [{ dice: [die], total: 17 }] };
  const factory = {};
  const table = { ...game, dice3d: { DiceFactory: factory },
    modules: new Map([["dice-so-nice", { active: true }]]) };
  const styled = () => project(table, check, {}, false, true);
  const fallback = project(table, check);
  assert.deepEqual(styled(), fallback);
  factory.getAppearanceForDice = (appearance, type) => {
    assert.deepEqual(appearance, { global: { colorset: "midnight" } });
    assert.equal(type, "d20");
    return { background: "#234", foreground: "#eee", edge: "https://invalid.example", texture: "PRIVATE" };
  };
  assert.deepEqual(styled().dieStyle, { body: 0x223344, label: 0xeeeeee });
  factory.getAppearanceForDice = () => { throw Error("module unavailable"); };
  assert.deepEqual(styled(), fallback);
  for (const diceColor of ["red", "#abcdf", "#00ff00ff", ["#ff0000"], "url(x)", "#123\n"]) {
    author.getFlag = () => ({ global: { diceColor } });
    assert.deepEqual(styled(), fallback);
  }
  author.getFlag = () => undefined;
  author.color = { toString: () => "#ABC123" };
  assert.deepEqual(styled().dieStyle, { body: 0xabc123 });
});

test("negotiated public dice keep only evaluated faces and explicit keep or reroll states", () => {
  const d20 = { faces: 20, modifiers: ["kh1"], results: [
    { result: 13, active: false, discarded: true }, { result: 16, active: true }
  ] };
  const dice = [d20];
  const terms = [d20, { operator: "+" }, { number: 6 }];
  const check = { ...roll, rolls: [{ total: 22, dice, terms, formula: "PRIVATE" }] };
  const read = (row = check) => project(game, row, {}, false, false, true);
  assert.equal(project(game, check).dice, undefined);
  assert.deepEqual(read().dice, { faces: [
    { sides: 20, value: 13, state: "dropped" }, { sides: 20, value: 16, state: "kept" }
  ], keep: "highest" });
  assert.doesNotMatch(JSON.stringify(read()), /PRIVATE|SECRET|kh1|operator/);
  assert.equal(read().d20, 16);
  d20.modifiers = ["kl"];
  assert.equal(read().dice.keep, undefined);
  d20.results[0].result = 19;
  assert.equal(read().dice.keep, "lowest");
  d20.results[0].rerolled = true;
  assert.equal(read().dice.keep, undefined);
  assert.equal(read().dice.faces[0].state, "rerolled");
  for (const flag of [{ secret: true }, { hidden: true }, { options: { hidden: true } },
                      { options: { hideResults: true } }, { options: { rollMode: "gmroll" } }]) {
    d20.results[0] = { result: 2, active: false, discarded: true, ...flag };
    assert.equal(read(), null);
  }
  assert.equal(read({ ...check, blind: true }), null);
});

test("public multi-dice breakdown requires a complete supported additive result", () => {
  const d6 = { faces: 6, results: [{ result: 1, active: true }, { result: 3, active: true }] };
  const d4 = { faces: 4, results: [{ result: 4, active: true }] };
  const dice = [d6, d4];
  const terms = [d6, { operator: "+" }, d4, { operator: "-" }, { number: 3 }];
  const read = (patch = {}) => project(game, { ...roll, rolls: [{ total: 5, dice, terms, ...patch }] }, {}, false, false, true);
  assert.deepEqual(read().dice.faces.map(f => [f.sides, f.value]), [[6, 1], [6, 3], [4, 4]]);
  assert.equal(read().d20, undefined);
  for (const patch of [{ total: 3 }, { terms: [d6, { operator: "*" }, d4] },
                       { terms: [] }, { terms: [d6] }, { dice: [d4, d6] }]) {
    assert.equal(read(patch).dice, undefined);
  }
  const original = d4.results[0];
  for (const patch of [{ result: 5 }, { active: false }, { discarded: true }, { success: false },
                       { count: 0 }, { exploded: true }, { active: 1 }]) {
    d4.results = [{ ...original, ...patch }];
    assert.equal(read().dice, undefined);
  }
  d4.results = Array(15).fill({ result: 1, active: true });
  assert.equal(read({ total: 16 }).dice, undefined);
});

test("v14 keep and drop aliases identify a two-d20 rule only when consistent", () => {
  const d20 = { faces: 20, results: [{ result: 8, active: false, discarded: true }, { result: 8, active: true }] };
  const check = { ...roll, rolls: [{ total: 8, dice: [d20], terms: [d20] }] };
  const read = modifiers => {
    d20.modifiers = modifiers;
    return project(game, check, {}, false, false, true).dice.keep;
  };
  for (const name of ["k", "k1", "kh", "KH1", "d", "d1", "dl", "DL1"]) assert.equal(read([name]), "highest");
  for (const name of ["kl", "kl1", "dh", "DH1"]) assert.equal(read([name]), "lowest");
  for (const list of [[], ["dh2"], ["d0"], ["df"], ["k", "dl"], ["dl-1"]]) assert.equal(read(list), undefined);
  d20.results[0].result = 20;
  assert.equal(read(["d1"]), undefined);
  d20.results[0].result = 3;
  assert.equal(read(["dh"]), undefined);
});

test("explicit arithmetic and success counts cannot manufacture a d20 bonus", () => {
  const d20 = { faces: 20, results: [{ result: 1, active: true }] };
  const read = (terms, total) => project(game, { ...roll, rolls: [{ dice: [d20], terms, total }] }, {}, false, true, true);
  for (const row of [read([d20, { operator: "*" }, { number: 2 }], 2),
                     read([{ number: 3 }, { operator: "-" }, d20], 2)]) {
    assert.equal(row.d20, undefined);
    assert.equal(row.dice, undefined);
    assert.equal(row.total, 2);
  }
  assert.equal(read([d20, { operator: "-" }, { number: 2 }], -1).d20, 1);
  Object.assign(d20.results[0], { count: 1, success: true });
  assert.equal(read([d20], 1).d20, undefined);
});

test("event deduplication is bounded and scoped, and a failed send cannot reserve an ID", () => {
  const history = new EventHistory();
  const game = { world:{id:"one"}, user:{id:"a",isGM:false} };
  const event = {id:"same"};
  assert.throws(() => history.publish(game, event, () => { throw Error(); }));
  const send = () => {};
  assert.equal(history.publish(game, event, send), true);
  assert.equal(history.publish(game, event, assert.fail), false);
  game.world.id = "two";
  assert.equal(history.publish(game, event, send), true);
  game.user.id = "b";
  assert.equal(history.publish(game, event, send), true);
  game.user.isGM = true;
  assert.equal(history.publish(game, event, send), true);
  for (let i=0; i<4096; i++) history.publish(game, {id:String(i)}, send);
  assert.equal(history.publish(game, event, send), true);
});

test("public system categories apply existing filters without projecting targets or hidden actions", () => {
  const five = {...game, system:{id:"dnd5e"}};
  for (const type of ["attack", "damage", "save", "healing", "check"]) {
    const message = {...roll, type, system:{type:"ability", targets:["Private"], dc:19}};
    const projected = project(five, message);
    assert.equal(projected.kind,type);
    assert.doesNotMatch(JSON.stringify(projected), /Private|dc|19|SECRET/);
    assert.equal(project(five, message, {[type]:false}),null);
    assert.equal(project(five,{...message,blind:true}),null);
    assert.equal(project(game, message).kind,"roll");
  }
  assert.equal(project(five,{...roll,type:"check",system:{type:"initiative"}}).kind,"initiative");
  for (const [type, kind] of [["counteract-check","check"],["spell-cast","spell"],["area-fire","attack"],["auto-fire","attack"]]) {
    const msg = contextRoll({type, messageMode:"publicroll", outcome:"Private", dc:23});
    assert.equal(project(game, msg).kind,kind);
    assert.doesNotMatch(JSON.stringify(project(game, msg)), /Private|23|SECRET/);
    assert.equal(project(game, msg, {[kind]:false}),null);
    assert.equal(project(game, contextRoll({type, messageMode:"gmroll"})),null);
  }
});
