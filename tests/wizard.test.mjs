import { createWizard } from "../module/wizard.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { fixture, gm, encounterWorld } from "./library-fixture.mjs";

const base = { name: "Tide & sand", description: "Cliffs & tides.\nBeware.", system: "pf2e" };
const item = { ...base, kind: "item", level: 1, price_gp: 5, rarity: "rare", bulk: "L" };
const monster = { ...base, kind: "monster", level: 3, hp: 20, ac: 15, speed: 25, attack: 7,
  fortitude: 2, reflex: 5, will: 4, perception: 6, strike: "Claw", damage: "1d6+3", damage_type: "slashing" };
const encounter = { ...base, kind: "encounter", party_level: 2, party_size: 4,
  creatures: [{ name: "Crab", count: 2, level: 3 }, { name: "Gull", count: 1, level: 0 }] };

function setup(user = gm) {
  const f = fixture(user);
  f.game.system = { id: "pf2e" };
  encounterWorld(f);
  for (const type of ["Actor", "Item"]) {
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
    assert.equal(writes.length, draft === encounter ? 3 : 1);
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

test("reviewed PWQ and local free actions stay distinct from passive abilities in v14", async () => {
  const { controls, writes, send } = setup();
  const pending = send({ ...monster, actions:[{ name:"Mist", description:"Fade.", cost:0 }],
    passives:[{ name:"Shell", description:"Hardened." }] });
  assert.match(controls[0].options.content, /Mist · ◇ Free action/);
  assert.match(controls[0].options.content, /<option value="0">◇ Free action<\/option>/);
  customise(controls[0], { ability:"Dash", cost:"0", description:"Run." });
  await Promise.resolve();
  assert.equal(writes.length, 0);
  assert.match(controls[1].options.content, /Additional action · Dash · ◇ Free action/);
  controls[1].choose("publish");
  assert.equal((await pending).status, "created");
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].data.items.slice(1).map(({name, system}) =>
    [name, system.actionType.value, system.actions.value]),
    [["Mist", "free", null], ["Shell", "passive", null], ["Dash", "free", null]]);
});

test("reviewed PWQ and local reactions retain their type without counting actions", async () => {
  const { controls, writes, send } = setup();
  const pending = send({ ...monster, actions:[{ name:"Catch", description:"When you fall.", cost:"reaction" }] });
  assert.match(controls[0].options.content, /Catch · ↩︎ Reaction/);
  assert.match(controls[0].options.content, /<option value="reaction">↩︎ Reaction<\/option>/);
  customise(controls[0], { ability:"Leap", cost:"reaction", description:"When the bell rings." });
  await Promise.resolve();
  assert.equal(writes.length, 0);
  assert.match(controls[1].options.content, /Additional action · Leap · ↩︎ Reaction/);
  controls[1].choose("publish");
  assert.equal((await pending).status, "created");
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].data.items.slice(1).map(({name, system}) =>
    [name, system.actionType.value, system.actions.value]),
    [["Catch", "reaction", null], ["Leap", "reaction", null]]);
});

test("absent or coerced costs cannot create free actions or reactions", async () => {
  for (const cost of [undefined, null, false, "", " ", "0", -1, 4, "Reaction", "reaction ", "passive", "free"]) {
    const { controls, writes, send } = setup();
    const action = { name:"Mist", description:"Fade.", cost };
    assert.equal((await send({ ...monster, actions:[action] })).status, "failed");
    assert.equal(controls.length, 0);
    if (cost !== "0") {
      const pending = send(monster);
      customise(controls[0], { ability:"Mist", cost, description:"Fade." });
      assert.equal((await pending).status, "failed");
    }
    assert.equal(writes.length, 0);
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
      assert.deepEqual(writes.map(w => w.type), ["JournalEntry","Scene","Combat"]);
      assert.match(writes[0].data.pages[0].text.content, /@UUID\[Actor.two\].*@UUID\[Actor.three\]/);
    }
  }
});

const modifier = { key:"FlatModifier", selector:"ac", type:"status", value:2 };
const resistance = { key:"Resistance", type:"cold", value:3 };
const weakness = { key:"Weakness", type:"fire", value:5 };
const feature = { name:"Shell", description:"Shields & stones", rules:[modifier, resistance, weakness] };
const strike = { name:"Bite", attack:8, damage:"2d6+2", damage_type:"piercing" };

