import { test, expect } from '@playwright/test';
import { buildRouteUrl } from './layout-regression-config.mjs';
import {
  DEFAULT_SYNTHETIC_BACKEND_URL,
  installSyntheticFrontendConfigMock,
  installSyntheticNetworkMocks,
} from './layout-synthetic-mocks.mjs';

const JSON_HEADERS = { 'access-control-allow-origin': '*', 'content-type': 'application/json' };

const baseSettings = {
  db_ip_address: '127.0.0.1',
  db_name: 'sound',
  db_user: 'sound',
  db_pass: 'sound',
  sound_directory: '/music/saved',
  effective_sound_directory: '/music/saved',
  sound_directory_source: 'settings',
  websocket_retry_count: 2,
  websocket_retry_interval: 2500,
};

/**
 * 設定画面を開き、保存要求の除外パスを記録する。
 * @param {import('@playwright/test').Page} page
 * @param {import('@playwright/test').TestInfo} testInfo
 * @param {string|string[]} exclusionPaths 設定 API が返す除外パス。
 * @param {{status:number,body:unknown}} [saveResponse] 保存 API の応答。
 * @returns {Promise<string[][]>} 保存要求ごとの exclusionPaths[] の値。
 */
async function openSettings(page, testInfo, exclusionPaths, saveResponse = { status: 200, body: '' }) {
  const frontendUrl = testInfo.project.use.baseURL;
  const saved = [];
  await installSyntheticNetworkMocks(page, DEFAULT_SYNTHETIC_BACKEND_URL);
  await installSyntheticFrontendConfigMock(page, frontendUrl, DEFAULT_SYNTHETIC_BACKEND_URL);
  await page.route('**/api/get_setting.php', (route) => route.fulfill({
    status: 200,
    headers: JSON_HEADERS,
    body: JSON.stringify({ ...baseSettings, exclusionPaths }),
  }));
  await page.route('**/api/update_setting.php', async (route) => {
    const body = route.request().postData() || '';
    saved.push([...body.matchAll(/name="exclusionPaths\[\]"\r\n\r\n([^\r]*)\r\n/g)].map((match) => match[1]));
    await route.fulfill({ status: saveResponse.status, headers: JSON_HEADERS, body: JSON.stringify(saveResponse.body) });
  });
  await page.goto(buildRouteUrl(frontendUrl, '/setting'), { waitUntil: 'domcontentloaded' });
  await expect(page.getByLabel('Exclusion Path 1', { exact: true })).toBeVisible();
  return saved;
}

const fields = (page) => page.locator('.exclusion-path-input input');

test('each saved exclusion path is its own block marked as a regular expression', async ({ page }, testInfo) => {
  await openSettings(page, testInfo, ['Temporary Files', '(tmp|cache)$']);
  await expect(fields(page)).toHaveCount(2);
  await expect(page.getByLabel('Exclusion Path 1', { exact: true })).toHaveValue('Temporary Files');
  await expect(page.getByLabel('Exclusion Path 2', { exact: true })).toHaveValue('(tmp|cache)$');
  const list = page.getByRole('group', { name: 'Exclusion Paths' });
  await expect(list.locator('.v-chip')).toHaveText('RegExp');
  await expect(list.getByText('Each entry is a regular expression.', { exact: false })).toBeVisible();
  await expect(list.locator('.exclusion-path-input .mdi-regex')).toHaveCount(2);
  const regexIcon = list.locator('.exclusion-path-input .mdi-regex').first();
  await expect(regexIcon).toBeVisible();
  // アイコンフォントに該当するグリフがあり、空の枠にならないこと。
  expect(await regexIcon.evaluate((element) => getComputedStyle(element, '::before').content)).not.toMatch(/^(none|normal|""|)$/);
});

test('legacy pipe-separated settings open as separate blocks', async ({ page }, testInfo) => {
  await openSettings(page, testInfo, 'Temporary Files|Ignore This Folder');
  await expect(fields(page)).toHaveCount(2);
  await expect(page.getByLabel('Exclusion Path 2', { exact: true })).toHaveValue('Ignore This Folder');
});

