import { expect, test } from '@playwright/test';

test.use({ serviceWorkers: 'allow' });

test('offline reload uses only the installed shell and still runs the sample', async ({ page, context }) => {
  // A sibling app on this origin may have cached the same URL first.
  await page.goto('/config.js');
  await page.evaluate(async () => {
    const other = await caches.open('other-app');
    await other.put('/', new Response('Unrelated page'));
    await other.put('/app.js', new Response('Unrelated script'));
  });
  await page.goto('/');
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await context.setOffline(true);
  const response = await page.reload();
  expect(response.fromServiceWorker()).toBe(true);
  expect(await page.locator('body').innerText()).not.toContain('Unrelated page');
  await page.getByRole('button', { name: 'Try a safe sample' }).click();
  await expect(page.locator('#output')).toBeVisible();

  const otherText = await page.evaluate(async () => {
    const other = await caches.open('other-app');
    return (await other.match('/')).text();
  });
  expect(otherText).toBe('Unrelated page');
});

test('a query variant cannot replace the offline shell', async ({ page, context }) => {
  await page.goto('/');
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await context.route('**/config.js?variant=1', (route) =>
    route.fulfill({ contentType: 'text/javascript', body: '// variant' }));
  const variant = await page.evaluate(async () => (await fetch('/config.js?variant=1')).text());
  expect(variant).toBe('// variant');

  await context.setOffline(true);
  const config = await page.evaluate(async () => (await fetch('/config.js')).text());
  expect(config).toContain('API_BASE');
});

test('a private response is available online but never replaces public configuration', async ({ page, context }) => {
  await page.goto('/');
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await context.route('**/config.js', (route) => route.fulfill({
    headers: { 'Cache-Control': 'private, no-store' },
    contentType: 'text/javascript',
    body: '// private',
  }));
  const online = await page.evaluate(async () => (await fetch('/config.js')).text());
  expect(online).toBe('// private');
  await context.unroute('**/config.js');
  await context.setOffline(true);
  const offline = await page.evaluate(async () => (await fetch('/config.js')).text());
  expect(offline).toContain('API_BASE');
});

test('an HTML fallback for JavaScript cannot break the next offline launch', async ({ page, context }) => {
  await page.goto('/');
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await context.route('**/logic.js', route => route.fulfill({
    contentType: 'text/html', body: '<html>Maintenance</html>',
  }));
  const body = await page.evaluate(async () => (await fetch('/logic.js')).text());
  expect(body).toContain('Maintenance');
  await context.unroute('**/logic.js');
  await context.setOffline(true);
  await page.reload();
  await page.getByRole('button', { name: 'Try a safe sample' }).click();
  await expect(page.locator('#output')).toBeVisible();
});

test('a temporary gateway outage still allows local work', async ({ page, context }) => {
  await page.goto('/');
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await context.route('**/*', route => route.fulfill({ status: 503, body: 'Maintenance' }));
  const response = await page.reload();
  expect(response.status()).toBe(200);
  await page.getByRole('button', { name: 'Try a safe sample' }).click();
  await expect(page.locator('#output')).toBeVisible();
  for (const url of ['/api/v1/status', '/config.js?variant=1']) {
    expect(await page.evaluate(async path => (await fetch(path)).status, url)).toBe(503);
  }
});

test('activation retires old shells and preserves unrelated app data', async ({ page }) => {
  await page.goto('/config.js');
  await page.evaluate(async () => {
    await caches.open('offersignal-v17');
    await caches.open('offersignal-v18-' + 'a'.repeat(64));
    await caches.open('offersignal-history');
  });
  await page.goto('/');
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  const keys = await page.evaluate(() => caches.keys());
  expect(keys).not.toContain('offersignal-v17');
  expect(keys).not.toContain('offersignal-v18-' + 'a'.repeat(64));
  expect(keys.filter(key => key.startsWith('offersignal-v18-'))).toHaveLength(1);
  expect(keys).toContain('offersignal-history');
});

test('a mixed release cannot replace the installed offline module', async ({ page, context }) => {
  await page.goto('/');
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  const original = await page.evaluate(async () => (await fetch('/logic.js')).text());
  await context.route('**/logic.js', route => route.fulfill({
    contentType: 'text/javascript', body: 'export const nextRelease = true;',
  }));
  expect(await page.evaluate(async () => (await fetch('/logic.js')).text())).toContain('nextRelease');
  await context.unroute('**/logic.js');
  await context.setOffline(true);
  expect(await page.evaluate(async () => (await fetch('/logic.js')).text())).toBe(original);
  await page.reload();
  await page.getByRole('button', { name: 'Try a safe sample' }).click();
  await expect(page.locator('#output')).toBeVisible();
});

for (const [contentType, body] of [
  ['text/html', '<html>Missing configuration</html>'],
  ['text/javascript', '// configuration from a different deployment'],
]) {
  test(`a mismatched ${contentType} config leaves the installed worker in control`, async ({ page, context }) => {
    await page.goto('/');
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
    await context.route('**/config.js', route => route.fulfill({
      contentType, body,
    }));
    const state = await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.register('/sw.js?candidate');
      const candidate = registration.installing;
      if (!candidate) return registration.active?.scriptURL;
      return new Promise(resolve => {
        candidate.onstatechange = () => {
          if (['redundant', 'activated'].includes(candidate.state)) resolve(candidate.state);
        };
      });
    });
    expect(state).toBe('redundant');
    await context.unroute('**/config.js');
    await context.setOffline(true);
    expect(await page.evaluate(async () => (await fetch('/config.js')).text())).toContain('API_BASE');
  });
}
