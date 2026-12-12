import { test, expect } from '@playwright/test';
import { DEFAULT_ACTUAL_BACKEND_URL, buildRouteUrl } from './layout-regression-config.mjs';
import { installSyntheticNetworkMocks } from './layout-synthetic-mocks.mjs';

for (const effectName of ['SoundSculpt', 'Loudness Normalization']) {
  test(`toggling ${effectName} does not open or close its effect panel`, async ({ page }, testInfo) => {
    await installSyntheticNetworkMocks(page, DEFAULT_ACTUAL_BACKEND_URL);
    await installSyntheticNetworkMocks(page, testInfo.project.use.baseURL, { includeApi: false });
    await page.goto(buildRouteUrl(testInfo.project.use.baseURL, '/setting/effect'));

    const panel = page.locator('.v-expansion-panel').filter({
      has: page.locator('.v-expansion-panel-title', { hasText: effectName }),
    });
    const toggle = panel.locator('.effect-toggle input[type="checkbox"]');
    await expect(toggle).toBeAttached();
    await expect(panel).not.toHaveClass(/v-expansion-panel--active/);

    const before = await toggle.isChecked();
    await panel.locator('.effect-toggle .v-switch__track').click();
    await expect(toggle).toBeChecked({ checked: !before });
    await expect(panel).not.toHaveClass(/v-expansion-panel--active/);

    await panel.locator('.v-expansion-panel-title').getByText(effectName, { exact: true }).click();
    await expect(panel).toHaveClass(/v-expansion-panel--active/);

    await panel.locator('.effect-toggle .v-switch__track').click();
    await expect(toggle).toBeChecked({ checked: before });
    await expect(panel).toHaveClass(/v-expansion-panel--active/);
  });
}
