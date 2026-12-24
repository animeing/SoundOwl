import { test, expect } from '@playwright/test';
import { DEFAULT_ACTUAL_BACKEND_URL, buildRouteUrl } from './layout-regression-config.mjs';
import { installSyntheticNetworkMocks } from './layout-synthetic-mocks.mjs';

// #544: サーバーが大きすぎる IR ファイルを 413 で断ったとき、上限が分かる文言を出す。
for (const [status, expectedMessage] of [
  [413, 'File upload failed. Impulse response files can be up to 20 MB.'],
  [500, 'File upload failed.'],
]) {
  test(`an IR upload refused with HTTP ${status} shows "${expectedMessage}"`, async ({ page }, testInfo) => {
    // 操作が見つからないときに既定の 10 分待たず、早く失敗させる。
    test.setTimeout(60000);
    await installSyntheticNetworkMocks(page, DEFAULT_ACTUAL_BACKEND_URL);
    await installSyntheticNetworkMocks(page, testInfo.project.use.baseURL, { includeApi: false });
    await page.route('**/api/audio_pulse_data_upload.php', (route) => route.fulfill({
      status,
      headers: { 'access-control-allow-origin': '*' },
      contentType: 'application/json',
      body: JSON.stringify({ status: 'error', message: 'refused' }),
    }));
    await page.goto(buildRouteUrl(testInfo.project.use.baseURL, '/setting/effect'));

    const panel = page.locator('.v-expansion-panel').filter({
      has: page.locator('.v-expansion-panel-title', { hasText: 'Impulse Response' }),
    });
    await panel.locator('.v-expansion-panel-title').first().click();
    // sw-input-file は input を閉じた shadow root に置くため、locator からは届かない。
    // 利用者と同じく要素を押してファイル選択を開き、そこへファイルを渡す。
    const fileChooser = page.waitForEvent('filechooser');
    await panel.locator('sw-input-file').click();
    await (await fileChooser).setFiles({
      name: 'room.wav',
      mimeType: 'audio/wav',
      buffer: Buffer.from('RIFF'),
    });
    const upload = page.waitForResponse((response) =>
      new URL(response.url()).pathname.endsWith('/api/audio_pulse_data_upload.php'));
    await panel.getByRole('button', { name: 'Upload' }).click();
    expect((await upload).status()).toBe(status);

    await expect(page.locator('sw-message-box p').filter({ hasText: expectedMessage })).toBeVisible();
    if (status === 500) {
      await expect(page.locator('sw-message-box p').filter({ hasText: '20 MB' })).toHaveCount(0);
    }
  });
}
