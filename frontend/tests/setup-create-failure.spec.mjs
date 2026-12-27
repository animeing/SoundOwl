import { test, expect } from '@playwright/test';
import { buildRouteUrl } from './layout-regression-config.mjs';
import {
  DEFAULT_SYNTHETIC_BACKEND_URL,
  installSyntheticFrontendConfigMock,
  installSyntheticNetworkMocks,
} from './layout-synthetic-mocks.mjs';
import { isRebuildConfirmed } from './setup-request.mjs';

// DB のテーブル作成に失敗したら、理由を表示して曲の登録を始めない（#581）。
const JSON_HEADERS = { 'access-control-allow-origin': '*', 'content-type': 'application/json' };
const SETUP_ERROR = 'Could not create the database tables, so sound registration was not started.';
// 曲の登録はテーブル作成の1秒後に始まる。登録の要求が来ないことを確かめるため、それより長く待つ。
const NO_REGISTRATION_WAIT_MS = 1500;

test.beforeEach(async ({ page }, testInfo) => {
  const frontendUrl = testInfo.project.use.baseURL;
  await installSyntheticNetworkMocks(page, DEFAULT_SYNTHETIC_BACKEND_URL);
  await installSyntheticFrontendConfigMock(page, frontendUrl, DEFAULT_SYNTHETIC_BACKEND_URL);
});

/**
 * DB 作成の応答を差し替え、曲の登録要求の回数を数える。
 * @param {import('@playwright/test').Page} page
 * @param {(confirmed:boolean)=>{status:number,body:(object|string)}} respond 作り直しの確認の有無ごとの応答。文字列はそのまま本文にする。
 * @returns {Promise<{registrations:number}>} 登録要求の回数（後から読む）。
 */
async function mockSetup(page, respond) {
  const counts = { registrations: 0 };
  await page.route('**/api/setup_database_table', async (route) => {
    const { status, body: responseBody } = respond(isRebuildConfirmed(route.request()));
    await route.fulfill({ status, headers: JSON_HEADERS, body: typeof responseBody === 'string' ? responseBody : JSON.stringify(responseBody) });
  });
  await page.route('**/api/sound_regist', async (route) => {
    counts.registrations += 1;
    await route.fulfill({ status: 200, headers: JSON_HEADERS, body: JSON.stringify({ count: 0 }) });
  });
  return counts;
}

async function pressSetup(page, testInfo) {
  await page.goto(buildRouteUrl(testInfo.project.use.baseURL, '/setup'), { waitUntil: 'domcontentloaded' });
  await page.locator('input[value="SetUp"]').click();
}

test('an HTTP error from table creation shows the reason and does not start sound registration', async ({ page }, testInfo) => {
  const counts = await mockSetup(page, () => ({
    status: 500,
    body: { status: 'error', message: "Access denied for user 'owl'@'%'" },
  }));
  await pressSetup(page, testInfo);
  await expect(page.locator('sw-message-button').filter({ hasText: SETUP_ERROR })).toBeVisible();
  // 内部エラーの文言は画面に出さない。
  await expect(page.getByText("Access denied for user 'owl'@'%'")).toHaveCount(0);
  await page.waitForTimeout(NO_REGISTRATION_WAIT_MS);
  expect(counts.registrations).toBe(0);
  await expect(page.getByText('Sound Registing.')).toHaveCount(0);
});

test('a public reason in the failed response is shown instead of the default message', async ({ page }, testInfo) => {
  const reason = 'The DB settings are being changed. Try again in a moment.';
  const counts = await mockSetup(page, () => ({ status: 409, body: { status: 'error', detail: reason } }));
  await pressSetup(page, testInfo);
  await expect(page.locator('sw-message-button').filter({ hasText: reason })).toBeVisible();
  await page.waitForTimeout(NO_REGISTRATION_WAIT_MS);
  expect(counts.registrations).toBe(0);
});

test('a successful HTTP response without status success is treated as a failure', async ({ page }, testInfo) => {
  const counts = await mockSetup(page, () => ({ status: 200, body: { status: 'error' } }));
  await pressSetup(page, testInfo);
  await expect(page.locator('sw-message-button').filter({ hasText: SETUP_ERROR })).toBeVisible();
  await page.waitForTimeout(NO_REGISTRATION_WAIT_MS);
  expect(counts.registrations).toBe(0);
});

test('a successful HTTP response whose body is not JSON shows the reason instead of stopping silently', async ({ page }, testInfo) => {
  // JSON として読めない本文では、画面が受け取る response は null になる。
  const counts = await mockSetup(page, () => ({ status: 200, body: 'null' }));
  await pressSetup(page, testInfo);
  await expect(page.locator('sw-message-button').filter({ hasText: SETUP_ERROR })).toBeVisible();
  await page.waitForTimeout(NO_REGISTRATION_WAIT_MS);
  expect(counts.registrations).toBe(0);
});

test('a rebuild that fails after OK does not start sound registration', async ({ page }, testInfo) => {
  const counts = await mockSetup(page, (confirmed) => (confirmed
    ? { status: 500, body: { status: 'error', message: 'internal' } }
    : { status: 200, body: { status: 'confirm_required', database_id: 'db-1' } }));
  await pressSetup(page, testInfo);
  const dialog = page.locator('sw-message-button').filter({ hasText: /Do you want to rebuild the database\?/ });
  await dialog.locator('input[value="OK"]').click();
  await expect(page.locator('sw-message-button').filter({ hasText: SETUP_ERROR })).toBeVisible();
  await page.waitForTimeout(NO_REGISTRATION_WAIT_MS);
  expect(counts.registrations).toBe(0);
});

test('successful table creation still starts sound registration', async ({ page }, testInfo) => {
  const counts = await mockSetup(page, () => ({ status: 200, body: { status: 'success' } }));
  await pressSetup(page, testInfo);
  await expect(page.getByText('Created DB')).toBeVisible();
  await expect.poll(() => counts.registrations).toBe(1);
});

test('CANCEL in the rebuild dialog keeps the database and still starts sound registration (#538)', async ({ page }, testInfo) => {
  const counts = await mockSetup(page, () => ({ status: 200, body: { status: 'confirm_required', database_id: 'db-1' } }));
  await pressSetup(page, testInfo);
  const dialog = page.locator('sw-message-button').filter({ hasText: /Do you want to rebuild the database\?/ });
  await dialog.locator('input[value="CANCEL"]').click();
  await expect(page.getByText('Kept the existing database.')).toBeVisible();
  await expect.poll(() => counts.registrations).toBe(1);
});
