import assert from "node:assert/strict";
import test from "node:test";
import { fixture, documentOf, gm } from "./library-fixture.mjs";
import { createWizard } from "../module/wizard.mjs";

const monster = {
  system:"pf2e", kind:"monster", level:1, hp:20, ac:13, speed:25, fortitude:1, will:1, reflex:1,
  perception:2, name:"Beacon", description:"Uses [[Spark|Spell]] & [[Shell]]."
};

function setup() {
  const { game } = fixture(gm);
  game.system = { id:"pf2e" };
  game.items = new Map();
  let n = 0;
  foundry.utils = { randomID:() => (++n).toString().padStart(16, "0") };
  const writes = [], previews = [];
  for (const type of ["Actor","Item"]) {
    foundry.documents[type] = { implementation:{ async create(data, options) {
      writes.push({data,options});
      return data;
    } } };
  }
  function add(id, name, type, system = {}) {
    const d = documentOf("Item." + id, name, 2, {type, system, _stats:{ modifiedTime:1 },
      toObject:() => ({_id:id, flags:{external:true}, folder:"other", ownership:{default:3}, system, img:"local.webp"})});
    game.items.set(id,d);
    return d;
  }
  function send(draft, approve = () => true) {
    return createWizard({op:"wizard",draft}, () => true, new AbortController().signal, preview => {
      previews.push(preview.text);
      return approve();
    }, text => text.replaceAll("&","&amp;"));
  }
  return { add, send, writes, previews };
}

test("monster uses local equipment, effects, attacks and actions with reviewed edits and inert fallback", async () => {
  const { add, send, writes, previews } = setup();
  const sword = add("sword","Blade","weapon",{containerId:"private",damage:{die:"d8"},description:{value:"Steel",gm:"Private"}});
  add("spell","Spark","spell");
  add("attack","Thrust","melee",{bonus:{value:1},attackEffects:{value:["grab"]}});
  add("action","Spark","action",{rules:[{key:"RollOption",option:"light"}]});
  add("effect","Shell","effect",{duration:{unit:"rounds",value:2},rules:[{key:"FastHealing",value:1}]});
  const draft = {...monster, items:[{name:"Blade",description:""},{name:"Lantern",description:"Light"}],
    actions:[{name:"Spark",cost:"reaction",description:"Use [[Spark|spell]] and [[Something unknown]]."}],
    effects:[{name:"Shell",description:""}],
    attacks:[{name:"Thrust",attack:10,damage:"1d6",damage_type:"piercing"}]};
  assert.equal((await send(draft)).status,"created");
  assert.equal(writes.length,1);
  const {system,items} = writes[0].data;
  assert.equal(system.details.privateNotes,"<p>Uses @UUID[Item.spell] &amp; @UUID[Item.effect].</p>");
  const [attack,action,weapon,lamp,effect] = items;
  assert.equal(attack.system.bonus.value,10);
  assert.deepEqual(attack.system.attackEffects.value,["grab"]);
  assert.equal(action.system.actionType.value,"reaction");
  assert.equal(action.system.rules[0].option,"light");
  assert.equal(action.system.description.value,"<p>Use @UUID[Item.spell] and Something unknown.</p>");
  assert.equal(weapon.type,"weapon");
  assert.equal(weapon.system.damage.die,"d8");
  assert.equal(weapon.system.description.value,"Steel");
  assert.equal(weapon.system.description.gm,undefined);
  assert.equal(weapon.system.containerId,undefined);
  for (const field of ["flags","_id","folder","ownership"]) assert.equal(weapon[field],undefined);
  assert.equal(sword.system.containerId,"private");
  assert.equal(sword.system.description.gm,"Private");
  assert.equal(lamp.type,"equipment");
  assert.equal(effect.system.duration.unit,"rounds");
  assert.equal(effect.system.rules[0].key,"FastHealing");
  assert.match(previews[0],/Reuse Blade/);
  assert.match(previews[0],/No match for Something unknown/);
});

