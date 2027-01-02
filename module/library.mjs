import { EXPORTS, currentFolder, exportFolder, inFolder } from "./exports.mjs";
// Opt-in requests run on the paired user's Foundry client. A GM's projection
// and journal review never transit a player's socket or the chat feed.
import { createWizard, FREE_ACTION, REACTION } from "./wizard.mjs";
import { clean } from "./events.mjs";
import { inspectPack, packLink, packList } from "./packs.mjs";

// Share the inert formatter, title checks and world link permissions with
// the read-only pack projection.
export { enrich, identified, itemBody, journalView, label, resolveLink };

const MODULE = "power-word-quill-connector";
const MARK = "pwqHandout";
const ID = /^[a-zA-Z0-9_-]{1,64}$/;
const UUID = /^(?:Actor|Item|Scene|JournalEntry)\.[a-zA-Z0-9_-]{1,64}(?:\.(?:Item|JournalEntryPage)\.[a-zA-Z0-9_-]{1,64})?$/;
const SIZE = 4 * 1024 * 1024;
const LIST_BYTES = SIZE - 131072;
const SYNC_BYTES = LIST_BYTES - 65536; // room for the pack directory
const LIST_ROWS = 10000;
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

// V14 orders categories first, then pages within each category. Unknown
// categories go last with uncategorised pages. Never transmit category names.
export function bookOrder(entry) {
  const ranks = new Map(Array.from(entry.categories ?? [])
    .sort((a, b) => (a.sort ?? 0) - (b.sort ?? 0))
    .map((category, i) => [category.id, i]));
  return (a, b) => (ranks.get(a.category) ?? ranks.size) - (ranks.get(b.category) ?? ranks.size)
    || (a.sort ?? 0) - (b.sort ?? 0);
}

// Both callers also require live visibility and testUserPermission for the
// entry and the page. Show Players alone must never grant permanent access.
export function permanentObserver(doc) {
  const { OBSERVER, INHERIT } = CONST.DOCUMENT_OWNERSHIP_LEVELS;
  const level = doc.getUserLevel?.(game.user);
  if (doc.documentName !== "JournalEntryPage") return level >= OBSERVER;
  const own = doc.ownership?.[game.user.id] ?? doc.ownership?.default;
  if (INHERIT === undefined || own !== INHERIT) return own >= OBSERVER && level >= OBSERVER;
  const parent = doc.parent;
  return (level === INHERIT || level >= OBSERVER) && parent?.documentName === "JournalEntry" &&
    doc.uuid === `${parent.uuid}.JournalEntryPage.${doc.id}` &&
    parent.getUserLevel?.(game.user) >= OBSERVER;
}

function permitted(doc, gm) {
  const { OBSERVER } = CONST.DOCUMENT_OWNERSHIP_LEVELS;
  if (!doc || !UUID.test(doc.uuid) || doc.inCompendium || doc.isToken ||
      doc.visible === false || !doc.testUserPermission?.(game.user, OBSERVER)) return false;
  return gm || permanentObserver(doc);
}

function identified(item) {
  // Systems without identification are supported. A present but unrecognised
  // identification state cannot disclose a title or detail to an observer.
  const known = item.system?.identified;
  return (item.isIdentified === undefined || item.isIdentified === true) &&
    (known === undefined || known === true || known?.value === true) &&
    (item.system?.identification === undefined || item.system.identification?.status === "identified");
}

const blockTags = new Set("P DIV H1 H2 H3 H4 H5 H6 BR UL OL LI BLOCKQUOTE HR TABLE THEAD TBODY TFOOT TR TH TD PRE SECTION FIGURE FIGCAPTION CAPTION DL DT DD".split(" "));
const inlineTags = new Set("STRONG B I EM U S STRIKE DEL SUP SUB CODE KBD MARK SPAN A".split(" "));
const marks = { STRONG: "bold", B: "bold", I: "italic", EM: "italic", U: "underline",
  S: "strike", STRIKE: "strike", DEL: "strike", CODE: "code", PRE: "code", KBD: "code",
  DT: "bold", MARK: "bold", FIGCAPTION: "italic", CAPTION: "italic" };
