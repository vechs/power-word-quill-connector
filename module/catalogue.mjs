// One active Foundry GM. Only source preferences persist. Neither documents nor
// directory pages are retained in the relay, game settings or browser storage.
import { fullGM, pf2eKind, identified, label, enrich } from "./library.mjs";
import { cataloguePack, catalogueEntry, catalogueDocument } from "./packs.mjs";
import { mechanics } from "./catalogue-data.mjs";

const clean = (s, n=80) => typeof s === "string" && !enrich.test(s) && !/[<>{}]/u.test(s) ? label(s,n) : "";
// v14 rebuilds every requested property path after getDocument. Requesting
// Item identification for Actors creates a spurious identification state.
const actorFields = ["type","system.details.level.value","system.details.publication",
  "system.attributes.adjustment"];
const itemFields = ["type","system.details.level.value","system.details.publication",
  "system.publication","system.actionType.value","system.identification.status","system.attributes.adjustment"];
const escape = s => s.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;");
const MODULE = "power-word-quill-connector";
const SETTING = "wizardSources";

function preferences() {
  const value = game.settings.get(MODULE, SETTING);
  return { ids: new Set(Array.isArray(value?.ids) ? value.ids : []), prose: value?.prose === true };
}

// Recheck local sharing when a passive can only be represented in Foundry.
// The wizard's text digests record edits, never authorisation.
export function sharesDescriptions(collection) {
  if (!game.settings?.get) return false;
  const {ids, prose} = preferences();
  return prose && ids.has(collection);
}

function available() {
  if (!fullGM() || game.system?.id !== "pf2e") return [];
  const sources = [];
  for (const id of ["actors", "items"]) {
    if (game[id]) sources.push({ id, title: "World " + id });
  }
  // The local settings list is not a wire response. Do not truncate it at
  // the player directory's byte or page limit, or fetch a single index here.
  for (const pack of game.packs?.values() ?? []) {
    const info = cataloguePack(pack);
    if (info && info.kind !== "journal") sources.push({ id: info.id, title: info.name, pack });
  }
  return sources;
}

export function registerCatalogueSettings(onChange) {
  if (game.system?.id !== "pf2e") return;
  game.settings.register(MODULE, SETTING, {
    name: "Campaign Wizard sources", scope: "user", type: Object, config: false,
    default: { ids: [], prose: false }, onChange
  });
  class WizardSources extends foundry.applications.api.DialogV2 {
    constructor() {
      const user = game.user, world = game.world.id;
      const active = () => game.user === user && game.world.id === world && fullGM() && game.system.id === "pf2e";
      const window = { title: "PW: Quill · Campaign Wizard" };
      if (!active()) {
        super({ window, content: "<p>Only the active GM can configure these sources.</p>",
          buttons: [{ action: "close", label: "Close" }] });
        return;
      }
      const { ids, prose } = preferences();
      const sources = available();
      const rows = sources.map(({ id, title, pack }, i) => {
        const checked = ids.has(id) ? " checked" : "";
        const text = pack ? escape(title) + " <small>" + escape(id) + "</small>" : escape(title);
        return `<label style="display:flex;align-items:center;gap:6px">
          <input type="checkbox" name="source${i}"${checked}> <span>${text}</span></label>`;
      });
      const group = packs => rows.filter((_, i) => Boolean(sources[i].pack) === packs).join("");
      const content = `<p>Share sources with the paired PWQ campaign owner. Selected mechanics can be saved in the campaign.</p>
        <fieldset><legend>World</legend>${group(false)}</fieldset>
        <fieldset><legend>Compendiums</legend>
          <div style="display:flex;gap:6px">
            <button type="button" data-pwq-select>Select all</button>
            <button type="button" data-pwq-deselect>Deselect all</button>
          </div>
          <div data-pwq-packs style="max-height:40vh;overflow:auto;overscroll-behavior:contain">
            ${group(true) || "<p>No eligible Actor or Item compendiums.</p>"}
          </div>
        </fieldset>
        <label><input type="checkbox" name="prose"${prose ? " checked" : ""}> Share public descriptions</label>`;
      super({ window, position: { width: 520 }, content, buttons: [
        { action: "cancel", label: "Cancel" },
        { action: "save", label: "Save", default: true, callback: async (_, button) => {
          if (!active()) return ui.notifications.warn("Only the active GM can configure these sources.");
          const fields = button.form.elements;
          const selected = sources.filter((_, i) => fields["source" + i].checked).map(s => s.id);
          try {
            await game.settings.set(MODULE, SETTING, { ids: selected, prose: fields.prose.checked });
            ui.notifications.info("Campaign Wizard sources saved.");
          } catch {
            ui.notifications.error("Could not save Campaign Wizard sources.");
          }
        } }
      ] });
      this.addEventListener("render", () => {
        const select = checked => {
          for (const box of this.element.querySelectorAll("[data-pwq-packs] input")) box.checked = checked;
        };
        this.element.querySelector("[data-pwq-select]").addEventListener("click", () => select(true));
        this.element.querySelector("[data-pwq-deselect]").addEventListener("click", () => select(false));
      });
    }
  }
  game.settings.registerMenu(MODULE, SETTING, {
    name: "Campaign Wizard", label: "Configure Compendiums", restricted: true, type: WizardSources,
    hint: "Choose the world sources, compendiums and public descriptions to share with PWQ.",
    icon: "fa-solid fa-book-open"
  });
}

