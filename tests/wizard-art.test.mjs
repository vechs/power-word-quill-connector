import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import test from "node:test";
import { fixture, gm } from "./library-fixture.mjs";
import { createWizard } from "../module/wizard.mjs";
import { WizardReview } from "../module/library.mjs";

const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const sha = data => createHash("sha256").update(data).digest("hex");
const origin = "https://pwq.example";
const artwork = {url:origin + "/games/api/v1/wizard/artwork/" + "b".repeat(64), sha256:sha(bytes)};
const creature = {
  system:"pf2e", kind:"monster", level:1, hp:20, ac:13, speed:25, fortitude:1, will:1, reflex:1,
  perception:2, name:"Beacon", description:"Light.", artwork
};
const item = {system:"pf2e",kind:"item",name:"Star",description:"Fire",level:1,bulk:"L",price_gp:1,rarity:"common",artwork};

function setup() {
  const f = fixture(gm);
  const {game} = f;
  game.system = {id:"pf2e"};
  game.modules = new Map();
  game.actors.get = id => game.actors.find(actor=>actor.id===id);
  const writes = [], images = [], previews = [], fetches = [];
  for (const type of ["Actor","Item"]) {
    foundry.documents[type] = {implementation:{async create(data) {
      const doc = {...data, id:"new"};
      writes.push(doc);
      if (type === "Actor") game.actors.push(doc);
      return doc;
    }}};
  }
  const picker = {
    async browse() {return {dirs:["pwq-artwork"]};},
    async upload(source,folder,file) {
      assert.equal(source,"data");
      assert.equal(folder,"pwq-artwork");
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes);
      images.push(file.name);
      return {path:folder + "/" + file.name};
    }
  };
  foundry.applications.apps = {FilePicker:{implementation:picker}};
  globalThis.fetch = async (url, opts) => {
    fetches.push(url);
    assert.equal(opts.credentials, "omit");
    assert.equal(opts.referrerPolicy, "no-referrer");
    assert.equal(opts.redirect, "error");
    return new Response(bytes,{headers:{"Content-Type":"image/png"}});
  };
  globalThis.createImageBitmap = async () => ({close(){}});
  function send(draft, decide = () => true, approved = origin) {
    return createWizard({op:"wizard",draft}, () => true, new AbortController().signal, preview => {
      previews.push(preview);
      return decide(preview);
    }, text => text, approved);
  }
  return { ...f, send, writes, picker, images, previews, fetches };
}

test("only a negotiated signed review can load the exact approved HTTPS resource", async () => {
  const {send,writes,previews,fetches,socket} = setup();
  for (const url of ["http://pwq.example/api/v1/wizard/artwork/"+"f".repeat(64), artwork.url+"?secret",
    artwork.url+"#fragment", artwork.url.replace("/games","/../games"), artwork.url.replace("pwq.", "a@pwq."),
    artwork.url.replace("pwq.", "www.pwq."), artwork.url.replace("wizard","users")]) {
    assert.equal((await send({...creature,artwork:{...artwork,url}})).status, "failed");
  }
  assert.equal((await send({...item,artwork:{...artwork,extra:1}})).status,"failed");
  const frames = [];
  socket.send = message => frames.push(JSON.parse(message));
  await new WizardReview(socket).handle({wizard:1,session:"test",artworkOrigin:origin,request:{op:"wizard",draft:item}});
  assert.equal(JSON.parse(frames[0].chunk).status,"failed");
  assert.deepEqual([writes,previews,fetches],[[],[],[]]);
});

test("mismatched, oversized or invalid images cannot reach preview or upload", async () => {
  const {send,images,previews} = setup();
  for (const content of [Buffer.alloc(12), Buffer.alloc(2097153), Buffer.from(bytes)]) {
    globalThis.fetch = async () => new Response(content,{headers:{"Content-Type":"image/png"}});
    const sha256 = content.length === bytes.length ? "a".repeat(64) : sha(content);
    assert.equal((await send({...item,artwork:{...artwork,sha256}})).status,"failed");
  }
  assert.deepEqual([images,previews],[[],[]]);
});

test("only an approved new item persists a local file and no temporary URLs", async () => {
  const {send,images,writes,previews,game} = setup();
  game.modules.set("tokenizer-2",{active:true,api:{tokenize:()=>assert.fail("unexpected ring")}});
  assert.equal((await send(item,()=>false)).status,"rejected");
  assert.deepEqual(images,[]);
  for(let i=0;i<2;i++) {
    assert.equal((await send(item)).status,"created");
    assert.match(writes[i].img,/^pwq-artwork\/pwq-[a-f0-9-]+\.png$/);
    assert.equal(writes[i].prototypeToken,undefined);
  }
  assert.notEqual(images[0],images[1]);
  assert.match(previews[0].previewURL,/^blob:/);
  assert.doesNotMatch(JSON.stringify([previews,writes]),/pwq\.example|bbbbbbbb/);
});

