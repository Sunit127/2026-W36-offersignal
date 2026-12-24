import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../sw.js', import.meta.url), 'utf8');

function worker() {
  const listeners = {};
  const self = {
    location: new URL('https://example.org/client/sw.js'),
    addEventListener(name, handler) { listeners[name] = handler; },
  };
  const canCache = runInNewContext(source + '\ncanCache', { self, URL });
  return { ...listeners, canCache };
}

test('API calls, other origins, unlisted paths and writes bypass the worker', () => {
  const { fetch } = worker();
  for (const [method, url] of [
    ['GET', 'https://example.org/client/api/v1/results'],
    ['GET', 'https://example.org/app.js'],
    ['GET', 'https://other.example/client/app.js'],
    ['POST', 'https://example.org/client/'],
  ]) {
    fetch({ request: { method, url }, respondWith: () => assert.fail(url) });
  }
});

test('only complete public responses can refresh the shell', () => {
  const response = {
    type: 'basic', status: 200, redirected: false, headers: new Headers(),
  };
  const { canCache } = worker();
  assert.ok(canCache(response));
  assert.ok(!canCache({ ...response, redirected: true }));
  assert.ok(!canCache({ ...response, status: 206 }));
  assert.ok(!canCache({ ...response, type: 'opaque' }));
  for (const policy of ['public, no-store', 'Private, max-age=60']) {
    assert.ok(!canCache({ ...response, headers: new Headers({ 'Cache-Control': policy }) }));
  }
});
