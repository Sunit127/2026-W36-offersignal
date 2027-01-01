import { createHash } from "node:crypto";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";

const files = [
  "_headers",
  "index.html",
  "config.js",
  "styles.css",
  "app.js",
  "logic.js",
  "team-api.js",
  "manifest.webmanifest",
  "sw.js",
  "assets/offersignal-bg.svg",
  "assets/icon-192.png",
  "assets/icon-512.png",
];

await rm("dist", { recursive: true, force: true });
await mkdir("dist");

await Promise.all(files.map((file) => cp(file, `dist/${file}`)));

// Bind the worker to the exact public files copied into this release.
const worker = await readFile("dist/sw.js", "utf8");
const integrity = {};
for (const file of files) {
  if (file === "sw.js" || file === "_headers") continue;
  const bytes = await readFile(`dist/${file}`);
  integrity[`./${file}`] =
    "sha256-" + createHash("sha256").update(bytes).digest("base64");
}
integrity["./"] = integrity["./index.html"];
const id = createHash("sha256").update(worker).update(JSON.stringify(integrity)).digest("hex");
const release = JSON.stringify({ id, integrity });
await writeFile("dist/sw.js", `self.SHELL_RELEASE = ${release};\n${worker}`);

console.log(`Built ${files.length} items in dist/`);
