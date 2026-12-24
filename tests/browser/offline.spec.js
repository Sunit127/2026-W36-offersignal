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
