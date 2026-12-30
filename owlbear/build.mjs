import { build } from "esbuild";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";

await mkdir("dist", {recursive: true});
const result = await build({
  entryPoints: ["host.mjs"], bundle: true, platform: "browser", format: "esm",
  outfile: "dist/panel.js", minify: true, metafile: true, legalComments: "inline",
});
const vendors = new Set(Object.keys(result.metafile.inputs).flatMap(path => {
  const match = /^node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(path);
  return match ? [match[1]] : [];
}));
const notices = [];
for (const name of [...vendors].sort()) {
  const dir = "node_modules/" + name;
  const { version } = JSON.parse(await readFile(dir + "/package.json", "utf8"));
  const license = await readFile(dir + "/LICENSE", "utf8").catch(() => readFile(dir + "/LICENSE.md", "utf8"));
  notices.push(name + " " + version + "\n\n" + license.trim());
}
await writeFile("dist/notices.txt", notices.join("\n\n---\n\n") + "\n");
for (const file of ["manifest.json", "index.html", "icon.svg", "panel.css"]) {
  await copyFile(file, "dist/" + file);
}
