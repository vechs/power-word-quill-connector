// One active Foundry GM, one short-lived approval. Neither documents nor
// directory pages are retained in the relay, game settings or browser storage.
import { fullGM, pf2eKind, identified, label, enrich } from "./library.mjs";
import { packList, cataloguePack, catalogueEntry, catalogueDocument } from "./packs.mjs";
import { mechanics } from "./catalogue-data.mjs";

const clean = (s, n=80) => typeof s === "string" && !enrich.test(s) && !/[<>{}]/u.test(s) ? label(s,n) : "";
const fields = ["type","system.details.level.value","system.details.publication",
  "system.publication","system.actionType.value","system.identification.status","system.attributes.adjustment"];
const escape = s => s.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;");
async function choose(sources, scope) {
  const content = `<p>Share selected names, sources and levels with the requesting PWQ campaign GM for five minutes. Selected mechanics can be saved in this campaign. Verify the pairing code in PWQ before sharing.</p>
    <p>Pairing code <strong>${scope.slice(0,8)}</strong></p>
    <div style="max-height:45vh;overflow:auto">${sources.map((p,i) =>
      `<label style="display:block"><input type="checkbox" name="p${i}"> ${escape(p.title)} · ${escape(p.id)}</label>`).join("")}</div>
    <label><input type="checkbox" name="prose"> Include public descriptions on selection</label>`;
  return foundry.applications.api.DialogV2.wait({window:{title:"PWQ · Share PF2e sources"},content,
    buttons:[{action:"cancel",label:"Cancel",default:true,callback:()=>null},
      {action:"share",label:"Share for 5 minutes",callback:(_,button)=>({
        selected:sources.filter((_,i)=>button.form.elements["p"+i]?.checked),
        prose:button.form.elements.prose.checked})}]});
}
function available() {
  const list = packList(true).filter(p=>p.kind!=="journal")
    .map(({id,name})=>({id,title:name,pack:game.packs.get(id)}));
  for (const id of ["actors","items"]) if (game[id]) list.unshift({id,title:"World "+id,world:true});
  return list;
}
function summary(entry, name, source) {
  const title = clean(name);
  if (!title || !identified(entry)) return;
  const npc = entry.type==="npc", component=pf2eKind(entry);
  if (!npc && !component && !["spell","feat","ancestry","class","background","heritage"].includes(entry.type)) return;
  const system = entry.system ?? {}, book = system.details?.publication ?? system.publication;
  const level = system.details?.level?.value;
  return {title, pack:source.title, publication:clean(book?.title,160)||source.title,
    ...(typeof book?.remaster==="boolean" ? {remaster:book.remaster}:{}),
    ...(npc && Number.isInteger(level) ? {level:level+({elite:1,weak:-1}[system.attributes?.adjustment]??0)}:{}),
    component, kind:npc?"monster":entry.type==="equipment"?"item":"reference", subtype:entry.type};
}
export class Catalogue {
  constructor(ws, prompt=choose) {
    this.ws=ws;
    this.prompt=prompt;
    this.hooks=[];
    this.version=0;
    this.owner=game.user;
    this.world=game.world.id;
  }
  clear() {
    clearTimeout(this.timer);
    this.current=null;
    ++this.version;
    for (const [name,id] of this.hooks) Hooks.off(name,id);
    this.hooks=[];
  }
  close() { this.closed=true; this.clear(); }
  valid() {
    return !this.closed && game.world.id===this.world && game.user===this.owner && fullGM() && game.system.id==="pf2e";
  }
  watch() {
    const on=(name,f)=>this.hooks.push([name,Hooks.on(name,f)]);
    for (const name of ["updateUser","deleteUser","updateSetting","deleteCompendium"]) on(name,()=>this.clear());
    for (const name of ["updateCompendium",...["create","update","delete"].flatMap(a=>[a+"Actor",a+"Item"])])
      on(name,doc=>{
        for (const src of this.current?.sources??[]) {
          if (src.pack ? [doc?.collection,doc?.pack,doc?.parent?.pack].includes(src.id) :
            !doc?.pack && !doc?.parent?.pack) {
            src.rows=null;
            ++this.version;
          }
        }
      });
  }
  check(state) {
    if (!this.valid() || state!==this.current || !state || Date.now()>=state.until ||
        state.sources.some(s=>s.pack && !cataloguePack(s.pack))) {
      this.clear();
      throw Error();
    }
  }
  async index(state) {
    const version=this.version;
    let count=0;
    for (const src of state.sources) {
      if (!src.rows) {
        const rows=[];
        const index=src.pack ? await src.pack.getIndex({fields}) : game[src.id];
        this.check(state);
        const info=src.pack && cataloguePack(src.pack);
        for (const entry of index.values()) {
          const name=src.pack ? catalogueEntry(src.pack,info,entry) : catalogueDocument(entry);
          const row=name && summary(entry,name,src);
          if (row) rows.push({src,id:entry._id??entry.id,row});
          if (count+rows.length>40000) throw Error();
        }
        if (version!==this.version) throw Error();
        src.rows=rows;
      }
      count+=src.rows.length;
      if (count>40000) throw Error();
    }
    this.check(state);
    return state.sources.flatMap(src=>src.rows);
  }
  async query(q) {
    if (!this.valid() || !/^[0-9a-f]{64}$/.test(q.scope)) throw Error();
    if (q.op==="open") {
      const version=this.version;
      const approval=await this.prompt(available(),q.scope);
      if (!approval?.selected?.length || version!==this.version || !this.valid()) throw Error();
      this.clear();
      const state=this.current={scope:q.scope,lease:crypto.randomUUID(),until:Date.now()+300000,
        sources:approval.selected,prose:approval.prose};
      this.watch();
      this.timer=setTimeout(()=>this.clear(),300000);
      this.check(state);
      return {lease:state.lease, count:state.sources.length, until:state.until};
    }
    const state=this.current;
    this.check(state);
    if (state.scope!==q.scope || state.lease!==q.lease) throw Error();
    if (q.op==="close") { this.clear(); return {closed:true}; }
    const rows=await this.index(state);
    const version=this.version;
    if (q.op==="search") {
      if (!Number.isInteger(q.page) || q.page<0 || q.page>=2000 || typeof q.q!=="string" || q.q.length>150) throw Error();
      const needle=q.q.trim().toLowerCase(), matches=[];
      let skip=q.page*20;
      for (const [handle,{row}] of rows.entries()) {
        if ((q.component ? q.component!==row.component : q.kind!==row.kind) ||
            (q.remaster && row.remaster!==true) || !row.title.toLowerCase().includes(needle)) continue;
        if (skip-->0) continue;
        matches.push({...row,handle,version});
        if (matches.length>20) break;
      }
      return {templates:matches.slice(0,20),page:q.page,more:matches.length>20};
    }
    if (q.op!=="read" || q.version!==version || !Number.isInteger(q.handle)) throw Error();
    const {src,id,row}=rows[q.handle];
    const doc=src.pack ? await src.pack.getDocument(id) : game[src.id].get(id);
    this.check(state);
    if (this.version!==version || doc?.id!==id || !catalogueDocument(doc) ||
        doc.type!==row.subtype || clean(doc.name)!==row.title || (src.pack && doc.pack!==src.id)) throw Error();
    return {source:mechanics(doc.toObject(true),state.prose)};
  }
  async handle({nonce,request}) {
    let text='{"unavailable":true}';
    if (!this.busy) {
      this.busy=true;
      try {
        const answer=JSON.stringify(await this.query(request));
        if (this.valid() && new TextEncoder().encode(answer).length<=131072) text=answer;
      } catch { /* No source or transport diagnostics cross the boundary. */ }
      finally { this.busy=false; }
    }
    while (!this.closed && text.length) {
      let n=8000;
      if (/[\uD800-\uDBFF]/.test(text[n-1]??"")) --n;
      const chunk=text.slice(0,n);
      text=text.slice(n);
      this.ws.send(JSON.stringify({library:2,catalogue:1,nonce,chunk,last:!text}));
    }
  }
}
