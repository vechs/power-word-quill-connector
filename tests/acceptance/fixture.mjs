// Test-only fixture, deliberately excluded from package.py.
const title = "PWQ disposable journal";
const world = "pwq-v14-fixture";
const requireTest = ok => { if (!ok) throw new Error("Disposable fixture check failed."); };

export function eligible() {
  return ["localhost", "127.0.0.1", "[::1]"].includes(globalThis.location?.hostname) &&
    game.release?.generation === 14 && game.system?.id === "pf2e" && game.world?.id === world &&
    game.user?.active === true && game.users.activeGM?.name === "PWQ Guide" &&
    Array.from(game.users).length === 2 && Array.from(game.users).some(user =>
      user.name === "PWQ Reader" && user.role === 1 && user.isGM === false);
}

export function journalData() {
  const text = (name, sort, level = -1) => ({
    name, type:"text", sort, ownership:{default:level},
    text:{ format:CONST.JOURNAL_ENTRY_PAGE_FORMATS.HTML,
      content:'<p>Public <strong>text</strong></p><section class="secret"><p>Private</p></section>' }
  });
  return { name:title, ownership:{default:2}, pages:[
    text("Log", 100000), text("Guide only", 200000, 0),
    { name:"Illustration", sort:300000, type:"image", src:"icons/svg/book.svg", ownership:{default:2} },
    text("Log", 400000, 2), text("Closing", 500000)
  ] };
}

function writable() {
  return eligible() && game.user === game.users.activeGM && game.user.role === 4 && game.user.isGM === true &&
    [game.journal, game.scenes, game.actors, game.items, game.messages, game.tables, game.playlists]
      .every(collection => collection?.size === 0);
}

export async function seed(confirm) {
  requireTest(writable());
  const user = game.user;
  if (await confirm() !== world) return false;
  requireTest(game.user === user && writable());
  const created = await foundry.documents.JournalEntry.create(journalData());
  requireTest(created?.name === title && created.pages.size === 5 && game.journal.get(created.id) === created);
  return true;
}

// Exercise the real connector's serialisation and permissions using an in-memory
// sink. No ticket request, relay connection, or user-supplied document ID.
export async function check(Library) {
  requireTest(eligible() && game.journal.size === 1 && Array.from(game.journal)[0].name === title);
  const gm = game.user === game.users.activeGM;
  requireTest(gm || game.user.name === "PWQ Reader");
  const frames = [];
  const socket = { readyState:WebSocket.OPEN, send(data) { frames.push(JSON.parse(data)); },
    close() { this.readyState = 3; } };
  const library = new Library(socket, gm, gm ? undefined : game.user.getFlag("power-word-quill-connector", "verifier"));
  async function request(request) {
    frames.length = 0;
    requireTest(eligible());
    await library.handle({ session:"fixture", request, rich:1, sync:1, layout:1 });
    requireTest(frames.at(-1)?.last && frames.every(f => f.library === 2 && f.session === "fixture"));
    return JSON.parse(frames.map(f => f.chunk).join(""));
  }
  try {
    const list = await request({op:"list"});
    const pages = list.docs.filter(row => row.parent === title && row.kind === "journal");
    const expected = journalData().pages.filter(page => gm || page.ownership.default !== 0);
    requireTest(pages.length === expected.length && new Set(pages.map(page => page.uuid)).size === expected.length);
    for (const [i, page] of pages.entries()) {
      requireTest(page.name === expected[i].name);
      const reply = await request({op:"read", uuid:page.uuid});
      const doc = reply.doc;
      requireTest(doc.uuid === page.uuid && doc.name === page.name && !JSON.stringify(reply).includes("icons/svg/"));
      if (expected[i].type === "image") requireTest(doc.text.startsWith("Image page."));
      else requireTest(doc.text === "Public text" && doc.secret === (gm ? "Private" : ""));
    }
    return pages.length;
  } finally {
    library.close();
  }
}
