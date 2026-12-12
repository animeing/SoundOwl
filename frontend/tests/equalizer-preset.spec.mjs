import { test, expect } from '@playwright/test';
import { DEFAULT_ACTUAL_BACKEND_URL, buildRouteUrl } from './layout-regression-config.mjs';
import { installSyntheticNetworkMocks } from './layout-synthetic-mocks.mjs';

const savedGain = async (page, hz) => page.evaluate((band) => {
  const params = JSON.parse(localStorage.getItem('audioParam') || '{}');
  return params.equalizerGains?.left?.find(item => item.hz === band)?.gain;
}, hz);

const savedPreset = async page => page.evaluate(() => JSON.parse(localStorage.getItem('equalizerPreset') || 'null'));

test('choosing a preset applies and saves it, and Manual brings back the earlier settings', async ({ page }, testInfo) => {
  await page.addInitScript(() => {
    if (sessionStorage.getItem('equalizer-preset-seeded')) return;
    sessionStorage.setItem('equalizer-preset-seeded', '1');
    const bands = [8, 16, 32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000, 24000];
    const gains = bands.map(hz => ({ hz, gain: hz === 500 ? -3 : 0 }));
    localStorage.setItem('audioParam', JSON.stringify({
      volume: 0.5,
      loopMode: 0,
      loadGiveUpTime: 1000,
      equalizerGains: { left: gains, right: gains },
      soundSculpt: false,
      audioLondnessNormalize: false,
      audioIREffect: '',
    }));
  });
  await installSyntheticNetworkMocks(page, DEFAULT_ACTUAL_BACKEND_URL);
  await installSyntheticNetworkMocks(page, testInfo.project.use.baseURL, { includeApi: false });
  await page.goto(buildRouteUrl(testInfo.project.use.baseURL, '/setting/equalizer'));

  const select = page.locator('.equalizer-preset-select');
  await expect(select).toContainText('Manual');

  await select.click();
  await page.locator('.v-overlay .v-list-item').filter({ hasText: 'Synthetic Bright' }).click();
  await expect(select).toContainText('Synthetic Bright');
  await expect.poll(() => savedGain(page, 16000)).toBe(2);
  await expect.poll(() => savedGain(page, 500)).toBe(0);
  // スライダーは値を入れた後にも通知を出すため、その通知が済むまで待ってから選択と Manual が残っていることを確かめる。
  await page.waitForTimeout(500);
  await expect(select).toContainText('Synthetic Bright');
  expect(await savedPreset(page)).toMatchObject({ selected: 'Synthetic Bright' });
  expect((await savedPreset(page)).manual.find(item => item.hz === 500).gain).toBe(-3);

  await page.reload();
  await expect(select).toContainText('Synthetic Bright');
  await page.waitForTimeout(500);
  await expect(select).toContainText('Synthetic Bright');
  expect(await savedPreset(page)).toMatchObject({ selected: 'Synthetic Bright' });

  await select.click();
  await page.locator('.v-overlay .v-list-item').filter({ hasText: 'Manual' }).click();
  await expect(select).toContainText('Manual');
  await expect.poll(() => savedGain(page, 500)).toBe(-3);
  await expect.poll(() => savedGain(page, 16000)).toBe(0);
  expect(await savedPreset(page)).toMatchObject({ selected: 'Manual' });
  expect((await savedPreset(page)).manual.find(item => item.hz === 500).gain).toBe(-3);
});

test('moving a slider after choosing a preset switches to Manual and keeps the moved value', async ({ page }, testInfo) => {
  await installSyntheticNetworkMocks(page, DEFAULT_ACTUAL_BACKEND_URL);
  await installSyntheticNetworkMocks(page, testInfo.project.use.baseURL, { includeApi: false });
  await page.goto(buildRouteUrl(testInfo.project.use.baseURL, '/setting/equalizer'));

  const select = page.locator('.equalizer-preset-select');
  await select.click();
  await page.locator('.v-overlay .v-list-item').filter({ hasText: 'Synthetic Bright' }).click();
  await expect(select).toContainText('Synthetic Bright');
  await expect.poll(() => savedGain(page, 16000)).toBe(2);

  // 500Hz は 7 番目の帯域。左端付近を押すと -15 寄りの値になる。
  const slider = page.locator('sw-h-progress.setting-equalizer').nth(6);
  const box = await slider.boundingBox();
  await slider.click({ position: { x: Math.max(1, box.width * 0.1), y: box.height / 2 } });

  await expect(select).toContainText('Manual');
  await expect.poll(async () => (await savedPreset(page))?.selected).toBe('Manual');
  const manual500 = (await savedPreset(page)).manual.find(item => item.hz === 500).gain;
  expect(manual500).toBeLessThan(-5);
  expect(await savedGain(page, 500)).toBe(manual500);
  expect((await savedPreset(page)).manual.find(item => item.hz === 16000).gain).toBe(2);
});
