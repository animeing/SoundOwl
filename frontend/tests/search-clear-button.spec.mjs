import { test, expect } from '@playwright/test';
import { DEFAULT_ACTUAL_BACKEND_URL, buildRouteUrl } from './layout-regression-config.mjs';
import { installSyntheticNetworkMocks } from './layout-synthetic-mocks.mjs';

test('the search box clear button erases the typed words and keeps the box open', async ({ page }, testInfo) => {
  await installSyntheticNetworkMocks(page, DEFAULT_ACTUAL_BACKEND_URL);
  await installSyntheticNetworkMocks(page, testInfo.project.use.baseURL, { includeApi: false });
  await page.goto(buildRouteUrl(testInfo.project.use.baseURL, '/'));

  const openButton = page.locator('.search-btn');
  if (await openButton.isVisible()) {
    await openButton.click();
  }
  const field = page.locator('.search-input');
  const input = field.locator('input');
  await expect(input).toBeVisible();
  await expect(field.locator('.v-field__clearable')).toBeHidden();

  await input.fill('owl');
  const clearButton = field.locator('.v-field__clearable .v-icon');
  await expect(clearButton).toBeVisible();
  await clearButton.click();

  await expect(input).toHaveValue('');
  await expect(input).toBeVisible();
  await expect(input).toBeFocused();
  await expect(field.locator('.v-field__clearable')).toBeHidden();
  await expect(page).not.toHaveURL(/SearchWord/);
});
