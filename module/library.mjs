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

const blockTags = new Set("P DIV H1 H2 H3 H4 H5 H6 BR UL OL LI BLOCKQUOTE HR TABLE THEAD TBODY TFOOT TR TH TD PRE SECTION".split(" "));
const inlineTags = new Set("STRONG B I EM U S STRIKE DEL SUP SUB CODE SPAN A".split(" "));
const marks = { STRONG: "bold", B: "bold", I: "italic", EM: "italic", U: "underline",
  S: "strike", STRIKE: "strike", DEL: "strike", CODE: "code", PRE: "code" };
const linkAttrs = new Set("href target rel title data-uuid data-type data-id data-pack data-anchor data-link data-tooltip-text draggable".split(" "));
const tableTags = new Set("TABLE TR TH TD".split(" "));
const dimensions = /^(?:width|height|font-size):\s*[1-9]\d*(?:\.\d+)?(?:px|pt|em|rem|%)$/;
const colour = /^color:\s*(?:#[a-f\d]{3}(?:[a-f\d]{3})?|rgb\([0-9, ]+\))$/;

// Work with stored markup only. Unknown CSS, plugin wrappers and visibility
// attributes can denote private content. Never run a sheet or enrich the HTML.
function formatting(node, secret) {
  const style = {}, mark = marks[node.tagName];
  if (mark) style[mark] = true;
  for (const attr of node.getAttributeNames()) {
    if (["id", "start", "colspan", "rowspan"].includes(attr)) continue;
    if (node.tagName === "A" && linkAttrs.has(attr)) continue;
    if (tableTags.has(node.tagName) && ["border", "scope", "colwidth", "data-colwidth", "cellspacing", "cellpadding"].includes(attr)) continue;
    if (attr === "class" && (secret || (node.tagName === "A" &&
        node.getAttribute("class").trim() === "content-link"))) continue;
    if (attr !== "style") return;
    for (const css of node.getAttribute("style").toLowerCase().split(";")) {
      const rule = css.trim();
      if (!rule) continue;
      if (/^font-weight:\s*(?:bold|[6-9]00)$/.test(rule)) style.bold = true;
      else if (/^font-style:\s*(?:italic|oblique)$/.test(rule)) style.italic = true;
      else if (/^text-decoration:\s*underline$/.test(rule)) style.underline = true;
      else if (/^text-decoration:\s*line-through$/.test(rule)) style.strike = true;
      else if (!(dimensions.test(rule) || colour.test(rule) || /^text-align:\s*(?:left|right|center|justify)$/.test(rule) ||
          (tableTags.has(node.tagName) && /^border-collapse:\s*(?:collapse|separate)$/.test(rule)))) return;
    }
  }
  return style;
}

function webLink(value) {
  if (!value || value.length > 2048 || !/^https:\/\//i.test(value) ||
      /[\s\\<>?\p{Cc}\p{Cf}]/u.test(value) || enrich.test(value)) return;
  try {
    const url = new URL(value);
    if (url.username || url.password || url.port === "0" || url.href.length > 2048 || enrich.test(url.href) ||
        !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(url.hostname) ||
        /\.(?:localhost|local|lan|internal)$/.test(url.hostname)) return;
    return url.href;
  } catch { return; }
}

// A label from the visible text is sufficient for a compendium link. Never
// query a pack or disclose its identifier. World targets need their own grant.
function documentLink(id, resolve) {
  if (id?.startsWith("Compendium.")) return { link: true };
  const target = id.split("#", 1)[0];
  if (UUID.test(target)) return resolve(target);
}

// Inert templates never join the live DOM or fetch assets. Derive both the
// plain projection and the optional bounded layout from the same visible runs.
export function journalBody(content, gm, rich = false, resolve = () => undefined) {
  if (!content || typeof content !== "string" || content.length > SIZE) return { text: "", secret: "" };
  const template = document.createElement("template");
  template.innerHTML = content;
  const parts = [[], []], blocks = [];
  let runs = [], count = 0;
  function add(block) {
    if (blocks.length >= 2048) rich = false;
    if (rich) blocks.push(block);
  }
  function flush(ctx) {
    const line = runs;
    runs = [];
    const text = line.map(run => run.text).join("").trim();
    if (!text || enrich.test(text) || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(text)) return;
    parts[+ctx.secret].push(text);
    if (ctx.secret || !rich) return;
    line.at(-1).text = line.at(-1).text.trimEnd();
    if (!line.at(-1).text) line.pop();
    count += line.length;
    if (line.length > 1024 || count > 16384) rich = false;
    if (ctx.cell) {
      if (ctx.cell.runs.length + line.length > 1024) rich = false;
      if (!rich) return;
      if (ctx.cell.runs.length) line[0].text = "\n" + line[0].text;
      ctx.cell.runs.push(...line);
    } else add({ ...ctx.block, runs: line });
  }
  function append(value, style) {
    const text = !runs.length || runs.at(-1).text.endsWith(" ") ? value.trimStart() : value;
    if (text) runs.push({ text, ...style });
  }
  function inline(raw, ctx) {
    const text = raw.replace(/\s+/gu, " ");
    // Remove complete rolls and unsupported enrichers without dropping the
    // paragraph around them. Malformed or split syntax still fails closed.
    const tokens = /@(\w[\w.:-]*)\s*\[((?:[^\[\]]|\[[^\[\]]*\])*)\](?:\{([^{}]*)\})?|\[\[(?:[^\[\]]|\[[^\[\]]*\])*\]\](?:\{[^{}]*\})?/gu;
    let offset = 0;
    for (const match of text.matchAll(tokens)) {
      append(text.slice(offset, match.index), ctx.style);
      offset = match.index + match[0].length;
      if (match[1] !== "UUID" || ctx.secret || ctx.style.uuid || ctx.style.href || ctx.style.link) continue;
      const dest = documentLink(match[2], resolve);
      if (!dest) continue;
      const { name, ...link } = dest;
      const title = match[3]?.trim() || name;
      if (title) append(title, { ...ctx.style, ...link });
    }
    append(text.slice(offset), ctx.style);
  }
  function visit(node, ctx, depth) {
    if (depth > 64) return;
    if (node.nodeType === 3) {
      if (depth && !ctx.style.code) return inline(node.textContent, ctx);
      const lines = node.textContent.split(/\r\n?|\n/);
      for (const [i, line] of lines.entries()) {
        if (i) flush(ctx);
        inline(line, ctx);
      }
      return;
    }
    const tag = node.tagName, block = blockTags.has(tag);
    if (!block && !inlineTags.has(tag)) return;
    const secret = tag === "SECTION" && node.classList.contains("secret");
    if (secret && !gm) return;
    const style = formatting(node, secret);
    if (!style) return;
    if (block) flush(ctx);
    const next = { ...ctx, secret: ctx.secret || secret, style: { ...ctx.style, ...style } };
    if (tag === "A") {
      const id = node.getAttribute("data-uuid"), pack = node.getAttribute("data-pack");
      if (id || pack) {
        const dest = !next.secret && (id ? documentLink(id, resolve) : { link: true });
        if (!dest) return;
        if (dest.uuid) next.style.uuid = dest.uuid;
        else next.style.link = true;
      } else {
        const href = webLink(node.getAttribute("href"));
        if (!href) return;
        next.style.href = href;
      }
    } else if (/^H[1-6]$/.test(tag)) next.block = { kind: "heading", level: Number(tag[1]) };
    else if (tag === "BLOCKQUOTE") next.block = { kind: "quote" };
    else if (tag === "HR" && !next.secret && !next.cell) add({ kind: "rule" });
    else if (tag === "UL" || tag === "OL") {
      const start = Number(node.getAttribute("start"));
      next.list = { ordered: tag === "OL", level: Math.min(6, (ctx.list?.level ?? -1) + 1),
        number: Number.isInteger(start) && start > 0 && start <= 100000 ? start : 1 };
    } else if (tag === "LI") {
      next.block = ctx.list?.ordered ? { kind: "number", level: ctx.list.level, number: Math.min(100000, ctx.list.number++) } :
        { kind: "bullet", level: ctx.list?.level ?? 0 };
    } else if (tag === "TABLE" && !next.secret && !next.cell) next.rows = [];
    else if (tag === "TR" && ctx.rows && !ctx.cell && !ctx.secret) next.row = [];
    else if ((tag === "TH" || tag === "TD") && ctx.row && !ctx.cell && !ctx.secret) {
      next.cell = tag === "TH" ? { header: true, runs: [] } : { runs: [] };
      if (ctx.row.length >= 24) rich = false;
      if (rich) ctx.row.push(next.cell);
    }
    for (const child of node.childNodes) visit(child, next, depth + 1);
    if (block) flush(next);
    if (tag === "TR" && next.row !== ctx.row && next.row?.length) {
      if (next.rows.length >= 256) rich = false;
      if (rich) next.rows.push(next.row);
    }
    if (tag === "TABLE" && !next.cell && next.rows?.length) add({ kind: "table", rows: next.rows });
  }
  const root = { secret: false, style: {}, block: { kind: "paragraph" } };
  for (const child of template.content.childNodes) visit(child, root, 0);
  flush(root);
  return { text: parts[0].join("\n"), secret: parts[1].join("\n"), ...(rich && blocks.length ? { blocks } : {}) };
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

// Keep this the same gate for listing, direct reads and inline link resolution.
function readableName(doc, gm, kind, name = doc?.name) {
  if (!permitted(doc, gm) || (kind === "item" && !gm && !identified(doc))) return;
  const title = label(name);
  if (title && !enrich.test(title)) return title;
}

function resolveLink(uuid, gm, view) {
  const [type, id, child, childId] = uuid.split(".");
  // Direct collection lookups only. Never follow an arbitrary Foundry UUID.
  const find = (docs, key) => docs.get ? docs.get(key) : docs.find(d => d.id === key);
  const target = (doc, kind, name) => {
    if (doc?.uuid !== uuid) return;
    const title = readableName(doc, gm, kind, name);
    if (title) return { uuid, name: title };
  };
  if (type === "Actor") {
    const actor = find(game.actors, id);
    if (!child) return target(actor, "actor");
    if (child === "Item" && readableName(actor, gm, "actor")) return target(find(actor.items, childId), "item");
  } else if (type === "JournalEntry") {
    const entry = find(game.journal, id);
    const name = readableName(entry, gm, "journal");
    if (!name) return;
    if (!child) {
      // The desktop lists pages, not journal containers.
      const page = entry.pages.find(p => view(p) && readableName(p, gm, "journal"));
      if (page) return { uuid: page.uuid, name };
      return;
    }
    if (child !== "JournalEntryPage") return;
    const page = find(entry.pages, childId);
    if (page && view(page)) return target(page, "journal");
  } else if (type === "Item" && !child) return target(find(game.items, id), "item");
  else if (type === "Scene" && !child) {
    const scene = find(game.scenes, id);
    return target(scene, "scene", !gm && scene?.navName ? scene.navName : scene?.name);
  }
}

function itemBody(item, resolve) {
  const system = item.system ?? {};
  const description = typeof system.description === "string" ? system.description : system.description?.value;
  const body = journalBody(description, false, true, resolve);
  // Use only public, recognizable display values. Do not stringify system
  // objects, alternate descriptions, rules, GM notes, formulas or flags.
  const details = [];
  const scalar = field => field?.value ?? field;
  const numeric = value => Number.isFinite(value) && value >= 0;
  function detail(title, value) {
    const text = label(numeric(value) ? String(value) : value, 320);
    if (text && !enrich.test(text)) details.push({ label: title, value: text });
  }
  detail("Type", item.type);
  detail("Level", scalar(system.level));
  detail("Rarity", scalar(system.rarity) ?? system.traits?.rarity);
  detail("Category", scalar(system.category));
  const traits = scalar(system.traits);
  if (Array.isArray(traits)) detail("Traits", traits.slice(0, 24).map(t => label(t, 80)).filter(Boolean).join(", "));
  detail("Quantity", scalar(system.quantity));
  detail("Usage", scalar(system.usage));
  detail("Bulk", scalar(system.bulk));
  const weight = scalar(system.weight);
  if (numeric(weight)) detail("Weight", [weight, label(system.weight?.units, 20)].join(" "));
  const price = scalar(system.price);
  if (numeric(price)) detail("Price", [price, label(system.price?.denomination, 20)].join(" "));
  else detail("Price", ["pp", "gp", "ep", "sp", "cp"].filter(k => numeric(price?.[k]) && price[k] > 0)
    .map(k => price[k] + " " + k).join(", "));
  if (details.length) body.details = details;
  return body;
}

async function inspect(gm, uuid, rich = false, revision = (doc, managed) => digest(version(doc, managed))) {
  const players = gm ? recipients().slice(0, 256) : [];
  const rows = new Map(), writable = new WeakMap();
  // For a single read inspect only its carrier and related records.
  const include = doc => !uuid || uuid === doc.uuid || uuid.startsWith(doc.uuid + ".");
  const map = uuid?.startsWith("Scene.");
  let truncated = false, bytes = 0;
  function add(doc, kind, parent = "", name = doc.name) {
    name = readableName(doc, gm, kind, name);
    if (!name) return;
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
    // Reuse a checked target only during this synchronous read.
    const targets = new Map();
    const resolve = id => {
      if (!targets.has(id)) targets.set(id, resolveLink(id, gm, view));
      return targets.get(id);
    };
    let body;
    if (row.kind === "journal") body = journalBody(doc.text?.content, gm && !row.subtype, rich, resolve);
    else if (rich && row.kind === "item" && identified(doc)) body = itemBody(doc, resolve);
    else body = { text: row.links.map(id => rows.get(id).row.name).join("\n"), secret: "" };
    row.revision = await revision(doc, row.managed);
    return { op: "read", doc: { ...row, ...body, ...(pins ? { pins } : {}) } };
  }
  const docs = Array.from(rows.values());
  for (let offset = 0; offset < docs.length; offset += 128) {
    await Promise.all(docs.slice(offset, offset + 128).map(async ({ row, doc }) => {
      row.revision = await revision(doc, row.managed);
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
  constructor(socket, gm, verifier, observe) {
    this.socket = socket;
    this.gm = gm;
    this.verifier = verifier;
    this.user = game.user.id;
    this.world = game.world.id;
    this.observe = observe;
    this.epoch = 0;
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
    this.stopObserving?.();
    this.stopObserving = this.revisions = this.lastVisibility = undefined;
    this.pendingVisibility = false;
    clearTimeout(this.refresh);
    this.refresh = undefined;
  }

  visibility() {
    if (this.gm) return "";
    const scene = globalThis.canvas?.scene;
    const visible = [];
    for (const n of scene?.notes ?? []) {
      if (n.hidden || !n.entryId || !n.pageId) continue;
      const pin = n.object;
      if (pin?.isVisible === true && !pin.isFilteredOut) visible.push(n.uuid);
    }
    return visible.join(",");
  }

  checkVisibility() {
    if (!this.session || this.gm) return;
    // sightRefresh can fire every frame. Only inspect pins once per burst,
    // or before returning a snapshot that might now contain hidden pins.
    this.pendingVisibility = true;
    this.scheduleRefresh();
  }

  flushVisibility() {
    if (!this.pendingVisibility) return;
    this.pendingVisibility = false;
    const state = this.visibility();
    if (state === this.lastVisibility) return;
    this.lastVisibility = state;
    this.epoch++;
  }

  invalidate() {
    if (!this.valid()) return this.socket.close();
    if (!this.session) return;
    this.epoch++;
    this.scheduleRefresh();
  }

  scheduleRefresh() {
    // Coalesce embedded-document and canvas changes in one Foundry update.
    if (this.refresh) return;
    this.refresh = setTimeout(() => {
      this.refresh = undefined;
      if (!this.session) return;
      if (!this.valid()) return this.socket.close();
      this.flushVisibility();
      if (this.sentEpoch === this.epoch) return;
      this.sentEpoch = this.epoch;
      this.send({ invalidate: true });
    }, 100);
  }

  // Rebuild access and metadata on every request. Reuse only hashes of the
  // exact non-content revision input. Never cache handout text or ownership.
  async revision(doc, managed) {
    const input = version(doc, managed);
    if (managed) return digest(input);
    const revisions = this.revisions;
    const cached = revisions.get(doc);
    if (cached?.input === input) return cached.hash;
    const hash = await digest(input);
    revisions.set(doc, { input, hash });
    return hash;
  }

  send(payload) {
    this.socket.send(JSON.stringify({ library: 2, session: this.session, ...payload }));
  }

  async handle({ session, request, close, rich }) {
    if (!this.valid()) return this.socket.close();
    if (close) {
      if (session === this.session) this.close();
      return;
    }
    if (!session || this.current || !request || (this.session && this.session !== session)) return this.socket.close();
    if (!this.session) {
      this.session = session;
      this.revisions = new WeakMap();
      this.sentEpoch = this.epoch;
      this.lastVisibility = this.visibility();
      this.stopObserving = this.observe?.(this);
    }
    this.current = new AbortController();
    const signal = this.current.signal, epoch = this.epoch;
    const active = () => !signal.aborted && this.valid();
    let response;
    try {
      if (request.op === "publish" && this.gm) response = await publish(request, active, signal);
      else if (request.op === "list" || (request.op === "read" && UUID.test(request.uuid))) {
        response = await inspect(this.gm, request.uuid, rich === 1, (doc, managed) => {
          if (signal.aborted || this.epoch !== epoch) throw Error();
          return this.revision(doc, managed);
        });
        if (signal.aborted) return;
        this.flushVisibility();
        if (!active() || this.epoch !== epoch) response = fail("denied");
      } else response = fail("denied");
    } catch {
      response = fail(this.epoch !== epoch ? "denied" : "unavailable");
    }
    if (signal.aborted) return;
    if (!this.valid()) return this.socket.close();
    this.current = undefined;
    let encoded = JSON.stringify(response);
    if (encoder.encode(encoded).length > SIZE) {
      if (response.doc?.blocks) {
        delete response.doc.blocks;
        encoded = JSON.stringify(response);
      }
      if (encoder.encode(encoded).length > SIZE) encoded = JSON.stringify(fail("unavailable"));
    }
    // The v1 module socket has a 64 KiB limit, including JSON escaping.
    for (let offset = 0; offset < encoded.length;) {
      let end = Math.min(encoded.length, offset + 8192);
      if (/[\ud800-\udbff]/.test(encoded[end - 1])) --end;
      this.send({ chunk: encoded.slice(offset, end), last: end === encoded.length });
      offset = end;
    }
  }
}
