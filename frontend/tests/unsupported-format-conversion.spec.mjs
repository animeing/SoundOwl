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

/**
 * 再生された音源を記録し、sound_create には AIFF を返す。delayAfterFirstMs を指定すると、2回目以降（変換のための取得）を遅らせる。
 * @returns {Promise<{blobPlays:()=>Promise<number>,soundRequests:()=>number}>}
 */
async function openHistoryWithAiff(page, testInfo, { delayAfterFirstMs = 0 } = {}) {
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
  let soundRequests = 0;
  await page.route((url) => url.pathname.startsWith('/sound_create/'), async (route) => {
    soundRequests += 1;
    if (soundRequests > 1 && delayAfterFirstMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayAfterFirstMs));
    }
    await route.fulfill({
      status: 200,
      contentType: 'audio/aiff',
      headers: { 'access-control-allow-origin': '*' },
      body: aiff,
    });
  });

  await page.goto(buildRouteUrl(testInfo.project.use.baseURL, '/history_list'));
  await expect(page.locator('#base button.audio-item').first()).toBeVisible();
  return {
    blobPlays: () => page.evaluate(() => window.__soundowlPlayedSources.filter((src) => src.startsWith('blob:')).length),
    soundRequests: () => soundRequests,
  };
}

const failureNotice = (page) => page.locator('sw-message-box[role="alert"] p').filter({ hasText: 'Could not play this sound.' });

// #464: 直接再生できない形式は、再生の失敗で一時停止にせず、WAV に変換して鳴らす。
test('a format the browser cannot play is converted to WAV and played', async ({ page }, testInfo) => {
  const { blobPlays } = await openHistoryWithAiff(page, testInfo);
  await page.locator('#base button.audio-item').first().locator('.audio-title').click();

  await expect.poll(blobPlays, { timeout: 60000 }).toBeGreaterThan(0);
  await expect(failureNotice(page)).toHaveCount(0);
});

test('pausing during the conversion and playing again still plays the converted sound', async ({ page }, testInfo) => {
  const { blobPlays, soundRequests } = await openHistoryWithAiff(page, testInfo, { delayAfterFirstMs: 3000 });
  await page.locator('#base button.audio-item').first().locator('.audio-title').click();
  // 変換のための取得が始まった（遅らせている）間に、一時停止して再生し直す。
  await expect.poll(soundRequests, { timeout: 30000 }).toBeGreaterThan(1);
  await page.locator('.audio-actions .control-button[data-hint="Pause"]').click();
  await page.locator('.audio-actions .control-button[data-hint="Play"]').click();

  await expect.poll(blobPlays, { timeout: 60000 }).toBeGreaterThan(0);
  await expect(page.locator('.audio-actions .control-button[data-hint="Pause"]')).toBeVisible();
  await expect(failureNotice(page)).toHaveCount(0);
});

test('choosing a converted song again after another song plays it again', async ({ page }, testInfo) => {
  const { blobPlays } = await openHistoryWithAiff(page, testInfo);
  const tracks = page.locator('#base button.audio-item');
  await tracks.nth(0).locator('.audio-title').click();
  await expect.poll(blobPlays, { timeout: 60000 }).toBe(1);
  await tracks.nth(1).locator('.audio-title').click();
  await expect.poll(blobPlays, { timeout: 60000 }).toBe(2);
  // 一度変換した曲は変換済みの結果がすぐ返る。そのときも鳴らす。
  await tracks.nth(0).locator('.audio-title').click();

  await expect.poll(blobPlays, { timeout: 60000 }).toBe(3);
  await expect(failureNotice(page)).toHaveCount(0);
});
