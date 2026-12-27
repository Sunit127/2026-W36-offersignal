import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';

const key = 'offersignal-checks-v1';
const original = {
  label: 'Original', channel: 'email', message: 'Please schedule a time to interview for this job.', senderEmail: 'private@sender.example',
  applied: true, interviewed: true, verified: false, score: 0, level: 'low',
  title: 'Review', summary: 'Summary', matches: [], actions: [],
  id: 'original', createdAt: '2026-01-01T00:00:00.000Z',
};

async function upload(page, items) {
  await page.locator('#import-checks-file').setInputFiles({
    name: 'history.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ checks: items })),
  });
  await expect(page.locator('#import-checks-file')).toHaveValue('');
}

async function history(page) {
  return page.evaluate((key) => JSON.parse(localStorage.getItem(key)), key);
}

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  await page.evaluate(({ key, original }) => {
    localStorage.setItem(key, JSON.stringify([original]));
  }, { key, original });
  await page.reload();
  await expect(page.locator('.saved-card')).toHaveCount(1);
});

test('import refuses overflow without evicting any existing history', async ({ page }) => {
  await upload(page, Array(30).fill(original));
  expect(await history(page)).toEqual([original]);
  await expect(page.locator('#toast')).toContainText('limit');
  await upload(page, [{ ...original, label: 'Added' }]);
  const items = await history(page);
  expect(items.map((item) => item.label)).toEqual(['Added', 'Original']);
  expect(items[0].id).not.toEqual(items[1].id);
  await page.reload();
  await expect(page.locator('.saved-card')).toHaveCount(2);
});

test('import and save surface a rejected storage write', async ({ page }) => {
  await page.evaluate(() => {
    Storage.prototype.setItem = () => { throw new DOMException('Full', 'QuotaExceededError'); };
  });
  await upload(page, [original]);
  await expect(page.locator('#toast')).toContainText('Could not save', { timeout: 1500 });
  await page.evaluate(() => { document.querySelector('#toast').textContent = ''; });
  await page.locator('#sample-button').click();
  await expect(page.locator('#result-name')).toBeFocused();
  await page.locator('#save-check').press('Enter');
  await expect(page.locator('#toast')).toContainText('Could not save', { timeout: 1500 });
  expect(await history(page)).toEqual([original]);
});

test('stale delete refreshes the list before any removal', async ({ page }) => {
  const updated = [{ ...original, label: 'New', id: 'new' }, original];
  await page.evaluate(({ key, updated }) => localStorage.setItem(key, JSON.stringify(updated)), { key, updated });
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  expect(await history(page)).toEqual(updated);
  await expect(page.locator('.saved-card')).toHaveCount(2);
  await page.locator('.saved-card').filter({ hasText: 'Original' }).getByText('Delete').click();
  expect((await history(page)).map((item) => item.id)).toEqual(['new']);
});

test('a mixed file and corrupt local history cannot cause partial writes', async ({ page }) => {
  await upload(page, [original, null]);
  expect(await history(page)).toEqual([original]);
  await page.evaluate((key) => localStorage.setItem(key, '{bad'), key);
  await upload(page, [original]);
  expect(await page.evaluate((key) => localStorage.getItem(key), key)).toBe('{bad');
});

test('exports omit private sources and isolate unverified snapshots', async ({ page }) => {
  const { message, senderEmail, ...snapshot } = original;
  const extra = { source: 'private metadata' };
  await upload(page, [{
    ...snapshot, ...extra, label: 'Snapshot', messageOmitted: true, senderEmailOmitted: true,
    matches: [{ id: 'pay', title: 'Payment', why: 'Verify', ...extra }],
  }]);
  await page.locator('.saved-card').filter({ hasText: 'Snapshot' }).getByRole('button', { name: 'Review' }).click();
  await expect(page.locator('#snapshot-warning')).toBeVisible();
  await expect(page.locator('#share-check')).toBeDisabled();
  await expect(page.locator('#copy-checklist')).toBeDisabled();

  const download = page.waitForEvent('download');
  await page.locator('#export-checks').click();
  const data = JSON.parse(await readFile(await (await download).path(), 'utf8'));
  expect(data.checks).toHaveLength(2);
  expect(data.checks.every((item) => item.senderEmailOmitted)).toBe(true);
  expect(JSON.stringify(data)).not.toContain('private metadata');
  for (const item of data.checks) {
    expect(item).not.toHaveProperty('message');
    expect(item).not.toHaveProperty('senderEmail');
  }

  await page.locator('#sample-button').click();
  await expect(page.locator('#snapshot-warning')).toBeHidden();
  await expect(page.locator('#share-check')).toBeEnabled();
});

test('a full history preserves the oldest entry on save', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const full = Array.from({ length: 30 }, (_, index) => ({ ...original, id: String(index) }));
  await page.evaluate(({ key, full }) => localStorage.setItem(key, JSON.stringify(full)), { key, full });
  await page.locator('#sample-button').click();
  await expect(page.locator('#result-name')).toBeFocused();
  await page.locator('#save-check').press('Enter');
  await expect(page.locator('#toast')).toContainText('limit');
  await expect(page.locator('#toast')).toBeVisible();
  expect(await history(page)).toEqual(full);
});
