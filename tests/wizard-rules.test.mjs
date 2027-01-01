import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { fixture, gm } from "./library-fixture.mjs";

const example = JSON.parse(readFileSync(new URL("./pf2e-mechanics.json", import.meta.url)));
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
  for (const draft of [{...item, item_type:"treasure"}, {...monster, actions:Array(256).fill(action)}]) {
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
      assert.equal(data.items.length, 257);
      assert.deepEqual(data.items[8], { name:"Flash", type:"action", system:{
        actionType:{ value:"action" }, actions:{ value:2 },
        description:{ value:"<p>Fog &amp; fire.<br>Scatter.</p>" }
      } });
    }
  }
});

test("raw system properties, malformed actions and unsupported item types fail before review", async () => {
  const { send, controls, writes } = setup();
  for (const actions of [null, [], Array(257).fill(action), [{...action, effects:[]}],
    [{...action, cost:"1"}], [{...action, description:"[[1d20]]"}], [{...action, description:"x".repeat(501)}]]) {
    assert.equal((await send({...monster, actions})).status, "failed");
  }
  assert.equal((await send({...item,item_type:"armor"})).status,"failed");
  assert.deepEqual(controls, []);
  assert.deepEqual(writes, []);
});

test("the reviewed v14 Actor source round-trips structured fields without binding spells by name", async t => {
  const { send, controls, writes } = setup();
  const original = globalThis.CONFIG;
  t.after(() => { globalThis.CONFIG = original; });
  globalThis.CONFIG = { PF2E:{
    npcAttackTraits:{ agile:true }, skills:{ athletics:true }, senses:{ scent:true }, immunityTypes:{ poison:true },
    resistanceTypes:{ fire:true }, weaknessTypes:{ cold:true }
  } };
  const pending = send(example);
  const preview = controls[0].options.content;
  for (const phrase of ["Text only · Fin · Attack trait · lantern-trait", "Trigger · An ally dives &amp; swims",
    "Manual damage · 5 sonic precision · Only when Target is swimming", "Frequency · 2 per 10-minutes",
    "Rule · DamageDice · strike-damage · 2 · d8 · vitality", "When all · ray:lit AND target:trait:fire",
    "Spellcasting entry · Beacon magic · prepared · arcane · DC 18 · Attack 9 · Slots by rank 0+ 0/2/1",
    "Text only · Ritual plan · Long tide", "Text only · Beacon magic · Rank 1 · Sea light · Uses 2"]) {
    assert.ok(preview.includes(phrase), phrase);
  }
  assert.equal(writes.length, 0);
  controls[0].choose("publish");
  assert.equal((await pending).status, "created");
  assert.equal(writes.length, 1);
  const { items, system } = JSON.parse(JSON.stringify(writes[0].data));
  assert.deepEqual(system.attributes.immunities, [{type:"poison"}]);
  assert.deepEqual(system.attributes.resistances, [{type:"fire",value:4}]);
  assert.deepEqual(system.attributes.weaknesses, [{type:"cold",value:2}]);
  assert.deepEqual(system.attributes.speed.otherSpeeds, [{type:"swim",value:30}]);
  assert.deepEqual(system.perception.senses, [{type:"scent",acuity:"imprecise",range:20}]);
  assert.deepEqual(system.skills, {athletics:{base:null,special:[{base:15,label:"When swimming"}]}});
  assert.match(system.details.privateNotes, /lantern-trait.*Sea light · Uses 2.*Ritual plan.*Rekindle/);
  const [fin, beacon, action, passive, ...entries] = items.map(i => i.system);
  assert.deepEqual(fin.traits.value, ["agile"]);
  assert.deepEqual(fin.damageRolls, {primary:{damage:"2d6-1",damageType:"slashing"},
    part1:{damage:"1d4",damageType:"bleed",category:"persistent"}});
  assert.match(fin.description.value, /5 sonic precision.*Target is swimming/);
  assert.deepEqual(beacon.damageRolls, {});
  assert.match(beacon.description.value, /1d8 spirit.*Only in fog/);
  assert.deepEqual(action.frequency, {value:2,max:2,per:"PT10M"});
  assert.deepEqual(action.rules, example.actions[0].rules);
  assert.match(action.description.value, /Trigger · An ally dives &amp; swims.*Requirements · In water.*The ray shines/);
  assert.deepEqual(passive.rules.map(rule => {
    if (rule.selector) rule.selector = rule.selector[0];
    if (Array.isArray(rule.type)) rule.type = rule.type[0];
    return rule;
  }), example.passives[0].rules);
  assert.deepEqual(entries.map(e => [e.prepared.value, e.tradition.value, e.spelldc.dc, e.spelldc.value]),
    example.spellcasting.slice(0, 4).map(e => [e.mode, e.tradition, e.dc, e.attack]));
  assert.deepEqual(Object.values(entries[0].slots).map(s => s.max), example.spellcasting[0].slots);
  assert.ok(items.slice(4).every(i => i.type === "spellcastingEntry"));
});

test("zero to ten attacks include the optional primary, and all-conditional damage stays manual", async () => {
  const primary = { strike:"Claw", damage:"50d12+100", attack:11, damage_type:"untyped",
    damage_condition:"If submerged", damage_category:"splash" };
  const { attacks, ...pacifist } = example;
  for (const draft of [pacifist, { ...example, attacks:Array(10).fill(attacks[0]) },
    { ...example, ...primary, attacks:Array(9).fill(attacks[1]) }]) {
    const { send, controls, writes } = setup();
    const pending = send(draft);
    controls[0].choose("publish");
    assert.equal((await pending).status, "created");
    const melee = writes[0].data.items.filter(i => i.type === "melee");
    assert.equal(melee.length, draft === pacifist ? 0 : 10);
    if (draft.strike) {
      assert.deepEqual(melee[0].system.damageRolls, {});
      assert.match(melee[0].system.description.value, /50d12\+100 untyped splash.*If submerged/);
    }
  }
});

