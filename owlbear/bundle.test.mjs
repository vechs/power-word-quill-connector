// Exercise the pinned SDK and bundled popover with an inert synthetic host.
// No browser storage, network, PWQ account, or actual clipboard is available.
import assert from "node:assert/strict";
import test from "node:test";
import {readFile} from "node:fs/promises";
import {runInNewContext} from "node:vm";
import {setImmediate} from "node:timers/promises";

test("bundled SDK requests only selected IDs and projects GM-only controls", async () => {
  const origin = "https://synthetic.invalid";
  const nodes = new Map();
  const output = [], messages = [];
  const document = {
    addEventListener() {},
    getElementById(id) {
      const node = {hidden: true, setAttribute(k,v) { this[k]=v; }, addEventListener(type, listener) { this[type] = listener; }};
      nodes.set(id, node);
      return node;
    },
  };
  const send = (id, data) => window.message({origin, data: {id, data}});
  const responses = {
    OBR_PLAYER_GET_ROLE: {role: "GM"},
    OBR_PLAYER_GET_SELECTION: {selection: ["selected"]},
    OBR_SCENE_IS_READY: {ready: true},
    OBR_SCENE_ITEMS_GET_ITEMS: {items: [{
      id: "selected", type: "IMAGE", visible: true, layer: "CHARACTER",
      textItemType: "LABEL", text: {type: "PLAIN", plainText: "Mara"},
    }]},
  };
  const window = {
    addEventListener(type, listener) { this[type] = listener; },
    location: {search: "?obrref=" + encodeURIComponent(btoa(origin + " room"))},
    setTimeout() {},
    parent: {
      postMessage({id, data, nonce}, target) {
        assert.equal(target, origin);
        messages.push(id);
        if (!nonce) return;
        assert.ok(Object.hasOwn(responses, id));
        if (id === "OBR_SCENE_ITEMS_GET_ITEMS") assert.equal(JSON.stringify(data), '{"ids":["selected"]}');
        queueMicrotask(() => send(id + "_RESPONSE" + nonce, responses[id]));
      },
    },
  };
  runInNewContext(await readFile("dist/panel.js", "utf8"), {
    setTimeout, clearTimeout, window, document, navigator: {clipboard:{writeText: data => output.push(data)}},
    URLSearchParams, TextEncoder, TextDecoder, crypto, atob, btoa,
  });
  send("OBR_READY", {ref:"fixture",userId:"gm"});
  await setImmediate();
  assert.equal(nodes.get("preview").hidden, false);
  await nodes.get("preview").click();
  assert.equal(nodes.get("payload").value, '{"provider":"owlbear","version":1,"labels":["Mara"]}');
  assert.deepEqual(output, []);
  await nodes.get("copy").click();
  assert.equal(output.length, 1);
  const follow=nodes.get("follow");
  assert.ok(!messages.includes("OBR_SCENE_ITEMS_SUBSCRIBE"));
  await follow.click();
  assert.equal(follow["aria-pressed"], "true");
  const reads = () => messages.filter(k => k==="OBR_SCENE_ITEMS_GET_ITEMS").length;
  const before=reads();
  responses.OBR_SCENE_ITEMS_GET_ITEMS.items[0].text.plainText="Finch";
  for(let i=0;i<10;i++) send("OBR_SCENE_ITEMS_EVENT_CHANGE",{items:[{name:"private"}]});
  assert.equal(nodes.get("payload").value, "");
  await new Promise(resolve=>setTimeout(resolve,250));
  assert.equal(reads(),before+1);
  assert.deepEqual(JSON.parse(nodes.get("payload").value).labels,["Finch"]);
  assert.equal(output.length,1);
  send("OBR_SCENE_ITEMS_EVENT_CHANGE",{items:[]});
  send("OBR_PLAYER_EVENT_CHANGE", {player:{role:"PLAYER"}});
  assert.ok(messages.includes("OBR_SCENE_ITEMS_UNSUBSCRIBE"));
  assert.equal(follow.hidden,true);
  await new Promise(resolve=>setTimeout(resolve,250));
  assert.equal(reads(),before+1);
  assert.equal(nodes.get("preview").hidden, true);
  assert.equal(nodes.get("payload").value, "");
  assert.ok(!messages.includes("OBR_SCENE_ITEMS_GET_ALL_ITEMS"));
  const notices = await readFile("dist/notices.txt", "utf8");
  for (const dep of ["@owlbear-rodeo/sdk", "uuid", "immer", "events", "js-base64"]) {
    assert.ok(notices.includes(dep + " "));
  }
});
