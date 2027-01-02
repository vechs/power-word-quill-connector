// Snapshot unadjusted v14 mechanical inputs only. Replace embedded spell IDs
// with local ordinals before serialisation. No raw flags, links or art.
import { ruleProfile } from "./wizard-items.mjs";
import { identified, enrich } from "./library.mjs";
function scalar(v) {
  if (typeof v==="number" || typeof v==="boolean" || v===null) return v;
  if (typeof v==="string" && v.length<=160 && !enrich.test(v) &&
      !/[<>{}\u0000-\u001f]|(?:https?:|data:|javascript:|Compendium\.)/i.test(v)) return v;
}
function pick(obj,keys) {
  return Object.fromEntries(keys.split(" ").filter(k=>obj?.[k]!=null).map(k=>[k,scalar(obj[k])]));
}
// Preserve only the visible save and literal difficulty. Never forward the
// enricher, evaluate dynamic values, or expose visibility-restricted checks.
function publicLabel(_match,kind,body,caption) {
  if (caption) return caption;
  if (kind!=="Check") return "";
  const [save,...options]=body.split("|");
  if (!["will","fortitude","reflex"].includes(save)) return "";
  const dc=options.filter(o=>/^dc:[1-9][0-9]{0,2}$/.test(o));
  if (dc.length!==1 || options.some(o=>o!==dc[0] &&
    (!/^options:[a-z0-9:,_-]+$/.test(o) || /secret|hidden|private/.test(o)))) return "";
  return "DC "+dc[0].slice(3)+" "+save[0].toUpperCase()+save.slice(1);
}
function prose(raw,limit) {
  if (!raw || typeof raw!=="string" || raw.length>64000) return "";
  // Inert template, never inserted in the application.
  const root=document.createElement("template");
  // A whole ability can be just a PF2e glossary reference. Resolve only this
  // fixed namespace in the opted-in projection, before removing private HTML.
  let remaining = 12;
  const expanded = raw.replace(/@Localize\[(PF2E\.NPC\.Abilities\.Glossary\.\w{1,80})\]/g, (tag,key) => {
    if (remaining-- <= 0) return tag;
    const value = globalThis.game?.i18n?.localize?.(key);
    return typeof value === "string" && value !== key && value.length <= 4000 ? value : tag;
  });
  if (expanded.length > 64000) return "";
  root.innerHTML=expanded;
  for (const e of root.content.querySelectorAll("script,style,iframe,template,svg,object,[hidden],[data-visibility],[data-secret],[style],.secret,.gm-only,.gm-notes,.hidden")) e.remove();
  for (const e of root.content.querySelectorAll("p,li,br,div")) e.after(" ");
  const text=root.content.textContent.replace(/@(\w+)\[([^\]]*)\](?:\{([^{}]*)\})?/g,publicLabel)
    .replace(/\[\[.*?\]\]/gs,"").replace(/\s+/g," ").trim();
  return enrich.test(text)||/[<>{}]|Compendium\.|https?:|data:|javascript:/i.test(text)?"":Array.from(text).slice(0,limit).join("");
}
function exact(obj,keys) {
  if (Object.keys(obj).some(k=>!keys.split(" ").includes(k))) return {unsupported:true};
  return pick(obj,keys);
}
function rules(data) {
  if (!data?.length) return;
  if (!Array.isArray(data)||data.length>32) return [{unsupported:true}];
  return data.map(raw=>{
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {unsupported:true};
    const profile=ruleProfile(raw);
    if (profile!==undefined) return profile ?? {unsupported:true};
    const {predicate,...rule}=raw;
    const result=exact(rule,"key selector type value domain option diceNumber dieSize damageType");
    for (const key of ["selector","type"]) if (Array.isArray(rule[key])&&rule[key].length===1) result[key]=scalar(rule[key][0]);
    if (predicate!==undefined) {
      if (!Array.isArray(predicate)||predicate.length>16||predicate.some(t=>typeof scalar(t)!=="string")) return {unsupported:true};
      if (predicate.length) result.predicate=predicate;
    }
    return result;
  });
}
const strings=v=>Array.isArray(v)?v.slice(0,256).map(scalar).filter(s=>typeof s==="string"):[];
function component(item,ids,include) {
  const {type,system:s}=item;
  const out={...pick(item,"type name"),slot:ids.get(item._id)};
  if (type==="spellcastingEntry") {
    Object.assign(out,{mode:scalar(s.prepared?.value),tradition:scalar(s.tradition?.value),
      flexible:!!s.prepared?.flexible,dc:scalar(s.spelldc?.dc),attack:scalar(s.spelldc?.value),
      slots:Object.entries(s.slots??{}).filter(([k])=>/^slot([0-9]|10)$/.test(k)).map(([k,v])=>({
        rank:Number(k.slice(4)),max:scalar(v.max),prepared:(v.prepared??[]).filter(p=>p.id).map(p=>ids.get(p.id)??-1)}))});
  } else if (type==="spell") {
    const loc=s.location??{};
    Object.assign(out,{entry:ids.get(loc.value),ritual:!!s.ritual||loc.value==="rituals",
      rank:s.traits?.value?.includes("cantrip")?0:scalar(loc.heightenedLevel||s.level?.value),
      uses:scalar(loc.uses?.max),special:!!(loc.signature||loc.autoHeightenLevel)});
  } else if (type==="melee") {
    Object.assign(out,{attack:scalar(s.bonus?.value),traits:strings(s.traits?.value),
      range:s.range?exact(s.range,"increment max"):undefined,
      damage:Object.values(s.damageRolls??{}).map(hit=>exact(hit,"damage damageType condition category"))});
  } else {
    Object.assign(out,{action:scalar(s.actionType?.value),cost:scalar(s.actions?.value),
      frequency:s.frequency?pick(s.frequency,"max per"):undefined,modifier:scalar(s.mod?.value),
      rules:rules(s.rules),description:include?prose(s.description?.value,500):""});
  }
  return out;
}
export function mechanics(doc,include=false) {
  const s=doc.system;
  const out=component(doc,new Map(),include);
  if (doc.type==="equipment") {
    return {...out,level:scalar(s.level?.value),price:exact(s.price?.value??{},"cp sp gp pp"),
      bulk:scalar(s.bulk?.value),rarity:scalar(s.traits?.rarity)};
  }
  if (doc.type!=="npc") return out;
  const a=s.attributes,d=s.details,items=(doc.items??[]).filter(identified);
  const ids=new Map(items.flatMap((i,n)=>i._id?[[i._id,n]]:[]));
  Object.assign(out,{description:include?prose(d.publicNotes||d.blurb,3000):"",
    level:scalar(d.level.value),hp:scalar(a.hp.max),ac:scalar(a.ac.value),speed:scalar(a.speed.value),
    perception:scalar(s.perception.mod),adjustment:scalar(a.adjustment),
    traits:strings(s.traits?.value),languages:strings(d.languages?.value),
    speeds:(a.speed.otherSpeeds??[]).map(v=>pick(v,"type value")),
    senses:(s.perception.senses??[]).map(v=>pick(v,"type acuity range")),
    skills:Object.entries(s.skills??{}).map(([name,v])=>({name:scalar(name),base:scalar(v.base),
      special:(v.special??[]).map(t=>({...pick(t,"base label"),conditional:!!t.predicate?.length}))})),
    items:items.map(item=>component(item,ids,include))});
  for (const k of ["fortitude","reflex","will"]) out[k]=scalar(s.saves[k].value);
  for (const k of ["immunities","resistances","weaknesses"]) out[k]=(a[k]??[]).map(({exceptions,doubleVs,...v})=>
    exceptions?.length||doubleVs?.length ? {unsupported:true} : exact(v,"type value"));
  return out;
}