function summary(entry, name, source) {
  const title = clean(name);
  if (!title || !identified(entry)) return;
  const npc = entry.type==="npc", component=pf2eKind(entry);
  if (!npc && !component && !["spell","feat","ancestry","class","background","heritage"].includes(entry.type)) return;
  const system = entry._source?.system ?? entry.system ?? {}, book = system.details?.publication ?? system.publication;
  const base = system.details?.level?.value, adjustment=system.attributes?.adjustment;
  const level = Number.isInteger(base) ? base+(adjustment==="elite" ? (base<1?2:1) :
    adjustment==="weak" ? (base===1?-2:-1) : 0) : undefined;
  return {title, pack:source.title, publication:clean(book?.title,160)||source.title,
    ...(typeof book?.remaster==="boolean" ? {remaster:book.remaster}:{}),
    ...(npc && Number.isInteger(level) ? {level}:{}),
    component, kind:npc?"monster":entry.type==="equipment"?"item":"reference", subtype:entry.type};
}
export class Catalogue {
  constructor(ws) {
    this.ws=ws;
    this.hooks=[];
    this.version=0;
    this.owner=game.user;
    this.world=game.world.id;
  }
  clear() {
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
    for (const name of ["updateUser","deleteUser"]) on(name,()=>{ if (!this.valid()) this.clear(); });
    on("updateSetting", setting => {
      if (setting?.key === "core.compendiumConfiguration") this.clear();
    });
    on("deleteCompendium", pack => {
      if (this.current?.sources.some(s => s.pack === pack)) this.clear();
    });
    for (const name of ["updateCompendium",...["create","update","delete"].flatMap(a=>[a+"Actor",a+"Item"])])
      on(name,doc=>{
        for (const src of this.current?.sources??[]) {
          if (src.pack ? [doc?.collection,doc?.pack,doc?.parent?.pack].includes(src.id) :
            !doc?.pack && !doc?.parent?.pack) {
            src.rows=null;
            this.current.rows=null;
            ++this.version;
          }
        }
      });
  }
  check(state) {
    if (!state || state!==this.current) throw Error();
    if (!this.valid() ||
        state.sources.some(s=>s.pack && !cataloguePack(s.pack))) {
      this.clear();
      throw Error();
    }
  }
  async index(state) {
    if (state.rows) return state.rows;
    const version=this.version;
    let count=0;
    for (const src of state.sources) {
      if (!src.rows) {
        const rows=[];
        const fields=src.pack?.documentName==="Actor" ? actorFields : itemFields;
        const index=src.pack ? await src.pack.getIndex({fields}) : game[src.id];
        this.check(state);
        const info=src.pack && cataloguePack(src.pack);
        for (const entry of index.values()) {
          const name=src.pack ? catalogueEntry(src.pack,info,entry) : catalogueDocument(entry);
          const row=name && summary(entry,name,src);
          if (row) rows.push({src,id:entry._id??entry.id,row});
          if (count+rows.length>40000) { this.clear(); throw Error(); }
        }
        if (version!==this.version) throw Error();
        src.rows=rows;
      }
      count+=src.rows.length;
      if (count>40000) { this.clear(); throw Error(); }
    }
    this.check(state);
    state.rows=state.sources.flatMap(src=>src.rows);
    return state.rows;
  }
  // Resolve labels on explicit component searches. Keep skill values, journals,
  // descriptions and the documents containing the terms out of this response.
  async labels(state,rows,version,q) {
    const key={traits:"system.traits.value",languages:"system.details.languages.value",skills:"system.skills"}[q.component];
    for (const {pack} of state.sources) {
      if (pack && (q.component==="traits"||pack.documentName==="Actor")) await pack.getIndex({fields:[key]});
      this.check(state);
      if (version!==this.version) throw Error();
    }
    const seen=new Set(),templates=[],needle=q.q.trim().toLowerCase();
    let skip=q.page*20;
    for (const [handle,{src,id,row}] of rows.entries()){
      const doc=src.pack ? src.pack.index.get(id) : game[src.id].get(id);
      const s=doc?._source?.system ?? doc?.system;
      const terms=q.component==="skills"?Object.keys(s?.skills??{}):
        q.component==="languages"?s?.details?.languages?.value:s?.traits?.value;
      if (!Array.isArray(terms)) continue;
      for (const term of terms){
        const title=clean(term);
        if (!title || !title.toLowerCase().includes(needle) || seen.has(title.toLowerCase())) continue;
        seen.add(title.toLowerCase());
        if (skip-->0) continue;
        if (templates.length===20) return {templates,page:q.page,more:true};
        templates.push({title,publication:row.publication,pack:row.pack,handle,version,component:q.component});
      }
    }
    return {templates,page:q.page,more:false};
  }
  async query(q) {
    if (!this.valid()) { this.clear(); throw Error(); }
    if (!/^[0-9a-f]{64}$/.test(q.scope)) throw Error();
    if (q.op==="open") {
      this.clear();
      const { ids, prose } = preferences();
      const sources = available().filter(s => ids.has(s.id));
      const state = this.current = { scope: q.scope, lease: crypto.randomUUID(), sources, prose };
      this.watch();
      this.check(state);
      return { lease: state.lease, count: sources.length };
    }
    const state=this.current;
    this.check(state);
    if (state.scope!==q.scope || state.lease!==q.lease) throw Error();
    if (q.op==="close") { this.clear(); return {closed:true}; }
    const rows=await this.index(state);
    this.check(state);
    if (rows!==state.rows) throw Error();
    const version=this.version;
    if (q.op==="search") {
      if (!Number.isInteger(q.page) || q.page<0 || q.page>=2000 || typeof q.q!=="string" || q.q.length>150) throw Error();
      if (["traits","languages","skills"].includes(q.component)) return this.labels(state,rows,version,q);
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
    if (!["read","verify"].includes(q.op) || q.version!==version || !Number.isInteger(q.handle)) throw Error();
    const {src,id,row}=rows[q.handle];
    const entry=src.pack ? src.pack.index.get(id) : game[src.id].get(id);
    const name=src.pack ? catalogueEntry(src.pack,cataloguePack(src.pack),entry) : catalogueDocument(entry);
    if (!name || JSON.stringify(summary(entry,name,src))!==JSON.stringify(row)) throw Error();
    if (q.op==="verify") return {current:true};
    const doc=src.pack ? await src.pack.getDocument(id) : game[src.id].get(id);
    this.check(state);
    if (this.version!==version || doc?.id!==id || !catalogueDocument(doc) ||
        doc.type!==row.subtype || clean(doc.name)!==row.title || (src.pack && doc.pack!==src.id)) throw Error();
    const answer = {source:mechanics(doc.toObject(true),state.prose)};
    if (state.prose && doc.type==="npc" && src.pack?.metadata?.packageType==="system" &&
        src.pack.metadata.packageName==="pf2e") answer.public_descriptions = true;
    return answer;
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
