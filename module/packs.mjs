// Compendiums are independent of the world directory. Foundry owns the
// lightweight indexes. Never fetch a document to enumerate a pack or link.
import { actorDetails, bookOrder, permanentObserver, digest, enrich, fullGM, identified, pf2eKind, itemBody, readPage, journalView, label, resolveLink } from "./library.mjs";

const PACK = /^[a-zA-Z0-9_-]{1,128}\.[a-zA-Z0-9_-]{1,128}$/;
const ID = /^[a-zA-Z0-9_-]{1,64}$/;
const TYPES = new Map([["JournalEntry", "journal"], ["Actor", "actor"], ["Item", "item"]]);
const SIZE = 4 * 1024 * 1024;
const encoder = new TextEncoder();
// One bounded page per live reader. Keys are exact revision inputs, never
// permission decisions or bodies. Dropping the reader releases the page.
const recentHashes = new WeakMap();
const denied = () => ({ op: "error", code: "denied" });
const unavailable = () => ({ op: "error", code: "unavailable" });

function title(raw) {
  const name = label(raw);
  if (name && !enrich.test(name)) return name;
}

function parse(uuid) {
  if (typeof uuid !== "string") return;
  // Only top-level pack entries have library records. Page and inventory
  // permissions are checked through the selected document on each read.
  const [prefix, scope, key, type, id, extra] = uuid.split(".");
  const pack = scope + "." + key;
  if (prefix === "Compendium" && extra === undefined && id !== undefined &&
      PACK.test(pack) && TYPES.has(type) && ID.test(id) && !enrich.test(uuid)) return { pack, type, id };
}

function granted(doc, gm, level = CONST.DOCUMENT_OWNERSHIP_LEVELS.OBSERVER) {
  return doc?.visible === true && doc.testUserPermission?.(game.user, level) === true &&
    (gm || doc.getUserLevel?.(game.user) >= level);
}

function describe(pack, gm) {
  const id = pack?.collection, kind = TYPES.get(pack?.documentName);
  if (!kind || typeof id !== "string" || !PACK.test(id) || enrich.test(id) ||
      game.packs.get(id) !== pack || !granted(pack, gm)) return;
  const name = title(pack.title);
  if (name) return { id, name, kind };
}

function current(gm) {
  return game.user?.active === true && (gm ? fullGM() : game.user.isGM === false && !!game.users.activeGM);
}

export function packList(gm, onTruncated) {
  const packs = [];
  if (!current(gm)) return packs;
  let bytes = 2;
  for (const [key, pack] of game.packs?.entries() ?? []) {
    const info = describe(pack, gm);
    if (info?.id !== key) continue;
    bytes += encoder.encode(JSON.stringify(info)).length + 1;
    if (packs.length >= 512 || bytes > 65536) {
      onTruncated?.();
      break;
    }
    packs.push(info);
  }
  return packs;
}

// Index entries are plain objects. Apply the current role's pack ceiling and
// narrower document grants, if present. Page titles are never index fields.
function entryRow(pack, info, entry, gm, ownsPack = granted(pack, gm, CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER)) {
  const { INHERIT, OBSERVER, OWNER } = CONST.DOCUMENT_OWNERSHIP_LEVELS;
  const id = entry?._id;
  if (typeof id !== "string" || !ID.test(id) || enrich.test(id) || entry.visible === false ||
      pack.invalidDocumentIds?.has(id) || (info.kind === "item" && !identified(entry))) return;
  const permission = entry.ownership?.[game.user.id] ?? entry.ownership?.default;
  if (!gm && permission !== undefined && permission !== INHERIT &&
      permission !== OBSERVER && permission !== OWNER) return;
  const name = title(entry.name), uuid = `Compendium.${info.id}.${pack.documentName}.${id}`;
  if (!name || (entry.uuid !== undefined && entry.uuid !== uuid) || pack.getUuid(id) !== uuid) return;
  const owner = ownsPack && (gm || permission !== OBSERVER);
  return { uuid, kind: info.kind, name, parent: info.name, access: owner ? "owner" : "observer",
    managed: false, audience: [], links: [], revision: "" };
}

// "opened" records navigation only. Validate the current pack and the
// current indexed target synchronously, without triggering any pack loads.
export function packLink(uuid, gm, opened) {
  const target = parse(uuid);
  if (!target || !opened?.has(target.pack) || !current(gm)) return;
  const pack = game.packs.get(target.pack), info = describe(pack, gm);
  if (!info || pack.documentName !== target.type) return;
  const row = entryRow(pack, info, pack.index.get(target.id), gm);
  if (row?.uuid === uuid) return { uuid, name: row.name };
}