test("NPC review projects base statistics, typed features and inert custom labels into one private Actor", async t => {
  const { send, controls, writes } = setup();
  globalThis.CONFIG = { PF2E: { creatureTraits:{ aquatic:"Aquatic" }, languages:{ common:"Common" },
    skills:{ athletics:{ label:"Athletics" } } } };
  t.after(() => delete globalThis.CONFIG);
  const proposal = {
    ...monster, adjustment:"elite", traits:["Aquatic", "Shell & fin"], languages:["Common", "Sea speech"],
    skills:[{ name:"Athletics", modifier:8 }, { name:"Reef lore", modifier:4 }, { name:"__proto__", modifier:1 }],
    actions:[{ ...feature, name:"Lunge", cost:2 }], passives:[feature], items:[{ ...feature, name:"Pearl" }],
    effects:[{ ...feature, name:"Frost" }], attacks:[strike]
  };
  const pending = send(proposal);
  const preview = controls[0].options.content;
  for (const expected of ["Adjustment · elite · Starting HP 35", "Bite · Attack 8 · 2d6+2 piercing",
    "Traits · aquatic", "Languages · common", "Skill · athletics · 8", "Text only · Skill · Reef lore · 4",
    "Action · Lunge · Cost 2", "Equipment · Pearl", "Unlimited effect · Frost", "Passive · Shell",
    "Rule · FlatModifier · ac · status · 2", "Rule · Weakness · fire · 5", "Rule · Resistance · cold · 3"]) {
    assert.ok(preview.includes(expected), expected);
  }
  assert.equal(writes.length, 0);
  controls[0].choose("publish");
  assert.equal((await pending).status, "created");
  assert.equal(writes.length, 1);
  const { system, items, ownership } = writes[0].data;
  assert.deepEqual(ownership, { default:0 });
  assert.equal(system.attributes.adjustment, "elite");
  assert.deepEqual(system.attributes.hp, { value:35, max:20 });
  assert.deepEqual(system.traits.value, ["aquatic"]);
  assert.deepEqual(system.details.languages.value, ["common"]);
  assert.deepEqual(system.skills, { athletics:{ base:8 } });
  assert.match(system.details.privateNotes, /Shell &amp; fin.*Sea speech.*Reef lore.*__proto__/);
  assert.deepEqual(items.map(i => i.type), ["melee", "melee", "action", "equipment", "action", "effect"]);
  assert.equal(items[1].system.damageRolls.primary.damageType, "piercing");
  assert.equal(items[2].system.actions.value, 2);
  assert.equal(items[4].system.actionType.value, "passive");
  assert.equal(items[4].system.actions.value, null);
  assert.equal(items[5].system.duration.unit, "unlimited");
  for (const { system:part } of items.slice(2)) {
    assert.deepEqual(part.rules, [{ ...modifier, selector:["ac"] }, { ...resistance, type:["cold"] },
      { ...weakness, type:["fire"] }]);
    assert.equal(part.description.value, "<p>Shields &amp; stones</p>");
  }
});

test("adjustment changes current HP only and keeps base statistics available to PF2e", async () => {
  for (const [adjustment, level, hp] of [["weak", 3, 5], ["weak", 2, 10], ["elite", 20, 50], ["normal", 2, 20]]) {
    const { send, controls, writes } = setup();
    const pending = send({ ...monster, adjustment, level });
    controls[0].choose("publish");
    assert.equal((await pending).status, "created");
    const { attributes, details } = writes[0].data.system;
    assert.equal(attributes.adjustment, adjustment === "normal" ? null : adjustment);
    assert.deepEqual(attributes.hp, { value:hp, max:20 });
    assert.equal(details.level.value, level);
  }
});

test("equipment traits and rules survive review and reproject on a GM switch to treasure", async t => {
  globalThis.CONFIG = { PF2E:{ equipmentTraits:{ magical:"Magical" } } };
  t.after(() => delete globalThis.CONFIG);
  const { send, controls, writes } = setup();
  const pending = send({ ...item, rules:[modifier], traits:["Magical", "Precious"] });
  assert.match(controls[0].options.content, /Traits · magical/);
  customise(controls[0], { gear:"treasure" });
  await Promise.resolve();
  assert.match(controls[1].options.content, /Traits · precious.*\nText only · Trait · Magical/);
  controls[1].choose("publish");
  assert.equal((await pending).status, "created");
  const { system } = writes[0].data;
  assert.deepEqual(system.rules, [{ ...modifier, selector:["ac"] }]);
  assert.deepEqual(system.traits.value, ["precious"]);
  assert.match(system.description.value, /Trait · Magical/);
});

