// No world connection, credentials, persistence, catalogue lookup or module hooks.
import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { validWiki } from "../module/wiki-syntax.mjs";

const MAX_TEXT = 65536;
const MAX_BODY = MAX_TEXT * 6 + 32; // Includes a fully JSON-escaped string and wrapper.
const decoder = new TextDecoder("utf-8", { fatal: true });

function reply(res, status, payload = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    ...(status !== 200 && { Connection: "close" })
  });
  res.end(JSON.stringify(payload));
}

async function handle(req, res, expected) {
  const auth = req.headersDistinct.authorization ?? [];
  const supplied = Buffer.from(auth[0] ?? "");
  if (auth.length !== 1 || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    return reply(res, 401);
  }
  if (req.method === "GET" && req.url === "/v1/health") {
    return reply(res, 200, { api: 1, status: "ok" });
  }
  if (req.method !== "POST" || req.url !== "/v1/transform") return reply(res, 404);
  if (req.headers["content-type"]?.split(";")[0].trim() !== "application/json") {
    return reply(res, 415);
  }
  if (Number(req.headers["content-length"]) > MAX_BODY) return reply(res, 413);
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    if ((size += chunk.length) > MAX_BODY) return reply(res, 413);
    chunks.push(chunk);
  }
  const data = JSON.parse(decoder.decode(Buffer.concat(chunks, size)));
  if (typeof data?.input !== "string" || Object.keys(data).length !== 1 || !data.input.isWellFormed()) {
    return reply(res, 400);
  }
  if (Buffer.byteLength(data.input) > MAX_TEXT) return reply(res, 413);
  if (!validWiki(data.input)) return reply(res, 400);
  // The output is exactly the validated input, with neither substitutions nor enrichment.
  return reply(res, 200, { output: data.input });
}

export function linkCheckServer(tokenFile) {
  const token = readFileSync(tokenFile, "utf8").trim();
  if (!/^[!-~]{32,4096}$/.test(token)) throw new Error("Invalid link checker credential");
  const expected = Buffer.from("Bearer " + token);
  return createServer({ headersTimeout: 5000, requestTimeout: 5000 }, (req, res) => {
    handle(req, res, expected).catch(() => {
      if (!res.headersSent) reply(res, 400);
      else res.destroy();
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  linkCheckServer(process.env.PWQ_PLUGIN_TOKEN_FILE || "/run/secrets/link-check")
    .listen(8811, process.env.PWQ_PLUGIN_HOST || "127.0.0.1");
}
