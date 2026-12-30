import { expect, test } from '@playwright/test';

const token = '00000000-0000-4000-8000-000000000321';
const path = '/api/v1/checks';

async function shareSample(page, expiresAt) {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => {
    window.OFFERSIGNAL_API_BASE = sessionStorage.getItem('test-api') ?? location.origin;
  });
  await page.route('**' + path, route => route.fulfill({
    status: 201,
    json: { id: token, expiresAt },
  }));
  await page.goto('/');
  await page.getByRole('button', { name: 'Try a safe sample' }).click();
  await expect(page.locator('#result-name')).toBeFocused();
  await page.locator('#share-check').press('Enter');
  await expect(page.locator('#team-save-id')).toHaveText(token);
}

test('a team link belongs only to the issuing origin across reloads', async ({ page }) => {
  await shareSample(page, new Date(Date.now() + 60_000).toISOString());
  const original = new URL(page.url()).origin;
  const remove = page.locator('#delete-team-copy');
  await page.evaluate(() => sessionStorage.setItem('test-api', 'https://other.example'));
  await page.reload();
  await expect(remove).toBeHidden();
  await expect(page.locator('body')).not.toContainText(token);

  await page.evaluate(() => sessionStorage.setItem('test-api', ''));
  await page.reload();
  await expect(remove).toBeHidden();
  await page.evaluate(origin => sessionStorage.setItem('test-api', origin + '/'), original);
  await page.reload();
  await expect(remove).toBeVisible();
  await page.route(original + path + '/' + token, route => route.fulfill({ status: 204 }));
  await remove.press('Enter');
  await expect(remove).toBeHidden();
  expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toContain(token);
});

test('an open tab retires its expired team link without a reload', async ({ page }) => {
  const now = new Date();
  await page.clock.install({ time: now });
  await shareSample(page, new Date(now.getTime() + 60_000).toISOString());
  await page.clock.fastForward(61_000);
  await expect(page.locator('#team-save-result')).toBeHidden();
  await expect(page.locator('#team-save-id')).toBeEmpty();
  expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toContain(token);
});

test('legacy links without a known issuer are never reused', async ({ page }) => {
  await page.addInitScript(() => {
    window.OFFERSIGNAL_API_BASE = location.origin;
    sessionStorage.setItem('offersignal-active-team-save-v1', JSON.stringify({
      id: '00000000-0000-4000-8000-000000000321', expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }));
  });
  await page.goto('/');
  await expect(page.locator('#delete-team-copy')).toBeHidden();
  expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toContain(token);
});

test('a late delete cannot clear a replacement link after expiry', async ({ page }) => {
  const now = new Date();
  await page.clock.install({ time: now });
  await shareSample(page, new Date(now.getTime() + 60_000).toISOString());
  let finish;
  const response = new Promise(resolve => { finish = resolve; });
  await page.route('**' + path + '/' + token, async route => {
    await response;
    await route.fulfill({ status: 204 });
  });
  const remove = page.locator('#delete-team-copy');
  const started = page.waitForRequest(request => request.method() === 'DELETE');
  await remove.press('Enter');
  await started;
  await page.clock.fastForward(61_000);
  const replacement = '00000000-0000-4000-8000-000000000322';
  await page.route('**' + path, route => route.fulfill({
    status: 201,
    json: { id: replacement, expiresAt: new Date(now.getTime() + 120_000).toISOString() },
  }));
  await page.locator('#share-check').press('Enter');
  const link = page.locator('#team-save-id');
  await expect(link).toHaveText(replacement);
  finish();
  await expect(remove).toBeEnabled();
  await expect(link).toHaveText(replacement);
  await page.reload();
  await expect(link).toHaveText(replacement);
});

test('invalid API settings keep the sample local', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => {
    window.OFFERSIGNAL_API_BASE = sessionStorage.getItem('test-api');
  });
  const sends = [];
  await page.route('**/*', route => {
    if (route.request().method() === 'POST') {
      sends.push(route.request().url());
      return route.abort();
    }
    return route.continue();
  });
  await page.goto('/');
  for (const api of [
    'http://example.test', 'https://user@example.test', 'https://example.test/path',
    'https://example.test?query', 'https://example.test#fragment', '/relative',
  ]) {
    await page.evaluate(value => sessionStorage.setItem('test-api', value), api);
    await page.reload();
    await page.getByRole('button', { name: 'Try a safe sample' }).click();
    await expect(page.locator('#result-name')).toBeFocused();
    await page.locator('#share-check').press('Enter');
    await expect(page.locator('#toast')).toContainText(/offline/i);
    expect(sends).toEqual([]);
  }
});
