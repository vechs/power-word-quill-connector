import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {fixture,gm,documentOf} from "./library-fixture.mjs";
import {restoreToken} from "../module/wizard-template.mjs";
import {createWizard} from "../module/wizard.mjs";

function setup() {
  const {game}=fixture(gm);
  game.system={id:"pf2e"};
  game.items=new Map();
  globalThis.CONFIG={PF2E:{skills:{arcana:true}}};
  const name="Reef hound", book="Marine atlas", description="Waits for the tide.";
  const actor={name,type:"npc",items:[],prototypeToken:{name:"Hound",lockRotation:false,displayName:0,displayBars:0},
    flags:{example:true},ownership:{default:3},system:{
      abilities:{str:{mod:5},wis:{mod:-1}}, traits:{rarity:"rare",size:{value:"lg"}},
      resources:{mythicPoints:{value:2},focus:{value:1,max:2}},
      attributes:{hp:{details:"regeneration"},allSaves:{value:"Against poison"}},
      skills:{arcana:{base:4,note:"Tides"}},details:{publication:{title:book,license:"ORC",remaster:true},
        publicNotes:"<p>Waits for the <em>tide</em>.</p>",privateNotes:"sensitive text"}}};
  const draft={system:"pf2e",kind:"monster",name,description,level:2,hp:40,ac:17,speed:25,perception:10,
    reflex:9,fortitude:6,will:5,skills:[{name:"arcana",modifier:8}],template_origin:{name,publication:book,
      text:[createHash("sha256").update(JSON.stringify(["monster","",description])).digest("hex")]}};
  const id="123", collection="pf2e.test";
  const doc=documentOf("Compendium."+collection+".Actor."+id,name,2,{type:"npc",inCompendium:true,pack:collection,
    _stats:{modifiedTime:13},toObject:()=>actor});
  const pack={documentName:"Actor",metadata:{packageName:"pf2e",packageType:"system"},collection,
    visible:true,testUserPermission:()=>true,index:new Map([[id,{_id:id,name,type:"npc"}]]),
    async getIndex(){return this.index;},async getDocument(){return doc;}};
  game.packs=new Map([[collection,pack]]);
  const written=[],reviews=[];
  foundry.documents.Actor={implementation:{async create(data){written.push(data);return data;}}};
  const send=async (review=()=>true)=> (await createWizard({op:"wizard",draft},()=>true,
    new AbortController().signal,(p,_old,_audience,_signal,_label,options)=>{reviews.push(p.text);return review(options);},s=>s)).status;
  return {send,draft,pack,doc,written,reviews,actor};
}

const digest = (...fields) => createHash("sha256").update(JSON.stringify(fields)).digest("hex");
const link = "@UUID[Compendium.pf2e.test.Item.1234567890ABCDEF]";

function blankPassive(value = "<p>" + link + "</p>") {
  const f = setup();
  const settings = {ids:[f.pack.collection], prose:true};
  game.settings = {get:() => settings};
  f.actor.items.push({type:"action", name:"Ward", system:{actionType:{value:"passive"},
    description:{value,gm:"private"}}});
  f.draft.passives = [{name:"Ward",description:""}];
  f.draft.template_origin.text.push(digest("passives","Ward",""));
  return {...f,settings};
}

test("link-only passive requires an opted-in read, current source and active GM approval", async()=>{
  const f = blankPassive();
  assert.equal(await f.send(),"created");
  assert.deepEqual(f.written[0].items[0].system.description,{value:"<p>" + link + "</p>"});
  assert.match(f.reviews[0],/Restore original Item links · Ward/);
  assert.ok(!f.reviews[0].includes(link));
  const pending = blankPassive();
  assert.equal(await pending.send(()=>{pending.settings.prose=false;return true;}),"conflict");
  assert.equal(pending.written.length,0);
});

