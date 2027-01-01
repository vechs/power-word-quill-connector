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
  const name = "pwq-" + crypto.randomUUID() + ".png";
  const file = new File([image], name, {type:"image/png"});
  const saved = await picker.upload("data",folder,file,{}, {notify:false});
  if (!active() || saved?.path !== folder + "/" + name) throw Error();
  return saved.path;
}

export function tokenizer() {
  const preferred = game.modules?.get("tokenizer-2");
  if (preferred?.active && typeof preferred.api?.tokenize === "function") {
    return { label:"Tokenizer 2", module:preferred, run:actor => preferred.api.tokenize(actor,{
      useActorImg:true, forceDynamicRing:true, filename:"pwq-" + crypto.randomUUID()
    }) };
  }
  const legacy = game.modules?.get("vtta-tokenizer");
  if (legacy?.active && typeof legacy.api?.autoToken === "function") {
    return { label:"Tokenizer", module:legacy, run:actor =>
      legacy.api.autoToken(actor,{nameSuffix:"-" + crypto.randomUUID(), addFrame:true}) };
  }
}
