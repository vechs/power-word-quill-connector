import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

test("registration uses a scoped verifier and never broadcasts the player or GM key", async () => {
  const hooks = {};
  const settings = new Map();
  const posted = [];
  const sockets = [];
  const relay = "https://relay.example.org";
  const playerKey = "a".repeat(64);
  const gmKey = "b".repeat(64);
  let menu, verifier, worldURL = "";
  const player = {
    name: "User", id: "player", isGM: false, active: true,
    character: { name: "Hero", hasPlayerOwner: true, type: "character" },
    setFlag: async (_, key, value) => { verifier = value; },
    getFlag: () => verifier
  };
  const gm = { id: "boss", name: "GM", active: true, isGM: true };
  const users = Object.assign([player, gm], { activeGM: gm });
  const saveHook = (name, callback) => { hooks[name] = callback; };
  Object.assign(globalThis, {
    game: { user: player, system: { id: "pf2e" }, world: { id: "table" }, users, ready: true,
            settings: { register: (_, key, options) => { assert.equal(options.scope, "world"); },
              get: () => worldURL, set: async (_, key, value) => { worldURL = value; },
              registerMenu: (_, key, options) => { menu = options.type; } } },
    Hooks: { once: saveHook, on: saveHook },
    ui: { notifications: { info() {}, error: assert.fail, warn: assert.fail } },
    foundry: { applications: { api: { DialogV2: class { constructor(options) { this.opts = options; } } } } },
    window: { addEventListener: saveHook },
    fetch: async (url, options) => {
      posted.push({ url, options });
      return { ok: true, json: async () => ({ ticket: "one-time-ticket" }) };
    },
    WebSocket: class {
      static OPEN = 1;
      readyState = 1;
      sent = [];
      constructor() { sockets.push(this); }
      send(text) { this.sent.push(text); }
      close() {}
    }
  });
  Object.defineProperty(globalThis, "localStorage", {
    value: { getItem: key => settings.get(key), setItem: (key, value) => settings.set(key, value) }
  });
  await import("../module/main.mjs");
  hooks.init();
  async function register(key) {
    const button = new menu().opts.buttons[0];
    const form = { elements: { relay: { value: relay }, secret: { value: key } } };
    await button.callback(null, { form });
    for (let i = 0; i < 100 && sockets.length < settings.size; i++) await setImmediate();
    assert.equal(posted.at(-1).options.headers.Authorization, "Bearer " + key);
    assert.equal(posted.at(-1).url, relay + "/v1/ticket");
    sockets.at(-1).onopen();
  }
  await register(playerKey);
  assert.equal(verifier, createHash("sha256").update("cn-v1:table:player:" + playerKey).digest("hex"));
  assert.deepEqual(sockets[0].sent, ["one-time-ticket"]);
  const message = { id: "chat1", author: player, content: "Hello", visible: true,
    isContentVisible: true, blind: false, whisper: [], rolls: [], isRoll: false };
  hooks.createChatMessage(message);
  assert.equal(sockets[0].sent.length, 1);
  sockets[0].onmessage({ data: JSON.stringify({ ready: true, listening: true }) });
  hooks.createChatMessage({ ...message, whisper: ["boss"] });
  hooks.createChatMessage({ ...message, blind: true });
  assert.equal(sockets[0].sent.length, 1);
  hooks.createChatMessage(message);
  assert.deepEqual(JSON.parse(sockets[0].sent[1]), { id: "chat1", user: "User", kind: "chat", text: "Hello" });
  sockets[0].onmessage({ data: JSON.stringify({ listening: false }) });
  hooks.createChatMessage(message);
  assert.equal(sockets[0].sent.length, 2);
  game.user = gm;
  await register(gmKey);
  assert.equal(worldURL, relay);
  assert.ok(new menu().opts.content.includes(relay));
  const messages = sockets[1].sent;
  assert.deepEqual(JSON.parse(messages[1]), { players: [{ name: "User", id: "player", token: "Hero", verifier }] });
  assert.ok(!messages.join("").includes(gmKey));
  assert.ok(!messages.join("").includes(playerKey));
  player.active = false;
  hooks.userConnected(player, false);
  assert.deepEqual(JSON.parse(messages[2]), { players: [] });
});
