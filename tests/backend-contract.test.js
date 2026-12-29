import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  createTeamCheck,
  deleteTeamCheck,
  getTeamCheck,
  teamCheckUrl,
} from '../team-api.js';

const app = await readFile(new URL('../app.js', import.meta.url), 'utf8');
const index = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const backend = await readFile(new URL('../backend/src/server.ts', import.meta.url), 'utf8');

test('backend type-checking cannot be silently disabled', () => {
  assert.doesNotMatch(backend, /@ts-nocheck/);
});

test('team API sends only the minimal privacy-safe contract', async () => {
  let request;
  const capability = await createTeamCheck(
    'https://example.test/',
    {
      label: 'Remote role',
      channel: 'email',
      score: 12,
      level: 'low',
      matches: [{
        id: 'pay', title: 'Payment', why: 'Verify fees', message: 'private raw message',
      }],
      actions: ['Verify independently.'],
      message: 'private raw message',
      senderEmail: 'private@example.com',
    },
    async (url, init) => {
      request = { url, init };
      return new Response(JSON.stringify({
        id: '00000000-0000-4000-8000-000000000001',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }), { status: 201, headers: { 'Content-Type': 'application/json' } });
    },
  );

  const sent = JSON.parse(request.init.body);
  assert.equal(request.url, 'https://example.test/api/v1/checks');
  assert.deepEqual(sent.matches, [{ id: 'pay', title: 'Payment', why: 'Verify fees' }]);
  assert.deepEqual(Object.keys(sent), [
    'label',
    'channel',
    'score',
    'level',
    'matches',
    'actions',
  ]);
  assert.equal(capability.id, '00000000-0000-4000-8000-000000000001');
  assert.ok(request.init.signal instanceof AbortSignal);
  assert.equal(request.init.redirect, 'error');
  assert.equal(request.init.credentials, 'omit');
  assert.equal(request.init.cache, 'no-store');
});

test('team API rejects already-expired capabilities', async () => {
  await assert.rejects(
    createTeamCheck('https://example.test', {}, async () => new Response(
      JSON.stringify({
        id: '00000000-0000-4000-8000-000000000001',
        expiresAt: new Date(Date.now() - 1_000).toISOString(),
      }),
      { status: 201, headers: { 'Content-Type': 'application/json' } },
    )),
    /invalid result capability/,
  );
});

test('team API reconciles retrieval and deletion 404 responses', async () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const missingFetch = async () => new Response(
    JSON.stringify({ error: 'check_not_found' }),
    { status: 404, headers: { 'Content-Type': 'application/json' } },
  );
  assert.equal(await getTeamCheck('https://example.test', id, missingFetch), null);
  assert.equal(await deleteTeamCheck('https://example.test', id, missingFetch), 404);
  assert.equal(
    teamCheckUrl('https://example.test/', id),
    `https://example.test/api/v1/checks/${id}`,
  );
});

test('team saves remain recoverable and explicitly deletable in the UI', () => {
  assert.match(index, /id="team-save-id"/);
  assert.match(index, /id="copy-team-link"/);
  assert.match(index, /id="delete-team-copy"/);
  assert.match(app, /sessionStorage\.setItem\(TEAM_SAVE_KEY/);
  assert.match(app, /restoreTeamSave\(\)/);
  assert.match(app, /deleteTeamCheck\(API_BASE, teamSave\.id\)/);
});

test('result, errors, and score expose accessible semantics', () => {
  assert.match(index, /aria-describedby="form-error"/);
  assert.match(index, /id="form-error"[^>]*tabindex="-1"/);
  assert.match(index, /id="result-name"[^>]*tabindex="-1"/);
  assert.match(index, /role="progressbar"[^>]*aria-valuenow="0"/);
  assert.ok(app.includes("$('#result-name').focus"));
  assert.match(app, /aria-valuenow/);
  assert.ok(app.includes('alert.focus'));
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

test('team requests keep the deadline active while reading JSON', async (t) => {
  let deadline;
  const timer = {};
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
    assert.equal(delay, 10_000);
    deadline = callback;
    return timer;
  });
  t.mock.method(globalThis, 'clearTimeout', (handle) => {
    if (handle === timer) deadline = undefined;
  });

  const stalled = async (_, { signal }) => ({
    ok: true,
    status: 200,
    async json() {
      assert.ok(deadline, 'deadline cleared before reading the body');
      deadline();
      signal.throwIfAborted();
    },
  });
  const api = 'https://example.test';
  await assert.rejects(createTeamCheck(api, {}, stalled), { name: 'AbortError' });
  assert.equal(deadline, undefined);
  await assert.rejects(getTeamCheck(api, '00000000-0000-4000-8000-000000000001', stalled), { name: 'AbortError' });
  assert.equal(deadline, undefined);
});

test('pending retry keys stay scoped to one result, payload and endpoint', async () => {
  const keys = [];
  const lost = async (_, init) => {
    keys.push(init.headers['Idempotency-Key']);
    throw new Error('offline');
  };
  const source = { label: 'First' };
  const fail = (input, base = 'https://api.example') =>
    assert.rejects(createTeamCheck(base, input, lost), /offline/);

  await fail(source);
  await fail(source);
  await fail({ ...source });
  source.label = 'Second';
  await fail(source);
  await fail(source, 'https://other.example');
  assert.match(keys[0], /^[0-9a-f]{64}$/);
  assert.equal(keys[0], keys[1]);
  assert.equal(new Set(keys).size, 4);
});
