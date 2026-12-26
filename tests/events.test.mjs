import test from "node:test";
import assert from "node:assert/strict";
import { project } from "../module/events.mjs";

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
