import { test, expect } from '@playwright/test';
import { buildRouteUrl } from './layout-regression-config.mjs';
import {
  DEFAULT_SYNTHETIC_BACKEND_URL,
  installSyntheticFrontendConfigMock,
  installSyntheticNetworkMocks,
} from './layout-synthetic-mocks.mjs';

// プレイリスト一覧に、API が返す曲数（sound_count）を表示する（#586）。
const JSON_HEADERS = { 'access-control-allow-origin': '*', 'content-type': 'application/json' };

test('each playlist shows the number of its sounds from the list API, singular for one', async ({ page }, testInfo) => {
  const frontendUrl = testInfo.project.use.baseURL;
  await installSyntheticNetworkMocks(page, DEFAULT_SYNTHETIC_BACKEND_URL);
  await installSyntheticFrontendConfigMock(page, frontendUrl, DEFAULT_SYNTHETIC_BACKEND_URL);
  await page.route('**/api/playlist_action', async (route) => {
    await route.fulfill({
      status: 200,
      headers: JSON_HEADERS,
      body: JSON.stringify([
        { play_list: 'Twelve Songs', sound_count: 12 },
        { play_list: 'One Song', sound_count: 1 },
        { play_list: 'Nothing Yet', sound_count: 0 },
      ]),
    });
  });
  await page.goto(buildRouteUrl(frontendUrl, '/playlists'), { waitUntil: 'domcontentloaded' });
  await expect(page.locator('.audio-infomation')).toHaveText(['12 sounds', '1 sound', '0 sounds']);
});
