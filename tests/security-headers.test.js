import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const headers = await readFile(new URL('../_headers', import.meta.url), 'utf8');
const index = await readFile(new URL('../index.html', import.meta.url), 'utf8');
const buildScript = await readFile(
  new URL('../scripts/build.mjs', import.meta.url),
  'utf8',
);

const contentSecurityPolicy = headers.match(
  /^\s+Content-Security-Policy:\s*(.+)$/m,
)?.[1];

test('deployable headers enforce a strict static-client boundary', () => {
  assert.ok(contentSecurityPolicy, 'Content-Security-Policy header is missing');

  const directives = new Map(
    contentSecurityPolicy
      .split(';')
      .map((directive) => directive.trim().split(/\s+/))
      .map(([name, ...values]) => [name, values]),
  );

  assert.deepEqual(directives.get('default-src'), ["'none'"]);
  assert.deepEqual(directives.get('base-uri'), ["'none'"]);
  assert.deepEqual(directives.get('connect-src'), ["'self'"]);
  assert.deepEqual(directives.get('frame-ancestors'), ["'none'"]);
  assert.deepEqual(directives.get('object-src'), ["'none'"]);
  assert.deepEqual(directives.get('script-src'), ["'self'"]);
  assert.deepEqual(directives.get('style-src'), ["'self'"]);
  assert.deepEqual(directives.get('worker-src'), ["'self'"]);
  assert.doesNotMatch(contentSecurityPolicy, /'unsafe-(?:eval|inline)'/);

  assert.match(headers, /^\s+Strict-Transport-Security: max-age=31536000$/m);
  assert.match(headers, /^\s+Cross-Origin-Opener-Policy: same-origin$/m);
  assert.match(headers, /^\s+Cross-Origin-Resource-Policy: same-origin$/m);
  assert.match(headers, /^\s+Permissions-Policy: .+$/m);
  assert.match(headers, /^\s+Referrer-Policy: no-referrer$/m);
  assert.match(headers, /^\s+X-Content-Type-Options: nosniff$/m);
  assert.match(headers, /^\s+X-Frame-Options: DENY$/m);
});

test('document markup remains compatible with the strict policy', () => {
  const scriptTags = [...index.matchAll(/<script\b([^>]*)>/gi)];
  assert.ok(scriptTags.length > 0);
  assert.ok(scriptTags.every(([, attributes]) => /\bsrc\s*=/.test(attributes)));
  assert.match(index, /<script src="config\.js"><\/script>/);
  assert.doesNotMatch(index, /<style\b/i);
  assert.doesNotMatch(index, /\sstyle\s*=/i);
  assert.doesNotMatch(index, /\son[a-z]+\s*=/i);
});

test('the production build includes the security header manifest', () => {
  assert.match(buildScript, /["']_headers["']/);
});