const linkAttrs = new Set("href target rel title data-uuid data-type data-id data-pack data-anchor data-link data-tooltip-text draggable".split(" "));
const tableTags = new Set("TABLE TR TH TD".split(" "));
const dimensions = /^(?:width|height|font-size):\s*[1-9]\d*(?:\.\d+)?(?:px|pt|em|rem|%)$/;
const colour = /^color:\s*(?:#[a-f\d]{3}(?:[a-f\d]{3})?|rgb\([0-9, ]+\))$/;

// Pasted document text often carries these on every paragraph and span.
// Accept simple layout values only. Never send CSS or load a named font.
function pastedLayout(rule) {
  if (/^line-height:\s*(?:normal|[1-9]\d*(?:\.\d+)?(?:px|pt|em|rem|%)?)$/.test(rule) ||
      /^margin-(?:top|bottom):\s*(?:0|\d+(?:\.\d+)?(?:px|pt|em|rem|%))$/.test(rule)) return true;
  if (!rule.startsWith("font-family:") || rule.length > 256) return false;
  return rule.slice("font-family:".length).split(",").every(name =>
    /^(?:[a-z][a-z0-9 -]*|"[a-z][a-z0-9 -]*"|'[a-z][a-z0-9 -]*')$/.test(name.trim()));
}

// Work with stored markup only. Unknown CSS, plugin wrappers and visibility
// attributes can denote private content. Never run a sheet or enrich the HTML.
function formatting(node, secret) {
  const style = {}, mark = marks[node.tagName];
  if (mark) style[mark] = true;
  for (const attr of node.getAttributeNames()) {
    if (["id", "start", "colspan", "rowspan"].includes(attr)) continue;
    if (attr === "dir" && /^(?:ltr|rtl|auto)$/i.test(node.getAttribute(attr))) continue;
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
      else if (!(dimensions.test(rule) || colour.test(rule) || pastedLayout(rule) || /^text-align:\s*(?:left|right|center|justify)$/.test(rule) ||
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

// Classic entity anchors and tokens sometimes carry a type and ID instead
// of a UUID. Only translate exact IDs of supported top-level world records.
// Never guess by name or reinterpret a pack ID as a world ID.
function classicLink(type, id) {
  if (["Actor", "Item", "Scene", "JournalEntry"].includes(type) &&
      typeof id === "string" && ID.test(id)) return type + "." + id;
}

// Keep an explicit label inert unless the reader has already opened that
// pack and the current index target is still readable. Never load a link.
function documentLink(id, resolve, page) {
  const target = id.split("#", 1)[0];
  // Limit relative lookups to siblings in this same world journal. A
  // synchronous Foundry lookup is only a hint, never a permission grant.
  if (page?.documentName === "JournalEntryPage" && !page.inCompendium &&
      /^\.(?:JournalEntryPage\.)?[a-zA-Z0-9_-]{1,64}$/.test(target)) {
    let sibling;
    try { sibling = foundry.utils?.fromUuidSync(target, { relative: page }); }
    catch { return; }
    if (sibling?.parent !== page.parent || sibling?.documentName !== "JournalEntryPage" ||
        !ID.test(sibling.id) || sibling.uuid !== page.parent.uuid + ".JournalEntryPage." + sibling.id) return;
    return resolve(sibling.uuid);
  }
  if (target.startsWith("Compendium.")) return resolve(target) ?? { link: true };
  if (UUID.test(target)) return resolve(target);
}

// Inert templates never join the live DOM or fetch assets. Derive both the
// plain projection and the optional bounded layout from the same visible runs.
export function journalBody(content, gm, rich = false, resolve = () => undefined, page) {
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
      // A snapshot has no resolver. A reference must not persist a target's
      // name after its own access is revoked independently of this page.
      if (!resolve || ctx.secret || ctx.style.uuid || ctx.style.href || ctx.style.link) continue;
      // Render a bare embed as a checked link. Never execute it, fetch its
      // assets, expand nested data or pass through its arguments.
      const id = match[1] === "UUID" || match[1] === "Embed" ? match[2] : classicLink(match[1], match[2]);
      if (!id || (match[1] === "Embed" && !UUID.test(id))) continue;
      const dest = documentLink(id, resolve, page);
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
      const pack = node.getAttribute("data-pack");
      const id = node.getAttribute("data-uuid") ||
        (!pack && classicLink(node.getAttribute("data-type"), node.getAttribute("data-id")));
      if (id || pack || node.getAttribute("data-id")) {
        if (pack && id && !id.startsWith("Compendium.")) return;
        const dest = resolve && !next.secret && (id ? documentLink(id, resolve, page) : pack && { link: true });
        if (!dest) return;
        if (dest.uuid) next.style.uuid = dest.uuid;
        else next.style.link = true;
      } else {
        const href = webLink(node.getAttribute("href"));
        if (!href) return;
        if (resolve) next.style.href = href;
      }
    } else if (/^H[1-6]$/.test(tag)) next.block = { kind: "heading", level: Number(tag[1]) };
    else if (tag === "BLOCKQUOTE" || tag === "DD") next.block = { kind: "quote" };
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

function enhancedSheet(doc) {
  return String(doc?.type).startsWith(MEJ + ".") ||
    /monks-?enhanced-?journal/i.test(doc?.flags?.core?.sheetClass ?? "");
}

function enhanced(doc) {
  return doc?.flags?.[MEJ] !== undefined || enhancedSheet(doc);
}

// Native text pages can retain this bookkeeping flag even without the
// module installed. This exception is for reading only, never handout edits.
function nativePage(page) {
  if (enhancedSheet(page)) return false;
  const flags = page.flags?.[MEJ];
  return flags === undefined || (page.type === "text" && flags?.appendix === false &&
    Object.keys(flags).length === 1 && Object.hasOwn(flags, "appendix"));
}

// An enhanced shop or encounter can contain a separate description tab.
// Project that one field to an active full GM only, never its module flags.
const GM_DESCRIPTIONS = new Set(["shop", "encounter"]);

const MEDIA = new Map([["image", "Image"], ["video", "Video"], ["pdf", "PDF"]]);

// Adventure Book uses a native page type on its parent as a creation hint.
// Never treat unknown Enhanced Journal settings or custom sheets as native.
function nativeBook(entry) {
  if (!enhanced(entry)) return true;
  const flags = entry.flags?.[MEJ];
  return flags && !enhancedSheet(entry) &&
    (flags.pagetype === "text" || MEDIA.has(flags.pagetype)) &&
    !flags.type && !flags.subtype && !flags["sheet-settings"];
}

// Never relay a media location, caption or unrelated rich text. References
// are inert, including in packs. A separate GM-only read can request artwork.
export function readPage(page, gm, rich, resolve) {
  if (page.type === "text" || !MEDIA.has(page.type)) {
    return journalBody(page.text?.content, gm, rich, resolve, page);
  }
  const text = MEDIA.get(page.type) + " page. Open in Foundry to view this media.";
  return { text, secret: "", ...(rich ? { blocks: [{ kind: "paragraph", runs: [{ text }] }] } : {}) };
}

function journalView(gm, live = true) {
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
    if (nativePage(page) && nativeBook(entry)) {
      return page.type === "text" ||
        (MEDIA.has(page.type) && typeof page.src === "string" && page.src.trim()) ? "native" : undefined;
    }
    const flags = page.flags?.[MEJ], parent = entry.flags?.[MEJ];
    if (!settings || flags?.subtype || parent?.subtype || typeof page.text?.content !== "string" ||
        !page.text.content.trim()) return;

    let subtype;
    for (const raw of [page.type, flags?.type, flags?.pagetype, parent?.type, parent?.pagetype]) {
      if (raw == null || raw === "text") continue;
      if (typeof raw !== "string") return;
      const type = raw.startsWith(MEJ + ".") ? raw.slice(MEJ.length + 1) : raw;
      const normalized = ["base", "oldentry"].includes(type) ? "journalentry" : type;
      if ((!DESCRIPTIONS.has(normalized) && !GM_DESCRIPTIONS.has(normalized)) ||
          (subtype && subtype !== normalized)) return;
      subtype = normalized;
    }
    if (!subtype) return;
    // Text-image sheets use "text" for their settings. A hidden description
    // at any level takes precedence, including for the GM's library.
    const keys = subtype === "journalentry" ? ["journalentry", "text"] : [subtype];
    const layers = [flags?.["sheet-settings"], parent?.["sheet-settings"],
      ...keys.flatMap(key => [defaults?.[key], settings[key]])];
    if (layers.some(layer => layer?.tabs?.description?.shown === false)) return;
    if (GM_DESCRIPTIONS.has(subtype)) {
      // Require the actual sheet definition, including a positive default.
      // Keep the standard enhanced-text wire format on older readers.
      if (!live || !gm || !fullGM() || defaults?.[subtype]?.tabs?.description?.shown !== true ||
          layers.some(layer => layer?.tabs?.description && layer.tabs.description.shown !== true)) return;
      return "journalentry";
    }
    return subtype;
  };
}

// Apply the same parent, page and sheet gates to the directory, links,
// map pins and local coverage. Never inspect the body of a denied page.
function readablePage(entry, page, gm) {
  return page && page.parent === entry && page.documentName === "JournalEntryPage" &&
    page.uuid === entry.uuid + ".JournalEntryPage." + page.id &&
    readableName(page, gm, "journal");
}

function worldPage(entry, page, gm, view) {
  if (readablePage(entry, page, gm)) return view(page);
}

// Run only on explicit disclosure in the configuration dialog. No names,
// identifiers, inaccessible counts, format guesses or other data go to PWQ.
export function journalCoverage() {
  const gm = fullGM();
  if (!gm && game.user.isGM) return;
  const view = journalView(gm);
  const counts = { journals: 0, text: 0, media: 0, enhanced: 0 };
  if (gm) counts.omitted = { missingMedia: 0, enhanced: 0, unsupported: 0 };
  for (const entry of game.journal) {
    if (!readableName(entry, gm, "journal")) continue;
    let visible = false;
    for (const page of entry.pages) {
      if (!readablePage(entry, page, gm)) continue;
      const subtype = view(page);
      if (!subtype) {
        // Explain only pages that passed both live permission checks. Never
        // report skipped sibling counts to players or disclose a media location.
        if (gm) {
          if (!nativePage(page) || !nativeBook(entry)) counts.omitted.enhanced++;
          else if (MEDIA.has(page.type)) counts.omitted.missingMedia++;
          else counts.omitted.unsupported++;
        }
        continue;
      }
      visible = true;
      if (subtype !== "native") counts.enhanced++;
      else if (MEDIA.has(page.type)) counts.media++;
      else counts.text++;
    }
    if (visible) counts.journals++;
  }
  return counts;
}

// Only native category titles attached to an authorised page are eligible.
// Never use an arbitrary category ID or expose an empty or hidden category.
function categoryTitle(page, gm) {
  const book = page.parent, id = page.category;
  if (typeof id !== "string" || !ID.test(id)) return;
  const category = book.categories?.get?.(id);
  if (!category || category.id !== id || category.parent !== book || category.visible === false ||
      (!gm && category.visible !== true)) return;
  const name = label(category.name);
  return name && !enrich.test(name) ? name : undefined;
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

function managedVersion(doc) {
  // Only the publishing GM sees this content-bound edit token.
  return JSON.stringify([doc.uuid, doc._stats?.modifiedTime, doc.parent?._stats?.modifiedTime,
    [doc.name, doc.text.content, doc.ownership, doc.parent.ownership]]);
}

// Level visibility may be narrower than GM status if a SceneManager is
// installed. Never use the unfiltered scene.levels collection as a grant.
function availableLevels(scene) {
  const permitted = scene.availableLevels;
  if (permitted === undefined) return;
  const levels = [];
  for (const level of permitted ?? []) {
    if (level?.parent !== scene || typeof level.id !== "string" || !ID.test(level.id) ||
        scene.levels?.get(level.id) !== level) continue;
    const name = label(level.name);
    levels.push({ id: level.id, name: name && !enrich.test(name) ? name : "#" + (levels.length + 1) });
    if (levels.length === 64) break;
  }
  return levels;
}

// A Note may point at the book rather than one page. An explicit page
// must resolve exactly, even if a different sibling is readable.
function pinTarget(note) {
  if (typeof note.entryId !== "string" || !ID.test(note.entryId)) return;
  const entry = "JournalEntry." + note.entryId;
  if (note.pageId == null || note.pageId === "") return entry;
  if (typeof note.pageId === "string" && ID.test(note.pageId)) {
    return entry + ".JournalEntryPage." + note.pageId;
  }
}

function mapPins(scene, destination, gm, levels) {
  const pins = [];
  if ((!gm && globalThis.canvas?.scene !== scene) || !scene.dimensions) return pins;
  const { sceneWidth, sceneHeight, sceneX, sceneY } = scene.dimensions;
  if (!(sceneWidth > 0 && sceneHeight > 0)) return pins;
  for (const note of scene.notes ?? []) {
    if (!gm && (note.hidden || note.object?.isVisible !== true || note.object.isFilteredOut)) continue;
    if (levels && note.levels != null &&
        !levels.some(({ id }) => note.levels.has?.(id) || note.levels.has?.(scene.levels.get(id)))) continue;
    const target = pinTarget(note);
    if (!target) continue;
    const x = (note.x - sceneX) / sceneWidth, y = (note.y - sceneY) / sceneHeight;
    if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) continue;
    const uuid = destination(target);
    if (uuid) pins.push({ uuid, x, y });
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

// Direct world collection lookups only. Never follow an arbitrary Foundry UUID.
const find = (docs, id) => docs.get ? docs.get(id) : docs.find(doc => doc.id === id);
const rootOf = uuid => uuid.split(".", 2).join(".");

function resolveLink(uuid, gm, view) {
  const [type, id, child, childId] = uuid.split(".");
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
      let page;
      const compare = bookOrder(entry);
      for (const candidate of entry.pages) {
        if ((!page || compare(candidate, page) < 0) && worldPage(entry, candidate, gm, view)) page = candidate;
      }
      if (page) return { uuid: page.uuid, name };
      return;
    }
    if (child !== "JournalEntryPage") return;
    const page = find(entry.pages, childId);
    if (worldPage(entry, page, gm, view)) return target(page, "journal");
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
  // Runtime display numbers only. A formula string (including a spell's
  // descriptive range) is not a numeric stat. Do not evaluate it.
  if (game.system?.id === "dnd5e") {
    const range = system.range;
    const unit = ["ft", "mi", "m", "km"].includes(range?.units) ? " " + range.units : "";
    if (numeric(range?.value) && range.value > 0) {
      const long = numeric(range.long) && range.long > range.value ? " / " + range.long : "";
      detail("Range", range.value + long + unit);
    }
    if (numeric(range?.reach) && range.reach > 0) detail("Reach", range.reach + unit);
    if (numeric(system.armor?.value) && system.armor.value > 0) detail("Armour class", system.armor.value);
    if (numeric(system.uses?.max) && system.uses.max > 0 && numeric(system.uses.spent) &&
        system.uses.spent <= system.uses.max) detail("Uses left", (system.uses.max - system.uses.spent) + " / " + system.uses.max);
  } else if (game.system?.id === "pf2e") {
    const { hardness, hp, actions } = system;
    if (numeric(hardness) && hardness > 0) detail("Hardness", hardness);
    if (numeric(hp?.value) && numeric(hp.max) && hp.max > 0) detail("Hit points", hp.value + " / " + hp.max);
    const kind = system.actionType?.value;
    if (kind === "free" && actions?.value === null) detail("Actions", FREE_ACTION);
    else if (kind === "reaction" && actions?.value === null) detail("Actions", REACTION);
    else if ((kind === "action" || kind === undefined) && [1, 2, 3].includes(actions?.value)) detail("Actions", actions.value);
    const bounded = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;
    if (item.type === "weapon") {
      const damage = system.damage;
      // Project a bounded display string from the numeric dice and a closed
      // die enum. Never export a source formula, note or persistent rider.
      if (bounded(damage?.dice, 1, 100) && ["d4", "d6", "d8", "d10", "d12"].includes(damage.die)) {
        const mod = bounded(damage.modifier, -100, 100) ? damage.modifier : 0;
        detail("Weapon dice", damage.dice + damage.die + (mod ? (mod < 0 ? " − " : " + ") + Math.abs(mod) : ""));
      }
      if (numeric(system.range) && system.range > 0) detail("Range increment", system.range + " ft");
      if (numeric(system.reload?.value)) detail("Reload", system.reload.value);
    }
    if (item.type === "armor" || item.type === "shield") {
      if (bounded(system.acBonus, 0, 100)) detail("AC bonus", system.acBonus);
      if (bounded(system.speedPenalty, -200, -1)) detail("Speed penalty", system.speedPenalty + " ft");
    }
    if (item.type === "armor") {
      if (bounded(system.dexCap, 0, 100)) detail("Dexterity cap", system.dexCap);
      if (bounded(system.strength, -10, 100)) detail("Strength", String(system.strength));
      if (bounded(system.checkPenalty, -100, -1)) detail("Check penalty", String(system.checkPenalty));
    }
    if (["armor","weapon"].includes(item.type) && bounded(system.runes?.potency, 1, 4))
      detail("Potency", system.runes.potency);
    if (item.type === "weapon" && bounded(system.runes?.striking, 1, 4)) detail("Striking", system.runes.striking);
    if (item.type === "armor" && bounded(system.runes?.resilient, 1, 4)) detail("Resilient", system.runes.resilient);
    if (item.type === "shield" && bounded(system.runes?.reinforcing, 1, 6)) detail("Reinforcing", system.runes.reinforcing);
  }
  if (details.length) body.details = details.slice(0, 24);
  return body;
}

function ownsActor(actor) {
  const { OWNER } = CONST.DOCUMENT_OWNERSHIP_LEVELS;
  return actor.getUserLevel?.(game.user) >= OWNER && actor.testUserPermission(game.user, OWNER);
}

// Never serialize arbitrary system properties or sheet HTML. Only expose
// numeric display fields from an owned actor on an explicit live read.
export function actorDetails(actor) {
  const s = actor.system ?? {}, a = s.attributes ?? {}, details = [];
  const number = field => {
    const n = field?.value ?? field?.mod ?? field;
    return Number.isFinite(n) ? n : undefined;
  };
  const add = (label, field, max) => {
    const n = number(field), limit = number(max);
    if (n !== undefined) details.push({ label, value: limit === undefined ? String(n) : n + " / " + limit });
  };
  add("Level", s.details?.level ?? s.level);
  add("Hit points", a.hp ?? s.hp, a.hp?.max ?? s.hp?.max);
  add("Temporary HP", a.hp?.temp);
  add("Armour class", a.ac ?? s.ac);
  const speeds = game.system?.id === "pf2e" ? s.movement?.speeds : undefined;
  add("Speed", speeds?.land ?? a.speed ?? a.movement?.walk);
  add("Initiative", a.initiative ?? a.init);
  add("Perception", s.perception ?? a.perception);
  for (const key of ["str", "dex", "con", "int", "wis", "cha"]) {
    const ability = s.abilities?.[key];
    add(key.toUpperCase() + (ability?.value == null && ability?.mod != null ? " mod" : ""), ability);
  }
  for (const key of ["fortitude", "reflex", "will"]) {
    add(key[0].toUpperCase() + key.slice(1), s.saves?.[key]);
  }
  if (game.system?.id === "dnd5e") {
    add("Proficiency", a.prof);
    add("Passive perception", s.skills?.prc?.passive);
    add("Spell save DC", a.spelldc);
    add("Passive insight", s.skills?.ins?.passive);
    add("Passive investigation", s.skills?.inv?.passive);
    for (const key of ["fly", "climb", "swim", "burrow"]) {
      const movement = a.movement?.[key];
      if (Number.isFinite(movement) && movement > 0) add(key[0].toUpperCase() + key.slice(1), movement);
    }
  } else if (game.system?.id === "pf2e") {
    add("Class DC", a.classDC);
    const focus = s.resources?.focus;
    if (Number.isFinite(focus?.max) && focus.max > 0) add("Focus", focus, focus.max);
    const hero = s.resources?.heroPoints;
    if (Number.isFinite(hero?.max) && hero.max > 0) add("Hero points", hero, hero.max);
    const metrics = [];
    const stat = (name, value, min = 0) => {
      if (Number.isInteger(value) && value >= min && value <= 10000) metrics.push([name, value]);
    };
    for (const key of ["fly","climb","swim","burrow"])
      stat(key[0].toUpperCase() + key.slice(1), speeds?.[key]?.value, 1);
    stat("Reach", a.reach?.base);
    stat("Hardness", a.hardness?.value, 1);
    if (a.shield?.hp?.max > 0) {
      stat("Shield HP", a.shield.hp.value);
      stat("Shield hardness", a.shield.hardness);
    }
    for (const key of ["dying","wounded","doomed"])
      stat(key[0].toUpperCase() + key.slice(1), a[key]?.value, 1);
    for (const key of ["athletics", "acrobatics", "stealth", "survival", "medicine", "diplomacy",
      "arcana", "crafting", "deception", "intimidation", "nature", "occultism", "performance", "religion", "society", "thievery"]) {
      const skill = s.skills?.[key];
      if (skill?.visible !== false && !skill?.lore) stat(key[0].toUpperCase() + key.slice(1), skill?.mod, -100);
    }
    // Dense character sheets must fit the 24-row wire budget. Retain the
    // original one-stat rows on smaller sheets and group up to six otherwise.
    if (metrics.length + details.length <= 24) {
      for (const [key, value] of metrics) add(key, value);
    } else {
      for (let i = 0; i < metrics.length; i += 6) {
        const value = metrics.slice(i, i + 6).map(([key, n]) => key + " " + n).join(" · ");
        details.push({label:"Statistics " + (1 + i / 6), value});
      }
    }
  }
  return details.slice(0, 24);
}

// Render only the requested background. Do not change the viewed level on
// the canvas. No player receives artwork, even with access to a scene.
function thumbnailPng(uri) {
  const prefix = "data:image/png;base64,";
  if (!uri?.startsWith(prefix)) return;
  const png = uri.slice(prefix.length);
  if (png.length <= 699052 && /^iVBORw0KGgo[A-Za-z0-9+/]+=*$/.test(png) && atob(png).length <= 524288) return png;
}

// A fixed world asset root only. No external hosts, credentials, redirects,
// opaque routes, query strings, data URLs, SVG, embedded HTML or arbitrary files.
function worldImagePath(src) {
  if (typeof src !== "string" || src.length > 1024 || !ID.test(game.world.id)) return;
  const path = src.replace(/^\//, "");
  if (!path.startsWith("worlds/" + game.world.id + "/") || !/\.png$/i.test(path) ||
      !path.split("/").every(part => /^[a-zA-Z0-9_-](?:[a-zA-Z0-9_. -]|%20)*$/.test(part))) return;
  const route = foundry.utils?.getRoute?.(path) ?? "/" + path;
  const url = new URL(route, location.origin);
  if (url.origin === location.origin && !url.username && !url.password && !url.hash && !url.search &&
      url.pathname.endsWith("/" + path.replaceAll(" ", "%20"))) return url;
}

async function journalMap(src, signal) {
  try {
    const url = worldImagePath(src);
    if (!url || !fullGM()) return;
    const response = await fetch(url, {
      mode:"same-origin", credentials:"omit", referrerPolicy:"no-referrer", redirect:"error",
      cache:"no-store", signal:AbortSignal.any([signal, AbortSignal.timeout(5000)])
    });
    const max = 8 * 1024 * 1024;
    if (!response.ok || response.headers.get("Content-Type")?.split(";")[0] !== "image/png" ||
        Number(response.headers.get("Content-Length")) > max) {
      await response.body?.cancel();
      return;
    }
    const chunks = [];
    let bytes = 0;
    const reader = response.body.getReader();
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > max || chunks.length >= 2048) {
        await reader.cancel();
        return;
      }
      chunks.push(value);
    }
    if (signal.aborted || !fullGM() || bytes < 33) return;
    const blob = new Blob(chunks, {type:"image/png"});
    const header = new DataView(await blob.slice(0, 24).arrayBuffer());
    if (header.getUint32(0) !== 0x89504e47 || header.getUint32(4) !== 0x0d0a1a0a ||
        header.getUint32(8) !== 13 || header.getUint32(12) !== 0x49484452) return;
    const width = header.getUint32(16), height = header.getUint32(20);
    if (!width || !height || width > 4096 || height > 4096 || width * height > 8388608) return;
    const bitmap = await createImageBitmap(blob);
    try {
      if (bitmap.width !== width || bitmap.height !== height || signal.aborted || !fullGM()) return;
      const canvas = document.createElement("canvas");
      for (const bound of [1024, 340]) {
        const scale = Math.min(1, bound / Math.max(width, height));
        canvas.width = Math.max(1, Math.round(width * scale));
        canvas.height = Math.max(1, Math.round(height * scale));
        canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        const png = thumbnailPng(canvas.toDataURL("image/png"));
        if (png) return png;
      }
    } finally { bitmap.close(); }
  } catch { /* Unsupported or unavailable artwork leaves the reference usable. */ }
}

// Rendering a packaged scene to PNG would copy its artwork to the relay.
// Check the source fields on all layers both before and after rendering.
function worldScene(scene) {
  const local = src => !src || (typeof src === "string" &&
    src.replace(/^\//,"").startsWith("worlds/" + game.world.id + "/") &&
    src.split("/").every(part => !part || /^[a-zA-Z0-9_-](?:[a-zA-Z0-9_. -]|%20)*$/.test(part)));
  const rows = group => Array.from(group?.values?.() ?? group ?? []);
  const image = field => local(typeof field === "object" ? field?.src : field);
  const layer = row => image(row.background) && image(row.foreground) && image(row.texture) &&
    image(row.ring?.subject?.texture);
  return layer(scene) && [scene.tiles,scene.tokens,scene.levels].every(group => rows(group).every(layer));
}

async function sceneMap(scene, level) {
  const { sceneWidth: w, sceneHeight: h } = scene.dimensions ?? {};
  if (!Number.isFinite(w) || !Number.isFinite(h) || w < 1 || h < 1 || !scene.createThumbnail) return;
  try {
    for (const bound of [1024, 340]) {
      if (!worldScene(scene) || !fullGM() || !permitted(scene, true) ||
          (level && !scene.availableLevels?.has(level))) return;
      const scale = Math.min(1, bound / Math.max(w, h));
      const { thumb } = await scene.createThumbnail({ format: "image/png", ...(level ? { level } : {}),
        width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) });
      if (!worldScene(scene) || !thumb?.startsWith("data:image/png;base64,")) return;
      const png = thumbnailPng(thumb);
      if (png) return png;
    }
  } catch { /* Missing textures and unavailable WebGL leave the pins usable. */ }
}

// Only the component family may leave Foundry. Never send item source data,
// rules, identifiers for automation, or arbitrary system-specific type strings.
export function pf2eKind(item) {
  if (game.system?.id !== "pf2e" || !identified(item)) return;
  switch (item.type) {
    case "action": return item.system?.actionType?.value === "passive" ? "passives" : "actions";
    case "effect": return "effects";
    case "melee": return "attacks";
    case "armor": case "weapon": case "shield": case "consumable": case "equipment":
    case "treasure": case "backpack": case "book": case "ammo": return "items";
  }
}

async function inspect(gm, revision, { uuid, rich, layout, levels, level, opened, snapshot, directory, categories, pf2e, previewSignal, roots = uuid && [rootOf(uuid)] }) {
  const players = gm && (!uuid || uuid.startsWith("JournalEntry.")) ? recipients().slice(0, 256) : [];
  const rows = new Map(), writable = new WeakMap();
  const limit = opened ? SYNC_BYTES : LIST_BYTES;
  // Look up the current objects in Foundry, including after deletes. Never
  // project the document handed to a hook or trust a previous access check.
  function* selected(kind, collection) {
    if (!roots) return yield* collection;
    for (const root of roots) {
      const [type, id] = root.split(".");
      if (type !== kind) continue;
      const doc = find(collection, id);
      if (doc?.uuid === root) yield doc;
    }
  }
  // A single sync pass may request hundreds of siblings. Use Foundry's
  // keyed collections instead of scanning the whole book or inventory
  // for each page. Still check the current parent and child on each read.
  function* children(parent, collection) {
    if (!uuid || uuid === parent.uuid) return yield* collection;
    const child = find(collection, uuid.split(".")[3]);
    if (child?.uuid === uuid) yield child;
  }
  let view = journalView(gm, !snapshot);
  const targets = new Map();
  // Reuse a checked link or pin target only within this synchronous projection.
  const resolve = id => {
    if (!targets.has(id)) targets.set(id, id.startsWith("Compendium.") ?
      packLink(id, gm, opened) : resolveLink(id, gm, view));
    return targets.get(id);
  };
  let truncated = false, bytes = 0, skipping = !!directory?.after, last;
  function add(doc, kind, parent = "", name = doc.name) {
    name = readableName(doc, gm, kind, name);
    if (!name) return;
    // Resume only after a still-readable boundary. An actor and a large
    // inventory can span two pages, so still walk a skipped actor's items.
    if (skipping) {
      skipping = doc.uuid !== directory.after;
      if (kind === "actor") return { skipped:true, row: { name } };
      return;
    }
    if (directory?.more) return;
    let audience = null;
    if (gm && kind === "journal") {
      if (!writable.has(doc.parent)) writable.set(doc.parent, handouts(doc.parent));
      audience = managedAudience(doc, players, writable.get(doc.parent));
    }
    const access = doc.testUserPermission(game.user, CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER) ? "owner" : "observer";
    const row = { uuid: doc.uuid, kind, name, parent, access, managed: !!audience,
      audience: audience ?? [], revision: "", links: [] };
    if (pf2e && kind === "item") {
      const family = pf2eKind(doc);
      if (family) row.pf2eKind = family;
    }
    // Reserve room for revisions, links, player names and framing.
    if (!uuid) bytes += encoder.encode(JSON.stringify(row)).length + 98;
    if (!uuid && (bytes > limit || rows.size >= LIST_ROWS)) {
      if (directory) directory.more = last;
      truncated = true;
      return;
    }
    const record = { row, doc };
    last = doc.uuid;
    rows.set(doc.uuid, record);
    return record;
  }
  function link(record, id) {
    if (record.row.links.length >= 512 || (!uuid && (bytes += id.length + 4) > limit)) {
      truncated = true;
      return;
    }
    record.row.links.push(id);
  }
  const firstPages = new Map();
  for (const entry of selected("JournalEntry", game.journal)) {
    if (!permitted(entry, gm) || !label(entry.name) || enrich.test(entry.name)) continue;
    const pages = children(entry, entry.pages);
    for (const page of uuid ? pages : Array.from(pages).sort(bookOrder(entry))) {
      const subtype = worldPage(entry, page, gm, view);
      if (!subtype) continue;
      const record = add(page, "journal", label(entry.name));
      if (record && !roots && !firstPages.has(entry.uuid)) firstPages.set(entry.uuid, page.uuid);
      if (record && subtype !== "native") record.row.subtype = subtype;
      else if (record && categories) {
        const category = categoryTitle(page, gm);
        if (category) record.row.category = category;
      }
    }
  }
  for (const actor of selected("Actor", game.actors)) {
    const owner = add(actor, "actor");
    if (!owner) continue;
    for (const item of children(actor, actor.items)) {
      const child = add(item, "item", owner.row.name);
      if (child) {
        if (!owner.skipped) {
          link(child, actor.uuid);
          link(owner, item.uuid);
        }
      }
    }
  }
  for (const item of selected("Item", game.items)) add(item, "item");
  const destination = roots ? id => resolve(id)?.uuid : id => rows.get(id)?.row.uuid ?? firstPages.get(id);
  for (const scene of selected("Scene", game.scenes)) {
    const record = add(scene, "scene", "", !gm && scene.navName ? scene.navName : scene.name);
    if (!record) continue;
    record.levels = gm ? availableLevels(scene) : undefined;
    record.pins = mapPins(scene, destination, gm, record.levels);
    for (const id of new Set(record.pins.map(pin => pin.uuid))) link(record, id);
  }
  // Actor summaries are derived from permitted inventory. A rename can
  // change the text even when both the actor clock and links stay the same.
  const rowRevision = (doc, row) => revision(doc, row, row.kind === "actor"
    ? row.links.map(id => rows.get(id).row.name) : undefined);
  if (uuid) {
    const record = rows.get(uuid);
    if (!record) return fail("denied");
    const { row, doc } = record;
    let body, selectedLevel, selectedPins, pins = record.pins;
    const item = row.kind === "item";
    const book = row.kind === "journal" ? doc.parent : null;
    const modified = doc._stats?.modifiedTime;
    const known = item && identified(doc);
    const links = snapshot ? null : resolve;
    if (row.kind === "journal") body = readPage(doc, gm && !snapshot && !row.subtype, rich, links);
    else if (rich && known) body = itemBody(doc, links);
    else body = { text: pins ? "" : row.links.map(id => rows.get(id).row.name).join("\n"), secret: "" };
    const image = previewSignal && gm && layout && !snapshot && row.kind === "journal" &&
      !row.subtype && doc.type === "image" ? doc.src : undefined;
    if (image) {
      const png = await journalMap(image, previewSignal);
      if (png) body.map = png;
    }
    if (layout && row.kind === "actor" && (gm || (row.access === "owner" && ownsActor(doc)))) {
      body.details = actorDetails(doc);
    }
    if (layout && gm && row.kind === "scene") {
      const options = record.levels;
      if (options) {
        const current = options.find(l => l.id === (level ?? doc.initialLevel?.id)) ??
          (levels && level === undefined ? options[0] : undefined);
        if (level !== undefined && !current) return fail("denied");
        if (current) {
          selectedLevel = doc.levels.get(current.id);
          if (levels) {
            body.level = current.id;
            body.levels = options;
            selectedPins = () => {
              const permittedLinks = new Set(row.links);
              return mapPins(doc, id => {
                const target = destination(id);
                return permittedLinks.has(target) ? target : undefined;
              }, true, [current]);
            };
            pins = selectedPins();
          }
        }
      } else if (level !== undefined) return fail("denied");
      if (!options || selectedLevel) body.map = await sceneMap(doc, selectedLevel);
    }
    row.revision = await rowRevision(doc, row);
    if (item) {
      // Hashing can yield even on a cache hit. The holder and the actual
      // item must still be present, readable and in the same identification
      // state before displaying or saving an inventory observation.
      const owned = uuid.startsWith("Actor.");
      const owner = owned && rows.get(rootOf(uuid))?.doc;
      if ((owned && (!owner || owner.uuid !== rootOf(uuid) || find(game.actors, owner.id) !== owner ||
          readableName(owner, gm, "actor") !== row.parent)) ||
          find(owned ? owner.items : game.items, doc.id) !== doc || doc.uuid !== uuid ||
          readableName(doc, gm, "item") !== row.name || identified(doc) !== known ||
          doc._stats?.modifiedTime !== modified || (gm && !fullGM())) return fail("denied");
    }
    // Live page and actor projections also yield to the asynchronous digest.
    // The module hook epoch alone cannot detect a permission change that
    // arrives before a delayed hook. Recheck the same objects synchronously.
    if (row.kind === "journal" && (!book || doc.parent !== book ||
        find(game.journal, book.id) !== book || book.uuid !== rootOf(uuid) ||
        readableName(book, gm, "journal") !== row.parent || find(book.pages, doc.id) !== doc ||
        doc.uuid !== uuid || readableName(doc, gm, "journal") !== row.name ||
        (image && (doc.type !== "image" || doc.src !== image || !fullGM())) ||
        (categories && !row.subtype && categoryTitle(doc, gm) !== row.category) ||
        doc._stats?.modifiedTime !== modified || journalView(gm)(doc) !== (row.subtype ?? "native"))) return fail("denied");
    if (row.kind === "actor" && (find(game.actors, doc.id) !== doc || doc.uuid !== uuid ||
        readableName(doc, gm, "actor") !== row.name || doc._stats?.modifiedTime !== modified ||
        row.links.some(id => {
          const entry = rows.get(id);
          return !entry || entry.doc.uuid !== id || find(doc.items, entry.doc.id) !== entry.doc ||
            readableName(entry.doc, gm, "item") !== entry.row.name;
        }))) return fail("denied");
    if (selectedLevel && (doc.levels?.get(selectedLevel.id) !== selectedLevel ||
        JSON.stringify(availableLevels(doc)) !== JSON.stringify(record.levels))) return fail("denied");
    if (row.kind === "scene") {
      // GM rendering and revision hashing yield. Refresh the entire visibility
      // chain before sending any pin names, including on player-only schematics.
      targets.clear();
      view = journalView(gm);
      if (find(game.scenes, doc.id) !== doc || doc.uuid !== uuid ||
          readableName(doc, gm, "scene", !gm && doc.navName ? doc.navName : doc.name) !== row.name ||
          doc._stats?.modifiedTime !== modified || (selectedPins && JSON.stringify(selectedPins()) !== JSON.stringify(pins)) ||
          JSON.stringify(mapPins(doc, destination, gm, record.levels)) !== JSON.stringify(record.pins) ||
          row.links.some(id => !resolve(id))) return fail("denied");
      body.text = [...new Set(pins.map(pin => pin.uuid))].map(id => resolve(id).name).join("\n");
    }
    if (layout && (body.details || body.map || body.levels) && (row.kind === "actor" || row.kind === "scene")) {
      const current = find(row.kind === "actor" ? game.actors : game.scenes, doc.id);
      if (current !== doc || !permitted(doc, gm) ||
          (gm ? !fullGM() : row.kind !== "actor" || !ownsActor(doc))) return fail("denied");
    }
    return { op: "read", doc: { ...row, ...body, ...(pins ? { pins } : {}) } };
  }
  if (directory?.after && !rows.size) return fail("denied");
  const docs = Array.from(rows.values());
  for (let offset = 0; offset < docs.length; offset += 128) {
    await Promise.all(docs.slice(offset, offset + 128).map(async ({ row, doc }) => {
      row.revision = await rowRevision(doc, row);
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

// A managed page has already passed the narrow paragraph / break allowlist.
// Decode entities in an inert template, then escape again for the review.
// Preserve blank lines so a whitespace-only change is visible to the GM.
function priorText(page) {
  const template = document.createElement("template");
  template.innerHTML = page.text.content.replace(/<br\s*\/?>|<\/p>(?=\s*<p>)/gi, "\n");
  return template.content.textContent;
}

function reviewPanel(title, name, text, audience) {
  return `<section style="min-width:0;overflow-wrap:anywhere">
    <h3>${escape(title)}</h3><p><strong>${escape(name)}</strong></p>
    <p><strong>Visible to</strong> ${escape(audience)}</p>
    <div style="white-space:pre-wrap;max-height:35vh;overflow:auto">${escape(text)}</div>
  </section>`;
}

function review(request, previous, recipients, signal, creation, options) {
  const reuse = options?.reuse === true;
  return new Promise(resolve => {
    const dialog = new foundry.applications.api.DialogV2({
      window: { title: creation ? "Power Word Quill · Review creation" : "Power Word Quill · Review journal publication" }, modal: true,
      position: { width: previous ? 820 : 560 },
      content: `<p>${previous ? "Replace this handout" : reuse ? "Use the existing item" : "Create a new " + (creation ?? "handout")} in ${escape(game.world.id)}?</p>
        ${previous && previous.audience !== recipients ? "<p><strong>Visibility will change.</strong> Check who will have access.</p>" : ""}
        ${!previous && !reuse ? "<p>Destination · " + EXPORTS + " (create missing root folders)</p>" : ""}
      <hr><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(280px,100%),1fr));gap:1rem">
          ${previous ? reviewPanel("In Foundry", previous.name, previous.text, previous.audience) : ""}
          ${creation && !reuse && request.previewURL?.startsWith("blob:") ? `<img src="${escape(request.previewURL)}" style="max-height:120px;max-width:100%;object-fit:contain" alt="Proposed artwork">` : ""}
          ${reviewPanel(reuse ? "Existing item" : "Proposed " + (creation ?? "handout"), request.name, request.text, recipients)}
        </div>
        ${options?.content ?? ""}`,
      buttons: [
        { action: "reject", label: "Reject", default: true, callback: () => finish(false) },
        { action: "publish", label: reuse ? "Use existing" : creation ? "Create" : "Publish",
          callback: (_, button) => finish(options?.select?.(button?.form?.elements) ?? true) }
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
  if (page?.uuid === uuid && page.parent === entry && permitted(entry, true) && permitted(page, true) &&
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
    snapshot = managedVersion(page);
    if (await digest(snapshot) !== revision) return fail("conflict");
    const fresh = recipients();
    if (!active() || !fullGM() || target(uuid, fresh) !== page || managedVersion(page) !== snapshot ||
        names !== audienceText(audience, fresh)) return fail("conflict");
    const ids = managedAudience(page, fresh);
    previous = { name: page.name, text: priorText(page), ids, audience: audienceText(ids, fresh) };
    if (!previous.audience) return fail("conflict");
  }
  if (!active() || !fullGM()) return fail("denied");
  const approved = await review(request, previous, names, signal);
  if (!approved) return fail("rejected");
  const fresh = recipients();
  if (!active() || !fullGM() || names !== audienceText(audience, fresh) ||
      (previous && previous.audience !== audienceText(previous.ids, fresh))) return fail("conflict");

  const { NONE, OBSERVER } = CONST.DOCUMENT_OWNERSHIP_LEVELS;
  const ownership = { default: audience[0] === "*" ? OBSERVER : NONE };
  if (audience[0] !== "*") for (const id of audience) ownership[id] = OBSERVER;
  const flags = { [MODULE]: { [MARK]: 2 } };
  const content = "<p>" + escape(text).replace(/\r\n?|\n/g, "<br>") + "</p>";
  const data = { name, ownership, text: { content, format: CONST.JOURNAL_ENTRY_PAGE_FORMATS.HTML } };
  let result;
  if (uuid) {
    // No awaits between the final permission / revision check and dispatch.
    const page = target(uuid, fresh);
    if (!page || managedVersion(page) !== snapshot) return fail("conflict");
    // Foundry merges ownership maps. Explicitly delete previous grants.
    for (const id of Object.keys(page.ownership)) {
      if (!Object.hasOwn(ownership, id)) ownership["-=" + id] = null;
    }
    result = await page.update(data);
  } else {
    const { world, user } = game;
    const allowed = () => active() && fullGM() && game.user === user && game.world === world &&
      names === audienceText(audience, recipients());
    const folder = await exportFolder("JournalEntry", allowed);
    if (!folder || !allowed() || !currentFolder(folder, "JournalEntry")) return fail("conflict");
    const entry = Array.from(game.journal).find(e => inFolder(e, folder) &&
      permitted(e, true) && handouts(e) && e.canUserModify(game.user, "update"));
    const page = { type: "text", ...data, flags };
    if (entry) {
      const existing = new Set(entry.pages.map(p => p.id));
      const added = await entry.createEmbeddedDocuments("JournalEntryPage", [page]);
      if (added?.length !== 1 || added[0].parent !== entry || existing.has(added[0].id)) return fail("conflict");
      [result] = added;
    } else {
      const created = await foundry.documents.JournalEntry.create({
        name: "Power Word Quill", folder:folder.id, ownership: { default: OBSERVER }, flags, pages: [page]
      });
      if (created?.pages?.contents?.length !== 1) return fail("conflict");
      [result] = created.pages.contents;
    }
    if (!allowed() || !currentFolder(folder, "JournalEntry") || !inFolder(result?.parent, folder)) return fail("conflict");
  }
  // A hook or another GM can edit or remove the page as Foundry completes a
  // write. Never establish an update link to a different document, audience
  // or revision. This is a receipt check, not a rollback or an automatic retry.
  const id = result?.uuid;
  if (!id || !active() || !fullGM()) return fail("unavailable");
  const after = recipients();
  if ((uuid && id !== uuid) || target(id, after) !== result || result.name !== name ||
      (result.text.content !== content && priorText(result) !== text.replace(/\r\n?/g, "\n"))) return fail("conflict");
  const written = managedVersion(result);
  const hash = await digest(written);
  if (!active() || !fullGM()) return fail("unavailable");
  const current = recipients();
  if (target(id, current) !== result || managedVersion(result) !== written ||
      audienceText(audience, current) !== names) return fail("conflict");
  const actual = managedAudience(result, current);
  if (!actual || actual.length !== audience.length || !actual.every(id => audience.includes(id))) return fail("conflict");
  return { op: "published", uuid: id, revision: hash };
}

// Only retain list metadata actually delivered to this reader. Group by
// carrier so a delete can remove its formerly readable children without
// leaking IDs from a hook, or walking unaffected documents.
function indexRows(docs) {
  const groups = new Map();
  let bytes = 0;
  for (const row of docs) {
    const root = rootOf(row.uuid);
    if (!groups.has(root)) groups.set(root, new Map());
    const json = JSON.stringify(row);
    // Allow the same slack as inspect() for framing and link separators.
    const size = encoder.encode(json).length + 35 + row.links.length;
    groups.get(root).set(row.uuid, { json, size });
    bytes += size;
  }
  return { groups, count: docs.length, bytes };
}

function pinned(uuid, gm) {
  const [, entry, , page] = uuid.split(".");
  for (const scene of gm ? game.scenes : [globalThis.canvas?.scene]) {
    for (const note of scene?.notes ?? []) {
      if (note.entryId === entry && (!page || !note.pageId || note.pageId === page)) return true;
    }
  }
  return false;
}

// Construct a candidate change without consuming the queue. A hook can still
// cancel an asynchronous projection, or a size limit force a fresh list.
function changes(previous, roots, dirty, list, base) {
  if (list.truncated) return;
  const next = indexRows(list.docs);
  const upsert = [], remove = [];
  let count = previous.count + next.count, bytes = previous.bytes + next.bytes;
  for (const root of roots) {
    const current = next.groups.get(root);
    for (const [id, old] of previous.groups.get(root) ?? []) {
      --count;
      bytes -= old.size;
      if (current?.has(id)) continue;
      if (id.startsWith("JournalEntry.") && pinned(id, list.gm)) return;
      remove.push(id);
    }
  }
  if (count > LIST_ROWS || bytes > SYNC_BYTES) return;
  for (const row of list.docs) {
    const root = rootOf(row.uuid);
    const old = previous.groups.get(root)?.get(row.uuid);
    // A page appearing or disappearing can change another scene's pins.
    if (row.kind === "journal" && !old && pinned(row.uuid, list.gm)) return;
    if (row.kind === "scene" && row.links.some(id => !previous.groups.get(rootOf(id))?.has(id))) return;
    if (dirty.has(row.uuid) || old?.json !== next.groups.get(root).get(row.uuid).json) upsert.push(row);
  }
  if (upsert.length + remove.length > LIST_ROWS ||
      remove.reduce((total, id) => total + id.length + 3, next.bytes) > LIST_BYTES) return;
  return {
    response: { op: "delta", base, seq: base + 1, upsert, remove },
    commit() {
      for (const root of roots) {
        if (next.groups.has(root)) previous.groups.set(root, next.groups.get(root));
        else previous.groups.delete(root);
      }
      previous.count = count;
      previous.bytes = bytes;
    }
  };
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
    this.cursors = new Map();
  }

  valid() {
    return this.socket.readyState === WebSocket.OPEN && this.user === game.user.id &&
      this.world === game.world.id && game.user.active === true &&
      (this.gm ? fullGM() : game.user.isGM === false &&
        game.user.getFlag(MODULE, "verifier") === this.verifier && !!game.users.activeGM);
  }

  close() {
    this.cursors.clear();
    this.current?.abort();
    this.current = this.session = undefined;
    this.stopObserving?.();
    this.stopObserving = this.revisions = this.lastVisibility = undefined;
    this.packIndexes = undefined;
    this.snapshot = this.dirty = this.opened = this.seq = undefined;
    this.incremental = this.fullPending = false;
    this.pendingVisibility = false;
    clearTimeout(this.refresh);
    this.refresh = undefined;
  }

  visibility() {
    if (this.gm) return;
    const scene = globalThis.canvas?.scene;
    const visible = [];
    for (const n of scene?.notes ?? []) {
      if (n.hidden || !n.entryId) continue;
      const pin = n.object;
      if (pin?.isVisible === true && !pin.isFilteredOut) visible.push(n.uuid ?? n.entryId + "." + (n.pageId ?? ""));
    }
    return { scene: scene?.uuid, pins: visible.join(",") };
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
    const state = this.visibility(), previous = this.lastVisibility;
    if (state.scene === previous.scene && state.pins === previous.pins) return;
    this.lastVisibility = state;
    // A visibility refresh only changes the pins on the previous and
    // current canvas. Avoid evicting unrelated offline documents each
    // time the party moves. Permission changes still invalidate globally.
    if (!this.snapshot || (!previous.scene && !state.scene)) return this.invalidate();
    if (previous.scene) this.changed(previous.scene);
    if (state.scene && state.scene !== previous.scene) this.changed(state.scene);
  }

  changed(uuid, structural = false) {
    if (!this.valid()) return this.socket.close();
    if (!this.session) return;
    if (!this.snapshot || !UUID.test(uuid) || this.dirty.size >= LIST_ROWS ||
        (structural && uuid.startsWith("JournalEntry.") && pinned(uuid, this.gm))) return this.invalidate();
    this.dirty.add(uuid);
    this.cursors.clear();
    this.epoch++;
    this.scheduleRefresh();
  }

  invalidate() {
    if (!this.valid()) return this.socket.close();
    if (!this.session) return;
    this.cursors.clear();
    this.epoch++;
    if (this.incremental) {
      this.snapshot = undefined;
      this.opened = new Set();
      this.packIndexes = undefined;
      this.dirty.clear();
      this.sentEpoch = this.epoch;
      if (!this.fullPending) this.send({ invalidate: true });
      this.fullPending = true;
      return;
    }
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
      this.send(this.snapshot ? { invalidate: true, delta: true } : { invalidate: true });
    }, 100);
  }

  // Rebuild access and metadata on every request. Reuse only hashes of the
  // exact non-content revision input. Never cache handout text or ownership.
  async revision(doc, row, inventory) {
    if (row.managed) return digest(managedVersion(doc));
    const input = JSON.stringify([row.uuid, row.name, row.parent, row.subtype,
      inventory ?? doc._stats?.modifiedTime]);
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

  async handle({ session, request, close, rich, sync, snapshot, layout, levels, wizard, bookPages, directoryCursor, journalPreview, pf2eKinds }) {
    if (!this.valid()) return this.socket.close();
    if (close) {
      if (session === this.session) this.close();
      return;
    }
    if (!session || this.current || !request || (this.session && this.session !== session)) return this.socket.close();
    if (!this.session) {
      this.session = session;
      this.dirty = new Set();
      this.seq = 0;
      this.revisions = new WeakMap();
      this.sentEpoch = this.epoch;
      this.lastVisibility = this.visibility();
      this.stopObserving = this.observe?.(this);
    }
    this.incremental = sync === 1;
    if (this.incremental) this.opened ??= new Set();
    else {
      this.snapshot = this.opened = this.packIndexes = undefined;
      this.dirty.clear();
    }
    this.current = new AbortController();
    const signal = this.current.signal, epoch = this.epoch;
    const active = () => !signal.aborted && this.valid();
    const revision = (doc, row, inventory) => {
      if (signal.aborted || this.epoch !== epoch) throw Error();
      return this.revision(doc, row, inventory);
    };
    const extended = rich === 1 && layout === 1 && !snapshot;
    const syncing = this.incremental && request.op === "sync";
    const reading = request.op === "read" && UUID.test(request.uuid);
    const pack = this.incremental && (request.op === "pack" ||
      (request.op === "read" && typeof request.uuid === "string" && request.uuid.startsWith("Compendium.")));
    const paged = extended && bookPages === 1 && pack && request.op === "read";
    const sceneLevels = extended && this.gm && levels === 1 && reading && request.uuid.startsWith("Scene.");
    const pf2e = pf2eKinds === 1 && this.gm && fullGM() && !snapshot && !wizard && request.op !== "read";
    const categories = directoryCursor === 1 && !snapshot && !wizard;
    const scope = pack ? "pack" : "list";
    const directory = directoryCursor === 1 && !snapshot && !wizard &&
      (request.op === "list" || syncing || (pack && request.op === "pack")) ? {} : undefined;
    const previous = this.cursors.get(scope);
    if (directory && request.cursor && previous?.token === request.cursor && previous.pack === request.pack) {
      directory.after = previous.after;
      this.cursors.delete(scope);
    }
    let response, delta;
    try {
      if (request.cursor !== undefined && (!directory?.after || syncing || request.revision !== undefined)) {
        response = fail("denied");
      } else if (request.page !== undefined && !paged) response = fail("denied");
      else if (request.level !== undefined && (!sceneLevels || typeof request.level !== "string" ||
          !ID.test(request.level))) response = fail("denied");
      else if (snapshot !== undefined && (snapshot !== 1 || !this.incremental ||
          (!reading && !pack) || request.uuid?.startsWith("Scene."))) response = fail("denied");
      else if (wizard !== undefined) {
        response = wizard === 1 && this.gm && !sync && !snapshot
          ? await createWizard(request, active, signal, review, escape) : fail("denied");
      }
      else if (request.op === "publish" && this.gm) response = await publish(request, active, signal);
      else if (pack) {
        // Commit navigation only after the epoch and response size checks.
        response = await inspectPack(this.gm, request, this.opened, rich === 1, active,
          { indexes: this.packIndexes ??= new WeakMap(), snapshot: snapshot === 1, layout: extended, bookPages: paged, directory, pf2e });
        if (signal.aborted) return;
        this.flushVisibility();
      } else if (request.op === "list" || reading || syncing) {
        if (syncing && this.snapshot && request.since === this.seq) {
          const roots = new Set(Array.from(this.dirty, rootOf));
          const part = await inspect(this.gm, revision, { roots, opened: this.opened, categories, pf2e });
          if (signal.aborted) return;
          if (this.epoch !== epoch) throw Error();
          delta = changes(this.snapshot, roots, this.dirty, part, this.seq);
        }
        response = delta?.response ?? await inspect(this.gm, revision,
          { uuid: reading ? request.uuid : undefined, rich: rich === 1, layout: extended,
            levels: sceneLevels, level: request.level, opened: this.opened, snapshot, directory, categories, pf2e,
            previewSignal:journalPreview === 1 ? signal : undefined });
        if (signal.aborted) return;
        if (this.incremental && response.op === "list") {
          response.seq = this.seq + 1;
          response.packs = packList(this.gm, () => { response.truncated = true; });
        }
        this.flushVisibility();
      } else response = fail("denied");
    } catch {
      response = fail("unavailable");
    }
    if (signal.aborted) return;
    if (!this.valid()) return this.socket.close();
    this.current = undefined;
    if (this.epoch !== epoch && request.op !== "publish" && request.op !== "wizard") {
      // An unrelated edit does not revoke this reader. Still return denied
      // if the requested document itself disappeared or lost permission.
      const denied = response.code === "denied" ||
        (reading && !resolveLink(request.uuid, this.gm, journalView(this.gm)));
      response = fail(this.incremental && !denied ? "stale" : "denied");
    }
    if (snapshot && response.op === "read") {
      // Send no secret text, grant details, write controls or navigation
      // targets on the wire, even for the active GM's own offline copy.
      Object.assign(response.doc, { secret: "", managed: false, audience: [], access: "observer", links: [] });
    }
    if (directory && (response.op === "list" || response.op === "pack")) {
      this.cursors.delete(scope);
      if (request.cursor) response.cursor = request.cursor;
      if (directory.more) {
        response.next = Array.from(crypto.getRandomValues(new Uint8Array(32)),
          byte => byte.toString(16).padStart(2, "0")).join("");
        this.cursors.set(scope, { token:response.next, pack:request.pack, after:directory.more });
      }
      if (response.next || response.cursor) this.snapshot = undefined;
    }
    let encoded = JSON.stringify(response);
    if (encoder.encode(encoded).length > SIZE) {
      if (response.doc?.blocks) {
        delete response.doc.blocks;
        delete response.doc.pages;
        encoded = JSON.stringify(response);
      }
      if (response.doc?.page && encoder.encode(encoded).length > SIZE) {
        response.doc.text = "This page is too large. Open it in Foundry.";
        encoded = JSON.stringify(response);
      }
      if (encoder.encode(encoded).length > SIZE) {
        response = fail("unavailable");
        encoded = JSON.stringify(response);
      }
    }
    if (response.op === "pack" && !snapshot) this.opened = new Set([response.pack]);
    if (this.incremental && (response.op === "list" || response.op === "delta")) {
      if (response.op === "delta") delta.commit();
      else {
        this.opened.clear();
        this.packIndexes = undefined;
        this.snapshot = response.truncated || response.cursor ? undefined : indexRows(response.docs);
      }
      this.seq = response.seq;
      this.dirty.clear();
      this.sentEpoch = this.epoch;
      this.fullPending = false;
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

// A connected full GM may receive a signed proposal without a desktop reader.
// Keep this path separate from Library.handle: no list, read, publish or sync.
export class WizardReview {
  constructor(socket, artwork = false) {
    this.artwork = artwork;
    this.socket = socket;
    this.user = game.user;
    this.world = game.world;
  }

  close() {
    this.controller?.abort();
    this.controller = this.session = undefined;
  }

  async handle({ session, request, close, wizard, artworkOrigin }) {
    if (close) {
      if (session === this.session) this.close();
      return;
    }
    const current = () => this.socket.readyState === WebSocket.OPEN && fullGM() &&
      this.user === game.user && this.world === game.world && game.system?.id === "pf2e";
    if (!current() || !session || this.session || wizard !== 1 || request?.op !== "wizard") {
      return this.socket.close();
    }
    this.session = session;
    this.controller = new AbortController();
    const { signal } = this.controller;
    const active = () => !signal.aborted && current();
    const response = await createWizard(request, active, signal, review, escape,
      this.artwork ? artworkOrigin : undefined);
    if (active()) {
      this.socket.send(JSON.stringify({ library:2, wizardGrant:1, session,
        chunk:JSON.stringify(response), last:true }));
    } else if (!signal.aborted) this.socket.close();
  }
}
