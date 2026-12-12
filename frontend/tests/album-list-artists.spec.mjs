import { test, expect } from '@playwright/test';
import { DEFAULT_ACTUAL_BACKEND_URL, buildRouteUrl } from './layout-regression-config.mjs';
import { installSyntheticNetworkMocks } from './layout-synthetic-mocks.mjs';

const ALBUMS = [
  {
    album_key: 'omnibus-album',
    title: 'Omnibus Album',
    artist: { artist_id: 'artist-a', artist_name: 'Artist A' },
    artists: [
      { artist_id: 'artist-a', artist_name: 'Artist A' },
      { artist_id: 'artist-b', artist_name: 'Artist B' },
      { artist_id: 'artist-c', artist_name: 'Artist C' },
    ],
  },
  {
    album_key: 'single-artist-album',
    title: 'Single Artist Album',
    artist: { artist_id: 'artist-d', artist_name: 'Artist D' },
    artists: [{ artist_id: 'artist-d', artist_name: 'Artist D' }],
  },
  {
    album_key: 'older-response-album',
    title: 'Older Response Album',
    artist: { artist_id: 'artist-e', artist_name: 'Artist E' },
  },
];

const corsHeaders = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
};

test('the album list shows every artist of an album whose songs are by different artists', async ({ page }, testInfo) => {
  await installSyntheticNetworkMocks(page, DEFAULT_ACTUAL_BACKEND_URL);
  await installSyntheticNetworkMocks(page, testInfo.project.use.baseURL, { includeApi: false });
  let served = false;
  await page.route((url) => url.pathname.endsWith('/api/album_list.php'), async (route) => {
    if (route.request().method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: corsHeaders, body: '' });
      return;
    }
    const body = served ? [] : ALBUMS;
    served = true;
    await route.fulfill({ status: 200, headers: { ...corsHeaders, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  });
  await page.goto(buildRouteUrl(testInfo.project.use.baseURL, '/album_list'));

  // 読み込み中の表示（LoadingListComponent）も .audio-item を持つため、アルバムのボタンだけを数える。
  const items = page.locator('button.audio-item');
  await expect(items).toHaveCount(3);
  await expect(items.nth(0).locator('.audio-infomation')).toHaveText('Artist A / Artist B / Artist C');
  await expect(items.nth(0).locator('.audio-infomation')).toHaveAttribute('data-hint', 'Artist A / Artist B / Artist C');
  await expect(items.nth(1).locator('.audio-infomation')).toHaveText('Artist D');
  await expect(items.nth(2).locator('.audio-infomation')).toHaveText('Artist E');
});
