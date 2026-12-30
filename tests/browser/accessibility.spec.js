import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

async function expectNoWcagViolations(page) {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();

  expect(results.violations, JSON.stringify(results.violations, null, 2)).toEqual([]);
}

test('keyboard users reach errors and generated results', async ({ page }) => {
  const response = await page.goto('/');
  expect(response).not.toBeNull();
  expect(response.headers()['content-security-policy']).toContain(
    "default-src 'none'",
  );

  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to checker' })).toBeFocused();

  await page.getByRole('button', { name: 'Review the signals' }).click();
  const error = page.getByRole('alert');
  await expect(error).toBeFocused();
  await expect(error).not.toBeEmpty();

  await page.getByRole('button', { name: 'Try a safe sample' }).click();
  await expect(page.locator('#result-name')).toBeFocused();
  await expect(page.locator('#output')).toBeVisible();
});

test('initial and generated states meet automated WCAG checks', async ({ page }) => {
  await page.goto('/');
  await expectNoWcagViolations(page);

  await page.getByRole('button', { name: 'Try a safe sample' }).click();
  await expect(page.locator('#output')).toBeVisible();
  await expectNoWcagViolations(page);
});

test('privacy-safe team capability remains manageable after a reload', async ({ page }) => {
  const id = '00000000-0000-4000-8000-000000000321';
  const expiresAt = new Date(Date.now() + 60_000).toISOString();

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => {
    window.OFFERSIGNAL_API_BASE = 'http://127.0.0.1:4174';
  });
  await page.route('**/api/v1/checks', async (route) => {
    const requestBody = route.request().postDataJSON();
    expect(requestBody).not.toHaveProperty('message');
    expect(requestBody).not.toHaveProperty('senderEmail');
    await route.fulfill({
      status: 201,
      contentType: 'application/json',
      body: JSON.stringify({ id, expiresAt }),
    });
  });
  await page.route(`**/api/v1/checks/${id}`, async (route) => {
    await route.fulfill({ status: 204 });
  });

  await page.goto('/');
  await page.getByRole('button', { name: 'Try a safe sample' }).click();
  await expect(page.locator('#result-name')).toBeFocused();
  await page.getByRole('button', { name: 'Save result to team (optional)' }).press('Enter');
  await expect(page.locator('#team-save-result')).toBeVisible();

  await page.reload();
  await expect(page.locator('#team-save-result')).toBeVisible();
  await expect(page.locator('#team-save-id')).toHaveText(id);
  await page.getByRole('button', { name: 'Delete team copy' }).press('Enter');
  await expect(page.locator('#team-save-result')).toBeHidden();
});

test('narrow and reduced-motion layouts remain usable', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');

  const sizes = await page.evaluate(() => ({
    clientWidth: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
    cardAnimation: getComputedStyle(document.querySelector('.signal-card')).animationName,
    backgroundAnimation: getComputedStyle(document.body, '::before').animationName,
  }));

  expect(sizes.scrollWidth).toBeLessThanOrEqual(sizes.clientWidth);
  expect(sizes.cardAnimation).toBe('none');
  expect(sizes.backgroundAnimation).toBe('none');
});

test('a redirect cannot forward a team submission or report success', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => {
    window.OFFERSIGNAL_API_BASE = location.origin;
  });
  const requests = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/api/') || path === '/unexpected-target') {
      requests.push([request.method(), path]);
    }
  });
  await page.route('**/api/v1/checks', (route) => route.fulfill({
    status: 307, headers: { Location: '/unexpected-target' },
  }));
  await page.goto('/');
  await page.getByRole('button', { name: 'Try a safe sample' }).click();
  await expect(page.locator('#result-name')).toBeFocused();
  await page.locator('#share-check').press('Enter');
  await expect(page.locator('#toast')).toContainText('may exist');
  await expect(page.locator('#share-check')).toBeEnabled();
  expect(requests).toEqual([['POST', '/api/v1/checks']]);
});

test('only an unconfirmed save reuses the retry key', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => {
    window.OFFERSIGNAL_API_BASE = location.origin;
  });
  const keys = [];
  const token = '00000000-0000-4000-8000-000000000321';
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  await page.route('**/api/v1/checks', async (route) => {
    keys.push(route.request().headers()['idempotency-key']);
    if (keys.length === 1) return route.abort();
    await route.fulfill({ status: 201, json: { id: token, expiresAt } });
  });
  await page.route(`**/api/v1/checks/${token}`, route => route.fulfill({ status: 204 }));
  await page.goto('/');
  await page.getByRole('button', { name: 'Try a safe sample' }).click();
  await expect(page.locator('#result-name')).toBeFocused();
  const save = page.locator('#share-check');
  const remove = page.locator('#delete-team-copy');
  await save.press('Enter');
  await expect(page.locator('#toast')).toContainText('Retry this');
  expect(keys).toHaveLength(1);
  expect(keys[0]).toMatch(/^[0-9a-f]{64}$/);
  const storage = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
  expect(storage).not.toContain(keys[0]);

  await save.press('Enter');
  await expect(remove).toBeVisible();
  expect(keys[1]).toBe(keys[0]);
  await remove.press('Enter');
  await expect(remove).toBeHidden();
  await save.press('Enter');
  await expect(remove).toBeVisible();
  expect(keys).toHaveLength(3);
  expect(keys[2]).not.toBe(keys[0]);
});