test("the GM never sees malformed structured mechanics or preserved records", async () => {
  const { send, controls, writes } = setup();
  const attack = example.attacks[0], action = example.actions[0], entry = example.spellcasting[0];
  for (const patch of [{ attack:3 }, { damage_condition:"orphan" }, { attacks:Array(11).fill(attack) },
    { ...monster, attacks:Array(10).fill(attack) }, { attacks:[{...attack, damage:"51d4"}] },
    { attacks:[{...attack, extra_damage:[{damage:"1",damage_type:"void",condition:"[[1d20]]"}]}] },
    { attacks:[{...attack, damage_condition:" ".repeat(10)}] }, { attacks:[{...attack, attack_traits:["@item"]}] },
    { actions:[{...action, trigger:"@UUID[Actor.Bad]"}] }, { actions:[{...action, frequency:{max:true,per:"day"}}] },
    { passives:[action] }, { actions:[{...action, rules:[{...action.rules[0], predicate:[{or:["x"]}]}]}] },
    { actions:[{...action, rules:[{...action.rules[0], option:"[[Roll]]"}]}] },
    { actions:[{...action, rules:[{...example.passives[0].rules[1], diceNumber:21}]}] },
    { senses:[{name:"Scent",acuity:"unknown"}] }, { speeds:[{name:"swim",value:0}] },
    { spellcasting:[{...entry,slots:Array(12).fill(1)}] }, { spellcasting:[{...entry,spells:[{name:"Bad",rank:11}]}] },
    { spellcasting:[{...entry,tradition:null}] }, { preserved:[{name:"Shell",kind:"action",data:{}}] },
    { items:Array(22).fill({name:"Light",description:"光".repeat(500)}) }]) {
    assert.equal((await send({...example,...patch})).status, "failed");
  }
  assert.deepEqual(controls, []);
  assert.deepEqual(writes, []);
});

test("GM creation refreshes only the relevant item or actor directory", async () => {
  for (const draft of [item, monster]) {
    const f = setup(), rendered = [];
    for (const name of ["actors","items"]) f.game[name].render = force => rendered.push([name,force]);
    const pending = f.send(draft);
    assert.deepEqual(rendered, []);
    f.controls[0].choose("publish");
    assert.equal((await pending).status, "created");
    assert.deepEqual(rendered, [[draft === item ? "items" : "actors",false]]);
  }
});

test("range increments and fixed ranges survive review for primary and additional strikes", async () => {
  const f = setup();
  const strike = {name:"Spray",attack:6,damage:"1d6",damage_type:"acid"};
  for (const bad of [{range_max:0}, {range_increment:1.5}, {range_max:10001},
    {range_increment:60,range_max:180}, {range_max:null}, {range_increment:"60"}]) {
    assert.equal((await f.send({...monster,...bad})).status,"failed");
    assert.equal((await f.send({...monster,attacks:[{...strike,...bad}]})).status,"failed");
  }
  assert.equal(f.controls.length, 0);
  const result = f.send({...monster,strike:"Shortbow",range_increment:60,
    attacks:[{...strike,range_max:30},{...strike,name:"Bite"}]});
  assert.match(f.controls[0].options.content,/Shortbow .*Range increment 60 ft/);
  assert.match(f.controls[0].options.content,/Spray .*Maximum range 30 ft/);
  f.controls[0].choose("publish");
  assert.equal((await result).status, "created");
  assert.deepEqual(f.writes[0].data.items.map(i => i.system.range),
    [{increment:60,max:null},{increment:null,max:30},undefined]);
});

test("signed channel is create-only, requires active GM review and closes pending dialogs on disconnect", async () => {
  const { WizardReview } = await import("../module/library.mjs");
  const message = {session:"signed",wizard:1,request:{op:"wizard",draft:monster}};
  for (const op of ["list","publish","read"]) {
    const f = setup();
    await new WizardReview(f.socket).handle({...message,request:{op}});
    assert.equal(f.socket.readyState,3);
    assert.deepEqual(f.controls,[]);
    assert.deepEqual(f.writes,[]);
  }
  for (const action of ["publish","reject","disconnect","lostGM"]) {
    const f = setup(), sent = [];
    f.socket.send = payload => sent.push(JSON.parse(payload));
    const channel = new WizardReview(f.socket);
    const dispatched = channel.handle(message);
    assert.equal(f.controls.length,1);
    assert.equal(f.controls[0].options.buttons.find(b => b.default).action,"reject");
    assert.equal(f.writes.length,0);
    if (action === "disconnect") await channel.handle({session:"signed",close:true});
    if (action === "lostGM") game.users.activeGM = undefined;
    f.controls[0].choose(action === "reject" ? "reject" : "publish");
    await dispatched;
    assert.equal(f.writes.length,action === "publish" ? 1 : 0);
    if (action === "publish" || action === "reject") {
      assert.equal(sent.length,1);
      assert.equal(sent[0].wizardGrant,1);
      assert.deepEqual(JSON.parse(sent[0].chunk),{op:"result",status:action === "reject" ? "rejected" : "created"});
    } else assert.deepEqual(sent,[]);
  }
});
