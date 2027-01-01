// Only the authenticated relay supplies the approved origin. The connector
// never renders the transfer link, stores it on a document or forwards it to
// a third-party tokenizer. The PWQ server decodes and re-encodes PNGs.
const MAX_BYTES = 2 * 1024 * 1024;
const PATH = /^(?:\/[A-Za-z0-9_-][A-Za-z0-9._~-]*)*\/api\/v1\/wizard\/artwork\/[a-f0-9]{64}$/;
export function validArtwork(art, origin) {
  if (!art || typeof art.url !== "string" || art.url.length > 1024 ||
      typeof art.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(art.sha256) ||
      Object.keys(art).length !== 2 || typeof origin !== "string") return false;
  try {
    const url = new URL(art.url);
    return url.protocol === "https:" && url.origin === origin && art.url === origin + url.pathname &&
      PATH.test(url.pathname);
  } catch { return false; }
}

async function readBytes(response, limit) {
  if (!response.ok || !response.body || Number(response.headers.get("Content-Length")) > limit) throw Error();
  const reader = response.body.getReader(), buffer = new Uint8Array(limit);
  let offset = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return buffer.subarray(0,offset);
      if (value.byteLength > limit - offset) throw Error();
      buffer.set(value,offset);
      offset += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export async function downloadArtwork(art, origin, signal) {
  if (!validArtwork(art, origin)) throw Error();
  const response = await fetch(art.url, {
    mode:"cors", credentials:"omit", redirect:"error", cache:"no-store", referrerPolicy:"no-referrer",
    signal:AbortSignal.any([signal, AbortSignal.timeout(10000)])
  });
  if (response.status !== 200 || response.headers.get("Content-Type")?.split(";")[0] !== "image/png") throw Error();
  const bytes = await readBytes(response, MAX_BYTES);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256",bytes));
  if (Array.from(hash, n => n.toString(16).padStart(2,"0")).join("") !== art.sha256) throw Error();
  const header = new DataView(bytes.buffer,0,bytes.byteLength);
  if (bytes.length < 45 || header.getUint32(0) !== 0x89504e47 || header.getUint32(4) !== 0x0d0a1a0a ||
      header.getUint32(8) !== 13 || header.getUint32(12) !== 0x49484452 ||
      ![header.getUint32(16),header.getUint32(20)].every(n => n > 0 && n <= 2048)) throw Error();
  const image = new Blob([bytes], {type:"image/png"});
  const bitmap = await createImageBitmap(image);
  bitmap.close();
  return image;
}

export async function uploadArtwork(image, active) {
  const picker = foundry.applications.apps.FilePicker.implementation;
  const folder = "pwq-artwork";
  // Leave existing files and folders alone, even on an ambiguous response.
  const root = await picker.browse("data","");
  if (!active()) throw Error();
  if (!root.dirs.includes(folder)) await picker.createDirectory("data",folder);
  if (!active()) throw Error();
  const stem = "pwq-" + crypto.randomUUID();
  const file = new File([image], stem + ".png", {type:"image/png"});
  const saved = await picker.upload("data",folder,file,{}, {notify:false});
  // Media Optimizer may transcode during upload. Only the extension may change.
  const base = folder + "/" + stem;
  const path = saved?.path;
  if (!active() || (path !== base + ".png" && path !== base + ".webp")) throw Error();
  return path;
}

export function tokenizer() {
  const preferred = game.modules?.get("tokenizer-2");
  if (preferred?.active && typeof preferred.api?.tokenize === "function") {
    return { label:"Tokenizer 2", module:preferred, async run(actor) {
      // A Foundry dynamic ring replaces the frame with the world's ring at draw time.
      const result = await preferred.api.tokenize(actor, {
        useActorImg:true, forceBakedRing:true, filename:"pwq-" + crypto.randomUUID()
      });
      const token = actor.prototypeToken;
      const src = token?.texture?.src;
      const expected = result?.prototypeToken?.["prototypeToken.texture.src"];
      return !token?.ring?.enabled && !!src && src !== actor.img &&
        (expected ? src === expected : !!result?.path && src.split("?")[0] === result.path);
    } };
  }
  const legacy = game.modules?.get("vtta-tokenizer");
  if (legacy?.active && typeof legacy.api?.autoToken === "function") {
    return { label:"Tokenizer", module:legacy, run:actor =>
      legacy.api.autoToken(actor,{nameSuffix:"-" + crypto.randomUUID(), addFrame:true}) };
  }
}

// Foundry owns premium artwork and pack access. Never request bytes for
// mapped portraits, copy them to PWQ, or let PWQ supply a package path.
const title = text => typeof text === "string" ? text.trim().normalize("NFC").toLowerCase() : "";
function pathFor(path, moduleId) {
  const match = typeof path === "string" &&
    /^modules\/([a-zA-Z0-9_-]+)\/(?:[\p{L}\p{N} ()',._-]+\/)*[\p{L}\p{N} ()',._-]+\.(png|webp|jpe?g)$/iu.exec(path);
  return !!match && (!moduleId || match[1] === moduleId) && !path.split("/").some(p=>p==="." || p==="..") &&
    game.modules.get(match[1])?.active === true;
}

function mappedArt(info, moduleId) {
  if (!pathFor(info?.actor,moduleId)) return;
  const src = info.token?.texture?.src ?? info.token;
  const data = {img:info.actor};
  if (pathFor(src,moduleId)) {
    const texture = {src};
    for (const axis of ["scaleX","scaleY"]) {
      const scale = info.token?.texture?.[axis];
      if (Number.isFinite(scale) && scale>0 && scale<=10) texture[axis]=scale;
    }
    data.prototypeToken = {texture};
    const ring = info.token?.ring, subject = ring?.subject;
    if (ring?.enabled === true && pathFor(subject?.texture,moduleId)) {
      const scale = Number.isFinite(subject.scale) && subject.scale>0 && subject.scale<=10 ? subject.scale : 1;
      data.prototypeToken.ring = {enabled:true,subject:{texture:subject.texture,scale}};
    }
  }
  return data;
}

function permitted(pack) {
  return pack.documentName === "Actor" && pack.visible === true &&
    pack.testUserPermission?.(game.user,CONST.DOCUMENT_OWNERSHIP_LEVELS.OBSERVER) === true &&
    (pack.metadata?.packageType !== "module" || game.modules.get(pack.metadata.packageName)?.active === true);
}

function fromPack(pack,id,name) {
  const row = pack.index?.get(id);
  if (!permitted(pack) || row?.type !== "npc" || title(row.name)!==name || row.visible===false ||
      pack.invalidDocumentIds?.has(id)) return;
  const uuid = pack.getUuid(id);
  const native = game.compendiumArt?.enabled !== false && game.compendiumArt?.get(uuid);
  const pf2e = game.pf2e?.system?.moduleArt?.map?.get(uuid);
  return mappedArt(native) ?? mappedArt({actor:pf2e?.img,token:pf2e?.prototypeToken});
}

const sheets = new WeakMap();
async function gallery(module, id, path, signal) {
  if (!path.startsWith("modules/" + id + "/") ||
      !/^modules\/[\w-]+\/(?:[\w-]+\/)*[\w.-]+\.json$/.test(path)) return [];
  const cache = sheets.get(module) ?? new Map();
  if (!cache.has(path)) {
    const route = foundry.utils.getRoute(path);
    const response = await fetch(route, {mode:"same-origin",credentials:"omit",redirect:"error",
      referrerPolicy:"no-referrer",signal:AbortSignal.any([signal,AbortSignal.timeout(3500)])});
    const data = JSON.parse(new TextDecoder().decode(await readBytes(response,4*1024*1024)));
    const rows = [];
    for (const entry of Object.values(data)) {
      const art = entry?.art;
      if (!title(entry?.label) || !pathFor(art?.portrait,id)) continue;
      rows.push({name:title(entry.label),info:{actor:art.portrait,token:{
        texture:{src:art.token,scaleX:art.scale,scaleY:art.scale},
        ring:{enabled:true,subject:{texture:art.subject,scale:art.scale}}
      }}});
    }
    cache.set(path,rows);
    sheets.set(module,cache);
  }
  return cache.get(path);
}

// Match only unique exact names. A renamed homebrew creature should never
// silently receive a guessed identity. Prefer the world's configured mapping.
export async function matchArtwork(name, active, signal) {
  const key = title(name);
  let match;
  if (game.compendiumArt?.size || game.pf2e?.system?.moduleArt?.map?.size) {
    const collections = new Set();
    for (const index of [game.compendiumArt, game.pf2e?.system?.moduleArt?.map]) {
      if (!index || index.enabled===false) continue;
      for (const uuid of index.keys()) {
        const collection = /^Compendium\.([\w-]+\.[\w-]+)\.Actor\.[\w-]+$/.exec(uuid)?.[1];
        if (collection) collections.add(collection);
      }
    }
    for (const collection of collections) {
      const pack = game.packs?.get(collection);
      if (!pack || !permitted(pack)) continue;
      if (!pack.indexed) await pack.getIndex();
      if (!active() || !permitted(pack)) return;
      for (const [id,row] of pack.index.entries()) {
        if (title(row.name)!==key) continue;
        const data = fromPack(pack,id,key);
        if (!data) continue;
        if (match) return;
        match = {data,label:pack.collection,current:() => game.packs.get(pack.collection)===pack &&
          JSON.stringify(fromPack(pack,id,key)) === JSON.stringify(data)};
      }
    }
    if (match) return match;
  }
  const candidates = [];
  for (const [id,module] of game.modules.entries()) {
    if (!module.active || !id.startsWith("pf2e-tokens-")) continue;
    for (const {sheet} of Object.values(module.flags?.galleryDatasheets ?? {})) {
      if (typeof sheet === "string") candidates.push({id,module,sheet});
    }
  }
  if (candidates.length>16) return;
  for (let i=0; i<candidates.length; i+=4) {
    if (!active()) return;
    const batch = candidates.slice(i,i+4);
    const groups = await Promise.all(batch.map(({id,module,sheet})=>gallery(module,id,sheet,signal)));
    for (const [j,rows] of groups.entries()) {
      const {id,module} = batch[j];
      for (const row of rows) {
        if (row.name!==key) continue;
        const data = mappedArt(row.info,id);
        if (!data || match) return;
        match = {data,label:id,current:()=>game.modules.get(id)===module && module.active &&
          JSON.stringify(mappedArt(row.info,id)) === JSON.stringify(data)};
      }
    }
  }
  return match;
}
