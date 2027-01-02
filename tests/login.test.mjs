import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

const moduleId = "power-word-quill-connector";
const url = "https://relay.example.org";
const token = "a".repeat(64);
const gmKey = "b".repeat(64);
const ticket = "c".repeat(64);
const hash = createHash("sha256").update("cn-v1:table:user:" + token).digest("hex");
const local = new Map();
const legacy = new Map();
const gm = { id: "boss", isGM: true, active: true };
const player = {
  id: "user", name: "Player", active: true, isGM: false, hash,
  getFlag() { return this.hash; },
  async unsetFlag() { this.hash = undefined; }
};
let instance = 0;

// A fresh module and settings registry per login, retaining browser storage.
async function login(user, activeGM = gm, world = "table", responses = [], relay = "https://unconfirmed.example.org") {
  const hooks = {}, registrations = new Map(), requests = [], sockets = [], errors = [];
  let menu;
  const on = (name, callback) => { hooks[name] = callback; };
  const settings = {
    register(_, name, config) {
      assert.ok(!registrations.has(name));
      registrations.set(name, config);
    },
    registerMenu(_, name, config) { menu = config.type; },
    get(_, name) {
      if (name === "relay") return relay;
      return local.get(name) ?? registrations.get(name).default;
    },
    async set(_, name, value) {
      const config = registrations.get(name);
      if (name === "events") return;
      assert.equal(config.scope, "client");
      assert.equal(config.config, false);
      local.set(name, structuredClone(value));
    }
  };
  Object.assign(globalThis, {
    game: { ready: true, user, users: Object.assign([gm, player], { activeGM }), settings,
      system: { id: "pf2e" }, world: { id: world } },
    window: { addEventListener: on }, document: { querySelector: () => null },
    foundry: { applications: { api: { DialogV2: class { constructor(options) { this.opts = options; } } } } },
    Hooks: { once: on, on },
    ui: { notifications: { info() {}, warn() {}, error(message) { errors.push(message); } } },
    fetch: async (address, options) => {
      requests.push({ address, ...options });
      const status = responses.shift() ?? 200;
      return { status, ok: status === 200, headers: new Headers(), json: async () => ({ protocol: 1, ticket }) };
    },
    WebSocket: class {
      static OPEN = 1;
      readyState = 1;
      sent = [];
      constructor() { sockets.push(this); }
      send(value) { this.sent.push(value); }
      close() { this.readyState = 3; }
    }
  });
  Object.defineProperty(globalThis, "localStorage", { configurable: true,
    value: { getItem: key => legacy.get(key), removeItem: key => legacy.delete(key) } });
  await import("../module/main.mjs?login=" + ++instance);
  hooks.init();
  await hooks.ready();
  return { hooks, requests, sockets, errors, dialog: () => new menu().opts };
}

function authenticate(client, key) {
  const request = client.requests.at(-1);
  assert.equal(request.address, url + "/v1/ticket");
  assert.equal(request.headers.Authorization, "Bearer " + key);
  assert.equal(JSON.parse(request.body).role, key === gmKey ? "gm" : "player");
  const ws = client.sockets.at(-1);
  ws.onopen();
  assert.deepEqual(ws.sent, [ticket]);
  ws.onmessage({ data: JSON.stringify({ ready: true, listening: false }) });
  return ws;
}

test("GM and player credentials migrate and survive independent cold starts", async () => {
  legacy.set(moduleId + ".table.boss.gm", JSON.stringify({ token: gmKey, url }));
  legacy.set(moduleId + ".table.user.player", JSON.stringify({ token, url }));
  for (let pass = 0; pass < 2; pass++) {
    const host = await login(gm);
    const ws = authenticate(host, gmKey);
    assert.equal(JSON.parse(ws.sent[1]).players[0].verifier, hash);
    assert.equal(host.errors.length, 0);
    host.hooks.pagehide();

    const guest = await login(player, pass ? gm : null);
    if (!pass) {
      assert.equal(guest.requests.length, 0);
      assert.match(guest.dialog().content, /Waiting for the active GM/);
      game.users.activeGM = gm;
      await guest.hooks.userConnected(gm, true);
    }
    authenticate(guest, token);
    assert.match(guest.dialog().content, /waiting for the recorder/);
    assert.equal(guest.errors.length, 0);
    guest.hooks.pagehide();
  }
  assert.equal(legacy.size, 0);
  assert.equal(local.size, 2);
  for (const args of [[player, gm, "other"], [{ ...gm, id: "other" }], [{ ...gm, id: player.id }]]) {
    const other = await login(...args);
    assert.equal(other.requests.length, 0);
    assert.doesNotMatch(other.dialog().content, /Saved in this browser/);
    other.hooks.pagehide();
  }

  const guest = await login(player);
  const dialog = guest.dialog();
  assert.ok(dialog.content.includes(url));
  assert.ok(!dialog.content.includes("unconfirmed.example.org"));
  const form = { elements: { relay: { value: "https://changed.example.org" }, secret: { value: "" } } };
  await dialog.buttons[0].callback(null, { form });
  assert.match(guest.errors.pop(), /new key/);
  assert.equal(guest.requests.length, 1);
  form.elements.relay.value = url;
  for (const [, field] of dialog.content.matchAll(/name="(event-\w+)"/g)) form.elements[field] = { checked: true };
  await dialog.buttons[0].callback(null, { form });
  assert.equal(guest.requests.length, 2);
  authenticate(guest, token);
  assert.equal(guest.errors.length, 0);
  await dialog.buttons.find(b => b.action === "forget").callback();
  assert.equal(player.hash, undefined);
  assert.ok(guest.sockets.every(ws => ws.readyState === 3));
  const forgotten = await login(player);
  assert.equal(forgotten.requests.length, 0);
  const host = await login(gm);
  authenticate(host, gmKey);
  host.hooks.pagehide();
});

