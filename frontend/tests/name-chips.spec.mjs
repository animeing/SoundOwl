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

test('an artist chip in the album list opens that artist instead of the album', async ({ page }, testInfo) => {
  await serveAlbums(page);
  await openRoute(page, testInfo, '/album_list');
  const items = page.locator('button.audio-item');
  await expect(items).toHaveCount(2);
  await expect(items.nth(0).locator('.name-chip')).toHaveText(['Artist A', 'Artist B']);
  await expect(items.nth(0).locator('.name-chip .mdi-account-music')).toHaveCount(2);

  await items.nth(0).locator('.name-chip', { hasText: 'Artist B' }).click();
  await expect(page).toHaveURL(/#\/artist\?ArtistHash=artist-b$/);
});

test('an artist chip without an artist id keeps opening the album', async ({ page }, testInfo) => {
  await serveAlbums(page);
  await openRoute(page, testInfo, '/album_list');
  const chip = page.locator('button.audio-item').nth(1).locator('.name-chip');
  await expect(chip).toHaveText('Artist Without Id');
  await expect(chip).not.toHaveAttribute('href', /.+/);

  await chip.click();
  await expect(page).toHaveURL(/#\/album\?AlbumHash=no-artist-id-album$/);
});

for (const screen of [
  { name: 'history', path: '/history_list', list: '.history-list' },
  { name: 'search', path: '/search?SearchWord=Synthetic', list: '.audio-list' },
]) {
  test(`${screen.name} shows the artist and the album as chips that open their pages`, async ({ page }, testInfo) => {
    await openRoute(page, testInfo, screen.path);
    const firstItem = page.locator(`${screen.list} > button.audio-item`).first();
    const chips = firstItem.locator('.name-chips .name-chip');
    await expect(chips).toHaveText(['Synthetic Artist 01', 'Synthetic Album 01 Responsive Width Trial']);
    await expect(chips.nth(0).locator('.mdi-account-music')).toHaveCount(1);
    await expect(chips.nth(1).locator('.mdi-album')).toHaveCount(1);
    await expect(firstItem.locator('a.audio-information')).toHaveCount(0);

    await chips.nth(0).click();
    await expect(page).toHaveURL(/#\/artist\?ArtistHash=synthetic-artist-01$/);

    await page.goBack();
    await page.locator(`${screen.list} > button.audio-item`).first().locator('.name-chip').nth(1).click();
    await expect(page).toHaveURL(/#\/album\?AlbumHash=synthetic-album-01$/);
  });
}

test('other sound lists keep the artist and album as plain links', async ({ page }, testInfo) => {
  await openRoute(page, testInfo, '/album?AlbumHash=synthetic-album-01');
  const firstItem = page.locator('button.audio-item').first();
  await expect(firstItem.locator('a.audio-information').first()).toHaveText('Synthetic Artist 01');
  await expect(page.locator('.name-chip')).toHaveCount(0);
});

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