test("innate, spontaneous, focus and ritual spells keep separate locations and unresolved spells stay visible", async () => {
  const { add, send, writes } = setup();
  const src = add("spark","Spark","spell",{level:{value:1},location:{value:"old"}});
  add("lit","Light","spell",{ritual:{primary:{check:"nature"}}});
  const rows = ["innate","spontaneous","focus","ritual"].map(mode => ({mode,name:"Light",dc:12,attack:6,
    ...(mode==="ritual"?{}:{tradition:"divine"}),
    spells:[{name:mode==="ritual"?"Light":"Spark",rank:3,uses:2},{name:"Missing",rank:1}]}));
  assert.equal((await send({...monster,spellcasting:rows})).status,"created");
  const { data, options } = writes[0];
  assert.ok(options.keepEmbeddedIds);
  const [innate,a,spontaneous,b,focus,c,ritual] = data.items;
  assert.equal(new Set(data.items.map(i=>i._id)).size,7);
  assert.deepEqual(a.system.location,{value:innate._id,uses:{value:2,max:2},heightenedLevel:3});
  assert.equal(b.system.location.value,spontaneous._id);
  assert.equal(c.system.location.value,focus._id);
  assert.equal(ritual.system.location.value,"rituals");
  assert.match(data.system.details.privateNotes,/Missing/);
  assert.equal(src.system.location.value,"old");
});

test("a revised world source or lost permission during approval invalidates the entire creation", async () => {
  for (const change of [doc => doc._stats.modifiedTime++, doc => doc.visible = false]) {
    const {add,send,writes} = setup();
    const doc = add("spell","Spark","spell");
    const response = await send(monster, () => { change(doc);return true; });
    assert.equal(response.status,"conflict");
    assert.equal(writes.length,0);
  }
});

const gear = { system:"pf2e", kind:"item", name:"Lantern", level:3, price_gp:1,
  description:"See [[Spark|Spell]].", rarity:"common", bulk:"L" };

test("same-type standalone gear opens only on GM approval, without duplicate writes", async () => {
  const {add, send, writes, previews} = setup();
  let opened = 0;
  add("lamp","Lantern","equipment").sheet = { render() { opened++; } };
  assert.equal((await send(gear, () => false)).status,"rejected");
  assert.equal(opened,0);
  assert.equal((await send(gear)).status,"reused");
  assert.match(previews[1],/unchanged/);
  assert.equal(opened,1);
  add("second","Lantern","equipment");
  assert.equal((await send(gear)).status,"conflict");
  assert.equal(writes.length,0);
});

test("a world item arriving during GM review prevents duplicate creation", async () => {
  for (const description of ["", gear.description]) {
    const {add, send, writes} = setup();
    const result = await send({...gear,description}, () => {
      add("new","LANTERN","equipment");
      return true;
    });
    assert.equal(result.status, "conflict");
    assert.equal(writes.length, 0);
  }
});

test("new gear with a same-name spell is created with a typed link, not reused", async () => {
  const {add, send, writes} = setup();
  add("notGear","Lantern","spell");
  add("spark","Spark","spell");
  assert.equal((await send(gear)).status,"created");
  assert.equal(writes[0].data.system.description.value,"<p>See @UUID[Item.spark].</p>");
});

test("report a partial receipt if a creation hook breaks an embedded spell reference", async () => {
  const {add, send} = setup();
  add("spark","Spark","spell");
  foundry.documents.Actor.implementation.create = async data => {
    data.items[0].system.slots.slot1.prepared[0].id = "replaced";
    return data;
  };
  const spellcasting = [{name:"Light",mode:"prepared",dc:10,attack:3,tradition:"arcane",
    slots:[0,1],spells:[{name:"Spark",rank:1,uses:1}]}];
  assert.equal((await send({...monster,spellcasting})).status,"partial");
});
