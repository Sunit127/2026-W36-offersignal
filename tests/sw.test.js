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
    type: 'basic', status: 200, redirected: false,
    headers: new Headers({ 'Content-Type': 'text/javascript; charset=utf-8' }),
  };
  const { canCache } = worker();
  const path = '/client/app.js';
  assert.ok(canCache(response, path));
  assert.ok(!canCache({ ...response, redirected: true }, path));
  assert.ok(!canCache({ ...response, status: 206 }, path));
  assert.ok(!canCache({ ...response, type: 'opaque' }, path));
  for (const policy of ['public, no-store', 'Private, max-age=60']) {
    const headers = new Headers(response.headers);
    headers.set('Cache-Control', policy);
    assert.ok(!canCache({ ...response, headers }, path));
  }
});

test('a static fallback must match the requested asset type', () => {
  const { canCache } = worker();
  for (const [asset, type] of [
    ['styles.css', 'text/css'],
    ['app.js', 'application/javascript'],
    ['manifest.webmanifest', 'application/manifest+json'],
    ['assets/icon-192.png', 'image/png'],
    ['assets/background.svg', 'image/svg+xml'],
  ]) {
    const path = `/client/${asset}`;
    const headers = new Headers();
    const response = { type: 'basic', status: 200, redirected: false, headers };
    assert.ok(!canCache(response, path));
    headers.set('Content-Type', 'text/html; charset=utf-8');
    assert.ok(!canCache(response, path));
    headers.set('Content-Type', type);
    assert.ok(canCache(response, path));
  }
});