function bake(actor,options) {
  const path="tokenizer/npc-images/"+options.filename+".webp";
  const src=path+"?v=123";
  actor.prototypeToken={texture:{src},ring:{enabled:false}};
  return {path,prototypeToken:{"prototypeToken.texture.src":src}};
}

test("Media Optimizer WebP paths reach the item, NPC and Tokenizer 2 unchanged",async()=>{
  const {send,game,picker,writes,images}=setup();
  const upload=picker.upload;
  picker.upload=async (...args)=>({path:(await upload(...args)).path.replace(/\.png$/, ".webp")});
  const rings=[];
  game.modules.set("tokenizer-2",{active:true,api:{tokenize(actor,options){
    rings.push([actor.img,actor.prototypeToken.texture.src,options.useActorImg,options.forceBakedRing]);
    return bake(actor,options);
  }}});
  for (const draft of [item,creature]) assert.equal((await send(draft)).status,"created");
  const paths=images.map(name=>"pwq-artwork/"+name.replace(/\.png$/, ".webp"));
  assert.deepEqual(writes.map(doc=>doc.img),paths);
  assert.deepEqual(rings,[[paths[1],paths[1],true,true]]);
});

test("a converted upload cannot change its directory, basename or append a suffix",async()=>{
  const {send,picker,writes}=setup();
  for (const substitute of [base=>base+".jpg",base=>base+"-other.webp",base=>base+".webp?other",
    base=>"other/"+base+".webp",base=>"https://example.org/"+base+".webp",
    base=>base+"/../other.webp",base=>base+".webp.svg",()=>undefined]) {
    picker.upload=async (_,folder,file)=>({path:substitute(folder+"/"+file.name.slice(0,-4))});
    assert.equal((await send(creature)).status,"partial");
  }
  assert.deepEqual(writes,[]);
});

test("prefer Tokenizer 2, support legacy, preserve a plain portrait when neither is active",async()=>{
  for(const mode of ["preferred","legacy","none","failure"]) {
    const {send,writes,game} = setup();
    let legacy=0, modern=0;
    game.modules.set("vtta-tokenizer",{active:mode!=="none",api:{autoToken(actor, options){
      legacy++;assert.equal(actor,writes[0]); assert.equal(options.addFrame,true);
    }}});
    game.modules.set("tokenizer-2",{active:["preferred","failure"].includes(mode),api:{tokenize(actor, options){
      modern++;assert.equal(actor,writes[0]);assert.equal(options.forceBakedRing,true);
      assert.ok(!options.forceDynamicRing);
      if (mode==="failure") throw Error();
      return bake(actor,options);
    }}});
    assert.equal((await send(creature)).status,mode==="failure"?"partial":"created");
    if (mode==="preferred") {
      assert.match(writes[0].prototypeToken.texture.src,/^tokenizer\/npc-images\/pwq-/);
      assert.equal(writes[0].prototypeToken.ring.enabled,false);
    } else assert.equal(writes[0].prototypeToken.texture.src,writes[0].img);
    assert.equal(legacy,Number(mode==="legacy"));
    assert.equal(modern,Number(["preferred","failure"].includes(mode)));
  }
});

test("a generated subject alone, a stale texture or an active world ring cannot confirm a baked frame",async()=>{
  for (const mode of ["subject","stale","ring","path"]) {
    const {send,writes,game}=setup();
    let calls=0;
    game.modules.set("tokenizer-2",{active:true,api:{tokenize(actor,options){
      calls++;
      const result=bake(actor,options);
      const token=actor.prototypeToken;
      if (mode==="subject") {
        token.ring.subject={texture:token.texture.src};
        token.texture.src=actor.img;
      }
      if (mode==="stale") token.texture.src="other.webp";
      if (mode==="ring") token.ring.enabled=true;
      if (mode==="path") return {path:result.path};
      return result;
    }}});
    assert.equal((await send(creature)).status,mode==="path"?"created":"partial");
    assert.equal(calls,1);
    assert.equal(writes.length,1);
  }
});

