import assert from "node:assert/strict";
import test from "node:test";
import { enabled, Encounters, FILTERS, markersEnabled } from "../module/events.mjs";

function table() {
  const actor = { id: "PRIVATE_CHARACTER", type: "character", hasPlayerOwner: true };
  const player = { active: true, isGM: false, name: "Archie", character: actor };
  const hero = {
    visible: true, hidden: false, actor, initiative: 24,
    token: { hidden: false, actor, playersCanSeeName: true, name: "Kelemvor" }
  };
  const npc = {
    visible: true, hidden: false, actor: { ...actor, type: "npc" },
    token: { ...hero.token, name: "SECRET" }
  };
  const combat = {
    id: "PRIVATE_COMBAT", visible: true, active: true, round: 1,
    combatants: [npc, hero], combatant: hero
  };
  const game = { user: player, users: [player], combat, system: { id: "pf2e" } };
  const state = new Encounters();
  return { game, combat, hero, npc, update: options => state.observe(game, combat, options) };
}

test("PF2E markers only describe public changes with no initiative order or document IDs", () => {
  const { combat, hero, npc, update } = table();
  const events = update();
  assert.deepEqual(events.map(({ id, ...body }) => body), [
    { kind: "encounter_start", user: "Encounter", text: "Encounter started" },
    { kind: "round", user: "Encounter", text: "Round 1" },
    { kind: "turn", user: "Archie", token: "Kelemvor", text: "Player turn" }
  ]);
  assert.equal(new Set(events.map(e => e.id)).size, 3);
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE|SECRET/);
  assert.deepEqual(update(), []);
  combat.combatant = npc;
  assert.deepEqual(update(), []);
  combat.round = 2;
  assert.deepEqual(update().map(e => e.text), ["Round 2"]);
  hero.token.playersCanSeeName = false;
  combat.combatant = hero;
  const turn = update();
  assert.equal(turn.length, 1);
  assert.equal(turn[0].user, "Archie");
  assert.equal(turn[0].token, undefined);
  assert.deepEqual(update({ deleted: true }).map(e => e.text), ["Encounter ended"]);
  assert.deepEqual(update({ deleted: true }), []);
});

test("mid-encounter subscriptions never replay markers and a reset ends the encounter once", () => {
  const { combat, update } = table();
  combat.round = 5;
  assert.deepEqual(update({ baseline: true }), []);
  assert.deepEqual(update(), []);
  combat.round = 6;
  assert.deepEqual(update().map(e => e.kind), ["round", "turn"]);
  combat.round = 0;
  assert.deepEqual(update().map(e => e.kind), ["encounter_end"]);
  assert.deepEqual(update({ deleted: true }), []);
});

test("unrelated, hidden, NPC-only or unresolvable encounters are excluded", () => {
  for (const change of [
    ({ game }) => { game.system.id = "other"; },
    ({ game }) => { game.combat = {}; },
    ({ game }) => { game.user.isGM = true; },
    ({ game }) => { game.user.active = false; },
    ({ combat }) => { combat.visible = false; },
    ({ combat }) => { combat.active = false; },
    ({ combat }) => { combat.round = 123456; },
    ({ hero }) => { hero.hidden = true; },
    ({ hero }) => { hero.visible = false; },
    ({ hero }) => { hero.actor.hasPlayerOwner = false; },
    ({ hero }) => { hero.actor.type = "npc"; },
    ({ hero }) => { hero.token.hidden = true; },
    ({ hero }) => { delete hero.token; },
    ({ hero }) => { delete hero.token.actor; }
  ]) {
    const fixture = table();
    change(fixture);
    assert.deepEqual(fixture.update(), [], String(change));
    assert.deepEqual(fixture.update({ deleted: true }), [], String(change));
  }
});

test("hidden, GM and unassigned turns produce no marker, even with visible players present", () => {
  const { game, combat, hero, update } = table();
  update({ baseline: true });
  for (const member of [
    { ...hero, hidden: true }, { ...hero, visible: false },
    { ...hero, token: { ...hero.token, hidden: true } },
    { ...hero, actor: { ...hero.actor, type: "npc" } }
  ]) {
    combat.combatant = member;
    assert.deepEqual(update(), []);
  }
  game.users = [{ ...game.user, isGM: true }];
  combat.combatant = hero;
  assert.deepEqual(update(), []);
  game.users = [];
  combat.combatant = { ...hero };
  assert.deepEqual(update(), []);
});

test("filters include all supported categories by default and encounter filtering is atomic", () => {
  for (const kind of Object.keys(FILTERS)) {
    assert.equal(enabled({ kind }, {}), true);
    assert.equal(enabled({ kind }, { [kind]: false }), false);
  }
  for (const kind of ["encounter_start", "encounter_end", "round", "turn"]) {
    assert.equal(enabled({ kind }, {}), true);
    assert.equal(enabled({ kind }, { encounter: false }), false);
  }
  assert.equal(enabled({ kind: "unknown" }, {}), false);
});

test("additional systems and full GM subscriptions require an explicit role-scoped opt-in", () => {
  for (const role of ["player", "gm"]) {
    const { game, combat, update } = table();
    game.system.id = "other";
    const gmRecorder = role === "gm";
    if (gmRecorder) {
      game.user = { id: "guide", isGM: true, active: true };
      game.users.activeGM = game.user;
    }
    const selected = { encounter: true, markerScope: role };
    const options = { selected, gmRecorder };
    assert.equal(markersEnabled(game, {}), false);
    assert.deepEqual(update({ gmRecorder, selected: { encounter: true } }), []);
    assert.deepEqual(update({ gmRecorder, selected: { ...selected, markerScope: gmRecorder ? "player" : "gm" } }), []);
    assert.deepEqual(update({ ...options, selected: { ...selected, encounter: false } }), []);
    if (gmRecorder) {
      assert.deepEqual(update({ selected }), []);
      game.users.activeGM = { id: "different" };
      assert.deepEqual(update(options), []);
      game.users.activeGM = game.user;
    }
    delete combat.active;
    combat.isActive = true;
    assert.deepEqual(update({ ...options, baseline: true }), []);
    assert.deepEqual(update(options), []);
    combat.round = 2;
    assert.deepEqual(update(options).map(e => e.kind), ["round", "turn"]);
    combat.combatant = { ...combat.combatant };
    assert.deepEqual(update(options), []);
    combat.isActive = false;
    combat.active = true;
    combat.round++;
    assert.deepEqual(update(options), []);
  }
});

test("an opted-in GM still cannot emit hidden or NPC-only turns", () => {
  const { game, combat, hero, npc, update } = table();
  game.user = { active: true, id: "gm", isGM: true };
  game.users.activeGM = game.user;
  const options = { gmRecorder: true, selected: { markerScope: "gm", encounter: true } };
  assert.equal(markersEnabled(game, { encounter: true }), false);
  hero.hidden = true;
  assert.deepEqual(update(options), []);
  hero.hidden = false;
  hero.token.hidden = true;
  assert.deepEqual(update(options), []);
  hero.token.hidden = false;
  combat.combatant = npc;
  const events = update(options);
  assert.deepEqual(events.map(e => e.kind), ["encounter_start", "round"]);
  assert.doesNotMatch(JSON.stringify(events), /SECRET|PRIVATE/);
});
