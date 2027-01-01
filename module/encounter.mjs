// One-shot creation in Foundry v14. There is no transaction across these
// collections. Never update, delete or retry after an uncertain receipt.
import { currentFolder, exportFolder, inFolder, refreshExports } from "./exports.mjs";
import { stageEncounter, notifyStage } from "./staging.mjs";

const MODULE = "power-word-quill-connector";
const pending = new WeakMap();
const MEJ = "monks-enhanced-journal";

export function enhancedEncounter() {
  const module = game.modules?.get(MEJ);
  return module?.active === true && game.documentTypes?.JournalEntryPage?.includes(MEJ + ".encounter")
    ? module : undefined;
}

// Monk's Enhanced Journal v14 stores encounters on an ordinary text page.
// Preserve that fallback and let the module choose its own sheet at runtime.
// Keep actor identity local to the GM's reviewed world links.
function enhancedRoster(d, selection) {
  const actors = new Map();
  for (const [i, { id, name }] of (selection.refs ?? []).entries()) {
    if (Object.hasOwn(Object.prototype, id)) throw Error("Invalid actor key");
    const count = d.creatures[i].count + Number(actors.get(id)?.quantity ?? 0);
    actors.set(id, { id, uuid:"Actor." + id, name, quantity:String(count), hidden:true });
  }
  return Object.fromEntries(actors);
}

function rosterIntact(journal, roster) {
  const page = journal.pages.contents[0];
  if (!Object.entries(page.ownership ?? {}).every(([id, level]) => level <= 0 || game.users.get(id)?.isGM === true))
    return false;
  if (!roster) return true;
  const flags = page.flags?.[MEJ];
  return journal.flags?.[MEJ]?.pagetype === "encounter" && flags?.type === "encounter" &&
    Object.keys(flags.actors ?? {}).length === Object.keys(roster).length &&
    Object.values(roster).every(row => Object.entries(row).every(([key, value]) =>
      flags.actors[row.id]?.[key] === value));
}

// The review key depends on the validated encounter, not the browser's key
// order, token placement options or which world NPCs the GM links. It stays
// on the private journal. The relay receives no world or document IDs.
async function encounterKey(d) {
  const canonical = JSON.stringify(d, (_, value) =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value);
  const bytes = new TextEncoder().encode(MODULE + ":encounter:" + canonical);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, n => n.toString(16).padStart(2, "0")).join("");
}

export function privateDocument(doc) {
  return doc?.ownership?.default === CONST.DOCUMENT_OWNERSHIP_LEVELS.NONE &&
    Object.entries(doc.ownership).every(([id, level]) => level === 0 || game.users.get(id)?.isGM === true);
}

const linked = (doc, target) => (doc?.id ?? doc) === target.id;

export function intact({ scene, journal, combat }) {
  return game.journal.get(journal.id) === journal && privateDocument(journal) &&
    game.scenes.get(scene.id) === scene && privateDocument(scene) && linked(scene.journal, journal) &&
    scene.active === false && scene.navigation === false && !scene.isView &&
    game.combats.get(combat.id) === combat && linked(combat.scene, scene) &&
    game.combat !== combat && combat.active === false && !combat.started && combat.round === 0;
}

// Reject a change made during the v14 pre-create lifecycle, even if another
// hook has populated a default active scene or active combat. Scope the hook
// to this local create only and always remove it, including on an exception.
async function inactive(type, source, allowed) {
  const name = "preCreate" + type;
  const id = source._id, link = type === "Scene" ? source.journal : source.scene;
  const handler = Hooks.on(name, doc => {
    if (doc.id !== id) return;
    const data = doc._source;
    return allowed() && data.active === false && (type === "Scene"
      ? data.navigation === false && data.journal === link && privateDocument(data)
      : data.scene === link && data.round === 0 && !data.combatants.length);
  });
  try {
    return await foundry.documents[type].implementation.create(source,
      { keepId:true, renderSheet:false, render:false });
  } finally {
    Hooks.off(name, handler);
  }
}

const notify = message => globalThis.ui?.notifications?.warn(message);
const partial = () => {
  notify("PWQ export interrupted. Inspect Journals, Scenes and Encounters before doing anything else.");
  return "partial";
};

