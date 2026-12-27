import { test, expect } from '@playwright/test';
import { DEFAULT_ACTUAL_BACKEND_URL, buildRouteUrl } from './layout-regression-config.mjs';
import { installSyntheticNetworkMocks } from './layout-synthetic-mocks.mjs';

/** 1秒の無音 AIFF。Chromium と Firefox は直接再生できないが、FFmpeg では WAV に変換できる。 */
function shortSilentAiff() {
  const sampleRate = 8000;
  const sampleCount = 8000;
  const dataLength = sampleCount * 2;
  const aiff = Buffer.alloc(54 + dataLength);
  aiff.write('FORM', 0);
  aiff.writeUInt32BE(46 + dataLength, 4);
  aiff.write('AIFF', 8);
  aiff.write('COMM', 12);
  aiff.writeUInt32BE(18, 16);
  aiff.writeUInt16BE(1, 20);
  aiff.writeUInt32BE(sampleCount, 22);
  aiff.writeUInt16BE(16, 26);
  // 8000 Hz を 80 ビットの拡張精度浮動小数点で書く。
  Buffer.from([0x40, 0x0b, 0xfa, 0, 0, 0, 0, 0, 0, 0]).copy(aiff, 28);
  aiff.write('SSND', 38);
  aiff.writeUInt32BE(8 + dataLength, 42);
  aiff.writeUInt32BE(0, 46);
  aiff.writeUInt32BE(0, 50);
  return aiff;
}

// #464: 直接再生できない形式は、再生の失敗で一時停止にせず、WAV に変換して鳴らす。
test('a format the browser cannot play is converted to WAV and played', async ({ page }, testInfo) => {
  await page.addInitScript(() => {
    window.__soundowlPlayedSources = [];
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      window.__soundowlPlayedSources.push(this.src);
      return play.call(this);
    };
  });
  await installSyntheticNetworkMocks(page, DEFAULT_ACTUAL_BACKEND_URL);
  await installSyntheticNetworkMocks(page, testInfo.project.use.baseURL, { includeApi: false });

  const aiff = shortSilentAiff();
  await page.route((url) => url.pathname.startsWith('/sound_create/'), async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'audio/aiff',
      headers: { 'access-control-allow-origin': '*' },
      body: aiff,
    });
  });

  await page.goto(buildRouteUrl(testInfo.project.use.baseURL, '/history_list'));
  const track = page.locator('#base button.audio-item').first();
  await expect(track).toBeVisible();
  await track.locator('.audio-title').click();

  await expect.poll(
    () => page.evaluate(() => window.__soundowlPlayedSources.some((src) => src.startsWith('blob:'))),
    { timeout: 60000 },
  ).toBe(true);
  await expect(page.locator('sw-message-box[role="alert"] p').filter({ hasText: 'Could not play this sound.' })).toHaveCount(0);
});
