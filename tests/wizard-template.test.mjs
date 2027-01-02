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