test("empty fields cannot restore cleared, unshared, hidden, unsafe or ambiguous descriptions", async()=>{
  for (const change of [
    f=>f.settings.prose=false, f=>f.settings.ids=[],
    f=>f.draft.template_origin.text=[digest("passives","Ward","Before edit")],
    f=>f.actor.items.push(structuredClone(f.actor.items[0])),
    ...["Visible text", "<p hidden>"+link+"</p>", "<script>"+link+"</script>",
      "@UUID[Actor.1234567890ABCDEF]", "@UUID[Compendium.pf2e.test.Macro.1234567890ABCDEF]"]
      .map(body=>f=>f.actor.items[0].system.description.value=body)
  ]){
    const f=blankPassive();
    change(f);
    assert.equal(await f.send(),"created");
    assert.deepEqual(f.written[0].items[0].system.description,{value:"<p></p>"});
    assert.doesNotMatch(f.reviews[0],/Restore original Item links/);
  }
});

test("an edited trigger and requirements keep the verified rich body, but a text edit wins", async()=>{
  for (const edited of [false,true]) {
    const {actor,draft,send,written}=setup();
    const rich="<p><strong>Strike</strong> " + link + " @Damage[10[healing]]{10 HP}</p>";
    const description=edited?"New strike…":"Strike 10 HP";
    actor.items.push({type:"action",name:"Tide",system:{actionType:{value:"reaction"},description:{value:rich,gm:"private"}}});
    draft.actions=[{name:"Tide",description,cost:"reaction",trigger:"Storm",requirements:"Sea"}];
    draft.template_origin.text.push(digest("actions","Tide","Strike 10 HP"));
    assert.equal(await send(),"created");
    assert.deepEqual(written[0].items[0].system.description,
      {value:"<p>Trigger · Storm</p><p>Requirements · Sea</p>"+(edited?"<p>New strike…</p>":rich)});
  }
});

test("native system data stays local to GM review and respects the edited base",async()=>{
  const {send,written,reviews,actor}=setup();
  assert.equal(await send(),"created");
  const data=written[0], s=data.system;
  assert.deepEqual(s.abilities,actor.system.abilities);
  assert.deepEqual(s.resources,actor.system.resources);
  assert.deepEqual(s.details.publication,actor.system.details.publication);
  assert.equal(s.details.publicNotes,actor.system.details.publicNotes);
  assert.equal(s.details.privateNotes,"");
  assert.equal(s.traits.rarity,"rare");
  assert.equal(s.traits.size.value,"lg");
  assert.deepEqual(s.skills.arcana,{base:8,note:"Tides"});
  assert.equal(s.attributes.hp.details,"regeneration");
  assert.equal(s.attributes.allSaves.value,"Against poison");
  assert.deepEqual(data.prototypeToken,actor.prototypeToken);
  assert.equal(data.flags,undefined);
  assert.equal(data.ownership.default,0);
  assert.match(reviews[0],/Original public notes/);
  assert.ok(!JSON.stringify([written,reviews]).includes("sensitive text"));
});
test("old numeric resource caps become numbers without mutating the pack",async()=>{
  const {send,actor,written}=setup();
  actor.system.resources.focus.max="3";
  assert.equal(await send(),"created");
  assert.equal(written[0].system.resources.focus.max,3);
  assert.equal(actor.system.resources.focus.max,"3");
});
test("renaming retains the template and edited notes stay private",async()=>{
  const {send,draft,written}=setup();
  draft.name="Sea dog"; draft.description="GM annotation";
  assert.equal(await send(),"created");
  assert.equal(written[0].system.abilities.str.mod,5);
  assert.equal(written[0].system.details.publicNotes,undefined);
  assert.match(written[0].system.details.privateNotes,/GM annotation/);
  assert.equal(written[0].prototypeToken.name,undefined);
});
test("stale source or revoked visibility during review prevents creation",async()=>{
  for(const change of [({doc})=>doc._stats.modifiedTime++,({pack})=>pack.visible=false,({pack})=>pack.index.clear()]){
    const f=setup();
    assert.equal(await f.send(()=>{change(f);return true;}),"conflict");
    assert.equal(f.written.length,0);
  }
});
test("wrong book and third-party packs cannot supply native content",async()=>{
  for(const change of [({draft})=>draft.template_origin.publication="Elsewhere",({pack})=>pack.metadata.packageType="module"]){
    const f=setup();change(f);
    assert.equal(await f.send(),"created");
    assert.match(f.reviews[0],/No unique installed/);
    assert.equal(f.written[0].system.abilities,undefined);
  }
});
test("an origin cannot contain arbitrary document pointers",async()=>{
  const f=setup();
  f.draft.template_origin.uuid="Actor.x";
  assert.equal(await f.send(),"failed");
  assert.equal(f.reviews.length,0);
});

