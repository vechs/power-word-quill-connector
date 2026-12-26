// Synthetic Foundry host. Forward actual Library socket frames to the TLS test.
import { createInterface } from "node:readline";
import { documentOf, element as el, fixture, leaf, markup, MEJ, monk, player } from "./library-fixture.mjs";

const { game, journal, page, library, socket } = fixture({ ...player, id: "a" }, "game");
socket.send = data => process.stdout.write(data + "\n");
monk(game);
journal.name = "Harbour Guild";
page.name = "The missing tide key";
page.flags = { [MEJ]: { type: "quest", objectives: ["PRIVATE"] } };
journal.pages.push(documentOf("JournalEntry.book.JournalEntryPage.tide", "Tide tables", 2,
  { type: "text", text: { content: "Tides" }, parent: journal }));
const key = game.items[0];
key.name = "Brass tide key";
key.type = "equipment";
key.system = { description: { value: "Brass", gm: "PRIVATE" }, traits: { value: ["water", "clockwork"] },
  rarity: "rare", level: { value: 3 }, price: { value: { gp: 25 } }, quantity: 1, bulk: { value: 0.1 } };

const row = (tag, ...values) => el("TR", values.map(text => el(tag, [leaf(text)])));
const secret = el("SECTION", [leaf("PRIVATE")], { class: "secret" });
for await (const line of createInterface({ input: process.stdin })) {
  const packet = JSON.parse(line);
  const id = packet.request.uuid;
  if (id === page.uuid) {
    markup(el("P", [el("EM", [leaf("At sunset the harbour bell rings twice. The night ferry is still tied to the pier.")])]),
      el("H2", [leaf("Before the tide turns")]),
      el("P", [leaf("Find the @UUID[Item.key]{brass tide key} before the last crossing. Look for a thread of blue silk.")]),
      el("UL", [
        el("LI", [leaf("Ask the watch at the "), el("STRONG", [leaf("east lighthouse")]), leaf(" about the missing key.")]),
        el("LI", [leaf("Bring the key back to the harbour gate.")])
      ]),
      el("H2", [leaf("Ferry schedule")]),
      el("TABLE", [row("TH", "Destination", "Departure", "Landing"),
        row("TD", "Lantern Island", "18:30", "North pier"), row("TD", "Mist Bay", "20:15", "Market steps")]),
      el("P", [leaf("See the @UUID[JournalEntry.book.JournalEntryPage.tide]{tide tables} or the "),
        el("A", [leaf("harbour guide")], { href: "https://example.org/harbour" }), leaf(".")]), secret);
  } else if (id === key.uuid) {
    markup(el("P", [el("EM", [leaf("A blue silk thread is tied around the bow. Salt has turned the brass a pale green.")])]),
      el("H2", [leaf("Opening the tide gate")]),
      el("OL", [el("LI", [leaf("Turn the key once towards the sea.")]),
        el("LI", [leaf("Wait for the "), el("STRONG", [leaf("second bell")]), leaf(" before lifting the latch.")])]),
      el("BLOCKQUOTE", [leaf("The tide remembers every crossing.")]),
      el("P", [leaf("Related quest: @UUID[JournalEntry.book.JournalEntryPage.page]{The missing tide key}")]), secret);
  } else if (id?.endsWith(".tide")) {
    // Cross the module frame boundary with non-ASCII content.
    markup(el("P", [leaf("🌊潮".repeat(4500))]), secret);
  }
  await library.handle(packet);
  if (id === key.uuid) key.system.identification = { status: "unidentified" };
}
library.close();
