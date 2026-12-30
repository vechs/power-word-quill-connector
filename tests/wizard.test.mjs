import test from "node:test";
import assert from "node:assert/strict";
import { fixture, gm } from "./library-fixture.mjs";

const base = { name: "Tide & sand", description: "Cliffs & tides.\nBeware.", system: "pf2e" };
const item = { ...base, kind: "item", level: 1, price_gp: 5, rarity: "rare", bulk: "L" };
const monster = { ...base, kind: "monster", level: 3, hp: 20, ac: 15, speed: 25, attack: 7,
  fortitude: 2, reflex: 5, will: 4, perception: 6, strike: "Claw", damage: "1d6+3", damage_type: "slashing" };
const encounter = { ...base, kind: "encounter", party_level: 2, party_size: 4,
  creatures: [{ name: "Crab", count: 2, level: 3 }, { name: "Gull", count: 1, level: 0 }] };

function setup(user = gm) {
  const f = fixture(user);
  f.game.system = { id: "pf2e" };
  for (const type of ["Actor", "Item", "JournalEntry"]) {
    foundry.documents[type] = { implementation: { async create(data) {
      f.writes.push({ type, data });
      return data;
    } } };
  }
  return { ...f, send: (draft, envelope = { wizard: 1 }) => f.run({ op: "wizard", draft }, undefined, envelope) };
}

test("wizard dispatches the reviewed private document and preserves PF2e data", async () => {
  for (const draft of [item, monster, encounter]) {
    const { controls, writes, send } = setup();
    const pending = send(draft);
    const dialog = controls[0];
    assert.equal(writes.length, 0);
    assert.match(dialog.options.content, /Game masters only/);
    assert.match(dialog.options.content, /Cliffs &amp; tides/);
    assert.equal(dialog.options.buttons.find(button => button.default).action, "reject");
    dialog.choose("publish");
    assert.deepEqual(await pending, { op: "result", status: "created" });
    assert.equal(writes.length, 1);
    const [{ type, data }] = writes;
    assert.deepEqual(data.ownership, { default: 0 });
    if (draft === item) {
      assert.equal(type, "Item");
      assert.equal(data.type, "equipment");
      assert.equal(data.system.bulk.value, 0.1);
      assert.equal(data.system.price.value.gp, 5);
    } else if (draft === monster) {
      assert.equal(type, "Actor");
      assert.equal(data.type, "npc");
      assert.equal(data.system.attributes.hp.max, 20);
      assert.equal(data.system.perception.mod, 6);
      assert.equal(data.items[0].system.damageRolls.primary.damage, "1d6+3");
    } else {
      assert.equal(type, "JournalEntry");
      assert.match(data.pages[0].text.content, /140 XP.*2 × Crab.*1 × Gull/);
    }
  }
});

test("wizard rejects untrusted requests before review", async () => {
  const desktop = setup();
  assert.equal((await desktop.send(item, {})).code, "denied");
  const reader = setup({ id: "reader", active: true, role: 1, isGM: false, getFlag: () => "hash" });
  assert.equal((await reader.send(item)).code, "denied");
  const { send, controls, writes, game } = setup();
  for (const draft of [{ ...item, flags: {} }, { ...item, description: "@UUID[Actor.secret]" },
    { ...item, name: "<img>" }, { ...item, bulk: 1 }, { ...item, description: "[[1d6]]" },
    { ...monster, damage: "10d6+101" }, { ...monster, damage: "1d6 + @level" },
    { ...monster, attack: false }, { ...encounter, party_level: 6 }]) {
    assert.equal((await send(draft)).status, "failed");
  }
  game.system.id = "other";
  assert.equal((await send(item)).status, "conflict");
  assert.equal(controls.length + writes.length, 0);
});

