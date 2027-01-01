// Cross-repository fixture. Only generated, synthetic records are accepted.
import {readFileSync} from "node:fs";
import assert from "node:assert/strict";
import {fixture,gm,documentOf} from "./library-fixture.mjs";
import {Catalogue} from "../module/catalogue.mjs";
import {mechanics} from "../module/catalogue-data.mjs";
const {npc,item,count}=JSON.parse(readFileSync(0,"utf8"));
const {game}=fixture(gm);
globalThis.Hooks={on(){},off(){}};
game.system={id:"pf2e"};
let loads=0,reads=0;
const id="synthetic.npcs",index=new Map();
for(let i=0;i<count;++i) index.set(String(i),{_id:String(i),name:"Guard "+i,type:"npc",system:{details:npc.system.details}});
const pack={index,collection:id,title:"Synthetic",documentName:"Actor",visible:true,
  testUserPermission:()=>true,getUuid:key=>"Compendium."+id+".Actor."+key,
  async getIndex(){++loads;return index;},
  async getDocument(key){
    ++reads;
    return documentOf(this.getUuid(key),index.get(key).name,2,{type:"npc",pack:id,toObject:()=>npc});
  }};
game.packs=new Map([[id,pack]]);
game.settings={get(module,key){
  assert.equal(module,"power-word-quill-connector");
  assert.equal(key,"wizardSources");
  return {ids:[id],prose:false};
}};
const c=new Catalogue({});
try {
  const scope="a".repeat(64),{lease}=await c.query({op:"open",scope});
  const query={op:"search",lease,scope,kind:"monster",q:"",page:0};
  let start=performance.now();
  const page=await c.query(query),coldMs=performance.now()-start;
  start=performance.now();
  for(let i=0;i<100;i++) await c.query({...query,q:"guard "+(count-1)});
  const warmMs=(performance.now()-start)/100;
  assert.equal(reads,0);
  assert.equal(loads,1);
  const {handle,version}=page.templates[0];
  start=performance.now();
  const {source}=await c.query({op:"read",scope,lease,handle,version});
  const readMs=performance.now()-start;
  assert.equal(reads,1);
  const project=[source,mechanics(item)];
  assert.doesNotMatch(JSON.stringify(project),/GM ONLY|synthetic-id|\.webp/);
  console.log(JSON.stringify({project,stats:{count,coldMs,warmMs,readMs,loads,reads,
    pageBytes:Buffer.byteLength(JSON.stringify(page)),selectedBytes:Buffer.byteLength(JSON.stringify(source))}}));
}finally{c.close();}
