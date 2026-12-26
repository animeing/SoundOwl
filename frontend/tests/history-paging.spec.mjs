import { test, expect } from '@playwright/test';
import { buildRouteUrl } from './layout-regression-config.mjs';
import {
  DEFAULT_SYNTHETIC_BACKEND_URL,
  installSyntheticFrontendConfigMock,
  installSyntheticNetworkMocks,
} from './layout-synthetic-mocks.mjs';

// 再生履歴を読み進める間に新しい再生が増えても、境界の履歴が重複しない（#587）。
const JSON_HEADERS = { 'access-control-allow-origin': '*', 'content-type': 'application/json' };
const pad = (value) => String(value).padStart(2, '0');

/** id 番目の履歴。id が大きいほど新しい再生にする。 */
function historyRow(id) {
  const date = new Date(Date.UTC(2026, 11, 26, 0, 0, 0) + id * 1000);
  return {
    id,
    play_date: `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`,
    sound_hash: `hash-${id}`,
    title: `History Song ${id}`,
    artist_name: 'History Artist',
    album_title: 'History Album',
    album_hash: 'album-1',
    artist_id: 'artist-1',
  };
}

test('a play added between pages does not repeat the last history of the first page', async ({ page }, testInfo) => {
  const frontendUrl = testInfo.project.use.baseURL;
  await installSyntheticNetworkMocks(page, DEFAULT_SYNTHETIC_BACKEND_URL);
  await installSyntheticFrontendConfigMock(page, frontendUrl, DEFAULT_SYNTHETIC_BACKEND_URL);
  // サーバーの代わりに、件数の位置と、最後の履歴を基準にした位置の両方に答える。
  const rows = Array.from({ length: 100 }, (_, index) => historyRow(index + 1));
  const requests = [];
  await page.route('**/api/history_range_list', async (route) => {
    const body = JSON.parse(route.request().postData() || '{}');
    requests.push(body);
    const newestFirst = [...rows].sort((a, b) => b.play_date.localeCompare(a.play_date) || b.id - a.id);
    const after = body.before_id === undefined
      ? newestFirst.slice(body.start)
      : newestFirst.filter((row) => row.play_date < body.before_date || (row.play_date === body.before_date && row.id < body.before_id));
    await route.fulfill({ status: 200, headers: JSON_HEADERS, body: JSON.stringify(after.slice(0, body.end)) });
  });

  await page.goto(buildRouteUrl(frontendUrl, '/history_list'), { waitUntil: 'domcontentloaded' });
  await expect(page.locator('.history-list > button')).toHaveCount(50);
  // 1ページ目を表示した後に、別の曲の再生が終わって履歴が1件増える。
  rows.push(historyRow(101));
  await page.evaluate(() => window.dispatchEvent(new Event('bottom')));
  await expect(page.locator('.history-list > button')).toHaveCount(100);

  expect(requests[0]).toEqual({ start: 0, end: 50 });
  expect(requests[1]).toMatchObject({ before_id: 51, before_date: historyRow(51).play_date, end: 50 });
  const titles = await page.locator('.history-list > button').allInnerTexts();
  const songs = titles.map((text) => text.match(/History Song \d+/)?.[0]);
  expect(new Set(songs).size).toBe(100);
  expect(songs).not.toContain('History Song 101');
});
