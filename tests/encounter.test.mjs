import assert from "node:assert/strict";
import test from "node:test";
import { fixture, gm, encounterWorld } from "./library-fixture.mjs";

const draft = { system:"pf2e", kind:"encounter", name:"Under the lantern", description:"Secret at the pier",
  party_level:3, party_size:4, creatures:[{ name:"Reef guardian", level:3, count:2 }] };

function setup(intercept) {
  const f = fixture(gm);
  encounterWorld(f, intercept);
  const messages = [];
  globalThis.ui = { notifications:{ warn:text => messages.push(text) } };
  return { ...f, messages, async export(d = draft, approve = true) {
    const result = f.run({ op:"wizard", draft:d }, 1, { wizard:1 });
    const dialog = f.controls.at(-1);
    assert.match(dialog.options.content, /PWQ Exports/);
    assert.match(dialog.options.content, /private journal and matching blank 40 × 40 square scene/);
    assert.match(dialog.options.content, /inactive, unstarted Combat named PWQ Encounter/);
    assert.equal(dialog.options.buttons.find(b => b.default).action, "reject");
    dialog.choose(approve ? "publish" : "reject");
    return result;
  } };
}

test("review creates a private linked set without a canvas or a combat switch", async () => {
  const f = setup();
  const { game, writes } = f, oldCombat = game.combat, oldScene = game.scenes[0];
  globalThis.canvas = undefined;
  assert.deepEqual(await f.export(draft, false), {op:"result",status:"rejected"});
  assert.equal(game.folders.length, 0);
  assert.deepEqual(await f.export(), {op:"result",status:"created"});
  assert.deepEqual(writes.map(w => w.type), ["JournalEntry","Scene","Combat"]);
  const book = game.journal.at(-1), scene = game.scenes.at(-1), combat = game.combats.at(-1);
  assert.deepEqual(game.folders.map(f => [f.type,f.name,f.color]), [
    ["JournalEntry","PWQ Exports","#281925"], ["Scene","PWQ Exports","#281925"]
  ]);
  assert.equal(book.folder, game.folders[0]);
  assert.equal(scene.folder, game.folders[1]);
  assert.equal(scene.name, draft.name);
  assert.equal(book.name, draft.name);
  assert.equal(scene.journal, book);
  assert.match(book.pages[0].text.content, /Secret at the pier.*80 XP.*2 × Reef guardian/);
  assert.deepEqual(scene.ownership, { default:0 });
  assert.deepEqual(book.ownership, { default:0 });
  assert.equal(scene.navigation, false);
  assert.equal(scene.active, false);
  assert.equal(combat.active, false);
  assert.equal(combat.round, 0);
  assert.equal(combat.turn, null);
  assert.equal(combat.scene, scene);
  assert.equal(combat.combatants.length, 0);
  assert.equal(scene.tokens.length, 0);
  assert.equal(game.combat, oldCombat);
  assert.equal(oldCombat.active, true);
  assert.equal(game.scenes[0], oldScene);
  assert.doesNotMatch(JSON.stringify(writes[2]), /guardian|lantern|pier/);
});

test("a second approval is a conflict after a rename, move, reconnect or partial removal", async () => {
  const f = setup();
  assert.equal((await f.export()).status, "created");
  const replay = Object.fromEntries(Object.entries(draft).reverse());
  f.game.journal.at(-1).folder = null;
  f.game.scenes.at(-1).name = "Another label";
  assert.equal((await f.export(replay)).status, "conflict");
  f.game.journal.pop();
  assert.equal((await f.export(replay)).status, "conflict");
  f.game.scenes.pop();
  assert.equal((await f.export(replay)).status, "conflict");
  assert.equal(f.writes.length, 3);
  assert.equal((await f.export({ ...draft, name:"Different encounter" })).status, "created");
  assert.equal(f.writes.length, 6);
  assert.equal(f.game.folders.length, 2);
});

test("a partial or altered receipt halts subsequent writes and prevents an automatic retry", async () => {
  for (const [type, mutate] of [
    ["JournalEntry", j => { j.ownership.default = 2; }],
    ["JournalEntry", j => { j.pages[0].text.content = "edited"; }],
    ["JournalEntry", () => { throw Error("lost receipt"); }],
    ["Scene", s => { s.active = true; }],
    ["Scene", s => { s.journal = null; }],
    ["Scene", s => { s.navigation = true; }],
    ["Scene", () => { game.combat = { id:"replacement" }; }],
    ["Scene", () => { throw Error("lost receipt"); }],
    ["Combat", c => { c.active = true; }],
    ["Combat", c => { c.round = 1; }],
    ["Combat", c => { c.scene = game.scenes[0]; }],
    ["Combat", () => { throw Error("lost receipt"); }]
  ]) {
    const f = setup((kind, doc) => { if (kind === type) mutate(doc); });
    assert.deepEqual(await f.export(), { op:"result", status:"partial" });
    assert.match(f.messages.at(-1), /Inspect Journals/);
    const count = ["JournalEntry","Scene","Combat"].indexOf(type) + 1;
    assert.equal(f.writes.length, count);
    assert.equal((await f.export()).status, "conflict");
    assert.equal(f.writes.length, count);
  }
});

test("revoking the live GM after a write prevents the next creation", async () => {
  const f = setup(type => { if (type === "JournalEntry") game.users.activeGM = undefined; });
  await f.export();
  assert.deepEqual(f.writes.map(w => w.type), ["JournalEntry"]);
  assert.match(f.messages.at(-1), /Inspect Journals/);
});

test("pre-create hooks veto activation, scene reassignment and nonzero rounds before dispatch", async () => {
  for (const [kind, patch] of [["Scene", {active:true}], ["Scene", {navigation:true}],
    ["Combat", {scene:"current"}], ["Combat", {round:1}], ["Combat", {active:true}]]) {
    const f = setup((type, pending) => {
      if (type === "preCreate" + kind) Object.assign(pending._source, patch);
    });
    assert.equal((await f.export()).status, "partial");
    assert.equal(f.writes.length, kind === "Scene" ? 1 : 2);
    assert.equal(f.pendingHooks.size, 0);
    assert.equal(game.combat.id, "old");
  }
});

test("refresh attached directories after complete or interrupted exports, never on rejection", async () => {
  for (const interrupt of [false, true]) {
    const f = setup(type => { if (interrupt && type === "Scene") throw Error("interrupted"); });
    const rendered = [];
    for (const name of ["journal", "scenes", "combats"]) {
      f.game[name].render = force => {
        rendered.push([name, force]);
        if (name === "journal") throw Error("extension failed");
        if (name === "scenes") return Promise.reject(Error("render failed"));
      };
    }
    await f.export(draft, false);
    assert.deepEqual(rendered, []);
    assert.equal((await f.export()).status, interrupt ? "partial" : "created");
    assert.deepEqual(rendered, [["journal",false],["scenes",false],["combats",false]]);
  }
});
