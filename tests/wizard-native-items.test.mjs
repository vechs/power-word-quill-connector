import assert from "node:assert/strict";
import test from "node:test";
import { loreItems } from "../module/wizard-native-items.mjs";
import { resolveItems, embedded, attachSpells, spellReceipt, spellsIntact } from "../module/wizard-items.mjs";

let sequence = 0;
globalThis.foundry = {utils:{randomID:() => (++sequence).toString().padStart(16,"0")}};
const missing = { item:() => assert.fail("Native component should precede generic lookup") };
const source = (type, name, system) => ({type, name, system, _id:name, img:"icon.webp", flags:{hidden:true},
  ownership:{default:3}, _stats:{compendiumSource:"Compendium.pf2e.synthetic.Item." + name}});
const make = (part, type, sources) => embedded({name:part.name, type, system:{
  description:{value:part.description}, ...(type === "equipment" ? {quantity:1} : {})}},part,sources);

test("preserve only selected native abilities, typed scrolls, equipped state and local references", async () => {
  const item = source("consumable","Scroll", {containerId:"Satchel", quantity:3, category:"scroll", price:{value:{gp:6}},
    spell:source("spell","Mist",{location:{value:"old-caster",heightenedLevel:3}})});
  const action = source("action","Dissolve",{slug:"mist-dissolve",category:"defensive",deathNote:true,
    description:{value:"<p><strong>Test</strong> @Check[will|dc:19]</p>",gm:"private"}, traits:{value:["arcane"]}});
  const claw = source("melee","Claw",{attackEffects:{value:["mist-dissolve","mist-ward","grab"]}});
  const actor = {items:[item,action,claw,source("action","Ward",{slug:"mist-ward"}),
    source("weapon","Staff",{equipped:{carryType:"held",handsHeld:1}}),source("backpack","Satchel",{})]};
  const original = structuredClone(actor);
  const actions = [{name:"Dissolve",description:"Test DC 19 Will"}];
  const items = ["Scroll","Staff","Satchel"].map(name => ({name,description:""}));
  const attack = { name:"Claw" };
  const result = await resolveItems({actions,items}, [{attack}], missing, {actor,unchanged:g=>g==="actions"});
  const ability = make(actions[0],"action",result);
  assert.deepEqual(ability.system.description,{value:action.system.description.value});
  assert.equal(ability.system.deathNote,true);
  assert.equal(ability.system.category,"defensive");
  assert.deepEqual(ability.system.traits.value,["arcane"]);
  assert.equal(ability.flags,undefined);
  assert.equal(ability.ownership,undefined);
  assert.equal(ability._id,undefined);
  assert.equal(ability.img,action.img);
  assert.deepEqual(ability._stats,action._stats);
  const [scroll, staff, bag] = items.map(i=>make(i,"equipment",result));
  assert.equal(scroll.type,"consumable");
  assert.equal(scroll.system.quantity,3);
  assert.deepEqual(scroll.system.price,{value:{gp:6}});
  assert.notEqual(scroll.system.spell._id,item.system.spell._id);
  assert.deepEqual(scroll.system.spell.system.location,{value:null,heightenedLevel:3});
  assert.equal(scroll.system.spell.flags,undefined);
  assert.notEqual(bag._id,"Satchel");
  assert.equal(scroll.system.containerId,bag._id);
  assert.deepEqual(staff.system.equipped,{carryType:"held",handsHeld:1});
  assert.deepEqual(make(attack,"melee",result).system.attackEffects.value,["mist-dissolve","grab"]);
  assert.deepEqual(actor,original);
});

test("edits, exclusions and unidentified items override the native template", async () => {
  const actor = {items:[
    source("action","Smoke",{description:{value:"Original"}}),
    source("consumable","Potion",{identification:{status:"unidentified"}}),
    source("weapon","Knife",{containerId:"Missing"})]};
  const actions = [{name:"Smoke",description:"Changed…"}];
  const items = [{name:"Potion"},{name:"Knife"}];
  const fallback = [];
  const result = await resolveItems({actions,items}, [], {item:name=>{fallback.push(name)}},
    {actor,unchanged:()=>false});
  assert.equal(make(actions[0],"action",result).system.description.value,"Changed…");
  assert.deepEqual(fallback,["Potion"]);
  assert.equal(make(items[1],"equipment",result).system.containerId,undefined);
});

