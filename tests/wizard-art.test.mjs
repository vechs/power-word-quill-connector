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

test("prefer Tokenizer 2, support legacy, preserve a plain portrait when neither is active",async()=>{
  for(const mode of ["preferred","legacy","none","failure"]) {
    const {send,writes,game} = setup();
    let legacy=0, modern=0;
    game.modules.set("vtta-tokenizer",{active:mode!=="none",api:{autoToken(actor, options){
      legacy++;assert.equal(actor,writes[0]); assert.equal(options.addFrame,true);
    }}});
    game.modules.set("tokenizer-2",{active:["preferred","failure"].includes(mode),api:{tokenize(actor, options){
      modern++;assert.equal(actor,writes[0]);assert.equal(options.forceDynamicRing,true);
      if (mode==="failure") throw Error();
    }}});
    assert.equal((await send(creature)).status,mode==="failure"?"partial":"created");
    assert.equal(writes[0].prototypeToken.texture.src,writes[0].img);
    assert.equal(legacy,Number(mode==="legacy"));
    assert.equal(modern,Number(["preferred","failure"].includes(mode)));
  }
});
