import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const manifestUrl = new URL("../manifest.webmanifest", import.meta.url);
const manifest = JSON.parse(await readFile(manifestUrl, "utf8"));

test("PWA manifest has a stable identity, scope, and install icons", async () => {
  assert.equal(manifest.id, "./");
  assert.equal(manifest.start_url, "./");
  assert.equal(manifest.scope, "./");
  assert.equal(manifest.display, "standalone");

  for (const size of [192, 512]) {
    const icon = manifest.icons.find((entry) => entry.sizes === `${size}x${size}`);
    assert.ok(icon, `missing ${size}px install icon`);
    assert.equal(icon.type, "image/png");
    assert.match(icon.purpose, /\bany\b/);
    assert.match(icon.purpose, /\bmaskable\b/);

    const bytes = await readFile(new URL(`../${icon.src}`, import.meta.url));
    assert.equal(bytes.toString("ascii", 1, 4), "PNG");
    assert.equal(bytes.readUInt32BE(16), size);
    assert.equal(bytes.readUInt32BE(20), size);
  }
});
