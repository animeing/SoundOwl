import { test, expect } from '@playwright/test';
import { buildRouteUrl } from './layout-regression-config.mjs';
import {
  DEFAULT_SYNTHETIC_BACKEND_URL,
  installSyntheticFrontendConfigMock,
  installSyntheticNetworkMocks,
} from './layout-synthetic-mocks.mjs';

// プレイリスト名に & + # % などがあっても、代表画像の要求にはその名前がそのまま届く（#585）。
const JSON_HEADERS = { 'access-control-allow-origin': '*', 'content-type': 'application/json' };
const NAMES = ['R&B', 'A+B', 'Mix#1', '100% Hits', 'ジャズ 名曲'];

test('the playlist art request carries each playlist name exactly as it is', async ({ page }, testInfo) => {
  const frontendUrl = testInfo.project.use.baseURL;
  await installSyntheticNetworkMocks(page, DEFAULT_SYNTHETIC_BACKEND_URL);
  await installSyntheticFrontendConfigMock(page, frontendUrl, DEFAULT_SYNTHETIC_BACKEND_URL);
  await page.route('**/api/playlist_action', async (route) => {
    await route.fulfill({ status: 200, headers: JSON_HEADERS, body: JSON.stringify(NAMES.map((name) => ({ play_list: name }))) });
  });
  const requested = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.pathname.endsWith('/img/playlist_art')) {
      requested.push(url.searchParams.getAll('playlist'));
    }
  });
  await page.goto(buildRouteUrl(frontendUrl, '/playlists'), { waitUntil: 'domcontentloaded' });
  for (const name of NAMES) {
    await expect(page.getByText(name, { exact: true }).first()).toBeVisible();
  }
  await expect.poll(() => requested.length).toBeGreaterThanOrEqual(NAMES.length);
  // 各要求はプレイリスト名を1つだけ持ち、その値は一覧の名前と同じ。
  expect(requested.every((values) => values.length === 1)).toBe(true);
  expect([...new Set(requested.map((values) => values[0]))].sort()).toEqual([...NAMES].sort());
});