test("waiting for the relay does not exhaust retries during GM roster sync", async t => {
  local.clear();
  legacy.clear();
  player.hash = hash;
  legacy.set(moduleId + ".table.user.player", JSON.stringify({ token, url }));
  const timers = new Map();
  t.mock.method(globalThis, "setTimeout", (callback, delay) => {
    timers.set(callback, delay);
    return callback;
  });
  t.mock.method(globalThis, "clearTimeout", id => timers.delete(id));
  const guest = await login(player, gm, "table", [503, 503, 503, 503, 403, 200]);
  for (const delay of [2000, 4000, 8000, 16000, 8000]) {
    assert.equal(timers.size, 1);
    const [[retry, ms]] = timers;
    assert.equal(ms, delay);
    timers.delete(retry);
    await retry();
  }
  authenticate(guest, token);
  assert.equal(timers.size, 0);
  guest.hooks.pagehide();
  player.hash = "d".repeat(64);
  const revoked = await login(player);
  assert.equal(revoked.requests.length, 0);
  assert.match(revoked.errors[0], /Registration has changed/);
});

test("clipboard setup requires this player, world, relay and explicit approval", async () => {
  const user = { ...player, hash: undefined, async setFlag(_, name, value) {
    assert.equal(name, "verifier");
    this.hash = value;
  } };
  local.clear();
  legacy.clear();
  const guest = await login(user, gm, "table", [], url);
  const dialog = guest.dialog();
  const form = { elements: { relay: { value: url }, secret: { value: "" } } };
  for (const [, field] of dialog.content.matchAll(/name="(event-\w+)"/g)) form.elements[field] = { checked: true };
  const submit = async changes => {
    form.elements.secret.value = JSON.stringify({ pwq: 1, relay: url, world: "table", token, ...changes });
    await dialog.buttons[0].callback(null, { form });
  };
  let confirmations = 0;
  foundry.applications.api.DialogV2.confirm = async () => { confirmations++; return false; };
  for (const changes of [{ pwq: 2 }, { extra: true }, { world: "other" }, { relay: url + "/path" }, { token: 1 }]) {
    await submit(changes);
  }
  form.elements.relay.value = "https://other.example.org";
  await submit({ relay: form.elements.relay.value });
  form.elements.relay.value = url;
  assert.equal(confirmations, 0);
  await submit({});
  assert.equal(confirmations, 1);
  foundry.applications.api.DialogV2.confirm = async () => { game.world.id = "other"; return true; };
  await submit({});
  game.world.id = "table";
  assert.equal(user.hash, undefined);
  assert.equal(local.size, 0);
  assert.equal(guest.requests.length, 0);
  foundry.applications.api.DialogV2.confirm = async () => true;
  await submit({});
  assert.equal(user.hash, hash);
  authenticate(guest, token);
  assert.ok(!guest.dialog().content.includes(token));
  assert.ok(!guest.errors.join().includes(token));
  guest.hooks.pagehide();
});

test("only an active full PF2e GM advertises a connector version to a negotiating relay", async () => {
  globalThis.CONST = { USER_ROLES: { GAMEMASTER:4 } };
  for (const [role, system, wizard, expected, art] of [[4,"pf2e",1,true], [4,"pf2e",1,true,true], [3,"pf2e",1,false],
    [4,"dnd5e",1,false], [4,"other",1,false], [4,"pf2e",undefined,false]]) {
    local.clear();
    legacy.set(moduleId + ".table.boss.gm", JSON.stringify({token:gmKey,url}));
    const user = {...gm,role};
    const host = await login(user,user);
    game.system.id = system;
    game.modules = new Map([[moduleId, {version:"1.2.3"}]]);
    if (role === 4 && system === "pf2e") assert.match(host.dialog().content, /Connect the active GM/);
    const ws = host.sockets[0];
    ws.onopen();
    ws.onmessage({data:JSON.stringify({ready:true, library:2, wizard, ...(art ? {wizardGrant:true,wizardArtwork:1,wizardRuleProfiles:1,wizardTemplateOrigin:1} : {})})});
    const hints = host.dialog().content;
    if (role === 3) assert.doesNotMatch(hints, /Wizard review/);
    else if (system === "dnd5e") assert.match(hints, /manual drafts/);
    else if (system === "other") assert.match(hints, /requires a PF2e world/);
    else if (art) assert.match(hints, /Signed Wizard review connected/);
    else assert.match(hints, /has not enabled signed Wizard review/);
    assert.deepEqual(ws.sent.slice(1).map(s => JSON.parse(s)).filter(x => x.wizard),
      expected ? [{wizard:1,connector:"1.2.3", ...(art ? {wizardArtwork:1,wizardRuleProfiles:1,wizardTemplateOrigin:1} : {})}] : []);
    host.hooks.pagehide();
  }
});
