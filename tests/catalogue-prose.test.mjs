import assert from "node:assert/strict";
import test from "node:test";
import { mechanics, prose } from "../module/catalogue-data.mjs";

// Exercise the text scanner after the browser's inert HTML extraction.
globalThis.document = { createElement(tag) {
  assert.equal(tag,"template");
  const content = {querySelectorAll:() => []};
  return {content,set innerHTML(raw) { content.textContent=raw; }};
} };

test("public action text preserves captions around adjacent nested rolls only on opt-in", () => {
  const value = "Resist [[/r 1d20+21 #Resist]]{+21} and gain @Damage[8[healing]]{8 HP}. " +
    "Then [[/gmr 1d4 #duration]]{1d4 rounds}. @Damage[(2d6[fire],3[ice])] @UUID[Item.local]{Shield}";
  const action = {type:"action",system:{description:{value}}};
  assert.equal(mechanics(action).description,"");
  assert.equal(mechanics(action,true).description,"Resist +21 and gain 8 HP. Then 1d4 rounds. Shield");
  assert.equal(prose("A[[/r 1d6[fire]]]{B}@Damage[2[ice]]{C}D",500),"ABCD");
  assert.equal(prose("A [[/r 1d6\n#label]] @Damage[2[ice]]end.",500),"A end.");
});

test("catalogue prose never projects a hidden check or executable label", () => {
  assert.equal(prose("Text @Check[reflex|dc:25|visibility:gm]{hidden} @Check[will|dc:15|options:secret]{hidden} " +
    "@Damage[1[ice]|visibility:gm]{hidden} @Check[will|dc:24]",500),"Text DC 24 Will");
  for (const caption of ["@UUID[Item.local]", "[[/r 1d20]]", "Compendium.abc", "https://example.test", "{nested}"]) {
    assert.equal(prose("[[/r 1d6]]{" + caption + "}",500),"");
  }
});

test("malformed, excessive and truncated catalogue labels cannot leak a partial roll", () => {
  for (const value of ["[[/r 2d6]", "[[/r 2d6]unclosed]", "@Damage[8[healing]", "[[/r 2d6]]{open",
      "@Damage[" + "[".repeat(16) + "x" + "]".repeat(17), "x".repeat(64001)]) {
    assert.equal(prose("Before " + value,500),"");
  }
  assert.equal(prose("👋[[/r 1d6]]{🌞🌙}",2),"👋🌞");
  assert.equal(prose("[[1d4]]{z}".repeat(5000),500),"z".repeat(500));
});

test("a standalone damage button has a plain label without the roll expression", () => {
  assert.equal(prose("@Damage[2d4[poison]]",500),"Poison damage");
  assert.equal(prose("@Damage[2d6[healing]]",500),"Healing");
  assert.equal(prose("@Damage[2d4[poison]|visibility:gm]",500),"");
  assert.equal(prose("@Damage[2d4[poison]]{Sting}",500),"Sting");
});
