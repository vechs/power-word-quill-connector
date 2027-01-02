// Resolve only a local, installed PF2e system NPC. A draft cannot choose a UUID,
// supply executable fields, pull in a world Actor or bypass the GM review.
import { fullGM } from "./library.mjs";
import { sharesDescriptions } from "./catalogue.mjs";

const readable = doc => doc?.visible === true &&
  doc.testUserPermission?.(game.user, CONST.DOCUMENT_OWNERSHIP_LEVELS.OBSERVER) === true;

function eligible(pack) {
  return pack?.documentName === "Actor" && pack.metadata?.packageType === "system" &&
    pack.metadata.packageName === "pf2e" && /^pf2e\.[\w-]+$/.test(pack.collection) &&
    game.packs?.get(pack.collection) === pack && readable(pack);
}

const textKey = (group, part) => JSON.stringify([group,group === "monster" ? "" : part.name,part.description]);
async function unchangedText(draft) {
  // User edits invalidate only that description. Including the group keeps
  // similarly named features separate. Actor renames preserve the association.
  const original = new Set(draft.template_origin.text), matches = new Set();
  const groups = ["actions","passives","items","effects"];
  const keys = [textKey("monster",draft), ...groups.flatMap(g =>
    (draft[g] ?? []).filter(p => p.description || g === "passives").map(p => textKey(g,p)))];
  const encoder = new TextEncoder();
  if (original.size) await Promise.all(keys.map(async key => {
    const bytes = await crypto.subtle.digest("SHA-256",encoder.encode(key));
    const hash = Array.from(new Uint8Array(bytes),b => b.toString(16).padStart(2,"0")).join("");
    if (original.has(hash)) matches.add(key);
  }));
  return (group, part) => matches.has(textKey(group,part));
}

// A public, uncaptioned link can project to an empty field. Only restore
// literal PF2e Item links from the installed system. Never treat arbitrary
// failed parsing (including hidden sections) as a blank description.
function linksOnly(raw) {
  if (typeof raw !== "string" || raw.length > 64000) return false;
  const text = raw.replace(/<\/?(?:p|em|strong)>|<br\s*\/?>/gi, "").trim();
  return text.length > 0 && !text.replace(/@UUID\[Compendium\.pf2e\.[\w-]+\.Item\.[A-Za-z0-9]{16}\]/g, "").trim();
}

export async function localTemplate(draft, active) {
  const origin = draft.template_origin;
  const current = () => active() && fullGM();
  if (!origin || !current()) return;
  const candidates = [];
  for (const pack of game.packs?.values() ?? []) {
    if (!eligible(pack)) continue;
    const index = pack.indexed ? pack.index : await pack.getIndex();
    if (!current() || !eligible(pack)) throw new Error("Template access changed");
    for (const row of index.values()) {
      if (row.type !== "npc" || row.name !== origin.name || !row._id) continue;
      candidates.push([pack,row._id]);
      if (candidates.length > 16) return;
    }
  }
  let match;
  for (const [pack,id] of candidates) {
    if (!current() || !eligible(pack)) throw new Error("Template access changed");
    const doc = await pack.getDocument(id);
    const revision = doc?._stats?.modifiedTime;
    const valid = () => current() && eligible(pack) && readable(doc) && doc.id === id &&
      doc.pack === pack.collection && doc.inCompendium && doc.type === "npc" &&
      doc.name === origin.name && doc._stats?.modifiedTime === revision &&
      pack.index.get(id)?.name === origin.name && pack.index.get(id)?.type === "npc";
    if (!valid()) throw new Error("Template changed");
    const actor = doc.toObject();
    if (actor.type !== "npc" || actor.name !== origin.name ||
        (origin.publication && actor.system?.details?.publication?.title !== origin.publication)) continue;
    if (match) return; // Ambiguity must never resolve by iteration order.
    match = {actor, current:valid, pack:pack.collection, source:pack.getUuid?.(id)};
  }
  if (match) {
    const unchanged = await unchangedText(draft);
    const valid = match.current;
    let requiresSharing = false;
    match.unchanged = (group, part, original) => {
      if (!unchanged(group, part)) return false;
      if (part.description) return true;
      if (group !== "passives" || !linksOnly(original?.system.description?.value) ||
          !sharesDescriptions(match.pack)) return false;
      requiresSharing = true;
      return true;
    };
    match.current = () => valid() && (!requiresSharing || sharesDescriptions(match.pack));
  }
  return match;
}

// A skill predicate is local PF2e data, never draft input. Restore only a
// complete expression. A partial condition could activate the wrong bonus.
function skillPredicate(value) {
  let budget = 64;
  const atom = part => typeof part === "string" && /^[a-zA-Z0-9_:-]{1,160}$/.test(part);
  function statement(part, depth = 0) {
    if (--budget < 0 || depth > 6) return false;
    if (atom(part)) return true;
    if (!part || typeof part !== "object" || Array.isArray(part)) return false;
    const entries = Object.entries(part);
    if (entries.length !== 1) return false;
    const [[op, args]] = entries;
    if (op === "not") return statement(args, depth + 1);
    if (!Array.isArray(args) || !args.length || args.length > 16) return false;
    if (["and","or","nand","nor","xor","iff"].includes(op)) {
      return args.every(arg => statement(arg, depth + 1));
    }
    return ["eq","lt","lte","gt","gte"].includes(op) && args.length === 2 &&
      atom(args[0]) && (atom(args[1]) || Number.isSafeInteger(args[1]));
  }
  return Array.isArray(value) && value.length > 0 && value.length <= 16 &&
    value.every(part => statement(part));
}

