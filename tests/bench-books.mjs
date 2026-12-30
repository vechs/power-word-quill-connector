// Synthetic connector projection. The template stand-in emits a constant
// paragraph. This measures filtering, projection and wire work, not browser DOM.
import assert from "node:assert/strict";
import { documentOf, fixture } from "./library-fixture.mjs";

const { game, run, socket } = fixture();
const id = "atlas.books", uuid = "Compendium.atlas.books.JournalEntry.volume";
const book = documentOf(uuid, "Volume", 2, { pack: id, inCompendium: true });
const pack = {
  collection: id, documentName: "JournalEntry", title: "Atlas", visible: true,
  index: new Map([["volume", { _id: "volume", name: "Volume", ownership: { default: 2 } }]]),
  getUserLevel: () => 2, testUserPermission: (_, level) => level <= 2,
  getUuid: () => uuid,
  async getIndex() { return this.index; },
  async getDocument() { return book; }
};
game.packs = new Map([[id, pack]]);
let parsed = 0, bytes = 0;
const template = document.createElement, send = socket.send;
document.createElement = tag => { parsed++; return template(tag); };
socket.send = msg => { bytes += Buffer.byteLength(msg); send(msg); };
const inspect = bookPages => run({ op:"read", uuid }, 1, { sync:1, layout:1, bookPages });
for (const length of [1024, 16384]) {
  book.pages = Array.from({length: 300}, (_, i) => documentOf(
    uuid + ".JournalEntryPage.p" + i, "Section " + i, 2,
    { parent: book, sort: i, type:"text", text:{ content:"x".repeat(length) } }
  ));
  for (const bookPages of [0, 1]) {
    await inspect(bookPages);
    parsed = bytes = 0;
    const times = [];
    for (let i = 0; i < 25; i++) {
      const start = performance.now();
      const result = await inspect(bookPages);
      times.push(performance.now() - start);
      if (bookPages) assert.equal(result.doc.pageCount, book.pages.length);
      else if (length === 16384) assert.equal(result.code, "unavailable");
      else assert.equal(result.doc.pages.length, book.pages.length);
    }
    assert.equal(parsed / 25, bookPages ? 1 : length === 16384 ? 0 : book.pages.length);
    console.log({ bookPages, sourceKiB: length * 300 / 1024, templates: parsed / 25,
      medianMs: times.sort((a,b) => a - b)[12].toFixed(2), bytes: bytes / 25 });
  }
}
