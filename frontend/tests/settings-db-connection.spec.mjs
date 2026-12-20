import { test, expect } from '@playwright/test';
import { buildRouteUrl } from './layout-regression-config.mjs';
import {
  DEFAULT_SYNTHETIC_BACKEND_URL,
  installSyntheticFrontendConfigMock,
  installSyntheticNetworkMocks,
} from './layout-synthetic-mocks.mjs';

const JSON_HEADERS = { 'access-control-allow-origin': '*', 'content-type': 'application/json' };
const CONNECT_ERROR = 'Could not connect to the DB with the new settings, so nothing was saved. (ECONNREFUSED)';

/**
 * get_setting は実際に接続している DB の値を返し、update_setting は DB に接続できない値として 400 を返す。
 * @param {import('@playwright/test').Page} page
 * @param {import('@playwright/test').TestInfo} testInfo
 * @returns {Promise<{setupRequests:number}>} DB 作成要求の回数を読むための状態。
 */
async function mockRefusedDatabaseChange(page, testInfo) {
  const frontendUrl = testInfo.project.use.baseURL;
  await installSyntheticNetworkMocks(page, DEFAULT_SYNTHETIC_BACKEND_URL);
  await installSyntheticFrontendConfigMock(page, frontendUrl, DEFAULT_SYNTHETIC_BACKEND_URL);
  await page.route('**/api/get_setting.php', async (route) => {
    await route.fulfill({
      status: 200,
      headers: JSON_HEADERS,
      body: JSON.stringify({
        db_ip_address: 'soundowl-db',
        db_name: 'sound',
        db_user: 'root',
        db_pass: 'sound',
        db_source: 'environment',
        sound_directory: '/music',
        effective_sound_directory: '/music',
        sound_directory_source: 'settings',
        exclusionPaths: [],
        websocket_retry_count: 2,
        websocket_retry_interval: 2500,
      }),
    });
  });
  await page.route('**/api/update_setting.php', async (route) => {
    await route.fulfill({ status: 400, headers: JSON_HEADERS, body: JSON.stringify({ status: 'error', detail: CONNECT_ERROR }) });
  });
  const state = { setupRequests: 0 };
  await page.route('**/api/setup_database_table.php', async (route) => {
    state.setupRequests += 1;
    await route.fulfill({ status: 200, headers: JSON_HEADERS, body: JSON.stringify({ status: 'success' }) });
  });
  return state;
}

test('the settings page shows the DB values in use and why a DB change was not saved', async ({ page }, testInfo) => {
  await mockRefusedDatabaseChange(page, testInfo);
  await page.goto(buildRouteUrl(testInfo.project.use.baseURL, '/setting'), { waitUntil: 'domcontentloaded' });
  const host = page.locator('input[name="db_ip_address"]');
  await expect(host).toHaveValue('soundowl-db');
  await expect(page.locator('input[name="db_user"]')).toHaveValue('root');
  await host.fill('db.lan');
  const savedRequest = page.waitForRequest((request) => request.url().endsWith('/api/update_setting.php'));
  await page.getByRole('button', { name: 'setting update' }).click();
  expect((await savedRequest).postData()).toContain('db.lan');
  await expect(page.locator('sw-message-button').filter({ hasText: CONNECT_ERROR })).toBeVisible();
});

test('setup stops before creating tables when the DB settings cannot be saved', async ({ page }, testInfo) => {
  const state = await mockRefusedDatabaseChange(page, testInfo);
  await page.goto(buildRouteUrl(testInfo.project.use.baseURL, '/setup'), { waitUntil: 'domcontentloaded' });
  await expect(page.locator('input[name="db_ip_address"]')).toHaveValue('soundowl-db');
  await page.locator('input[name="db_ip_address"]').fill('db.lan');
  await page.locator('input[value="SetUp"]').click();
  await expect(page.locator('sw-message-button').filter({ hasText: CONNECT_ERROR })).toBeVisible();
  // Give a wrongly continued setup time to send its request before checking that none was sent.
  await page.waitForTimeout(500);
  expect(state.setupRequests).toBe(0);
});