export async function createEncounter(d, data, selection, allowed, referencesCurrent, escape) {
  const { journal:books, scenes, combats, combat:active } = game;
  const { JournalEntry, Scene, Combat } = foundry.documents;
  const square = CONST.GRID_TYPES?.SQUARE;
  if (!books || !scenes || !combats || !Number.isInteger(square) ||
      !globalThis.Hooks?.on || !globalThis.Hooks?.off ||
      ![JournalEntry, Scene, Combat].every(cls => typeof cls?.implementation?.create === "function")) return "failed";
  const key = await encounterKey(d);
  // keepId lets Foundry reject simultaneous creates in two tabs. Separate
  // slices also block replay if only part of the set still exists.
  const ids = [key.slice(0,16), key.slice(16,32), key.slice(32,48)];
  const current = () => allowed() && books === game.journal && scenes === game.scenes &&
    combats === game.combats && active === game.combat;
  if (!current()) return "conflict";
  if (!pending.has(books)) pending.set(books, new Set());
  const inProgress = pending.get(books);
  const occupied = () => books.get(ids[0]) || scenes.get(ids[1]) || combats.get(ids[2]) ||
    Array.from(books).some(book => book.flags?.[MODULE]?.encounterKey === key);
  if (inProgress.has(key) || occupied()) {
    notify("This PWQ encounter already exists or is incomplete. Check its journal, scene and encounter.");
    return "conflict";
  }
  inProgress.add(key);
  let sent = false;
  try {
    const library = await exportFolder("JournalEntry", current);
    if (!library || !current()) return "conflict";
    const maps = await exportFolder("Scene", current);
    const ready = () => current() && currentFolder(library, "JournalEntry") && currentFolder(maps, "Scene");
    if (!maps || !ready() || occupied()) return "conflict";
    const content = data.pages[0].text.content;
    const flags = { [MODULE]:{ ...data.flags?.[MODULE], encounterKey:key } };
    const roster = enhancedEncounter() && enhancedRoster(d, selection);
    if (roster) {
      flags[MEJ] = { pagetype:"encounter" };
      data.pages[0].flags = { [MEJ]:{ type:"encounter", actors:structuredClone(roster), items:{}, dcs:{} } };
    }
    sent = true;
    const journal = await JournalEntry.implementation.create({
      ...data, _id:ids[0], folder:library.id, flags
    }, { keepId:true, renderSheet:false, render:false });
    const verifiedBook = () => ready() && journal?.id === ids[0] && books.get(ids[0]) === journal &&
      journal.name === d.name && inFolder(journal, library) && privateDocument(journal) &&
      journal.flags?.[MODULE]?.encounterKey === key && journal.pages.contents.length === 1 &&
      journal.pages.contents[0].text.content === content && rosterIntact(journal, roster);
    if (!verifiedBook() || scenes.get(ids[1]) || combats.get(ids[2])) return partial();
    const scene = await inactive("Scene", {
      _id:ids[1], name:d.name, folder:maps.id, active:false, navigation:false,
      ownership:{ default:CONST.DOCUMENT_OWNERSHIP_LEVELS.NONE }, journal:journal.id,
      width:4000, height:4000, padding:0, grid:{ type:square, size:100 }
    }, verifiedBook);
    const verifiedScene = () => verifiedBook() && scene?.id === ids[1] && scenes.get(ids[1]) === scene &&
      scene.name === d.name && inFolder(scene, maps) && privateDocument(scene) &&
      scene.active === false && scene.navigation === false && !scene.isView && linked(scene.journal, journal) &&
      scene.tokens.contents.length === 0;
    if (!verifiedScene() || combats.get(ids[2])) return partial();
    // Combat does not have ownership or folder fields. Use no campaign text
    // or private actor names. Never activate a combat, roll or start a round.
    const combat = await inactive("Combat", {
      _id:ids[2], name:"PWQ Encounter", scene:scene.id, active:false, round:0, turn:null, combatants:[]
    }, verifiedScene);
    const target = { journal, scene, combat };
    if (!verifiedScene() || combat?.id !== ids[2] || !intact(target) ||
        combat.combatants.contents.length !== 0 || combat.name !== "PWQ Encounter") return partial();
    if (selection.stage) {
      // The following local opt-in is separate from the relay receipt.
      void stageEncounter(d, selection, target, () => intact(target) && referencesCurrent(), escape)
        .then(notifyStage).finally(() => refreshExports(scenes, combats));
    }
    return "created";
  } catch {
    return sent ? partial() : "failed";
  } finally {
    inProgress.delete(key);
    if (sent) refreshExports(books, scenes, combats);
  }
}