test("nested automation is closed and bounded before opening any GM dialog", async () => {
  const { send, controls, writes } = setup();
  for (const rules of [[], null, [null], Array(33).fill(modifier), [{ ...modifier, value:0 }], [{ ...modifier, value:true }],
    [{ ...modifier, selector:"all" }], [{ ...modifier, key:"GrantItem" }], [{ ...resistance, type:"custom" }],
    [{ ...weakness, value:51 }], [{ ...modifier, value:"@actor.level+1" }], [{ ...modifier, predicate:[] }]]) {
    assert.equal((await send({ ...item, rules })).status, "failed");
    for (const field of ["actions", "items", "passives", "effects"]) {
      const row = field === "actions" ? { ...feature, cost:1, rules } : { ...feature, rules };
      assert.equal((await send({ ...monster, [field]:[row] })).status, "failed");
    }
  }
  for (const fields of [{ actions:Array(257).fill({ ...feature, cost:1 }) }, { items:[{ ...feature, flags:{} }] },
    { adjustment:null }, { skills:[{ name:"Swim", modifier:61 }] }, { traits:["@UUID[Item.X]"] },
    { languages:Array(257).fill("Common") }, { attacks:[{ ...strike, damage:"1d20+@level" }] }]) {
    assert.equal((await send({ ...monster, ...fields })).status, "failed");
  }
  assert.equal(controls.length + writes.length, 0);
});

test("only a live PF2e GM can request world item families, including actor inventory", async () => {
  for (const user of [gm, { id:"reader", active:true, role:1, isGM:false, name:"Robin", getFlag:() => "hash" }]) {
    const { game, run } = fixture(user);
    game.system = { id:"pf2e" };
    game.items[0].type = "equipment";
    game.actors[0].items[0].type = "action";
    game.actors[0].items[1].type = "effect";
    const list = async options => (await run({ op:"list" }, 1, options)).docs.filter(row => row.pf2eKind);
    assert.deepEqual(await list({}), []);
    const rows = await list({ pf2eKinds:1 });
    assert.deepEqual(rows.map(row => [row.name, row.pf2eKind]), user === gm ?
      [["Compass", "actions"], ["Copper key", "items"]] : []);
    game.system.id = "dnd5e";
    assert.deepEqual(await list({ pf2eKinds:1 }), []);
  }
});

test("each wizard directory has its own PWQ Exports root and existing folders retain their colour", async () => {
  const { game, controls, writes, send } = setup();
  const create = foundry.documents.Folder.implementation.create;
  const root = await create({name:"PWQ Exports",type:"Actor",color:"#112233"});
  await create({name:"PWQ Exports",type:"Item",color:"#abcabc",folder:"nested"});
  await create({name:"PWQ Exports",type:"Item",color:"#abcabc",pack:"items"});
  for (const d of [item, monster]) {
    const pending = send(d);
    controls.at(-1).choose("publish");
    assert.equal((await pending).status, "created");
  }
  const itemFolder = game.folders.get(writes[0].data.folder);
  assert.equal(game.folders.length, 4);
  assert.equal(itemFolder.type, "Item");
  assert.equal(itemFolder.name, "PWQ Exports");
  assert.equal(itemFolder.folder, null);
  assert.equal(itemFolder.color, "#281925");
  assert.equal(writes[1].data.folder, root.id);
  assert.equal(root.color, "#112233");
});

