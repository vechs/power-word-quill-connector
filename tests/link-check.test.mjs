import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { linkCheckServer } from "../link-check/service.mjs";
import { validWiki } from "../module/wizard-lookup.mjs";

test("private standalone link checker uses only the Wizard syntax contract", async t => {
  const dir = await mkdtemp(join(tmpdir(), "pwq-link-syntax-"));
  t.after(() => rm(dir, { recursive:true, force:true }));
  const path = join(dir, "token");
  await writeFile(path, "short", { mode:0o600 });
  assert.throws(() => linkCheckServer(path), /Invalid link checker credential/);
  const token = randomBytes(32).toString("hex");
  await writeFile(path, token + "\n");
  const server = linkCheckServer(path).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  const headers = { "content-type":"application/json", authorization:"Bearer " + token };
  const send = (data, options = headers) => fetch(base + "/v1/transform", {
    method:"POST", headers:options, body:JSON.stringify(data)
  });
  assert.equal((await fetch(base + "/v1/health")).status, 401);
  assert.deepEqual(await (await fetch(base + "/v1/health", { headers })).json(), { api:1, status:"ok" });
  assert.equal((await send({ input:"private" }, {})).status, 401);
  for (const input of ["[[Fireball|Spell]]", "[[Rêve]]", "A [[Raven]]", "[[d20]]", "[[[Raven]]]", "[[Foo|]]"]) {
    const res = await send({ input });
    assert.equal(res.status, validWiki(input) ? 200 : 400);
    assert.deepEqual(await res.json(), validWiki(input) ? { output:input } : {});
  }
  assert.equal((await send({ input:"[[Fireball]]", world:"private" })).status, 400);
  assert.equal((await send({ input:"é".repeat(32768) })).status, 200);
  assert.equal((await send({ input:"é".repeat(32769) })).status, 413);
  assert.equal((await send({ input:"\ud800" })).status, 400);
  assert.equal((await send({ input:"a".repeat(400000) })).status, 413);
});