test("only negotiated artwork reaches the GM and rejection leaves no file or link in the receipt",async()=>{
  const {socket, images, writes} = setup();
  const opened = Promise.withResolvers();
  foundry.applications.api.DialogV2=class extends foundry.applications.api.DialogV2 {
    async render() {opened.resolve(this);}
  };
  const frames=[];
  socket.send = s=>frames.push(JSON.parse(s));
  const result = new WizardReview(socket,true).handle({wizard:1,session:"test",artworkOrigin:origin,
    request:{op:"wizard",draft:creature}});
  const dialog = await Promise.race([opened.promise,result]);
  assert.ok(dialog);
  dialog.choose("reject");
  await result;
  assert.match(dialog.options.content,/src="blob:/);
  assert.doesNotMatch(dialog.options.content + JSON.stringify(frames),/pwq\.example|bbbbbb/);
  assert.equal(JSON.parse(frames[0].chunk).status,"rejected");
  assert.deepEqual([images,writes],[[],[]]);
});

test("revoking review access while uploading prevents creating an Actor",async()=>{
  const {game,picker,send,writes}=setup();
  const upload=picker.upload;
  picker.upload=async (...args)=>{
    game.world={id:"changed"};
    return upload(...args);
  };
  assert.equal((await send(creature)).status,"partial");
  assert.deepEqual(writes,[]);
});

const {artwork:ignored,...unillustrated}=creature;
const moduleId="pf2e-tokens-example", folder="modules/"+moduleId+"/";
const portrait=folder+"avatar.webp", token=folder+"token.webp",subject=folder+"subject.webp";
function mappedSetup() {
  const f=setup(), {game}=f;
  game.modules.set(moduleId,{active:true});
  const pack={collection:"pf2e.bestiary", documentName:"Actor",indexed:true,visible:true,
    index:new Map([["npc",{name:"Beacon",type:"npc"}]]),testUserPermission:()=>true,
    getUuid:id=>"Compendium.pf2e.bestiary.Actor."+id};
  game.packs=new Map([[pack.collection,pack]]);
  game.compendiumArt=new Map([[pack.getUuid("npc"),{actor:portrait,token:{
    texture:{src:token,scaleX:1.2,scaleY:1.2},randomImg:true,ring:{enabled:true,subject:{texture:subject,scale:1.25}}
  }}]]);
  return {...f,pack};
}

test("prefer registered unique NPC art and retain native tokens and ring scale",async()=>{
  const {send,writes,previews,images,fetches,game}=mappedSetup();
  game.modules.set("tokenizer-2",{active:true,api:{tokenize:()=>assert.fail("do not reframe official tokens")}});
  assert.equal((await send(unillustrated)).status,"created");
  assert.equal(writes[0].img,portrait);
  assert.deepEqual(writes[0].prototypeToken,{texture:{src:token,scaleX:1.2,scaleY:1.2},
    ring:{enabled:true,subject:{texture:subject,scale:1.25}}});
  assert.match(previews[0].text,/pf2e.bestiary/);
  assert.deepEqual([images,fetches],[[],[]]);
});

test("normalizing token defaults during creation does not mutate the reviewed pack snapshot",async()=>{
  const {send,game,pack}=mappedSetup();
  const actor=foundry.documents.Actor.implementation;
  const create=actor.create;
  actor.create=async data=>{
    data.prototypeToken.texture.tint="#ffffff";
    return create(data);
  };
  assert.equal((await send(unillustrated)).status,"created");
  actor.create=async data=>{
    game.compendiumArt.delete(pack.getUuid("npc"));
    return create(data);
  };
  assert.equal((await send(unillustrated)).status,"conflict");
});

test("skip disabled or ambiguous art and recheck the selected pack after confirmation",async()=>{
  for (const mode of ["disabled","ambiguous","revoked"]) {
    const {game,send,writes,pack}=mappedSetup();
    if(mode==="disabled") game.modules.get(moduleId).active=false;
    if(mode==="ambiguous") {
      pack.index.set("other",{name:"Beacon",type:"npc"});
      game.compendiumArt.set(pack.getUuid("other"),{actor:portrait});
    }
    const result=await send(unillustrated,()=>{
      if(mode==="revoked") pack.visible=false;
      return true;
    });
    assert.equal(result.status,mode==="revoked"?"conflict":"created");
    if(mode==="revoked") assert.equal(writes.length,0);
    else assert.equal(writes[0].img,undefined);
  }
});

test("approved uploads override pack art and the optional gallery matches exact labels only",async()=>{
  const {game,writes,send,pack}=mappedSetup();
  assert.equal((await send(creature)).status,"created");
  assert.match(writes[0].img,/^pwq-artwork/);
  game.packs.delete(pack.collection);
  game.modules.get(moduleId).flags={galleryDatasheets:{gallery:{sheet:folder+"data/entries.json"}}};
  let calls=0;
  foundry.utils={getRoute:path=>"/prefix/"+path};
  globalThis.fetch=async (url,opts)=>{
    assert.equal(url,"/prefix/"+folder+"data/entries.json");
    assert.equal(opts.mode,"same-origin");
    calls++;
    return Response.json([{label:"Beacon",art:{portrait,token,subject,scale:1.1}}]);
  };
  assert.equal((await send(unillustrated)).status,"created");
  assert.equal(writes[1].img,portrait);
  assert.equal(writes[1].prototypeToken.ring.subject.texture,subject);
  assert.equal((await send({...unillustrated,name:"Beacon keeper"})).status,"created");
  assert.equal(writes[2].img,undefined);
  assert.equal(calls,1);
});
