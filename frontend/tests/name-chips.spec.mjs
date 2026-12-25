// アルバム一覧・再生履歴・検索結果のアーティスト名・アルバム名のチップと、ヘッダーの検索欄を確認する。
import { test, expect } from '@playwright/test';
import { buildRouteUrl } from './layout-regression-config.mjs';
import {
  DEFAULT_SYNTHETIC_BACKEND_URL,
  installSyntheticFrontendConfigMock,
  installSyntheticNetworkMocks,
} from './layout-synthetic-mocks.mjs';

const corsHeaders = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
};

const ALBUMS = [
  {
    album_key: 'omnibus-album',
    title: 'Omnibus Album',
    artist: { artist_id: 'artist-a', artist_name: 'Artist A' },
    artists: [
      { artist_id: 'artist-a', artist_name: 'Artist A' },
      { artist_id: 'artist-b', artist_name: 'Artist B' },
    ],
  },
  {
    album_key: 'no-artist-id-album',
    title: 'No Artist Id Album',
    artist: { artist_name: 'Artist Without Id' },
  },
];

test.beforeEach(async ({ page }, testInfo) => {
  await installSyntheticNetworkMocks(page, DEFAULT_SYNTHETIC_BACKEND_URL);
  await installSyntheticFrontendConfigMock(page, testInfo.project.use.baseURL, DEFAULT_SYNTHETIC_BACKEND_URL);
});

async function openRoute(page, testInfo, routePath) {
  await page.goto(buildRouteUrl(testInfo.project.use.baseURL, routePath), { waitUntil: 'domcontentloaded' });
}

async function serveAlbums(page) {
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
}

test('artist chips in the album list are not links and open the album like the rest of the row', async ({ page }, testInfo) => {
  await serveAlbums(page);
  await openRoute(page, testInfo, '/album_list');
  const items = page.locator('button.audio-item');
  await expect(items).toHaveCount(2);
  const chips = items.nth(0).locator('.name-chip');
  await expect(chips).toHaveText(['Artist A', 'Artist B']);
  await expect(chips.locator('.mdi-account-music')).toHaveCount(2);
  // アルバム一覧 API の artist_id は画面の ArtistHash と形式が違うため、チップをアーティスト画面へのリンクにしない。
  await expect(items.locator('.name-chip[href]')).toHaveCount(0);
  await expect(items.nth(1).locator('.name-chip')).toHaveText(['Artist Without Id']);

  await chips.nth(1).click();
  await expect(page).toHaveURL(/#\/album\?AlbumHash=omnibus-album$/);
});

test('the keyboard moves from one album row to the next without stopping on artist chips', async ({ page }, testInfo) => {
  await serveAlbums(page);
  await openRoute(page, testInfo, '/album_list');
  const items = page.locator('button.audio-item');
  await expect(items).toHaveCount(2);
  await expect(items.nth(0).locator('.name-chip')).toHaveCount(2);
  await expect(items.locator('.name-chip[tabindex]')).toHaveCount(0);

  await items.nth(0).focus();
  await page.keyboard.press('Tab');
  await expect(items.nth(1)).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#\/album\?AlbumHash=no-artist-id-album$/);
});

// 曲の一覧は共通部品 SoundClipComponent を使うので、どの画面でも同じチップになる。
const SOUND_LIST_SCREENS = [
  { name: 'history', path: '/history_list', list: '.history-list', followLinks: true },
  { name: 'search', path: '/search?SearchWord=Synthetic', list: '.audio-list', followLinks: true },
  { name: 'album sounds', path: '/album?AlbumHash=synthetic-album-01', list: '.audio-list' },
  { name: 'artist sounds', path: '/artist?ArtistHash=synthetic-artist-01', list: '.audio-list' },
  { name: 'playlist sounds', path: '/playlists/sounds?list=Layout%20Review%20Queue', list: '.audio-list' },
];

for (const screen of SOUND_LIST_SCREENS) {
  test(`${screen.name} shows the artist and the album as chips that link to their pages`, async ({ page }, testInfo) => {
    await openRoute(page, testInfo, screen.path);
    const firstItem = page.locator(`${screen.list} > button.audio-item`).first();
    const chips = firstItem.locator('.name-chips .name-chip');
    await expect(chips).toHaveText(['Synthetic Artist 01', 'Synthetic Album 01 Responsive Width Trial']);
    await expect(chips.nth(0).locator('.mdi-account-music')).toHaveCount(1);
    await expect(chips.nth(1).locator('.mdi-album')).toHaveCount(1);
    await expect(chips.nth(0)).toHaveAttribute('href', /#\/artist\?ArtistHash=synthetic-artist-01$/);
    await expect(chips.nth(1)).toHaveAttribute('href', /#\/album\?AlbumHash=synthetic-album-01$/);
    // どの画面幅でも、アルバム名のチップはアーティスト名のチップの下の行に並ぶ。
    const [artistBox, albumBox] = [await chips.nth(0).boundingBox(), await chips.nth(1).boundingBox()];
    expect(albumBox.y).toBeGreaterThanOrEqual(artistBox.y + artistBox.height);

    if (!screen.followLinks) {
      return;
    }
    await chips.nth(0).click();
    await expect(page).toHaveURL(/#\/artist\?ArtistHash=synthetic-artist-01$/);

    await page.goBack();
    await page.locator(`${screen.list} > button.audio-item`).first().locator('.name-chip').nth(1).click();
    await expect(page).toHaveURL(/#\/album\?AlbumHash=synthetic-album-01$/);
  });
}

test('the header search field keeps its own background when the browser autofills it', async ({ page }, testInfo) => {
  await openRoute(page, testInfo, '/');
  const searchButton = page.locator('.search-btn');
  if (await searchButton.isVisible()) {
    await searchButton.click();
  }
  const input = page.locator('.search-input input');
  await expect(input).toBeVisible();
  // 自動入力の背景はテストから発生させられないため、背景色の変化を遅らせる指定が効いていることを確かめる。
  const delaySeconds = await input.evaluate((element) => {
    const style = getComputedStyle(element);
    const properties = style.transitionProperty.split(',').map((value) => value.trim());
    const delays = style.transitionDelay.split(',').map((value) => value.trim());
    const index = properties.indexOf('background-color');
    if (index < 0) {
      return 0;
    }
    const delay = delays[index % delays.length];
    return delay.endsWith('ms') ? Number.parseFloat(delay) / 1000 : Number.parseFloat(delay);
  });
  expect(delaySeconds).toBeGreaterThanOrEqual(24 * 24 * 60 * 60);
});