function modifiedTime(entry) {
  const time = entry._stats?.modifiedTime;
  return Number.isFinite(time) ? time : null;
}

function version(row, time) {
  return JSON.stringify([row.uuid, row.name, row.parent, row.access, time]);
}

function project(pack, info, gm, after, pf2e) {
  let skipping = !!after;
  const docs = [], versions = [], times = [];
  const ownsPack = granted(pack, gm, CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER);
  let bytes = 0, fixedBytes, truncated = false;
  for (const [key, entry] of pack.index.entries()) {
    if (entry?._id !== key) continue;
    const row = entryRow(pack, info, entry, gm, ownsPack);
    if (!row) continue;
    if (skipping) {
      skipping = row.uuid !== after;
      continue;
    }
    // UUIDs, component kinds and access levels are
    // restricted ASCII. Include the 64-byte revision and a separator, and
    // use the actual escaped UTF-8 size for all other kinds of title.
    fixedBytes ??= encoder.encode(JSON.stringify({ ...row, uuid: "", access: "", name: "" })).length + 65;
    if (pf2e) {
      const family = pf2eKind(entry);
      if (family) {
        row.pf2eKind = family;
        bytes += ',"pf2eKind":""'.length + family.length;
      }
    }
    const title = JSON.stringify(row.name);
    const titleBytes = /[^\x00-\x7f]/.test(title) ? encoder.encode(title).length : title.length;
    bytes += fixedBytes + row.uuid.length + row.access.length + titleBytes - 2; // Empty quotes already counted.
    if (docs.length >= 10000 || bytes > SIZE - 131072) {
      truncated = true;
      break;
    }
    docs.push(row);
    const time = modifiedTime(entry);
    times.push(time);
    versions.push(version(row, time));
  }
  const fields = [game.world.id, game.user.id, gm, info, versions, truncated];
  // Component families change the list only, never the revision of a body.
  if (pf2e) fields.push(docs.map(row => row.pf2eKind));
  const input = JSON.stringify(fields);
  return { input, versions, times, docs, truncated, after, pf2e };
}

// An async digest can cross a grant, identity, ordering or identification
// change. Compare the exact version inputs in order without encoding a second
// copy of the full directory. Truncated packs need their byte boundary checked.
function stillMatches(pack, info, gm, projection) {
  if (projection.truncated || projection.after) {
    return project(pack, info, gm, projection.after, projection.pf2e).input === projection.input;
  }
  const ownsPack = granted(pack, gm, CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER);
  let i = 0;
  for (const [key, entry] of pack.index.entries()) {
    if (entry?._id !== key) continue;
    const row = entryRow(pack, info, entry, gm, ownsPack);
    if (!row) continue;
    const previous = projection.docs[i];
    if (row.uuid !== previous?.uuid || row.name !== previous.name || row.parent !== previous.parent ||
        (projection.pf2e && pf2eKind(entry) !== previous.pf2eKind) ||
        row.access !== previous.access || modifiedTime(entry) !== projection.times[i]) return false;
    i++;
  }
  return i === projection.versions.length;
}

function childOf(child, parent, type, gm) {
  return child?.parent === parent && child.documentName === type && typeof child.id === "string" && ID.test(child.id) &&
    child.uuid === `${parent.uuid}.${type}.${child.id}` && child.visible === true &&
    child.testUserPermission?.(game.user, CONST.DOCUMENT_OWNERSHIP_LEVELS.OBSERVER) === true &&
    (gm || permanentObserver(child));
}

function inventory(doc, gm) {
  const names = [];
  for (const item of doc.items ?? []) {
    if (!childOf(item, doc, "Item", gm) || !identified(item)) continue;
    const name = title(item.name);
    if (name) names.push(name);
    if (names.length >= 512) break;
  }
  return { text: names.join("\n"), secret: "" };
}