test('blocks line up with the other Sound fields and stay inside the card', async ({ page }, testInfo) => {
  await openSettings(page, testInfo, ['Temporary Files']);
  const sound = await page.locator('.v-input:has(input[name="sound_directory"]) .v-field').boundingBox();
  const block = await page.locator('.exclusion-path-input .v-field').first().boundingBox();
  const remove = await page.getByRole('button', { name: 'Remove exclusion path 1' }).boundingBox();
  const card = await page.locator('.settings-panel', { hasText: 'Sound Directory' }).boundingBox();
  expect(Math.abs(block.x - sound.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(block.height - sound.height)).toBeLessThanOrEqual(1);
  expect(remove.x).toBeGreaterThan(block.x + block.width - 1);
  expect(remove.x + remove.width).toBeLessThanOrEqual(card.x + card.width - 15);
  expect(Math.abs((remove.y + remove.height / 2) - (block.y + block.height / 2))).toBeLessThanOrEqual(1);
});

test('adding, editing and removing blocks saves one entry per block', async ({ page }, testInfo) => {
  const saved = await openSettings(page, testInfo, ['Temporary Files', 'Ignore This Folder']);
  await page.getByRole('button', { name: 'add exclusion path' }).click();
  const added = page.getByLabel('Exclusion Path 3', { exact: true });
  await expect(added).toBeFocused();
  await added.fill('a|b');
  await page.getByRole('button', { name: 'add exclusion path' }).click();
  await page.getByRole('button', { name: 'Remove exclusion path 1' }).click();
  await expect(page.getByLabel('Exclusion Path 1', { exact: true })).toHaveValue('Ignore This Folder');
  await page.getByRole('button', { name: 'setting update', exact: true }).click();
  await expect.poll(() => saved.length).toBe(1);
  // 空のまま残したブロックは送らない。
  expect(saved[0]).toEqual(['Ignore This Folder', 'a|b']);
});

test('removing every block saves no exclusion paths', async ({ page }, testInfo) => {
  const saved = await openSettings(page, testInfo, ['Temporary Files']);
  await page.getByRole('button', { name: 'Remove exclusion path 1' }).click();
  await expect(fields(page)).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'add exclusion path' })).toBeVisible();
  await page.getByRole('button', { name: 'setting update', exact: true }).click();
  await expect.poll(() => saved.length).toBe(1);
  expect(saved[0]).toEqual([]);
});

test('an invalid regular expression is marked on its block and is not saved', async ({ page }, testInfo) => {
  const saved = await openSettings(page, testInfo, ['Temporary Files']);
  await page.getByRole('button', { name: 'add exclusion path' }).click();
  await page.getByLabel('Exclusion Path 2', { exact: true }).fill('(');
  const invalidBlock = page.locator('.exclusion-path-field').nth(1);
  await expect(invalidBlock.getByText('This is not a valid regular expression.')).toBeVisible();
  await expect(page.locator('.exclusion-path-field').first().locator('.v-messages__message')).toHaveCount(0);
  await page.getByRole('button', { name: 'setting update', exact: true }).click();
  await expect(page.locator('sw-message-button').last().locator('p'))
    .toHaveText('Some exclusion paths are not valid regular expressions. Fix the marked entries and try again.');
  expect(saved).toEqual([]);
  if (testInfo.project.name.includes('320x667')) {
    await invalidBlock.scrollIntoViewIfNeeded();
    await testInfo.attach('exclusion-path-invalid-block', { body: await page.screenshot(), contentType: 'image/png' });
  }
});

test('the backend reason is shown when it refuses the exclusion paths', async ({ page }, testInfo) => {
  const detail = 'Exclusion path 1 is not a valid regular expression. Fix it in Settings.';
  await openSettings(page, testInfo, ['Temporary Files'], { status: 400, body: { status: 'error', detail } });
  await page.getByRole('button', { name: 'setting update', exact: true }).click();
  await expect(page.locator('sw-message-button').last().locator('p')).toHaveText(detail);
});

test('a saved invalid pattern is marked as soon as Settings opens', async ({ page }, testInfo) => {
  await openSettings(page, testInfo, ['[']);
  await expect(page.locator('.exclusion-path-field').first().getByText('This is not a valid regular expression.')).toBeVisible();
});
