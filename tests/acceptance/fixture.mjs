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

// Optional isolated actor exercise. The caller chooses only the fixture size.
// No arbitrary source, installed world identifiers or saved tokens are used.
export async function checkExport(WizardReview, strikes, confirm) {
  requireTest([0, 1, 10].includes(strikes) && writable());
  const user = game.user, initialWorld = game.world;
  if (await confirm() !== world) return false;
  requireTest(user === game.user && initialWorld === game.world && writable());
  const draft = {name:"PWQ synthetic sentinel", kind:"monster", system:"pf2e",
    description:"A disposable test sentinel.", level:3, hp:20, ac:15,
    fortitude:2, reflex:5, will:4, perception:6, speed:25};
  if (strikes) {
    draft.attacks = Array.from({length:strikes}, (_, i) => ({
      name:"PWQ synthetic strike " + (i + 1), attack:7, damage:"1d6+3",
      damage_type:"slashing", ...(i ? {} : {damage_condition:"Only in mist"})
    }));
  }
  const frames = [];
  const socket = { readyState:WebSocket.OPEN, send(data) { frames.push(JSON.parse(data)); },
    close() { this.readyState = 3; } };
  const review = new WizardReview(socket);
  try {
    await review.handle({session:"fixture", wizard:1, request:{op:"wizard", draft}});
    requireTest(eligible() && game.user === user && game.world === initialWorld &&
      frames.length === 1 && frames[0].wizardGrant === 1 && frames[0].session === "fixture");
    const result = JSON.parse(frames[0].chunk);
    if (result.status === "rejected" && writable()) return false;
    requireTest(result.status === "created" && game.actors.size === 1);
    const actor = Array.from(game.actors)[0];
    requireTest(actor.type === "npc" && actor.name === draft.name && actor.ownership.default === 0);
    const attacks = Array.from(actor.items).filter(item => item.type === "melee");
    requireTest(attacks.length === strikes);
    if (strikes) {
      const manual = attacks.find(item => item.name === draft.attacks[0].name);
      requireTest(manual?.system.description.value.includes("Only in mist") &&
        Object.keys(manual.system.damageRolls).length === 0);
    }
    return true;
  } finally {
    review.close();
  }
}