test("rejection, disconnect and stale GM or system cannot create documents", async () => {
  for (const action of ["reject", "disconnect", "gm", "system", "world"]) {
    const { send, controls, game, writes, library } = setup();
    const pending = send(item);
    if (action === "disconnect") library.close();
    if (action === "gm") game.user = { ...gm };
    if (action === "system") game.system.id = "other";
    if (action === "world") game.world = { ...game.world };
    controls[0].choose(action === "reject" ? "reject" : "publish");
    const reply = await pending;
    if (action === "reject") assert.equal(reply.status, "rejected");
    else if (action !== "disconnect") assert.equal(reply.status, "conflict");
    assert.equal(writes.length, 0);
  }
});

function customise(dialog, entries) {
  const elements = Object.fromEntries(Object.entries(entries).map(([key, value]) => [key, {value}]));
  dialog.options.buttons.find(button => button.action === "publish").callback(null, { form:{ elements } });
}

test("local treasure and additional actions require a second exact review and one private creation", async () => {
  for (const draft of [item, monster]) {
    const { send, controls, writes } = setup();
    const pending = send(draft);
    customise(controls[0], draft === item ? { gear:"treasure" } :
      { ability:"Brine", cost:"2", description:"Mist & wind" });
    await Promise.resolve();
    assert.equal(writes.length, 0);
    assert.match(controls[1].options.content, draft === item ? /PF2e treasure/ : /Brine · Cost 2\nMist &amp; wind/);
    controls[1].choose("publish");
    assert.deepEqual(await pending, { op:"result", status:"created" });
    assert.equal(writes.length, 1);
    const data = writes[0].data;
    assert.equal(data.ownership.default, 0);
    if (draft === item) assert.equal(data.type, "treasure");
    else assert.deepEqual(data.items[1], { type:"action", name:"Brine", system:{
      actions:{value:2}, actionType:{value:"action"}, description:{value:"<p>Mist &amp; wind</p>"}
    } });
  }
});

test("invalid local actions cannot lead to a create", async () => {
  for (const fields of [{ ability:"Bad", cost:"9", description:"Mist" },
      { ability:"Bad", cost:"1", description:"@UUID[Actor.other]" }, { ability:"Missing" }]) {
    const { send, controls, writes } = setup();
    const pending = send(monster);
    customise(controls[0], fields);
    assert.equal((await pending).status, "failed");
    assert.equal(writes.length, 0);
  }
});

test("linked encounter staging checks exact private world NPCs on both reviews, without starting combat", async () => {
  for (const action of ["create", "reject", "swap", "hidden", "level", "partial", "forged", "lost GM"]) {
    const { game, send, controls, writes } = setup();
    const npc = (id, level) => ({
      name:"Guard", type:"npc", id, uuid:"Actor." + id, visible:true,
      system:{details:{level:{value:level}}}, testUserPermission:() => true
    });
    const actors = [npc("one", 3), npc("two", 3), npc("three", 0), npc("wrong", 4)];
    game.actors = Object.assign(actors, { get:id => actors.find(a => a.id === id) });
    const pending = send(encounter);
    assert.match(controls[0].options.content, /Stage linked encounter/);
    assert.doesNotMatch(controls[0].options.content, /wrong/);
    customise(controls[0], { npc0:"two", npc1:action === "partial" ? "" : action === "forged" ? "wrong" : "three" });
    await Promise.resolve();
    assert.equal(writes.length, 0);
    if (["partial","forged"].includes(action)) {
      assert.equal((await pending).status, "failed");
      continue;
    }
    assert.match(controls[1].options.content, /Crab → Guard \(two\)/);
    if (action === "swap") actors[1] = npc("two",3);
    if (action === "hidden") actors[1].visible = false;
    if (action === "level") actors[1].system.details.level.value = 2;
    if (action === "lost GM") game.users.activeGM = undefined;
    controls[1].choose(action === "reject" ? "reject" : "publish");
    const result = await pending;
    if (action !== "create") {
      assert.equal(writes.length, 0);
      if (action !== "lost GM") assert.equal(result.status, action === "reject" ? "rejected" : "conflict");
    } else {
      assert.equal(result.status, "created");
      assert.equal(writes.length, 1);
      assert.equal(writes[0].type, "JournalEntry");
      assert.match(writes[0].data.pages[0].text.content, /@UUID\[Actor.two\].*@UUID\[Actor.three\]/);
    }
  }
});
