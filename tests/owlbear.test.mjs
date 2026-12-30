import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { project, readSelection, reviewer } from "../owlbear/selection.mjs";

function token(id, label = "Tide keeper", extra = {}) {
  return {id, type: "IMAGE", layer: "CHARACTER", visible: true, textItemType: "LABEL",
    text: {type: "PLAIN", plainText: label}, metadata: {secret: "hidden"}, name: "private asset",
    description: "secret document", ...extra};
}
function fixture() {
  let role = "GM";
  let label = "Mara";
  const obr = {
    player: {getRole: () => role, getSelection: () => ["token-id"]},
    scene: {isReady: () => true, items: {getItems: ids => {
      assert.deepEqual(ids, ["token-id"]);
      return [token(ids[0], label)];
    }}},
  };
  return {obr, rename: name => label = name, demote: () => role = "PLAYER"};
}

test("export contains strictly ordered visible unattached labels and preserves duplicate names", () => {
  const ids = ["B", "A", "C", "D", "E", "F", "G", "H", "I", "J"];
  const items = [
    token("A"), token("B", " Finch "), token("C"), token("D", "secret", {visible: false}),
    token("E", "private", {attachedTo: "B"}), token("F", "note", {layer: "NOTE"}),
    token("G", "    "), token("H", "private", {text: {type: "RICH", plainText: "secret"}}),
    token("I", "not a label", {textItemType: "TEXT"}), token("J", "shape", {type: "SHAPE"}),
    token("X", "unselected"),
  ];
  assert.deepEqual(JSON.parse(project(ids, items)), {
    provider:"owlbear",version:1,labels:["Finch", "Tide keeper", "Tide keeper"]
  });
});

test("selection and Unicode label boundaries are enforced without truncation", () => {
  const ids = Array.from({length: 100}, (_, i) => String(i));
  assert.equal(JSON.parse(project(ids, ids.map(id => token(id, "🦉".repeat(100))))).labels.length, 100);
  assert.equal(project([...ids,"extra"], [token("0")]), null);
  assert.equal(project(["A"], [token("A","a".repeat(101))]), null);
  assert.equal(project(["A"], [token("A","a\nname")]), null);
  assert.equal(project(["A","A"], [token("A")]), null);
  assert.equal(project(["A"], [token("A"), token("A")]), null);
  assert.equal(project([], []), null);
});

test("no scene read for players, missing scene, empty or oversized selections", async () => {
  for (const condition of ["player","missing","empty","large"]) {
    const {obr,demote} = fixture();
    if (condition === "player") demote();
    if (condition === "missing") obr.scene.isReady = () => false;
    if (condition === "empty") obr.player.getSelection = () => undefined;
    if (condition === "large") obr.player.getSelection = () => Array(101).fill("id");
    obr.scene.items.getItems = () => assert.fail("unexpected scene read");
    assert.equal(await readSelection(obr, () => true), null);
  }
});

test("a late role or selection change invalidates an in-flight projection", async () => {
  for (const mode of ["role","selection"]) {
    const {obr,demote} = fixture();
    obr.scene.items.getItems = () => {
      if (mode === "role") demote();
      else obr.player.getSelection = () => ["other"];
      return [token("token-id")];
    };
    assert.equal(await readSelection(obr, () => true), null);
  }
});

test("copy requires a separate review, refresh and unchanged selection", async () => {
  const {obr,rename,demote} = fixture();
  const writes = [];
  let shown;
  const controls = reviewer(obr, data => shown = data, data => writes.push(data));
  await controls.review(true);
  await controls.review();
  assert.deepEqual(writes, []);
  rename("Rose");
  await controls.review(true);
  assert.deepEqual(writes, []);
  assert.equal(shown, "");
  await controls.review();
  const approved = shown;
  await controls.review(true);
  assert.deepEqual(writes, [approved]);
  assert.equal(shown, "");
  await controls.review();
  demote();
  await controls.review(true);
  assert.deepEqual(writes, [approved]);
  assert.equal(shown, "");
});

test("manual copy survives rejected clipboard permission, never a revoked preview", async () => {
  const {obr} = fixture();
  let shown;
  const controls = reviewer(obr, data => shown = data, async () => {throw new Error("blocked");});
  await controls.review();
  await controls.review(true);
  assert.deepEqual(JSON.parse(shown).labels, ["Mara"]);
  const pending = controls.review();
  controls.clear("Closed");
  await pending;
  assert.equal(shown, "");
});

test("manifest grants write only and has no background service", async () => {
  const text = name => readFile(new URL("../owlbear/" + name, import.meta.url), "utf8");
  const manifest = JSON.parse(await text("manifest.json"));
  assert.equal(manifest.manifest_version, 1);
  assert.equal(manifest.background_url, undefined);
  assert.deepEqual(manifest.permissions.map(v => v.name), ["clipboard-write"]);
  assert.match(await text("index.html"), /default-src 'none'/);
  for (const name of ["host.mjs", "selection.mjs"]) {
    assert.doesNotMatch(await text(name), /fetch\(|WebSocket|\.addItems\(|\.updateItems\(|\.deleteItems\(|innerHTML|localStorage|sessionStorage/);
  }
});
