import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
const app = await readFile(new URL("../app.js", import.meta.url), "utf8");
const index = await readFile(new URL("../index.html", import.meta.url), "utf8");
const backend = await readFile(new URL("../backend/src/server.ts", import.meta.url), "utf8");
test("backend type-checking cannot be silently disabled", () => {
  assert.doesNotMatch(backend, /@ts-nocheck/);
});

test("team save uses the minimal privacy-safe API contract", () => {
  assert.match(app, /OFFERSIGNAL_API_BASE/);
  assert.match(app, /\/api\/v1\/checks/);
  assert.ok(app.includes("const privacySafe = { label, channel, score, level, matches, actions };"));
  assert.ok(app.includes("} = currentResult;"));
});
test("team saves remain retrievable and explicitly deletable", () => {
  assert.match(index, /id="team-save-id"/);
  assert.match(index, /id="copy-team-link"/);
  assert.match(index, /id="delete-team-copy"/);
  assert.ok(app.includes("url: `${teamEndpoint()}/${encodeURIComponent(id)}`"));
  assert.match(app, /sessionStorage\.setItem\(TEAM_SAVE_KEY, JSON\.stringify\(\{ id, expiresAt \}\)\)/);
  assert.match(app, /restoreTeamSave\(\)/);
  assert.match(app, /method: ['"]DELETE['"]/);
  assert.match(app, /response\.status !== 204 && response\.status !== 404/);
  assert.match(app, /typeof data\.expiresAt !== ['"]string['"]/);
});

test("raw message fields are excluded from team request", () => {
  const share = app.slice(app.indexOf("async function shareCheck"), app.indexOf("form.addEventListener"));
  assert.doesNotMatch(share, /JSON\.stringify\(currentResult\)/);
  assert.doesNotMatch(share, /senderEmail/);
  assert.match(share, /JSON\.stringify\(privacySafe\)/);
});

test("result, errors, and score expose accessible semantics", () => {
  assert.match(index, /aria-describedby="form-error"/);
  assert.match(index, /id="form-error"[^>]*tabindex="-1"/);
  assert.match(index, /id="result-name"[^>]*tabindex="-1"/);
  assert.match(index, /role="progressbar"[^>]*aria-valuenow="0"/);
  assert.ok(app.includes("$('#result-name').focus"));
  assert.match(app, /aria-valuenow/);
  assert.ok(app.includes('error.focus'));
});


test("local exports omit sender email as well as raw message text", () => {
  assert.match(app, /savedChecks\(\)\.map\(\(\{ message, senderEmail, \.\.\.rest \}\)/);
  assert.match(app, /senderEmailOmitted/);
});

test('team requests have a bounded network timeout', () => {
  assert.match(app, /function fetchWithTimeout\(input, init = \{\}/);
  assert.match(app, /new AbortController\(\)/);
  assert.match(app, /NETWORK_TIMEOUT_MS = 10_000/);
  assert.match(app, /fetchWithTimeout\(endpoint, \{/);
  assert.match(app, /fetchWithTimeout\(teamSave\.url, \{/);
  assert.match(app, /clearTimeout\(timeoutId\)/);
});

test('import file size is checked before reading contents', () => {
  const sizeCheck = app.indexOf('assertImportFileSize(file.size)');
  const fileRead = app.indexOf('await file.text()');
  assert.ok(sizeCheck >= 0);
  assert.ok(fileRead > sizeCheck);
});

test('validation focus respects reduced-motion preferences', () => {
  assert.match(
    app,
    /behavior: prefersReducedMotion\.matches \? ['"]auto['"] : ['"]smooth['"]/,
  );
});
