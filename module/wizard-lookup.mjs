// One export, one GM, one world. Only Foundry supplies UUIDs and documents.
// This lookup is never exposed over the player library or relay.
import { fullGM, identified } from "./library.mjs";
import { WIKI } from "./wiki-syntax.mjs";
export { validWiki } from "./wiki-syntax.mjs";

const ID = /^[a-zA-Z0-9_-]{1,64}$/;
const PACK = /^[a-zA-Z0-9_-]{1,128}\.[a-zA-Z0-9_-]{1,128}$/;

const key = name => name.trim().normalize("NFC").toLowerCase().replace(/\s+/gu, " ");
const slug = name => key(name).replace(/['‘’]/gu, "").replace(/[^\p{L}\p{M}\p{N}]+/gu, "-").replace(/^-|-$/g, "");
const granted = doc => doc?.visible === true &&
  doc.testUserPermission?.(game.user, CONST.DOCUMENT_OWNERSHIP_LEVELS.OBSERVER) === true;

function accessible(pack) {
  const id = pack?.collection;
  if (pack?.documentName !== "Item" || !PACK.test(id) || game.packs?.get(id) !== pack || !granted(pack)) return false;
  if (pack.metadata?.packageType === "module") return game.modules?.get(pack.metadata.packageName)?.active === true;
  return true;
}

function eligible(entry) {
  return typeof entry?.name === "string" && entry.name.trim() && typeof entry.type === "string" &&
    entry.type && entry.visible !== false && identified(entry);
}

// Foundry v14 creates missing index paths on getDocument. Only normalise
// this exact synthetic field on PF2e non-physical GM lookup rows. Always
// validate the full document and the original grants separately.
function indexEligible(entry) {
  const state = entry?.system?.identification;
  if (["spell", "action", "melee", "effect"].includes(entry?.type) &&
      state && Object.hasOwn(state, "status") && state.status === undefined &&
      Object.keys(state).length === 1) {
    return eligible({ ...entry, system:{...entry.system, identification:undefined} });
  }
  return eligible(entry);
}

// v14 can omit modifiedTime on an index row, then populate it with null
// when the document loads. Both mean no timestamp. Keep world checks exact.
function indexRevision(value) {
  return value === undefined ? null : value;
}

function documentMatches(doc, row) {
  return doc?.documentName === "Item" && !doc.parent && doc.uuid === row.uuid && doc.id === row.id &&
    doc.name === row.name && doc.type === row.type && granted(doc) && identified(doc) &&
    (!row.pack || (doc.inCompendium && doc.pack === row.pack.collection)) &&
    (!Number.isFinite(row.revision) || doc._stats?.modifiedTime === row.revision);

}

function worldItem(id) {
  return game.items?.get ? game.items.get(id) : game.items?.find(item => item.id === id);
}

function eligibleWorld(entry) {
  return eligible(entry) && typeof entry.id === "string" && ID.test(entry.id) &&
    granted(entry) && entry.uuid === "Item." + entry.id;
}

// A GM can import an item in another window while this review is open.
// Recheck the live directory immediately before each standalone write.
export function worldMatch(name, type) {
  const title = key(name), identifier = slug(name);
  for (const entry of game.items?.values() ?? []) {
    if (entry.type === type && eligibleWorld(entry) &&
        (key(entry.name) === title || (identifier && typeof entry.system?.slug === "string" &&
          slug(entry.system.slug) === identifier))) return true;
  }
  return false;
}

function unique(rows, source) {
  if (source) {
    const same = rows.filter(row => row.uuid === source || row.origin === source);
    if (same.length) rows = same;
  }
  // A world override wins only for the same Item type. A bare reference to
  // both an effect and a spell requires an explicit hint.
  if (new Set(rows.map(row => row.type)).size > 1) return;
  const world = rows.filter(row => !row.pack);
  if (world.length) rows = world;
  if (rows.length === 1) return rows[0];
}

function add(index, key, row) {
  if (!key) return;
  if (!index.has(key)) index.set(key, []);
  index.get(key).push(row);
}

function stale() {
  throw new Error("Wizard item lookup changed");
}

export async function wizardLookup(active) {
  const { user, world, system } = game;
  const valid = () => active() && game.user === user && game.world === world && game.system === system &&
    system?.id === "pf2e" && fullGM();
  if (!valid()) stale();
  const names = new Map(), slugs = new Map(), used = new Set(), messages = new Set();
  function record(entry, uuid, pack, id, current) {
    const { name, type } = entry;
    const revision = entry._stats?.modifiedTime, identifier = entry.system?.slug;
    const row = { name, type, id, uuid, pack, revision,
      origin:entry._stats?.compendiumSource ?? entry.flags?.core?.sourceId,
      current() {
        const fresh = current();
        if (!(pack ? indexEligible(fresh) : eligible(fresh)) || fresh.name !== name ||
            fresh.type !== type || fresh.system?.slug !== identifier) return false;
        const updated = fresh._stats?.modifiedTime;
        return pack ? indexRevision(updated) === indexRevision(revision) : updated === revision;
      } };
    add(names, key(name), row);
    if (typeof identifier === "string") add(slugs, slug(identifier), row);
  }

  for (const entry of game.items?.values() ?? []) {
    const id = entry.id, uuid = "Item." + id;
    if (!eligibleWorld(entry)) continue;
    record(entry, uuid, null, id, () => worldItem(id) === entry && entry.id === id &&
      granted(entry) && entry.uuid === uuid && entry);
  }

  async function indexPack(pack) {
    if (!valid()) stale();
    if (!accessible(pack)) return;
    // Let Foundry cache the index. No pack document reads for wiki links.
    const index = await pack.getIndex({ fields:["name", "type", "system.slug", "_stats.modifiedTime",
      "system.identified", "system.identification.status"] });
    if (!valid() || !accessible(pack) || index !== pack.index) stale();
    for (const [id, entry] of index.entries()) {
      if (typeof id !== "string" || !ID.test(id) || entry?._id !== id || !indexEligible(entry) ||
          pack.invalidDocumentIds?.has(id)) continue;
      const uuid = "Compendium." + pack.collection + ".Item." + id;
      if (pack.getUuid(id) !== uuid || (entry.uuid !== undefined && entry.uuid !== uuid)) continue;
      record(entry, uuid, pack, id, () => {
        // Fetching a document can repopulate its row in Foundry's existing index.
        if (!accessible(pack) || pack.index !== index || pack.invalidDocumentIds?.has(id)) return;
        const fresh = index.get(id);
        if (fresh?._id === id && pack.getUuid(id) === uuid &&
            (fresh.uuid === undefined || fresh.uuid === uuid)) return fresh;
      });
    }
  }
  const packs = Array.from(game.packs?.values() ?? []).filter(accessible);
  for (let i = 0; i < packs.length; i += 4) await Promise.all(packs.slice(i, i + 4).map(indexPack));
  if (!valid()) stale();

  function choices(name, types, source) {
    if (!valid()) stale();
    const hints = types ? (Array.isArray(types) ? types : [types]).map(key) : [];
    const accepts = row => !hints.length || hints.includes(key(row.type));
    let rows = names.get(key(name))?.filter(accepts);
    if (!rows?.length) rows = slugs.get(slug(name))?.filter(accepts) ?? [];
    return { row:unique(rows, source), hints, ambiguous:rows.length > 0 };
  }

  function match(name, types, source) {
    const { row, hints, ambiguous } = choices(name, types, source);
    if (!row) {
      messages.add((ambiguous ? "Ambiguous" : "No match for") + " " + name +
        (hints.length ? " (" + hints.join(", ") + ")" : ""));
      return null;
    }
    if (!row.current()) stale();
    used.add(row);
    return row;
  }

  async function item(name, types, source) {
    const row = match(name, types, source);
    if (!row) return null;
    const { id, pack } = row;
    // Repeated spells in prepared slots share a read, never a mutable copy.
    row.loading ??= pack ? pack.getDocument(id) : worldItem(id);
    const doc = await row.loading;
    if (!valid() || !row.current() || !documentMatches(doc, row)) stale();
    const revision = doc._stats?.modifiedTime;
    row.fresh ??= () => documentMatches(doc, row) && doc._stats?.modifiedTime === revision;
    if (!row.fresh()) stale();
    messages.add("Reuse " + row.name + " (" + row.type + ") from " + (pack?.collection ?? "world"));
    return doc;
  }

  function link(text) {
    // Protect already-enriched text supplied locally by Foundry. Never
    // dereference a UUID originating in a description.
    return text.replace(/@UUID\[[^\]\n]*\](?:\{[^}\n]*\})?|[^@]+|@/gu, part => {
      if (part.startsWith("@")) return part;
      return part.replace(WIKI, (token, name, type) => {
        const row = match(name, type);
        if (!row) return name;
        messages.add("Link " + name + " (" + row.type + ") from " + (row.pack?.collection ?? "world"));
        return "@UUID[" + row.uuid + "]";
      });
    });
  }

  function ambiguous(name, types, source) {
    const choice = choices(name, types, source);
    return !choice.row && choice.ambiguous;
  }

  return { item, link, ambiguous, notes:() => [...messages],
    current:() => valid() && Array.from(used).every(row => row.current() && (!row.fresh || row.fresh())) };
}