function journal(doc, gm, rich, view, resolve, layout, paged, ordinal) {
  const visible = [];
  const parts = [], blocks = [], pages = [];
  let size = 0, runs = 0;
  for (const page of doc.pages) {
    if (!childOf(page, doc, "JournalEntryPage", gm)) continue;
    const name = title(page.name);
    if (!name || !view(page)) continue;
    if (paged) {
      if (visible.length >= 10000) return unavailable();
    } else {
      size += name.length + (page.text?.content?.length ?? 0);
      if (size > SIZE) return unavailable();
    }
    visible.push({ page, name });
  }
  // Avoid reading sort metadata for invisible siblings. Sort only the
  // bounded set of authorised pages using Foundry's category order.
  const compare = bookOrder(doc);
  visible.sort((a, b) => compare(a.page, b.page));
  // A specific page request and a large book both bypass the combined
  // layout. Avoid materialising sibling text merely to measure its length.
  if (paged && ordinal === undefined && visible.length <= 64) {
    for (const { page, name } of visible) {
      size += name.length + (page.text?.content?.length ?? 0);
      if (size > 256 * 1024) break;
    }
  }
  // Ordinals belong to this user's current authorised order only. Do not
  // parse hidden pages or retain any body across reads or permission edits.
  function single(number, parsed) {
    const selected = visible[number - 1];
    if (!selected) return denied();
    const body = parsed ?? readPage(selected.page, false, rich, resolve);
    if (!body.text) body.text = "No readable text on this page. Open it in Foundry.";
    return { ...body, page: number, pageCount: visible.length, pageName: selected.name };
  }
  if (paged && (ordinal !== undefined || visible.length > 64 || size > 256 * 1024)) {
    return single(ordinal ?? 1);
  }
  // Even a short journal can exceed the combined formatting budget.
  // Switch negotiated readers to the same single-page path instead of
  // flattening all chapters. Never reuse the projected body on a later read.
  const canSplit = paged && visible.length > 1;
  let first;
  for (const { page, name } of visible) {
    const body = readPage(page, false, rich, resolve);
    if (canSplit) first ??= body;
    if (!body.text) continue;
    parts.push(name + "\n" + body.text);
    // The relay limits cover the entire entry, including tables and our
    // headings. Keep all readable plain text if the combined layout is large.
    if (!rich || !body.blocks || blocks.length + body.blocks.length + 1 > 2048) {
      if (canSplit) return single(1, first);
      rich = false;
      continue;
    }
    pages.push(blocks.length);
    blocks.push({ kind: "heading", level: 2, runs: [{ text: name }] }, ...body.blocks);
    runs++;
    for (const block of body.blocks) {
      runs += block.runs?.length ?? 0;
      for (const row of block.rows ?? []) for (const cell of row) runs += cell.runs.length;
    }
    if (runs > 16384) {
      if (canSplit) return single(1, first);
      rich = false;
    }
  }
  if (!parts.length) return denied();
  return { text: parts.join("\n\n"), secret: "", ...(rich ? { blocks } : {}),
    ...(layout && rich && pages.length > 1 ? { pages } : {}) };
}

