import { test, expect } from '@playwright/test';
import { buildRouteUrl } from './layout-regression-config.mjs';
import {
  DEFAULT_SYNTHETIC_BACKEND_URL,
  installSyntheticFrontendConfigMock,
  installSyntheticNetworkMocks,
} from './layout-synthetic-mocks.mjs';

const JSON_HEADERS = { 'access-control-allow-origin': '*', 'content-type': 'application/json' };

test.beforeEach(async ({ page }, testInfo) => {
  const frontendUrl = testInfo.project.use.baseURL;
  await installSyntheticNetworkMocks(page, DEFAULT_SYNTHETIC_BACKEND_URL);
  await installSyntheticFrontendConfigMock(page, frontendUrl, DEFAULT_SYNTHETIC_BACKEND_URL);
});

/**
 * DB 作成要求を記録し、確認なしの要求には作り直しの確認を、確認済みの要求には成功を返す。
 * @param {import('@playwright/test').Page} page
 * @param {boolean} hasData 既存のデータがある DB として応答するか。
 */
async function mockSetupDatabase(page, hasData) {
  const requests = [];
  await page.route('**/api/setup_database_table.php', async (route) => {
    const body = route.request().postData() || '';
    const confirmed = /name="confirm_rebuild"\s+1/.test(body) || /confirm_rebuild=1/.test(body);
    requests.push({ confirmed });
    await route.fulfill({
      status: 200,
      headers: JSON_HEADERS,
      body: JSON.stringify(hasData && !confirmed
        ? { status: 'confirm_required', detail: 'The database already contains data.' }
        : { status: 'success' }),
    });
  });
  return requests;
}

async function openSetup(page, testInfo) {
  await page.goto(buildRouteUrl(testInfo.project.use.baseURL, '/setup'), { waitUntil: 'domcontentloaded' });
  await page.locator('input[value="SetUp"]').click();
}

const confirmText = /Do you want to rebuild the database\?/;

test('a database with data is rebuilt only after OK in the confirmation dialog', async ({ page }, testInfo) => {
  const requests = await mockSetupDatabase(page, true);
  await openSetup(page, testInfo);
  const dialog = page.locator('sw-message-button').filter({ hasText: confirmText });
  await expect(dialog).toBeVisible();
  expect(requests).toEqual([{ confirmed: false }]);
  await dialog.locator('input[value="OK"]').click();
  await expect(page.getByText('Created DB')).toBeVisible();
  expect(requests).toEqual([{ confirmed: false }, { confirmed: true }]);
});

test('CANCEL keeps the existing database', async ({ page }, testInfo) => {
  const requests = await mockSetupDatabase(page, true);
  await openSetup(page, testInfo);
  const dialog = page.locator('sw-message-button').filter({ hasText: confirmText });
  await dialog.locator('input[value="CANCEL"]').click();
  await expect(page.getByText('Kept the existing database.')).toBeVisible();
  expect(requests).toEqual([{ confirmed: false }]);
});

test('an empty database is created without a confirmation dialog', async ({ page }, testInfo) => {
  const requests = await mockSetupDatabase(page, false);
  await openSetup(page, testInfo);
  await expect(page.getByText('Created DB')).toBeVisible();
  await expect(page.locator('sw-message-button').filter({ hasText: confirmText })).toHaveCount(0);
  expect(requests).toEqual([{ confirmed: false }]);
});
