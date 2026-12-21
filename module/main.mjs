import { clean, project } from "./events.mjs";

const MODULE = "call-notes";
const HEX = /^[0-9a-f]{64}$/;

const key = () => [MODULE, game.world.id, game.user.id, game.user.isGM ? "gm" : "player"].join(".");
let socket, retry, listening = false, generation = 0, failures = 0;

function endpoint(input) {
  const url = new URL(input);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw Error("Use a plain HTTPS relay URL.");
  }
  return url.href.replace(/\/+$/, "");
}

async function verifier(secret) {
  const data = new TextEncoder().encode(`cn-v1:${game.world.id}:${game.user.id}:${secret}`);
  const hash = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("");
}

async function register(button) {
  const { relay, secret } = button.form.elements;
  try {
    const url = endpoint(relay.value.trim());
    const token = secret.value.trim();
    if (!HEX.test(token)) throw Error();
    // Only the public relay address is world-readable. Existing credentials
    // stay pinned to the URL that was confirmed when the key was entered.
    if (game.user.isGM) await game.settings.set(MODULE, "relay", url);
    else await game.user.setFlag(MODULE, "verifier", await verifier(token));
    localStorage.setItem(key(), JSON.stringify({ url, token }));
    restart();
  } catch {
    ui.notifications.error("Call Notes needs HTTPS, a 64-character lowercase hexadecimal key and permission to save settings.");
  }
}

async function unregister() {
  stop();
  localStorage.removeItem(key());
  try {
    if (!game.user.isGM) await game.user.unsetFlag(MODULE, "verifier");
    ui.notifications.info("Call Notes disconnected.");
  } catch {
    ui.notifications.error("Call Notes stopped locally. Retry Disconnect to revoke registration in Foundry.");
  }
}

Hooks.once("init", () => {
  game.settings.register(MODULE, "relay", {
    name: "Relay URL", scope: "world", config: false, type: String, default: ""
  });
  class Settings extends foundry.applications.api.DialogV2 {
    constructor() {
      const gm = game.user.isGM;
      const address = game.settings.get(MODULE, "relay")
        .replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
      const label = gm ? "GM relay key" : "Player token";
      const hint = gm
        ? "Connect the relay once. Players register themselves automatically. The key stays in this browser for your world and GM account. Use a trusted, separate browser profile."
        : "Verify the relay address matches Call Notes, then paste your player token. This browser remembers it for your world and user. Only public events are shared while your recorder is connected.";
      super({
        window: { title: "Call Notes" },
        content: `<p>${hint}</p>
          <p>Relay status · ${socket?.readyState === WebSocket.OPEN ? "Connected" : "Offline"}</p>
          <label>Relay URL <input type="url" name="relay" value="${address}" placeholder="https://relay.example.org"></label>
          <label>${label} <input type="password" name="secret" autocomplete="new-password" maxlength="64"></label>`,
        buttons: [
          { action: "save", label: "Connect", callback: (_, button) => register(button) },
          { action: "forget", label: "Disconnect and forget", callback: unregister }
        ]
      });
    }
  }
  game.settings.registerMenu(MODULE, "connection", {
    name: "Call Notes", label: "Configure relay", restricted: false,
    icon: "fa-solid fa-link", type: Settings
  });
});

function roster() {
  if (!game.user.isGM || socket?.readyState !== WebSocket.OPEN) return;
  const players = [];
  for (const u of game.users) {
    if (u.isGM || !u.active) continue;
    const hash = u.getFlag(MODULE, "verifier");
    const name = clean(u.name, 100);
    if (!name || !HEX.test(hash)) continue;
    const actor = u.character;
    const token = actor?.hasPlayerOwner && actor.type === "character"
      ? clean(actor.prototypeToken?.name ?? actor.name, 100) : "";
    players.push({ id: u.id, name, token, verifier: hash });
  }
  socket.send(JSON.stringify({ players }));
}

function stop() {
  generation++;
  clearTimeout(retry);
  listening = false;
  socket?.close();
  socket = undefined;
}

function restart() {
  stop();
  failures = 0;
  void connect(generation);
}

async function connect(version) {
  const gm = game.user.isGM;
  if (gm && game.users.activeGM?.id !== game.user.id) return;
  const saved = localStorage.getItem(key());
  if (!saved) return;
  const later = () => {
    if (version !== generation) return;
    listening = false;
    if (!failures++) ui.notifications.warn("Call Notes relay offline. Check GM, registration and relay settings. Retrying.");
    retry = setTimeout(() => connect(version), Math.min(30000, 1000 * 2 ** failures));
  };
  try {
    const { token, url } = JSON.parse(saved);
    if (!HEX.test(token) || endpoint(url) !== url) throw Error();
    if (!gm && game.user.getFlag(MODULE, "verifier") !== await verifier(token)) return;
    // Browsers cannot attach an Authorization header to WebSocket(). Use
    // authenticated HTTPS first, then consume a short-lived single-use ticket.
    const response = await fetch(url + "/v1/ticket", {
      method: "POST", credentials: "omit", redirect: "error", cache: "no-store",
      referrerPolicy: "no-referrer", signal: AbortSignal.timeout(8000),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ world: game.world.id, role: gm ? "gm" : "player", id: game.user.id })
    });
    if (!response.ok) throw Error();
    const { ticket } = await response.json();
    if (version !== generation) return;
    const ws = new WebSocket(url.replace(/^https:/, "wss:") + "/v1/module");
    socket = ws;
    ws.onopen = () => {
      if (version !== generation) return ws.close();
      ws.send(ticket);
      if (gm) roster();
    };
    ws.onmessage = event => {
      if (version !== generation) return;
      const data = JSON.parse(event.data);
      if (data.ready === true) {
        failures = 0;
        ui.notifications.info("Call Notes relay connected.");
      }
      if (!gm) listening = data.listening === true;
    };
    ws.onclose = later;
  } catch { later(); }
}

Hooks.once("ready", restart);
window.addEventListener("pagehide", stop);
window.addEventListener("pageshow", event => { if (event.persisted) restart(); });
for (const hook of ["updateUser", "userConnected", "deleteUser", "createUser"]) {
  Hooks.on(hook, user => {
    if (!game.ready) return;
    if (game.user.isGM) {
      if (game.users.activeGM?.id !== game.user.id) stop();
      else if (!socket || socket.readyState === WebSocket.CLOSED) restart();
      else roster();
    } else if (user.id === game.user.id && !user.getFlag(MODULE, "verifier")) stop();
  });
}
Hooks.on("updateActor", actor => {
  if (game.user.isGM && game.users.some(u => u.character?.id === actor.id)) roster();
});
Hooks.on("createChatMessage", message => {
  if (!listening || socket?.readyState !== WebSocket.OPEN || socket.bufferedAmount > 65536) return;
  try {
    const event = project(game, message);
    if (event) socket.send(JSON.stringify(event));
  } catch {
    // Unknown system data fails closed. Never log the underlying message.
  }
});
