import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { FILTERS } from "../module/events.mjs";

test("registration uses a scoped verifier and never broadcasts the player or GM key", async t => {
  const hooks = {};
  const settings = new Map();
  const legacy = new Map();
  const posted = [];
  const sockets = [];
  const relay = "https://relay.example.org";
  const playerKey = "a".repeat(64);
  const gmKey = "b".repeat(64);
  const ticket = "c".repeat(64);
  let menu, verifier, onFilters, worldURL = "", filters = {};
  const player = {
    name: "User", id: "player", isGM: false, active: true,
    character: { id: "player-character", name: "Hero", hasPlayerOwner: true, type: "character" },
    setFlag: async (_, key, value) => { verifier = value; },
    getFlag: () => verifier
  };
  const gm = { id: "boss", name: "GM", active: true, isGM: true };
  const users = Object.assign([player, gm], { activeGM: gm });
  const saveHook = (name, callback) => { hooks[name] = callback; return callback; };
  Object.assign(globalThis, {
    game: { release:{generation:14}, modules:new Map([["power-word-quill-connector",{version:"0.2.11",active:true}]]),user: player, system: { id: "pf2e" }, world: { id: "table" }, users, ready: true,
            settings: { register: (module, key, options) => {
                assert.equal(module, "power-word-quill-connector");
                assert.equal(options.scope, key === "relay" ? "world" : ["events", "wizardSources"].includes(key) ? "user" : "client");
                assert.equal(options.config, false);
                if (key === "events") onFilters = options.onChange;
              },
              get: (_, key) => key === "relay" ? worldURL : key === "events" ? filters : settings.get(key) ?? {},
              set: async (_, key, value) => {
                if (key === "relay") worldURL = value;
                else if (key === "events") { filters = value; onFilters(filters); }
                else settings.set(key, value);
              },
              registerMenu: (_, key, options) => { menu = options.type; } } },
    Hooks: { once: saveHook, on: saveHook, off(name, callback) {
      assert.equal(hooks[name], callback);
      delete hooks[name];
    } },
    ui: { notifications: { info() {}, error: assert.fail, warn: assert.fail } },
    foundry: { applications: { api: { DialogV2: class { constructor(options) { this.opts = options; }
      addEventListener(event, callback) { if (event === "render") this.rendered = callback; } } } } },
    window: { addEventListener: saveHook, location:{origin:"https://foundry.example.org"} },
    document: { querySelector: () => null },
    fetch: async (url, options) => {
      posted.push({ url, options });
      return { ok: true, headers: new Headers({ "X-Call-Notes-Protocol": "1" }), json: async () => ({ ticket, protocol: 1 }) };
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
    value: { getItem: key => legacy.get(key), removeItem: key => legacy.delete(key) }
  });
  await import("../module/main.mjs");
  hooks.init();
  const checkboxes = Object.fromEntries(Object.keys(FILTERS).map(kind => ["event-" + kind, { checked: true }]));
  async function register(key) {
    const button = new menu().opts.buttons[0];
    const form = { elements: { relay: { value: relay }, secret: { value: key }, ...checkboxes } };
    await button.callback(null, { form });
    for (let i = 0; i < 100 && sockets.length < settings.size; i++) await setImmediate();
    assert.equal(posted.at(-1).options.headers.Authorization, "Bearer " + key);
    assert.equal(JSON.parse(posted.at(-1).options.body).protocol, 1);
    assert.equal(posted.at(-1).url, relay + "/v1/ticket");
    sockets.at(-1).onopen();
  }
  await register(playerKey);
  assert.equal(verifier, createHash("sha256").update("cn-v1:table:player:" + playerKey).digest("hex"));
  assert.deepEqual(sockets[0].sent, [ticket]);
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
  const settingsPanel = new menu();
  let check, report;
  settingsPanel.element = {querySelector: selector => selector === "[data-pwq-check]" ?
    {addEventListener: (_, callback) => { check = callback; }} : null};
  settingsPanel.rendered();
  Object.defineProperty(globalThis, "navigator", {configurable:true, value:{clipboard:{writeText: value => { report = value; }}}});
  worldURL = relay;
  await check();
  assert.ok(report.startsWith("PWQ-CHECK "));
  const snapshot = JSON.parse(report.slice(10));
  assert.deepEqual(snapshot, {role:"player", library:false, protocol:1, generation:14,
    version:"0.2.11",relay,world:"table",origin:"https://foundry.example.org",time:snapshot.time});
  assert.ok(Number.isSafeInteger(snapshot.time));
  worldURL = "";
  await assert.rejects(check(), /Save and connect/);
  const dialog = new menu().opts;
  assert.match(dialog.content, /recorder subscribed/);
  assert.match(dialog.content, /Saved in this browser/);
  assert.ok(!dialog.content.includes(playerKey));
  const save = dialog.buttons.find(b => b.action === "filters");
  checkboxes["event-chat"].checked = false;
  await save.callback(null, { form: { elements: checkboxes } });
  assert.equal(posted.length, 1);
  let lookups = 0;
  hooks.createChatMessage({ ...message, id: "filtered", get speaker() { lookups++; return {}; } });
  assert.equal(lookups, 0);
  sockets[0].bufferedAmount = 65537;
  hooks.createChatMessage({ ...message, get visible() { lookups++; return true; } });
  assert.equal(lookups, 0);
  sockets[0].bufferedAmount = 0;
  assert.equal(sockets[0].sent.length, 2);
  const turn = { hidden: false, visible: true, actor: player.character, token: { hidden: false, actor: player.character } };
  game.combat = { active: true, visible: true, round: 1, combatant: turn, combatants: [turn] };
  hooks.updateCombat(game.combat, { round: 1 });
  hooks.combatTurnChange(game.combat);
  assert.deepEqual(sockets[0].sent.slice(2).map(s => JSON.parse(s).kind), ["encounter_start", "round", "turn"]);
  checkboxes["event-encounter"].checked = false;
  await save.callback(null, { form: { elements: checkboxes } });
  game.combat.round++;
  game.combat.combatants = { some() { lookups++; return true; } };
  hooks.combatTurnChange(game.combat);
  hooks.deleteCombat(game.combat);
  assert.equal(lookups, 0);
  game.combat.combatants = [turn];
  checkboxes["event-encounter"].checked = true;
  await save.callback(null, { form: { elements: checkboxes } });
  hooks.combatTurnChange(game.combat);
  assert.equal(sockets[0].sent.length, 5);
  sockets[0].onmessage({ data: JSON.stringify({ listening: false }) });
  hooks.createChatMessage(message);
  assert.equal(sockets[0].sent.length, 5);
  game.system.id = "other";
  await game.settings.set(null, "events", { encounter: true });
  assert.doesNotMatch(new menu().opts.content, /name="event-encounter" checked/);
  await save.callback(null, { form: { elements: checkboxes } });
  assert.equal(filters.markerScope, "player");
  assert.match(new menu().opts.content, /name="event-encounter" checked/);
  sockets[0].onmessage({ data: JSON.stringify({ listening: true }) });
  hooks.combatTurnChange(game.combat);
  assert.equal(sockets[0].sent.length, 5);
  game.combat.round++;
  hooks.combatTurnChange(game.combat);
  assert.deepEqual(sockets[0].sent.slice(5).map(s => JSON.parse(s).kind), ["round", "turn"]);
  sockets[0].onmessage({ data: JSON.stringify({ listening: false }) });
  game.system.id = "pf2e";
  game.user = gm;
  assert.doesNotMatch(new menu().opts.content, /name="event-encounter" checked/);
  await register(gmKey);
  sockets[1].onmessage({ data: JSON.stringify({ ready: true }) });
  assert.equal(worldURL, relay);
  assert.ok(new menu().opts.content.includes(relay));
  assert.ok(!new menu().opts.content.includes(gmKey));
  const messages = sockets[1].sent;
  assert.deepEqual(JSON.parse(messages[1]), { players: [{ name: "User", id: "player", token: "Hero", verifier }] });
  assert.ok(!messages.join("").includes(gmKey));
  assert.ok(!messages.join("").includes(playerKey));
  let reads = 0;
  player.getFlag = () => { reads++; return verifier; };
  for (let i = 0; i < 1000; i++) {
    hooks.updateActor(player.character, { system: { attributes: { hp: { value: i } } } });
    hooks.updateUser(player, { flags: { unrelated: { value: i } } });
  }
  assert.equal(reads, 0);
  hooks.updateActor(player.character, { name: "Hero" });
  assert.equal(messages.length, 2);
  player.active = false;
  hooks.userConnected(player, false);
  assert.deepEqual(JSON.parse(messages[2]), { players: [] });
  player.active = true;
  hooks.userConnected(player, true);
  assert.equal(messages[3], messages[1]);
  player.character.prototypeToken = { name: "Mira" };
  hooks.updateActor(player.character, { "prototypeToken.name": "Mira" });
  assert.equal(JSON.parse(messages[4]).players[0].token, "Mira");
  verifier = undefined;
  hooks.updateUser(player, { flags: { "power-word-quill-connector": { "-=verifier": null } } });
  assert.deepEqual(JSON.parse(messages[5]), { players: [] });
  verifier = "d".repeat(64);
  hooks.updateUser(player, { "flags.power-word-quill-connector.verifier": verifier });
  assert.equal(JSON.parse(messages[6]).players[0].verifier, verifier);

  const errors = [];
  const success = globalThis.fetch;
  ui.notifications.error = ui.notifications.warn = message => errors.push(message);
  for (const [code, phrase] of [[403, /GM key/], [409, /already connected/], [429, /Retrying in 42s/],
                                [503, /foundry_url/], [426, /protocol mismatch/], [200, /protocol mismatch/]]) {
    globalThis.fetch = async () => ({ status: code, headers: new Headers({ "Retry-After": "42" }),
      ok: code === 200, json: async () => ({ ticket, protocol: 42 }) });
    hooks.ready();
    await setImmediate();
    hooks.pagehide();
    const diagnostic = errors.pop();
    assert.match(diagnostic, phrase);
    assert.ok(!diagnostic.includes(gmKey));
    assert.equal(sockets.length, 2);
  }
  globalThis.fetch = success;
  hooks.ready();
  await setImmediate();
  sockets[2].onopen();
  sockets[2].onmessage({ data: JSON.stringify({ ready: true }) });
  assert.deepEqual(sockets[2].sent, [ticket, messages[6]]);
  // The active full GM enrols a separate key. Only the scoped digest
  // reaches browser storage or the browser WebSocket.
  globalThis.CONST = { USER_ROLES: { GAMEMASTER: 4 } };
  gm.role = 4;
  const desktopKey = "1".repeat(64);
  const desktopHash = createHash("sha256").update("pwq-library-v2:table:boss:" + desktopKey).digest("hex");
  const config = new menu().opts;
  assert.match(config.content, /GM desktop key/);
  const form = { elements: { relay: { value: relay }, secret: { value: "" }, library: { checked: true },
                              desktop: { value: gmKey } } };
  await config.buttons[0].callback(null, { form });
  assert.match(errors.pop(), /separate GM desktop key/);
  form.elements.desktop.value = desktopKey;
  await config.buttons[0].callback(null, { form });
  const enrolled = sockets.at(-1);
  enrolled.onopen();
  enrolled.onmessage({ data: JSON.stringify({ ready: true, library: 2 }) });
  assert.deepEqual(JSON.parse(enrolled.sent[1]), { library: 2, enable: desktopHash });
  assert.ok(!JSON.stringify([...settings.values()]).includes(desktopKey));
  assert.ok(!enrolled.sent.join("").includes(desktopKey));
  assert.ok(!enrolled.sent.join("").includes(gmKey));
  assert.ok(!new menu().opts.content.includes(desktopHash));
  Object.assign(game, { journal: [], actors: [], items: [], scenes: [] });
  assert.equal(hooks.updateItem, undefined);
  enrolled.onmessage({ data: JSON.stringify({ library: 2, session: "desktop", request: { op: "list" } }) });
  await setImmediate();
  assert.equal(JSON.parse(JSON.parse(enrolled.sent.at(-1)).chunk).gm, true);
  assert.equal(hooks.sightRefresh, undefined);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const before = enrolled.sent.length;
  for (let i = 0; i < 1000; i++) {
    hooks.updateScene({}, { _id: "scene", "environment.darknessLevel": 0.5 });
    hooks.updateItem({ inCompendium: true }, { name: "Compendium" });
    hooks.updateItem({ parent: { isToken: true } }, { name: "Synthetic" });
    t.mock.timers.tick(16);
  }
  assert.equal(enrolled.sent.length, before);
  hooks.updateScene({}, { ownership: { default: 0 } });
  hooks.updateItem({}, { system: { identified: false } });
  hooks.updateJournalEntryPage({}, { text: { content: "New page" } });
  t.mock.timers.tick(100);
  assert.equal(enrolled.sent.length, before + 1);
  assert.deepEqual(JSON.parse(enrolled.sent.at(-1)), { library: 2, session: "desktop", invalidate: true });
  hooks.updateItem({}, { name: "Changed again" });
  enrolled.onmessage({ data: JSON.stringify({ library: 2, session: "desktop", close: true }) });
  t.mock.timers.tick(100);
  assert.equal(enrolled.sent.length, before + 1);
  assert.equal(hooks.updateItem, undefined);
  assert.equal(hooks.updateScene, undefined);
  t.mock.timers.reset();
  form.elements.desktop.value = "";
  form.elements.library.checked = false;
  await config.buttons[0].callback(null, { form });
  assert.ok(!JSON.stringify([...settings.values()]).includes(desktopHash));
  assert.ok(!JSON.stringify([...settings.values()]).includes(desktopKey));
  // The full GM can choose just the recorder, without granting library access.
  Object.assign(form.elements, checkboxes, { recorder: { checked: true } });
  form.elements.desktop.value = desktopKey;
  await config.buttons[0].callback(null, { form });
  const recorder = sockets.at(-1);
  recorder.onopen();
  recorder.onmessage({ data: JSON.stringify({ ready: true, library: 2, rolls: 1, gmEvents: 1 }) });
  assert.deepEqual(JSON.parse(recorder.sent[1]), { recorder: desktopHash });
  assert.ok(!recorder.sent.join("").includes(desktopKey));
  assert.ok(!recorder.sent.join("").includes("library"));
  const publicRoll = { ...message, author: gm, isRoll: true, rolls: [
    { total: 43, dice: [{ faces: 20, results: [{ result: 17, active: true }] }] }
  ] };
  const [die] = publicRoll.rolls[0].dice;
  die.results.push({ result: 7, active: false, discarded: true });
  publicRoll.rolls[0].terms = [die, { operator: "+" }, { number: 26 }];
  game.modules = new Map([["dice-so-nice", { active: true }]]);
  game.dice3d = {};
  gm.getFlag = () => ({ global: { diceColor: "#fe9" } });
  const beforeRoll = recorder.sent.length;
  hooks.createChatMessage(publicRoll);
  assert.equal(recorder.sent.length, beforeRoll);
  recorder.onmessage({ data: JSON.stringify({ listening: true }) });
  hooks.createChatMessage(publicRoll);
  assert.equal(JSON.parse(recorder.sent.at(-1)).d20, 17);
  assert.equal(JSON.parse(recorder.sent.at(-1)).dieStyle, undefined);
  assert.equal(JSON.parse(recorder.sent.at(-1)).dice, undefined);
  recorder.onmessage({ data: JSON.stringify({ listening: true, dieStyle: 1, dice: 1 }) });
  hooks.createChatMessage(publicRoll);
  assert.equal(recorder.sent.length, beforeRoll + 1);
  hooks.createChatMessage({ ...publicRoll, id: "nextRoll" });
  assert.deepEqual(JSON.parse(recorder.sent.at(-1)).dieStyle, { body: 0xffee99 });
  assert.equal(JSON.parse(recorder.sent.at(-1)).dice.faces[1].value, 7);
  hooks.createChatMessage({ ...publicRoll, whisper: ["boss"] });
  recorder.onmessage({ data: JSON.stringify({ listening: false }) });
  hooks.createChatMessage(publicRoll);
  assert.equal(recorder.sent.length, beforeRoll + 2);
  hooks.pagehide();
});
