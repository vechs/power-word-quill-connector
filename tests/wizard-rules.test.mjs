import test from "node:test";
import assert from "node:assert/strict";
import { fixture, gm } from "./library-fixture.mjs";

const base = { name: "Tide & sand", description: "Cliffs & tides.\nBeware.", system: "pf2e" };
const item = { ...base, kind: "item", level: 1, price_gp: 5, rarity: "rare", bulk: "L" };
const monster = { ...base, kind: "monster", level: 3, hp: 20, ac: 15, speed: 25, attack: 7,
  fortitude: 2, reflex: 5, will: 4, perception: 6, strike: "Claw", damage: "1d6+3", damage_type: "slashing" };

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

const action = {name:"Flash", cost:2, description:"Fog & fire.\nScatter."};
test("the GM can review treasure and authored actions before a single private creation", async () => {
  for (const draft of [{...item, item_type:"treasure"}, {...monster, actions:Array(8).fill(action)}]) {
    const { send, controls, writes } = setup();
    const pending = send(draft);
    assert.equal(writes.length, 0);
    const content = controls[0].options.content;
    assert.match(content, draft.kind === "item" ? /PF2e treasure/ : /Flash · Cost 2\nFog &amp; fire/);
    assert.doesNotMatch(content, /Add an action/);
    controls[0].choose("publish");
    assert.equal((await pending).status, "created");
    assert.equal(writes.length, 1);
    const [{data}] = writes;
    if (draft.kind === "item") {
      assert.equal(data.type, "treasure");
      assert.equal(data.system.category, null);
    } else {
      assert.equal(data.items.length, 9);
      assert.deepEqual(data.items[8], { name:"Flash", type:"action", system:{
        actionType:{ value:"action" }, actions:{ value:2 },
        description:{ value:"<p>Fog &amp; fire.<br>Scatter.</p>" }
      } });
    }
  }
});

test("raw system properties, malformed actions and unsupported item types fail before review", async () => {
  const { send, controls, writes } = setup();
  for (const actions of [null, [], Array(9).fill(action), [{...action, effects:[]}],
    [{...action, cost:"1"}], [{...action, description:"[[1d20]]"}], [{...action, description:"x".repeat(501)}]]) {
    assert.equal((await send({...monster, actions})).status, "failed");
  }
  assert.equal((await send({...item,item_type:"armor"})).status,"failed");
  assert.deepEqual(controls, []);
  assert.deepEqual(writes, []);
});
