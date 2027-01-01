import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { fixture, gm, encounterWorld } from "./library-fixture.mjs";

const draft = { system:"pf2e", kind:"encounter", name:"Bridge", description:"Night crossing.",
  party_level:1, party_size:4, creatures:[{ name:"Guard", count:2, level:1 }] };

async function preview(variant) {
  const f = fixture(gm);
  const { game, writes, controls } = f;
  let scene, combat;
  game.system = { id:"pf2e" };
  const messages = [];
  globalThis.ui = { notifications:{ warn:text => messages.push(text), info:text => messages.push(text) } };
  const actor = {
    name:"Knight", type:"npc", id:"a1", uuid:"Actor.a1", visible:true,
    system:{ details:{ level:{ value:1 } } }, testUserPermission:() => true,
    async getTokenDocument(data, { parent }) {
      assert.equal(parent, scene);
      return { toObject:() => ({ ...data, actorId:"a1", _id:"old", width:1, height:1,
        hidden:variant !== "unsetHidden" }) };
    }
  };
  game.actors = Object.assign([actor], { get:id => game.actors.find(a => a.id === id) });
  encounterWorld(f, (type, doc) => {
    if (type === "Scene") {
      scene = doc;
      if (variant === "hex") scene.grid.type = 2;
      scene.createEmbeddedDocuments = async (type, payload) => {
        writes.push({ type, payload:structuredClone(payload) });
        if (variant === "throw") throw Error("unknown");
        if (variant === "partial") payload.pop();
        if (variant === "altered") payload[0].hidden = false;
        const created = payload.map((d,i) => ({ parent:scene, id:"new"+i, toObject:() => d }));
        scene.tokens.push(...created);
        return created;
      };
    }
    if (type === "Combat") {
      combat = doc;
      combat.createEmbeddedDocuments = async (type, payload) => {
        writes.push({ type, payload:structuredClone(payload) });
        if (variant === "lost") throw Error("unknown");
        if (variant === "missing") payload.pop();
        if (variant === "visible") payload[0].hidden = false;
        const created = payload.map((row,i) => ({ ...row, parent:combat, id:"member"+i }));
        combat.combatants.push(...created);
        return created;
      };
    }
  });
  const request = f.run({ op:"wizard", draft }, 1, { wizard:1 });
  assert.equal(controls[0].options.content.includes("Preview hidden tokens"), true);
  controls[0].options.buttons[1].callback(null, { form:{ elements:{
    npc0:{value:"a1"}, stage:{checked:variant !== "off"},
    col:{value:variant === "overflow" ? "40" : "2"}, row:{value:"1"}
  } } });
  await tick();
  controls[1].choose("publish");
  assert.deepEqual(await request, { op:"result", status:"created" });
  await tick();
  assert.equal(writes.length, 3);
  return { ...f, scene, combat, messages };
}

test("independent opt-in and exact preview precede one hidden token batch", async () => {
  const { controls, writes, messages } = await preview();
  const dialog = controls[2];
  assert.match(dialog.options.content, /&lt;Ground&gt;.*ground/);
  assert.match(dialog.options.content, /Knight · a1/);
  assert.equal(dialog.options.buttons.find(b => b.default).action, "cancel");
  dialog.choose("place");
  await tick();
  assert.equal(writes.length, 5);
  assert.equal(writes[3].type, "Token");
  assert.deepEqual(writes[3].payload, [100,200].map(x =>
    ({ actorId:"a1", level:"ground", width:1, height:1, x, y:0, hidden:true, actorLink:false })));
  assert.match(messages[0], /placed the reviewed/);
  assert.equal(game.combat.id, "old");
  assert.notEqual(canvas.scene, game.scenes.at(-1));
  assert.equal(writes[4].type, "Combatant");
  assert.deepEqual(writes[4].payload, ["new0", "new1"].map(tokenId => ({
    actorId:"a1", sceneId:game.scenes.at(-1).id, name:"PWQ NPC", tokenId, hidden:true, initiative:null
  })));
});

test("placement stays off without explicit opt-in, a suitable grid and validated token documents", async () => {
  for (const variant of ["off","hex","unsetHidden","overflow"]) {
    const { controls } = await preview(variant);
    assert.equal(controls.length, 2);
  }
});

test("reject stale scene, journal, authority and actor changes after staging", async () => {
  for (const variant of ["cancel","demote","move","active","started","swap","edit","level","overlap","remove","resize"]) {
    const { game, controls, writes, scene } = await preview();
    if (variant === "demote") game.users.activeGM = null;
    if (variant === "move") scene.active = true;
    if (variant === "active") game.combats.at(-1).active = true;
    if (variant === "started") game.combats.at(-1).round = 1;
    if (variant === "swap") game.actors[0] = { ...game.actors[0] };
    if (variant === "edit") game.actors[0]._stats = { modifiedTime:1 };
    if (variant === "level") scene.availableLevels.clear();
    if (variant === "overlap") scene.tokens.push({x:175,y:45,width:1,height:1});
    if (variant === "remove") game.journal.pop();
    if (variant === "resize") scene.grid.size = 120;
    controls[2].choose(variant === "cancel" ? "cancel" : "place");
    await tick();
    assert.equal(writes.length, 3, variant);
  }
});

test("partial, altered and uncertain placement never retries or modifies the approved journal", async () => {
  for (const variant of ["partial","altered","throw","missing","visible","lost"]) {
    const { controls, writes, messages } = await preview(variant);
    controls[2].choose("place");
    await tick();
    assert.equal(writes.length, ["missing","visible","lost"].includes(variant) ? 5 : 4);
    assert.match(messages.at(-1), /Inspect the scene/);
  }
});
