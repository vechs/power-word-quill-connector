// Opt-in requests run on the paired user's Foundry client. A GM's projection
// and journal review never transit a player's socket or the chat feed.
import { clean } from "./events.mjs";

const MODULE = "power-word-quill-connector";
const MARK = "pwqHandout";
const ID = /^[a-zA-Z0-9_-]{1,64}$/;
const UUID = /^(?:Actor|Item|Scene|JournalEntry)\.[a-zA-Z0-9_-]{1,64}(?:\.(?:Item|JournalEntryPage)\.[a-zA-Z0-9_-]{1,64})?$/;
const SIZE = 4 * 1024 * 1024;
const encoder = new TextEncoder();
const fail = code => ({ op: "error", code });
function label(s, limit = 160) {
  const value = clean(s, 2 * limit);
  return Array.from(value).length <= limit && !/\p{Cf}/u.test(value) ? value : "";
}
const enrich = /@[\w.:-]+\s*\[|\[\[|\]\]|\{\{|[a-f0-9]{64}/iu;
const escape = text => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;").replaceAll("'", "&#39;");

export async function digest(text) {
  const hash = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("");
}

export function fullGM() {
  const gm = globalThis.CONST?.USER_ROLES?.GAMEMASTER;
  return gm !== undefined && game.user.role === gm && game.user.isGM === true &&
    game.user.active && game.users.activeGM?.id === game.user.id;
}

function permitted(doc, gm) {
  const { OBSERVER } = CONST.DOCUMENT_OWNERSHIP_LEVELS;
  if (!doc || !UUID.test(doc.uuid) || doc.inCompendium || doc.isToken ||
      doc.visible === false || !doc.testUserPermission?.(game.user, OBSERVER)) return false;
  // Do not turn temporary "Show Players" access into a permanent import.
  if (!gm) {
    if (!(doc.getUserLevel?.(game.user) >= OBSERVER)) return false;
    if (doc.documentName === "JournalEntryPage") {
      const own = doc.ownership?.[game.user.id] ?? doc.ownership?.default;
      if (own !== CONST.DOCUMENT_OWNERSHIP_LEVELS.INHERIT && !(own >= OBSERVER)) return false;
    }
  }
  return true;
}

function identified(item) {
  const status = item.system?.identification?.status;
  return item.isIdentified !== false && item.system?.identified !== false &&
    item.system?.identified?.value !== false && (status === undefined || status === "identified");
}

const blocks = new Set("P DIV H1 H2 H3 H4 H5 H6 BR UL OL LI BLOCKQUOTE HR TABLE THEAD TBODY TR TH TD PRE SECTION".split(" "));
const inline = new Set("STRONG B I EM U S SUP SUB CODE SPAN".split(" "));

// Templates parse into an inert tree. Never attach it, fetch assets, enrich
// Foundry syntax, walk unknown wrappers, or forward a link target or an HTML attribute.
export function journalBody(content, gm) {
  if (typeof content !== "string" || content.length > SIZE) return { text: "", secret: "" };
  const template = document.createElement("template");
  template.innerHTML = content;
  const parts = [[], []];
  function visit(node, secret, depth) {
    if (depth > 64) return;
    if (node.nodeType === 3) {
      parts[+secret].push(node.textContent);
      return;
    }
    if (!blocks.has(node.tagName) && !inline.has(node.tagName)) return;
    const hidden = node.tagName === "SECTION" && node.classList.contains("secret");
    if (hidden && !gm) return;
    if (node.getAttributeNames().some(a => !["id", "start", "colspan", "rowspan"].includes(a) &&
        !(a === "class" && hidden))) return;
    const privatePart = secret || hidden;
    const out = parts[+privatePart];
    if (blocks.has(node.tagName)) out.push("\n");
    for (const child of node.childNodes) visit(child, privatePart, depth + 1);
    if (blocks.has(node.tagName)) out.push("\n");
  }
  for (const child of template.content.childNodes) visit(child, false, 0);
  const flatten = values => values.join("").split("\n").map(s => s.trim())
    .filter(s => s && !enrich.test(s) && !/[\p{Cf}\p{Cs}]/u.test(s)).join("\n");
  return { text: flatten(parts[0]), secret: gm ? flatten(parts[1]) : "" };
}

function recipients() {
  return Array.from(game.users).filter(u => u.isGM === false && ID.test(u.id) &&
    !["default", "__proto__", "constructor", "prototype"].includes(u.id) && label(u.name, 100))
    .map(u => ({ id: u.id, name: label(u.name, 100) }));
}

// Monk's Enhanced Journal 14.02 persists some sheets as core "text" and
// changes the runtime type when opened. No dependency, sheet calls or flag writes.
const MEJ = "monks-enhanced-journal";
const DESCRIPTIONS = new Set(["journalentry", "person", "place", "poi", "organization", "quest", "event"]);

function enhanced(doc) {
  return doc?.flags?.[MEJ] !== undefined || String(doc?.type).startsWith(MEJ + ".") ||
    /monks-?enhanced-?journal/i.test(doc?.flags?.core?.sheetClass ?? "");
}

function journalView(gm) {
  const enabled = game.modules?.get(MEJ)?.active === true;
  let settings, defaults;
  try {
    if (enabled && (gm || game.settings.get(MEJ, "allow-player") === true)) {
      defaults = game.settings.settings?.get(MEJ + ".sheet-settings")?.default;
      settings = game.settings.get(MEJ, "sheet-settings");
    }
  } catch { /* Leave native pages available when plugin settings are unavailable. */ }

  return page => {
    const entry = page.parent;
    if (!enhanced(entry) && !enhanced(page)) return page.type === "text" ? "native" : undefined;
    const flags = page.flags?.[MEJ], parent = entry.flags?.[MEJ];
    // An ordinary adventure book created through the plugin's page picker
    // can have a parent pagetype of text, with no enhanced page at all.
    if (page.type === "text" && !enhanced(page) && parent?.pagetype === "text" &&
        !parent.type && !parent.subtype && !parent["sheet-settings"]) return "native";
    if (!settings || flags?.subtype || parent?.subtype || typeof page.text?.content !== "string" ||
        !page.text.content.trim()) return;

    let subtype;
    for (const raw of [page.type, flags?.type, flags?.pagetype, parent?.type, parent?.pagetype]) {
      if (raw == null || raw === "text") continue;
      if (typeof raw !== "string") return;
      const type = raw.startsWith(MEJ + ".") ? raw.slice(MEJ.length + 1) : raw;
      const normalized = ["base", "oldentry"].includes(type) ? "journalentry" : type;
      if (!DESCRIPTIONS.has(normalized) || (subtype && subtype !== normalized)) return;
      subtype = normalized;
    }
    if (!subtype) return;
    // Text-image sheets use "text" for their settings. A hidden description
    // at any level takes precedence, including for the GM's library.
    const keys = subtype === "journalentry" ? ["journalentry", "text"] : [subtype];
    const layers = [flags?.["sheet-settings"], parent?.["sheet-settings"],
      ...keys.flatMap(key => [defaults?.[key], settings[key]])];
    if (layers.some(layer => layer?.tabs?.description?.shown === false)) return;
    return subtype;
  };
}

function handouts(entry) {
  const { OBSERVER, OWNER } = CONST.DOCUMENT_OWNERSHIP_LEVELS;
  return entry?.getFlag?.(MODULE, MARK) === 2 && !enhanced(entry) &&
    !entry.pages.some(page => page.type !== "text" || enhanced(page)) &&
    entry.ownership?.default === OBSERVER &&
    Object.entries(entry.ownership).every(([id, value]) =>
      id === "default" || (value === OWNER && game.users.get(id)?.isGM === true));
}

// A native page with additional markup, restrictions, unknown recipients or
// manually customised permissions is read-only even inside our journal.
function managedAudience(page, players, eligible = handouts(page.parent)) {
  const { NONE, OBSERVER, OWNER } = CONST.DOCUMENT_OWNERSHIP_LEVELS;
  if (!eligible || page.getFlag?.(MODULE, MARK) !== 2 || page.type !== "text" ||
      typeof page.text?.content !== "string" || /<(?!\/?p>|br\s*\/?>)/i.test(page.text.content) ||
      enrich.test(page.text.content)) return null;
  const all = page.ownership?.default === OBSERVER;
  if (!all && page.ownership?.default !== NONE) return null;
  const ids = [];
  for (const [id, value] of Object.entries(page.ownership)) {
    if (id === "default" || (value === OWNER && game.users.get(id)?.isGM === true)) continue;
    if (all || value !== OBSERVER || !players.some(p => p.id === id)) return null;
    ids.push(id);
  }
  return all ? ["*"] : ids;
}

function version(doc, managed) {
  // Never hash secret content into a player's revision.
  return JSON.stringify([doc.uuid, doc._stats?.modifiedTime, doc.parent?._stats?.modifiedTime,
    managed ? [doc.name, doc.text.content, doc.ownership, doc.parent.ownership] : null]);
}

function mapPins(scene, allowed, gm) {
  const pins = [];
  if ((!gm && globalThis.canvas?.scene !== scene) || !scene.dimensions) return pins;
  const { sceneWidth, sceneHeight, sceneX, sceneY } = scene.dimensions;
  if (!(sceneWidth > 0 && sceneHeight > 0)) return pins;
  for (const note of scene.notes ?? []) {
    if (!gm && (note.hidden || note.object?.isVisible !== true || note.object.isFilteredOut)) continue;
    if (!ID.test(note.entryId ?? "") || !ID.test(note.pageId ?? "")) continue;
    const uuid = `JournalEntry.${note.entryId}.JournalEntryPage.${note.pageId}`;
    const x = (note.x - sceneX) / sceneWidth, y = (note.y - sceneY) / sceneHeight;
    if (allowed.has(uuid) && x >= 0 && x <= 1 && y >= 0 && y <= 1) pins.push({ uuid, x, y });
    if (pins.length === 512) break;
  }
  return pins;
}

async function inspect(gm, uuid) {
  const players = gm ? recipients().slice(0, 256) : [];
  const rows = new Map(), writable = new WeakMap();
  // For a single read inspect only its carrier and related records.
  const include = doc => !uuid || uuid === doc.uuid || uuid.startsWith(doc.uuid + ".");
  const map = uuid?.startsWith("Scene.");
  let truncated = false, bytes = 0;
  function add(doc, kind, parent = "", name = doc.name) {
    if (!permitted(doc, gm)) return;
    name = label(name);
    if (!name || enrich.test(name) || (kind === "item" && !gm && !identified(doc))) return;
    let audience = null;
    if (gm && kind === "journal") {
      if (!writable.has(doc.parent)) writable.set(doc.parent, handouts(doc.parent));
      audience = managedAudience(doc, players, writable.get(doc.parent));
    }
    const access = doc.testUserPermission(game.user, CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER) ? "owner" : "observer";
    const row = { uuid: doc.uuid, kind, name, parent, access, managed: !!audience,
      audience: audience ?? [], revision: "", links: [] };
    // Reserve room for revisions, links, player names and framing.
    if (!uuid) bytes += encoder.encode(JSON.stringify(row)).length + 98;
    if (!uuid && (bytes > SIZE - 131072 || rows.size >= 10000)) {
      truncated = true;
      return;
    }
    const record = { row, doc };
    rows.set(doc.uuid, record);
    return record;
  }
  function link(record, id) {
    if (record.row.links.length >= 512 || (!uuid && (bytes += id.length + 4) > SIZE - 131072)) {
      truncated = true;
      return;
    }
    record.row.links.push(id);
  }
  const view = journalView(gm);
  for (const entry of game.journal) {
    if ((!map && !include(entry)) || !permitted(entry, gm) || !label(entry.name) || enrich.test(entry.name)) continue;
    for (const page of entry.pages) {
      if (!map && !include(page)) continue;
      const subtype = view(page);
      if (!subtype) continue;
      const record = add(page, "journal", label(entry.name));
      if (record && subtype !== "native") record.row.subtype = subtype;
    }
  }
  for (const actor of game.actors) {
    if (!include(actor)) continue;
    const owner = add(actor, "actor");
    if (!owner) continue;
    for (const item of actor.items) {
      if (uuid && uuid !== actor.uuid && !include(item)) continue;
      const child = add(item, "item", owner.row.name);
      if (child) {
        link(child, actor.uuid);
        link(owner, item.uuid);
      }
    }
  }
  for (const item of game.items) if (include(item)) add(item, "item");
  for (const scene of game.scenes) {
    if (!include(scene)) continue;
    const record = add(scene, "scene", "", !gm && scene.navName ? scene.navName : scene.name);
    if (!record) continue;
    record.pins = mapPins(scene, rows, gm);
    for (const id of new Set(record.pins.map(pin => pin.uuid))) link(record, id);
  }
  if (uuid) {
    const record = rows.get(uuid);
    if (!record) return fail("denied");
    const { row, doc, pins } = record;
    const body = row.kind === "journal" ? journalBody(doc.text?.content, gm && !row.subtype) :
      { text: row.links.map(id => rows.get(id).row.name).join("\n"), secret: "" };
    row.revision = await digest(version(doc, row.managed));
    return { op: "read", doc: { ...row, ...body, ...(pins ? { pins } : {}) } };
  }
  const docs = Array.from(rows.values());
  for (let offset = 0; offset < docs.length; offset += 128) {
    await Promise.all(docs.slice(offset, offset + 128).map(async ({ row, doc }) => {
      row.revision = await digest(version(doc, row.managed));
    }));
  }
  return { op: "list", world: game.world.id, user: game.user.id, name: label(game.user.name, 100) || game.user.id,
    gm, players, docs: docs.map(r => r.row), truncated };
}

function audienceText(ids, players) {
  if (!Array.isArray(ids) || ids.length > 256 || new Set(ids).size !== ids.length) return;
  if (!ids.length) return "GM only";
  if (ids.length === 1 && ids[0] === "*") return "All players, including future players";
  const selected = ids.map(id => players.find(p => p.id === id));
  if (selected.every(Boolean)) return selected.map(p => `${p.name} (${p.id})`).join(", ");
}

function review(request, previous, recipients, signal) {
  return new Promise(resolve => {
    const dialog = new foundry.applications.api.DialogV2({
      window: { title: "Power Word Quill · Review journal publication" }, modal: true,
      position: { width: 560 },
      content: `<p>${previous ? "Replace " + escape(previous) : "Create a new handout"} in ${escape(game.world.id)}?</p>
        <p><strong>Visible to</strong> ${escape(recipients)}</p>
        <hr><h3>${escape(request.name)}</h3>
        <div style="white-space:pre-wrap;overflow-wrap:anywhere;max-height:40vh;overflow:auto">${escape(request.text)}</div>`,
      buttons: [
        { action: "reject", label: "Reject", default: true, callback: () => finish(false) },
        { action: "publish", label: "Publish", callback: () => finish(true) }
      ]
    });
    const timeout = setTimeout(cancel, 90000);
    function finish(approved) {
      clearTimeout(timeout);
      signal.removeEventListener("abort", cancel);
      resolve(approved);
    }
    function cancel() {
      finish(false);
      void dialog.close();
    }
    dialog.addEventListener("close", () => finish(false), { once: true });
    signal.addEventListener("abort", cancel, { once: true });
    Promise.resolve(dialog.render({ force: true })).catch(() => finish(false));
  });
}

function target(uuid, players) {
  const [type, id, embedded, pageId, extra] = uuid.split(".");
  if (type !== "JournalEntry" || embedded !== "JournalEntryPage" || extra !== undefined) return;
  const entry = game.journal.get(id), page = entry?.pages.get(pageId);
  if (page?.uuid === uuid && permitted(entry, true) && permitted(page, true) &&
      managedAudience(page, players) && page.canUserModify(game.user, "update")) return page;
}

async function publish(request, active, signal) {
  if (!fullGM()) return fail("denied");
  const { uuid, revision, name, text, audience } = request;
  if (typeof uuid !== "string" || typeof revision !== "string" || !!uuid !== !!revision ||
      !name || label(name) !== name || enrich.test(name) || typeof text !== "string" ||
      !text.trim() || Array.from(text).length > 32768 || enrich.test(text) ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\p{Cf}\p{Cs}]/u.test(text)) return fail("invalid");
  const players = recipients();
  const names = audienceText(audience, players);
  if (!names) return fail("denied");
  let snapshot, previous;
  if (uuid) {
    const page = target(uuid, players);
    if (!page) return fail("denied");
    previous = page.name;
    snapshot = version(page, true);
    if (await digest(snapshot) !== revision) return fail("conflict");
  }
  if (!active() || !fullGM()) return fail("denied");
  const approved = await review(request, previous, names, signal);
  if (!approved) return fail("rejected");
  if (!active() || !fullGM() || names !== audienceText(audience, recipients())) return fail("conflict");

  const { NONE, OBSERVER } = CONST.DOCUMENT_OWNERSHIP_LEVELS;
  const ownership = { default: audience[0] === "*" ? OBSERVER : NONE };
  if (audience[0] !== "*") for (const id of audience) ownership[id] = OBSERVER;
  const flags = { [MODULE]: { [MARK]: 2 } };
  const content = "<p>" + escape(text).replace(/\r\n?|\n/g, "<br>") + "</p>";
  const data = { name, ownership, text: { content, format: CONST.JOURNAL_ENTRY_PAGE_FORMATS.HTML } };
  let result;
  if (uuid) {
    // No awaits between the final permission / revision check and dispatch.
    const page = target(uuid, recipients());
    if (!page || version(page, true) !== snapshot) return fail("conflict");
    // Foundry merges ownership maps. Explicitly delete previous grants.
    for (const id of Object.keys(page.ownership)) {
      if (!Object.hasOwn(ownership, id)) ownership["-=" + id] = null;
    }
    result = await page.update(data);
  } else {
    const entry = Array.from(game.journal).find(e => handouts(e) && e.canUserModify(game.user, "update"));
    const page = { type: "text", ...data, flags };
    if (entry) [result] = await entry.createEmbeddedDocuments("JournalEntryPage", [page]);
    else {
      const created = await foundry.documents.JournalEntry.create({
        name: "Power Word Quill", ownership: { default: OBSERVER }, flags, pages: [page]
      });
      result = created?.pages?.contents?.[0];
    }
  }
  if (!result?.uuid || !fullGM() || signal.aborted) return fail("unavailable");
  return { op: "published", uuid: result.uuid, revision: await digest(version(result, true)) };
}

// Browser session IDs are scoped to this relay socket. An earlier async
// review, read or list can never respond to a replacement desktop.
export class Library {
  constructor(socket, gm, verifier) {
    this.socket = socket;
    this.gm = gm;
    this.verifier = verifier;
    this.user = game.user.id;
    this.world = game.world.id;
    this.epoch = 0;
    this.lastVisibility = this.visibility();
  }

  valid() {
    return this.socket.readyState === WebSocket.OPEN && this.user === game.user.id &&
      this.world === game.world.id && game.user.active === true &&
      (this.gm ? fullGM() : game.user.isGM === false &&
        game.user.getFlag(MODULE, "verifier") === this.verifier && !!game.users.activeGM);
  }

  close() {
    this.current?.abort();
    this.current = this.session = undefined;
    clearTimeout(this.refresh);
    this.refresh = undefined;
  }

  visibility() {
    if (this.gm) return "";
    const scene = globalThis.canvas?.scene;
    return Array.from(scene?.notes ?? []).filter(n => !n.hidden && n.object?.isVisible && !n.object.isFilteredOut)
      .map(n => n.uuid).join(",");
  }

  checkVisibility() {
    if (!this.session || this.gm) return;
    const state = this.visibility();
    if (state === this.lastVisibility) return;
    this.lastVisibility = state;
    this.invalidate();
  }

  invalidate() {
    if (!this.valid()) return this.socket.close();
    if (!this.session) return;
    this.epoch++;
    // Coalesce embedded-document and canvas changes in one Foundry update.
    if (this.refresh) return;
    this.refresh = setTimeout(() => {
      this.refresh = undefined;
      if (this.session && this.valid()) this.send({ invalidate: true });
    }, 100);
  }

  send(payload) {
    this.socket.send(JSON.stringify({ library: 2, session: this.session, ...payload }));
  }

  async handle({ session, request, close }) {
    if (!this.valid()) return this.socket.close();
    if (close) {
      if (session === this.session) this.close();
      return;
    }
    if (!session || this.current || !request) return this.socket.close();
    this.session = session;
    this.current = new AbortController();
    const signal = this.current.signal, epoch = this.epoch;
    const active = () => !signal.aborted && this.valid();
    let response;
    try {
      if (request.op === "publish" && this.gm) response = await publish(request, active, signal);
      else if (request.op === "list" || (request.op === "read" && UUID.test(request.uuid))) {
        response = await inspect(this.gm, request.uuid);
        if (!active() || this.epoch !== epoch) response = fail("denied");
      } else response = fail("denied");
    } catch {
      response = fail("unavailable");
    }
    if (signal.aborted) return;
    if (!this.valid()) return this.socket.close();
    this.current = undefined;
    let encoded = JSON.stringify(response);
    if (encoder.encode(encoded).length > SIZE) encoded = JSON.stringify(fail("unavailable"));
    // The v1 module socket has a 64 KiB limit, including JSON escaping.
    for (let offset = 0; offset < encoded.length;) {
      let end = Math.min(encoded.length, offset + 8192);
      if (/[\ud800-\udbff]/.test(encoded[end - 1])) --end;
      this.send({ chunk: encoded.slice(offset, end), last: end === encoded.length });
      offset = end;
    }
  }
}
