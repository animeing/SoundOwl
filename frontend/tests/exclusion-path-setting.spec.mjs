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
 * @param {boolean} [expectBlock=true] 1件目のブロックが出るまで待つか。
 * @returns {Promise<string[][]>} 保存要求ごとの exclusionPaths[] の値。
 */
async function openSettings(page, testInfo, exclusionPaths, saveResponse = { status: 200, body: '' }, expectBlock = true) {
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
  if (expectBlock) {
    await expect(page.getByLabel('Exclusion Path 1', { exact: true })).toBeVisible();
  }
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

const soundCard = (page) => page.locator('.settings-panel', { hasText: 'Sound Directory' });
const dbCard = (page) => page.locator('.settings-panel', { hasText: 'DB Name' });
const manyPaths = Array.from({ length: 30 }, (_, index) => `Ignored Folder ${String(index + 1).padStart(2, '0')}`);

test('many exclusion paths scroll inside the list without making the Sound card taller', async ({ page }, testInfo) => {
  await openSettings(page, testInfo, ['Temporary Files', 'Ignore This Folder']);
  const twoEntryHeight = (await soundCard(page).boundingBox()).height;

  await page.unroute('**/api/get_setting.php');
  await page.route('**/api/get_setting.php', (route) => route.fulfill({
    status: 200,
    headers: JSON_HEADERS,
    body: JSON.stringify({ ...baseSettings, exclusionPaths: manyPaths }),
  }));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(fields(page)).toHaveCount(30);

  const [sound, db] = await Promise.all([soundCard(page).boundingBox(), dbCard(page).boundingBox()]);
  expect(Math.abs(sound.height - twoEntryHeight)).toBeLessThanOrEqual(1);
  if (Math.abs(sound.y - db.y) <= 1) {
    // 横に並ぶカードとは同じ高さにそろう。
    expect(Math.abs(sound.height - db.height)).toBeLessThanOrEqual(1);
  }
  const scroller = page.locator('.exclusion-path-scroll');
  const size = await scroller.evaluate((element) => ({ visible: element.clientHeight, content: element.scrollHeight }));
  expect(size.visible).toBeGreaterThanOrEqual(156);
  expect(size.content).toBeGreaterThan(size.visible);

  const last = page.locator('.exclusion-path-field').last();
  await last.scrollIntoViewIfNeeded();
  await expect(last.locator('input')).toHaveValue('Ignored Folder 30');
  await expect.poll(() => last.evaluate((element) => {
    const row = element.getBoundingClientRect();
    const list = element.parentElement.getBoundingClientRect();
    return row.top >= list.top - 1 && row.bottom <= list.bottom + 1;
  })).toBe(true);
  if (testInfo.project.name.includes('1920x1080') || testInfo.project.name.includes('320x667')) {
    await testInfo.attach('exclusion-path-many-entries', { body: await page.screenshot(), contentType: 'image/png' });
  }
});

test('searching shows only matching blocks with their original numbers and saves every block', async ({ page }, testInfo) => {
  const saved = await openSettings(page, testInfo, ['Temporary Files', '(tmp|cache)$', 'Cache Folder']);
  const search = page.getByRole('textbox', { name: 'Search exclusion paths' });
  await search.fill('CACHE');
  await expect(fields(page)).toHaveCount(2);
  await expect(page.getByLabel('Exclusion Path 2', { exact: true })).toHaveValue('(tmp|cache)$');
  await expect(page.getByLabel('Exclusion Path 3', { exact: true })).toHaveValue('Cache Folder');
  await expect(page.getByLabel('Exclusion Path 1', { exact: true })).toHaveCount(0);

  // 検索中に編集して検索語を含まなくなっても、入力中の欄は消えない。
  const cacheFolder = page.getByLabel('Exclusion Path 3', { exact: true });
  await cacheFolder.fill('');
  await cacheFolder.pressSequentially('^Archive');
  await expect(cacheFolder).toBeFocused();
  await expect(cacheFolder).toHaveValue('^Archive');
  await cacheFolder.fill('Cache Folder');

  await search.fill('nothing like this');
  await expect(fields(page)).toHaveCount(0);
  await expect(page.getByText('No exclusion paths match the search.')).toBeVisible();

  await page.getByRole('button', { name: 'setting update', exact: true }).click();
  await expect.poll(() => saved.length).toBe(1);
  expect(saved[0]).toEqual(['Temporary Files', '(tmp|cache)$', 'Cache Folder']);

  // 追加すると検索を解除し、新しいブロックに移る。
  await page.getByRole('button', { name: 'add exclusion path' }).click();
  await expect(search).toHaveValue('');
  await expect(fields(page)).toHaveCount(4);
  await expect(page.getByLabel('Exclusion Path 4', { exact: true })).toBeFocused();
});

test('an empty list says that every folder is scanned', async ({ page }, testInfo) => {
  await openSettings(page, testInfo, [], undefined, false);
  await expect(page.getByRole('group', { name: 'Exclusion Paths' })).toBeVisible();
  await expect(page.getByText('No exclusion paths. Every folder is scanned.')).toBeVisible();
});