test("one native spell prepared at different ranks keeps its exact snapshot and casting order", async () => {
  const caster = source("spellcastingEntry","Dawn",{prepared:{value:"prepared",flexible:false},
    proficiency:{value:0},tradition:{value:"arcane"},spelldc:{dc:17,value:9,mod:0},
    slots:{slot1:{max:3,value:0,prepared:[{id:"Sky"},{id:"Sun",expended:true},{id:"Sky"}]},
      slot2:{max:1,value:0,prepared:[{id:"Sky"}]}}});
  const native = name => source("spell",name,{location:{value:caster._id},level:{value:1},heightening:{interval:1},
    description:{value:"<strong>Test</strong> @UUID[Compendium.pf2e.test.Item.fixture]"}});
  const actor = {items:[caster,native("Sun"),native("Sky")]};
  const original = structuredClone(actor);
  const row = {name:"Dawn",mode:"prepared",tradition:"arcane",slots:[0,3,1],
    spells:[{name:"Sun",rank:1,uses:1},{name:"Sky",rank:1,uses:2},{name:"Sky",rank:2,uses:1}]};
  const casting = () => ({name:"Dawn",type:"spellcastingEntry",system:{prepared:{value:"prepared"},
    tradition:{value:"arcane"},spelldc:{dc:19,value:11},slots:{slot1:{max:3,value:3,prepared:[]},slot2:{max:1,value:1,prepared:[]}}}});
  const load = () => resolveItems({spellcasting:[row]}, [], missing, {actor,unchanged:()=>true});
  const entry = casting();
  const preview = await resolveItems({spellcasting:[row],template_origin:{}}, [], missing, {actor,unchanged:()=>true});
  assert.match(preview.lines.join(" "),/Original spell snapshots · 2/);
  const spells = attachSpells(row,entry,preview);
  assert.equal(spells.length,2);
  const [sun,sky] = spells;
  assert.deepEqual(sun.system.heightening,{interval:1});
  assert.equal(sun.system.description.value,actor.items[1].system.description.value);
  assert.deepEqual(entry.system.proficiency,{value:0});
  assert.deepEqual(entry.system.spelldc,{dc:19,value:11,mod:0});
  assert.notEqual(entry._id,caster._id);
  assert.equal(sky.system.location.value,entry._id);
  assert.deepEqual(entry.system.slots.slot1,{max:3,value:0,prepared:[
    {id:sky._id,expended:false},{id:sun._id,expended:true},{id:sky._id,expended:false}]});
  assert.equal(entry.system.slots.slot2.prepared[0].id,sky._id);
  assert.ok(spellsIntact({items:[entry,...spells]},spellReceipt([entry,...spells])));
  row.spells.shift();
  row.spells[0].uses = 1;
  const edited = casting();
  const kept = attachSpells(row,edited,await load());
  assert.equal(kept.length,1);
  assert.equal(kept[0].name,"Sky");
  assert.deepEqual(edited.system.slots.slot1.prepared,[{id:kept[0]._id,expended:false}]);
  assert.deepEqual(actor,original);
});

test("do not restore deleted editable rules, empty text or a removed save",async () => {
  const rule = selector => ({key:"AdjustDegreeOfSuccess",selector,adjustment:{all:"one-degree-better"}});
  const actor = {items:[source("action","Surge",{actionType:{value:"passive"},
    rules:[rule("will"),rule("reflex")],description:{value:"Original"},frequency:{max:1,per:"day"}})]};
  const part = {name:"Surge",description:""};
  const sources = await resolveItems({passives:[part]}, [], missing, {actor,unchanged:()=>false},
    r=>r.key==="AdjustDegreeOfSuccess");
  const cleared = make(part,"action",sources);
  assert.equal(cleared.system.description.value,"");
  assert.deepEqual(cleared.system.rules,[]);
  assert.deepEqual(cleared.system.frequency,{max:1,per:"day"});
  const edited = embedded({name:"Surge",type:"action",system:{rules:[rule("reflex")]}},part,sources);
  assert.deepEqual(edited.system.rules,[rule("reflex")]);
});

test("spontaneous copies at different ranks ignore leftover preparation links", async () => {
  const caster = source("spellcastingEntry","Sunlight",{prepared:{value:"spontaneous"},tradition:{value:"arcane"},
    slots:{slot2:{max:1,prepared:[{id:"low"}]}}});
  const native = (id,rank) => ({...source("spell","Heat",{location:{value:caster._id,heightenedLevel:rank},level:{value:1}}),_id:id});
  const actor = {items:[caster,native("low",1),native("high",2)]};
  const row = {name:"Sunlight",mode:"spontaneous",tradition:"arcane",spells:[{name:"Heat",rank:1},{name:"Heat",rank:2}]};
  const sources = await resolveItems({spellcasting:[row]},[],missing,{actor,unchanged:()=>false});
  const entry = {system:{prepared:{value:row.mode},slots:{slot2:{max:1,value:1,prepared:[]}}}};
  const spells = attachSpells(row,entry,sources);
  assert.deepEqual(spells.map(s=>s.system.location.heightenedLevel),[1,2]);
  assert.notEqual(spells[0]._id,spells[1]._id);
  assert.deepEqual(entry.system.slots.slot2.prepared,[]);
});

test("review reports unmatched template equipment before a scroll becomes generic gear",async()=>{
  const draft={template_origin:{},items:[{name:"Missing scroll"}]};
  const review=await resolveItems(draft,[],{item:()=>null});
  assert.match(review.lines.join(" "),/Generic equipment · Missing scroll/);
});

test("Lore keeps matched native variants without reviving removed skills or copying private data", () => {
  const variants = {0:{label:"At sea",options:"at-sea"}};
  const rules = [{key:"FlatModifier", selector:"port-lore-check", value:2, predicate:["at-sea"]}];
  const original = source("lore","Port Lore",{mod:{value:7},slug:"port-lore",variants,rules,
    description:{gm:"Private"},proficient:{value:1}});
  const template = {actor:{items:[original,source("lore","River Lore",{mod:{value:5}})]}};
  const skill = {kind:"lore",name:"Port Lore",modifier:11};
  const [item] = loreItems([skill],template);
  assert.deepEqual(item,{name:"Port Lore",type:"lore",img:"icon.webp",
    system:{mod:{value:11},slug:"port-lore",variants,rules,proficient:{value:1}}});
  assert.notEqual(item.system.rules,rules);
  assert.deepEqual(loreItems([],template),[]);
  assert.equal(loreItems([{...skill,name:"Shore Lore"}],template)[0].system.rules,undefined);
  template.actor.items.push(source("lore","Port Lore",{mod:{value:5}}));
  assert.equal(loreItems([skill],template)[0].system.variants,undefined);
  assert.equal(loreItems([{...skill,modifier:7}],template)[0].system.slug,"port-lore");
});