export async function inspectPack(gm, request, opened, rich = true, active = () => true,
    { indexes, layout = false, snapshot = false, bookPages = false, directory, pf2e = false } = {}) {
  // Detach first. A denied or interrupted directory read must release the
  // old projection, and offline snapshots cannot consume the live page.
  const previous = indexes && !snapshot && recentHashes.get(indexes);
  if (indexes && (snapshot || request.op === "pack")) recentHashes.delete(indexes);
  const target = request.op === "read" ? parse(request.uuid) : undefined;
  const paged = bookPages && rich && layout && !snapshot && target?.type === "JournalEntry";
  if (request.page !== undefined && (!paged || !Number.isSafeInteger(request.page) ||
      request.page < 1 || request.page > 10000)) return denied();
  const id = request.op === "pack" ? request.pack : target?.pack;
  if (typeof id !== "string" || !PACK.test(id) || !active() || !current(gm)) return denied();
  const user = game.user, world = game.world, pack = game.packs?.get(id);
  const role = user.role, userId = user.id, worldId = world.id;
  const info = describe(pack, gm);
  if (!info || info.id !== id || (target && target.type !== pack.documentName)) return denied();
  const valid = () => {
    if (!active() || game.user !== user || user.id !== userId || game.world !== world ||
        world.id !== worldId || user.role !== role || !current(gm)) return false;
    const fresh = describe(pack, gm);
    return fresh?.id === id && fresh.kind === info.kind && fresh.name === info.name;
  };

  const kinds = pf2e && gm && fullGM() && !target && !snapshot && info.kind === "item" && game.system?.id === "pf2e";
  const fields = ["name", "ownership", "_stats.modifiedTime"];
  if (kinds) fields.push("type", "system.actionType.value");
  if (info.kind === "item") fields.push("system.identified", "system.identification.status");
  // Live and background reads can use Foundry's current index after a
  // complete projection. Remember only object identity, never a grant.
  // Requests to revalidate a directory always ask Foundry for its fields.
  if (!target || !pack.index || indexes?.get(pack) !== pack.index) {
    await pack.getIndex({ fields });
    if (!valid()) return denied();
  }

  const populated = pack.index;
  if (!target) {
    const projection = project(pack, info, gm, directory?.after, kinds);
    const { versions, docs, truncated } = projection;
    if (directory?.after && !docs.length) return denied();
    if (directory && truncated) directory.more = docs.at(-1)?.uuid;
    const revision = await digest(projection.input);
    if (!valid()) return denied();
    const unchanged = revision === request.revision;
    const same = previous?.index === populated && previous?.pack === pack &&
      previous?.world === world && previous?.worldId === worldId && previous?.user === user &&
      previous?.userId === userId && previous?.role === role &&
      previous?.gm === gm && previous?.after === directory?.after;
    if (!unchanged) {
      const missing = [];
      versions.forEach((key, i) => {
        const cached = same && previous.hashes.get(key);
        if (cached) docs[i].revision = cached;
        else missing.push(i);
      });
      for (let i = 0; i < missing.length; i += 128) {
        const batch = missing.slice(i, i + 128);
        const hashes = await Promise.all(batch.map(j => digest(versions[j])));
        if (!valid()) return denied();
        hashes.forEach((hash, j) => { docs[batch[j]].revision = hash; });
      }
    }
    if (pack.index !== populated || !stillMatches(pack, info, gm, projection)) return denied();
    if (indexes) {
      if (!unchanged && !snapshot) {
        const hashes = new Map();
        versions.forEach((key, i) => hashes.set(key, docs[i].revision));
        recentHashes.set(indexes, { pack, index: populated, world, worldId, user, userId, role, gm,
          after: directory?.after, revision, hashes });
      } else if (same && previous.revision === revision) {
        recentHashes.set(indexes, previous);
      }
    }
    indexes?.set(pack, populated);
    return { op: "pack", pack: id, revision, unchanged, docs: unchanged ? [] : docs, truncated };
  }

  const entry = pack.index.get(target.id);
  const row = entryRow(pack, info, entry, gm);
  if (row?.uuid !== request.uuid) return denied();
  const input = version(row, modifiedTime(entry));
  const [doc, revision] = await Promise.all([pack.getDocument(target.id), digest(input)]);
  const { OBSERVER, OWNER } = CONST.DOCUMENT_OWNERSHIP_LEVELS;
  if (!valid() || pack.index !== populated || !doc || doc.uuid !== row.uuid || doc.id !== target.id || doc.documentName !== target.type ||
      doc.pack !== id || !doc.inCompendium || !granted(doc, gm, row.access === "owner" ? OWNER : OBSERVER) ||
      title(doc.name) !== row.name ||
      (row.kind === "item" && !identified(doc))) return denied();
  const fresh = pack.index.get(target.id), checked = entryRow(pack, info, fresh, gm);
  if (!checked || version(checked, modifiedTime(fresh)) !== input || (Number.isFinite(fresh._stats?.modifiedTime) &&
      fresh._stats.modifiedTime !== doc._stats?.modifiedTime)) return denied();
  row.revision = revision;
  const view = journalView(gm, !snapshot);
  const resolve = snapshot ? null :
    uuid => uuid.startsWith("Compendium.") ? packLink(uuid, gm, opened) : resolveLink(uuid, gm, view);
  let body;
  if (row.kind === "journal") body = journal(doc, gm, rich, view, resolve, layout && !snapshot, paged, request.page);
  else if (row.kind === "actor") {
    body = inventory(doc, gm);
    if (rich && layout && !snapshot && (gm || row.access === "owner")) body.details = actorDetails(doc);
  } else {
    body = itemBody(doc, resolve);
    if (!rich) body = { text: body.text, secret: "" };
  }
  if (body.op === "error") return body;
  return { op: "read", doc: { ...row, ...body } };
}

// Reuse exactly the directory's pack and document visibility checks.
export function cataloguePack(pack) {
  return current(true) && describe(pack, true);
}
export function catalogueEntry(pack, info, entry) {
  return entryRow(pack, info, entry, true)?.name;
}
export function catalogueDocument(doc) {
  return current(true) && granted(doc, true) && identified(doc) && title(doc.name);
}
