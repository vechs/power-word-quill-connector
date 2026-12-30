// Four simulated hours. No real clock delays, Foundry, sockets or recorder.
// The receiver clock records synthetic receive offsets, never wall timestamps
// supplied by the sender. Assert continuity, removals and privacy, not speed.
import assert from "node:assert/strict";
import { project, Encounters, EventHistory } from "../module/events.mjs";
import { fixture } from "./library-fixture.mjs";

const { game, run, library, page, journal } = fixture();
game.system = { id:"pf2e" };
const listener = game.user;
const gm = game.users.activeGM;
const actor = { id:"hero", type:"character", hasPlayerOwner:true };
const token = { actor, hidden:false };
const member = { actor, token, visible:true, hidden:false };
listener.character = actor;
game.combat = { active:true, visible:true, round:1, combatants:[member], combatant:member };
const history = new EventHistory();
let encounters, previous;
const live = request => run(request, 1, {sync:1});
let listing = await live({op:"list"});
let accepted = 0, withheld = 0, duplicate = 0, reconnects = 0, drops = 0, bytes = 0, last = -1;
const start = performance.now();
for (let second = 0; second < 14400; second += 3) {
  if (second % 1800 === 0) {
    if (second) {
      library.close();
      listing = await live({op:"list"});
      assert.equal(history.publish(game, previous, assert.fail), false);
      reconnects++;
    }
    encounters = new Encounters();
    assert.deepEqual(encounters.observe(game, game.combat, {baseline:true}), []);
    assert.deepEqual(encounters.observe(game, game.combat), []);
  }
  if (second % 1800 === 900) {
    journal.pages.shift();
    library.changed(page.uuid);
    const delta = await live({op:"sync", since:listing.seq});
    // A pin referencing this page forces a relist rather than a delta.
    assert.ok(delta.op === "delta" ? delta.remove.includes(page.uuid) :
      delta.op === "list" && !delta.docs.some(d => d.uuid === page.uuid));
    assert.equal((await live({op:"read", uuid:page.uuid})).code, "denied");
    drops++;
    journal.pages.unshift(page);
    library.changed(page.uuid);
    listing = await live({op:"list"});
  }
  const i = second / 3;
  const face = 1 + (i % 20);
  const die = { faces:20, results:[{result:face, active:true}] };
  const message = {
    id:"check" + i, author:i % 3 ? listener : gm, visible:true, isContentVisible:true,
    whisper:i % 11 ? [] : ["gm"], blind:i % 7 === 0, isRoll:true, content:"Private",
    rolls:[{total:face+23, formula:"Private", dice:[die], terms:[die, {operator:"+"}, {number:23}]}]
  };
  const event = project(game, message, {}, false, false, true);
  if (i % 3 === 0 || i % 11 === 0 || i % 7 === 0) {
    assert.equal(event, null);
    withheld++;
    continue;
  }
  const receive = row => {
    assert.equal(row.d20, face);
    assert.equal(row.total, face + 23);
    const text = JSON.stringify(row);
    assert.doesNotMatch(text, /Private|formula|whisper|blind/);
    bytes += Buffer.byteLength(text);
    const offset = second * 1000;
    assert.ok(offset > last);
    last = offset;
    accepted++;
  };
  assert.equal(history.publish(game,event,receive), true);
  assert.equal(history.publish(game,event,assert.fail), false);
  previous = event;
  duplicate++;
}
library.close();
assert.equal(accepted + withheld, 4800);
assert.equal(accepted, duplicate);
assert.equal(drops, 8);
assert.equal(reconnects, 7);
console.log({ simulatedHours:4, accepted, withheld, duplicate, reconnects, drops, bytes,
  elapsedMs:Math.round(performance.now()-start) });