test("inert reviewed attribution follows new items, actors and encounter journals", async () => {
  const source = {id:"a".repeat(64), system:"pf2e", revision:"test", publication:"Synthetic",
    license:"ORC", export:true, ai:false, notice:"Synthetic notice <b> [[roll]] @UUID[link]"};
  for (const draft of [item, monster, encounter]) {
    const {controls, writes, send} = setup();
    const pending = send({...draft, attribution:[source]});
    assert.match(controls[0].options.content, /Synthetic notice/);
    controls[0].choose("publish");
    assert.equal((await pending).status,"created");
    const {data} = writes[0];
    assert.deepEqual(data.flags["power-word-quill-connector"].gameSources,[source]);
    const text = draft === encounter ? data.pages[0].text.content :
      draft === item ? data.system.description.value : data.system.details.privateNotes;
    assert.match(text,/Synthetic notice/);
    assert.doesNotMatch(text,/<b>|\[\[|@UUID/);
  }
  const {send, writes} = setup();
  assert.equal((await send({...item,attribution:[{...source,export:false}]})).status,"failed");
  assert.deepEqual(writes,[]);
});

test("large shared notices are bound to the exact sources and rendered once", async () => {
  const {createHash} = await import("node:crypto");
  const body = "Synthetic copyright " + "§".repeat(32000) + " [[1d20]]";
  const id = createHash("sha256").update(body).digest("hex");
  const attribution = ["a","b"].map(k => ({id:k.repeat(64),system:"pf2e",revision:"test",
    publication:"Volume "+k,license:"OGL",notice_id:id,ai:false,export:true}));
  const {controls,writes,send} = setup();
  for (const game_notices of [null, {}, {[id]:body+"!"}, {[id]:body, extra:"x"}]) {
    assert.equal((await send({...item,attribution,game_notices})).status,"failed");
  }
  assert.equal((await send({...item,attribution})).status,"failed");
  assert.equal(controls.length,0);
  const pending = send({...item,attribution,game_notices:{[id]:body}});
  for (let i=0; !controls.length && i<50; i++) await new Promise(resolve => setTimeout(resolve,2));
  controls[0].choose("publish");
  assert.equal((await pending).status,"created");
  const {data} = writes[0];
  assert.equal(data.flags["power-word-quill-connector"].gameNotices[id],body);
  assert.equal(data.system.description.value.split("Synthetic copyright").length,2);
  assert.doesNotMatch(data.system.description.value,/\[\[/);
});

test("the PF2e 100-use spell limit is independent of slot capacity", async () => {
  for (const uses of [100, 101]) {
    setup();
    const draft = {...monster, spellcasting:[{name:"Natural", mode:"innate",
      tradition:"arcane", dc:22, attack:12, spells:[{name:"Blink",rank:4,uses}]}]};
    const result = await createWizard({op:"wizard",draft}, () => true,
      new AbortController().signal, async () => false, text => text);
    assert.equal(result.status, uses === 100 ? "rejected" : "failed");
  }
});

test("typed Lore is rollable even with a standard skill namesake and custom skills stay notes", async t => {
  const {send, controls, writes} = setup();
  globalThis.CONFIG = {PF2E:{skills:{athletics:{label:"Athletics"}}}};
  t.after(() => delete globalThis.CONFIG);
  const lore = {kind:"lore", name:"Athletics", modifier:170};
  for (const bad of [{kind:null},{kind:"other"},{modifier:201},{name:"x".repeat(161)},{rules:[]}]) {
    assert.equal((await send({...monster, skills:[{...lore,...bad}]})).status, "failed");
  }
  const pending = send({...monster, skills:[lore,{name:"Athletics",modifier:6},{name:"Reef lore",modifier:2}]});
  assert.match(controls[0].options.content, /Lore · Athletics · 170/);
  controls[0].choose("publish");
  assert.equal((await pending).status, "created");
  const {items,system} = writes[0].data;
  assert.deepEqual(items.filter(i => i.type === "lore"), [
    {name:"Athletics",type:"lore",system:{mod:{value:170},proficient:{value:0}}}
  ]);
  assert.deepEqual(system.skills,{athletics:{base:6}});
  assert.match(system.details.privateNotes,/Reef lore/);
  assert.doesNotMatch(system.details.privateNotes,/170/);
});

test("missing Lore after creation is an uncertain receipt, never a retry", async () => {
  const {send,controls} = setup();
  let writes = 0;
  foundry.documents.Actor.implementation.create = async data => {
    writes++;
    data.items = [];
    return data;
  };
  const pending = send({...monster,skills:[{kind:"lore",name:"Tide Lore",modifier:0}]});
  controls[0].choose("publish");
  assert.equal((await pending).status, "partial");
  assert.equal(writes,1);
});