test("system token decorations survive except when artwork is explicitly replaced",()=>{
  const ring={enabled:true,effects:1,subject:{texture:"subject.webp",scale:2}};
  const actor={name:"Ray",img:"body.webp",prototypeToken:{name:"Fin",lockRotation:false,ring,
    texture:{src:"fin.webp",scaleX:1.2,scaleY:1.2}}};
  const proposal={};
  restoreToken(proposal,actor,{actor},false);
  assert.deepEqual(proposal.prototypeToken,actor.prototypeToken);
  const upload={};
  restoreToken(upload,actor,{actor},true);
  assert.deepEqual(upload.prototypeToken,{name:"Fin",lockRotation:false});
  const replacement={img:"new.webp",prototypeToken:{texture:{src:"new.webp"}}};
  restoreToken(replacement,actor,{actor},false);
  assert.equal(replacement.prototypeToken.ring,undefined);
  assert.equal(replacement.prototypeToken.texture.src,"new.webp");
});

test("GM can keep original public notes private in the same creation review",async()=>{
  const {send,written,reviews,actor}=setup();
  assert.equal(await send(options=>{
    assert.match(options.content,/Original public notes/);
    return options.select({noteVisibility:{value:"private"}});
  }),"created");
  assert.equal(reviews.length,1);
  const notes = written[0].system.details;
  assert.equal(notes.publicNotes,undefined);
  assert.equal(notes.privateNotes,actor.system.details.publicNotes);
});

test("a verified NPC supplies its own ritual DC for legacy drafts, without replacing edits",async()=>{
  const {send,draft,written,reviews,actor}=setup();
  actor.system.spellcasting={rituals:{dc:38}};
  const ritual={mode:"ritual",name:"Calling",attack:0,dc:0};
  draft.spellcasting=[ritual,{mode:"innate",name:"Magic",tradition:"arcane",dc:27,attack:18}];
  assert.equal(await send(),"created");
  assert.deepEqual(written[0].system.spellcasting,{rituals:{dc:38}});
  assert.equal(written[0].items[0].system.spelldc.dc,27);
  assert.match(reviews[0],/Calling · ritual · DC 38/);
  assert.doesNotMatch(reviews[0]+written[0].system.details.privateNotes,/DC 0/);
  ritual.dc=31;
  assert.equal(await send(),"created");
  assert.deepEqual(written[1].system.spellcasting,{rituals:{dc:31}});
  draft.spellcasting.shift();
  assert.equal(await send(),"created");
  assert.equal(written[2].system.spellcasting,undefined);
});

test("conflicting ritual plans stay manual and missing DCs are never inferred from another caster",async()=>{
  const {send,draft,written,reviews}=setup();
  delete draft.template_origin;
  const ritual={mode:"ritual",name:"Calling",attack:0,dc:0};
  draft.spellcasting=[ritual];
  assert.equal(await send(),"created");
  assert.equal(written[0].system.spellcasting,undefined);
  assert.match(reviews[0],/DC unspecified/);
  ritual.dc=22;
  draft.spellcasting.push({...ritual,name:"Test",dc:35});
  assert.equal(await send(),"created");
  assert.equal(written[1].system.spellcasting,undefined);
  assert.match(reviews[1],/Conflicting ritual DCs/);
  assert.match(written[1].system.details.privateNotes,/DC 22.*DC 35/);
});

