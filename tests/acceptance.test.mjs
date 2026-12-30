import test from "node:test";
import assert from "node:assert/strict";
import { Library } from "../module/library.mjs";
import { documentOf, fixture, gm, player } from "./library-fixture.mjs";
import { seed, check } from "./acceptance/fixture.mjs";

const world = "pwq-v14-fixture";
function collection(...docs) {
  return Object.assign(docs, { size:docs.length, get:id => docs.find(doc => doc.id === id) });
}

function disposable() {
  const {game} = fixture(gm, world);
  globalThis.location = {hostname:"127.0.0.1"};
  Object.assign(game, {release:{generation:14}, system:{id:"pf2e"}});
  gm.name = "PWQ Guide";
  player.name = "PWQ Reader";
  for (const key of ["journal", "actors", "items", "scenes", "messages", "tables", "playlists"])
    game[key] = collection();
  let created = 0;
  foundry.documents.JournalEntry.create = async data => {
    created++;
    const parent = documentOf("JournalEntry.book", data.name);
    parent.pages = collection(...data.pages.map((page,i) =>
      documentOf(parent.uuid + ".JournalEntryPage.page" + i, page.name, page.ownership.default === -1 ? 2 : page.ownership.default, {...page, parent})));
    game.journal = collection(parent);
    return parent;
  };
  return () => created;
}

test("disposable v14 fixture refuses wrong hosts, worlds, users and changes during approval", async () => {
  for (const change of [
    () => location.hostname = "example.test", () => game.world.id = "not-a-fixture",
    () => game.release.generation = 13, () => game.user = player, () => game.system.id = "other",
    () => game.messages = collection({}), () => game.users.activeGM = null
  ]) {
    const count = disposable();
    await assert.rejects(seed(() => { change(); return world; }));
    assert.equal(count(), 0);
  }
  const count = disposable();
  assert.equal(await seed(() => null), false);
  assert.equal(await seed(() => "yes"), false);
  assert.equal(count(), 0);
});

test("mixed disposable journal round trips with separate GM and player projections", async () => {
  const count = disposable();
  assert.equal(await seed(() => world), true);
  await assert.rejects(seed(() => world));
  assert.equal(await check(Library), 5);
  game.user = player;
  assert.equal(await check(Library), 4);
  game.journal[0].pages[0].name = "Changed";
  await assert.rejects(check(Library));
  assert.equal(count(), 1);
});