function restoreSkill(skill, source, key, review) {
  if (source?.note) skill.note = source.note;
  if (!Array.isArray(source?.special)) return;
  for (const row of skill.special ?? []) {
    const same = other => other.label === row.label && other.base === row.base;
    const matches = source.special.filter(same);
    if (matches.length !== 1 || skill.special.filter(same).length !== 1) continue;
    const predicate = matches[0].predicate;
    if (!predicate?.length) continue;
    if (skillPredicate(predicate)) {
      row.predicate = structuredClone(predicate);
      review.push("Automatic skill condition · " + key + " · " + row.label);
    } else {
      review.push("Manual skill condition · " + key + " · " + row.label);
    }
  }
}

// Language and perception notes are independent of the editable slug lists.
function restoreDetail(target, source, label, review) {
  const text = source?.details;
  if (typeof text !== "string" || !text || text.length > 500 ||
      /[<>[\]{}\p{Cc}\p{Cf}]/u.test(text)) return;
  target.details = text;
  review.push(label + " · " + text);
}

// Project fields that the editor does not own. Never copy identity, flags,
// private notes, ownership, active effects, scripts or unrelated embedded items.
export function restoreActor(data,d,template,extraNotes) {
  const {actor, unchanged} = template;
  const s = actor.system, target = data.system;
  if (template.source) data._stats = {compendiumSource:template.source};
  for (const key of ["str","dex","con","int","wis","cha"]) {
    const mod = s.abilities?.[key]?.mod;
    if (Number.isInteger(mod)) (target.abilities ??= {})[key] = {mod};
  }
  for (const key of ["focus","mythicPoints"]) {
    const resource = s.resources?.[key];
    if (Number.isInteger(resource?.value)) {
      const row = {value:resource.value};
      // Older PF2e packs sometimes contain a literal digit string here.
      const max = typeof resource.max === "string" && /^[0-9]+$/.test(resource.max)
        ? Number(resource.max) : resource.max;
      if (Number.isSafeInteger(max)) row.max = max;
      (target.resources ??= {})[key] = row;
    }
  }
  if (s.traits?.rarity) target.traits.rarity = s.traits.rarity;
  if (s.traits?.size?.value) target.traits.size = {value:s.traits.size.value};
  for (const key of ["hp","ac"]) {
    const detail = s.attributes?.[key]?.details;
    if (detail) target.attributes[key].details = detail;
  }
  if (s.attributes?.allSaves?.value) target.attributes.allSaves = {value:s.attributes.allSaves.value};
  for (const [key,save] of Object.entries(target.saves)) {
    if (s.saves?.[key]?.saveDetail) save.saveDetail = s.saves[key].saveDetail;
  }
  const review = [];
  for (const [key,skill] of Object.entries(target.skills)) {
    restoreSkill(skill, s.skills?.[key], key, review);
  }
  restoreDetail(target.details.languages, s.details?.languages, "Language details", review);
  restoreDetail(target.perception, s.perception, "Perception details", review);
  const publication = s.details?.publication;
  if (publication?.title) target.details.publication = {
    title:publication.title, license:publication.license, remaster:publication.remaster
  };
  if (s.details?.publicNotes && unchanged("monster",d)) {
    target.details.publicNotes = s.details.publicNotes;
    target.details.privateNotes = extraNotes;
  }
  return review;
}

export function restoreToken(data,d,template,uploaded) {
  const {actor} = template;
  const native = actor.prototypeToken ?? {};
  const token = data.prototypeToken ??= {};
  // Uploaded art still takes priority, then the approved local art pack.
  if (!uploaded) {
    if (!data.img && actor.img) data.img = actor.img;
    if (!token.texture && native.texture?.src) {
      const {src,scaleX,scaleY} = native.texture;
      token.texture = {src};
      if (Number.isFinite(scaleX)) token.texture.scaleX = scaleX;
      if (Number.isFinite(scaleY)) token.texture.scaleY = scaleY;
      // Only inherit the installed system token's own ring. An uploaded
      // portrait and a replacement gallery token have independent artwork.
      const ring = native.ring;
      if (ring?.enabled && ring.subject?.texture) {
        token.ring = {enabled:true,subject:{texture:ring.subject.texture,scale:ring.subject.scale ?? 1}};
        if (Number.isInteger(ring.effects)) token.ring.effects = ring.effects;
        if (ring.colors) token.ring.colors = {ring:ring.colors.ring,background:ring.colors.background};
      }
    }
    if (!token.texture && data.img) token.texture = {src:data.img};
  }
  if (d.name === actor.name && native.name) token.name = native.name;
  for (const key of ["displayBars","displayName","lockRotation"]) {
    if (native[key] !== undefined) token[key] = native[key];
  }
}