test("special skill automation follows exact selected variants, never their order",async()=>{
  const {send,draft,actor,written,reviews}=setup();
  const variants=[
    {base:17,label:"Against aquatic targets",predicate:["target:trait:aquatic"]},
    {base:14,label:"Among the waves",predicate:[{or:["terrain:water","terrain:shore"]},
      {not:"self:effect:drained"},{gte:["target:size",2]}]},
    {base:12,label:"In rain",predicate:["weather:rain"]},
  ];
  actor.system.skills.arcana.special=structuredClone(variants);
  draft.skill_modifiers=[variants[1],variants[0]].map(row=>({
    name:"arcana",modifier:row.base,condition:row.label
  }));
  assert.equal(await send(),"created");
  const result=written[0].system.skills.arcana.special;
  assert.deepEqual(result,[variants[1],variants[0]]);
  assert.notEqual(result[0].predicate,actor.system.skills.arcana.special[1].predicate);
  assert.match(reviews[0],/Automatic skill condition · arcana · Among the waves/);
  assert.doesNotMatch(reviews[0],/weather:rain/);

  draft.skill_modifiers[0].modifier++;
  draft.skill_modifiers[1].condition="Against enemies";
  assert.equal(await send(),"created");
  assert.deepEqual(written[1].system.skills.arcana.special,[
    {base:15,label:"Among the waves"},{base:17,label:"Against enemies"}]);
  assert.deepEqual(actor.system.skills.arcana.special,variants);
});

test("ambiguous predicates and unknown statements cannot activate conditional bonuses",async()=>{
  const {send,draft,actor,written,reviews}=setup();
  const row={base:12,label:"In rain",predicate:["weather:rain"]};
  actor.system.skills.arcana.special=[row,{...row,predicate:["weather:mist"]}];
  draft.skill_modifiers=[{name:"arcana",modifier:row.base,condition:row.label}];
  assert.equal(await send(),"created");
  assert.equal(written[0].system.skills.arcana.special[0].predicate,undefined);
  actor.system.skills.arcana.special=[{...row,predicate:["weather:rain",{or:[{unknown:"never"}]}]}];
  assert.equal(await send(),"created");
  assert.equal(written[1].system.skills.arcana.special[0].predicate,undefined);
  assert.match(reviews[1],/Manual skill condition/);

  draft.skill_modifiers[0].predicate=["weather:rain"];
  assert.equal(await send(),"failed");
  assert.equal(written.length,2);
});

test("language and perception details are local review fields independent of explicit edits",async()=>{
  const {send,draft,actor,written,reviews}=setup();
  CONFIG.PF2E.languages={aquan:true};
  draft.languages=["Aquan"];
  draft.perception=14;
  actor.system.details.languages={value:["common"],details:"plus one island language"};
  actor.system.perception={mod:9,details:"wavesense 30 feet"};
  assert.equal(await send(),"created");
  assert.deepEqual(written[0].system.details.languages,{value:["aquan"],details:"plus one island language"});
  assert.deepEqual(written[0].system.perception,{mod:14,senses:[],details:"wavesense 30 feet"});
  assert.match(reviews[0],/Language details · plus one island language/);
  assert.match(reviews[0],/Perception details · wavesense 30 feet/);

  actor.system.details.languages.details="<p>hidden</p>";
  actor.system.perception.details="@UUID[Item.example]";
  assert.equal(await send(),"created");
  assert.equal(written[1].system.details.languages.details,"");
  assert.equal(written[1].system.perception.details,undefined);
  assert.doesNotMatch(reviews[1],/hidden|example/);
});
