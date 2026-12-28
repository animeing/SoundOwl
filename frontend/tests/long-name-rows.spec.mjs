// 長い曲名・アーティスト名・アルバム名・プレイリスト名でも、一覧の行が崩れないことを確かめる。
// 名前の部分（曲名とチップ）は画像の右に並び、行の幅からはみ出さない（長いチップは省略表示になる）。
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

// 空白の無い名前は、タグの無い曲でファイル名がそのまま曲名になったときに出る。
const UNBROKEN_NAME = 'Synthetic_track_title_taken_from_a_file_name_without_any_spaces_01';
const LONG_ALBUM = 'Synthetic Composer 20th Anniversary Selected Works "DAWN" Complete Edition [Disc 1]';
const LONG_ARTIST = 'Synthetic Orchestra, Choir and Many Guest Vocalists Featuring Everyone';

const TRACKS = [
  createTrack(1, 'Short Track', 'Short Artist', 'Short Album'),
  createTrack(2, 'Synthetic Fancy Song', 'Synthetic Singer', LONG_ALBUM),
  createTrack(3, 'Synthetic Ensemble Piece', LONG_ARTIST, 'Short Album'),
  createTrack(4, UNBROKEN_NAME, LONG_ARTIST, LONG_ALBUM),
];

const ALBUMS = [
  createAlbum(1, 'Short Album', ['Short Artist']),
  createAlbum(2, LONG_ALBUM, [LONG_ARTIST]),
  createAlbum(3, UNBROKEN_NAME, ['Synthetic Singer', LONG_ARTIST]),
];

const ARTISTS = [
  { artist_id: 'long-artist-1', artist_name: 'Short Artist', album: ALBUMS[0] },
  { artist_id: 'long-artist-2', artist_name: LONG_ARTIST, album: ALBUMS[1] },
  { artist_id: 'long-artist-3', artist_name: UNBROKEN_NAME, album: ALBUMS[2] },
];

const PLAYLIST_NAMES = ['Short Playlist', UNBROKEN_NAME];

function createTrack(index, title, artistName, albumTitle) {
  return {
    sound_hash: `long-sound-${index}`,
    title,
    artist_name: artistName,
    artist_id: `long-artist-${index}`,
    album: {
      album_key: `long-album-${index}`,
      album_hash: `long-album-${index}`,
      title: albumTitle,
      album_title: albumTitle,
      artist: { artist_id: `long-artist-${index}`, artist_name: artistName },
    },
  };
}

function flattenTrack(track) {
  return {
    sound_hash: track.sound_hash,
    title: track.title,
    artist_name: track.artist_name,
    artist_id: track.artist_id,
    album_title: track.album.album_title,
    album_hash: track.album.album_hash,
  };
}

function createAlbum(index, title, artistNames) {
  const artists = artistNames.map((artist_name, artistIndex) => ({
    artist_id: `long-album-artist-${index}-${artistIndex}`,
    artist_name,
  }));
  return { album_key: `long-album-${index}`, title, artist: artists[0], artists };
}

/**
 * 一覧の API だけを長い名前の応答に差し替える。ほかの API は合成データのまま返す。
 * 一覧は続きを読みに来るので、同じ API の2回目からは空にして、行が重複しないようにする。
 */
async function serveLongNames(page) {
  const served = new Set();
  const once = (name, body) => {
    if (served.has(name)) {
      return [];
    }
    served.add(name);
    return body;
  };
  await page.route((url) => url.pathname.includes('/api/'), async (route) => {
    const request = route.request();
    if (request.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: corsHeaders, body: '' });
      return;
    }
    const name = new URL(request.url()).pathname.replace(/^.*\/api\/+/, '').replace(/\.php$/, '');
    let body;
    switch (name) {
      case 'sound_search':
      case 'album_sounds':
      case 'artist_sounds':
        body = once(name, TRACKS);
        break;
      case 'history_range_list':
        body = once(name, TRACKS.map(flattenTrack));
        break;
      case 'album_list':
        body = once(name, ALBUMS);
        break;
      case 'artist_list':
        body = once(name, ARTISTS);
        break;
      case 'playlist_action': {
        const method = new URLSearchParams(request.postData() || '').get('method')
          || (request.postData() || '').match(/name="method"\r\n\r\n([^\r]*)/)?.[1];
        if (method === 'names') {
          body = PLAYLIST_NAMES.map((play_list) => ({ play_list, sound_count: TRACKS.length }));
        } else if (method === 'sounds') {
          body = TRACKS.map(flattenTrack);
        }
        break;
      }
      default:
        break;
    }
    if (body === undefined) {
      await route.fallback();
      return;
    }
    await route.fulfill({
      status: 200,
      headers: { ...corsHeaders, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  });
}

test.beforeEach(async ({ page }, testInfo) => {
  await installSyntheticNetworkMocks(page, DEFAULT_SYNTHETIC_BACKEND_URL);
  await installSyntheticFrontendConfigMock(page, testInfo.project.use.baseURL, DEFAULT_SYNTHETIC_BACKEND_URL);
  // 後から足した route が先に呼ばれるので、一覧の API だけがここで差し替わる。
  await serveLongNames(page);
});

async function openRoute(page, testInfo, routePath) {
  await page.goto(buildRouteUrl(testInfo.project.use.baseURL, routePath), { waitUntil: 'domcontentloaded' });
}

/**
 * 行ごとに、名前の部分が画像の右に並び、行と画面の幅に収まっているかを調べ、崩れを文で返す。
 * @param {import('@playwright/test').Locator} rows 一覧の行。
 * @returns {Promise<string[]>} 崩れの説明。崩れが無ければ空。
 */
async function rowLayoutProblems(rows) {
  return rows.evaluateAll((elements) => {
    const problems = [];
    const viewportWidth = document.documentElement.clientWidth;
    for (const row of elements) {
      const rowBox = row.getBoundingClientRect();
      const art = row.querySelector('.album')?.getBoundingClientRect();
      const text = row.querySelector('.layout-box');
      const textBox = text?.getBoundingClientRect();
      const label = (row.querySelector('.audio-title')?.textContent || '').trim();
      if (!art || !textBox) {
        problems.push(`${label}: the row has no image or no name area`);
        continue;
      }
      if (textBox.left < art.right - 1 || textBox.top >= art.bottom - 1) {
        problems.push(`${label}: the name area is not beside the image (image ${Math.round(art.left)}-${Math.round(art.right)}, ${Math.round(art.top)}-${Math.round(art.bottom)}; names start at ${Math.round(textBox.left)}, ${Math.round(textBox.top)})`);
      }
      const right = Math.min(rowBox.right, viewportWidth) + 1;
      const left = Math.max(rowBox.left, 0) - 1;
      for (const part of text.querySelectorAll('.audio-title, .name-chip, .audio-uploader')) {
        const box = part.getBoundingClientRect();
        if (box.right > right || box.left < left) {
          problems.push(`${label}: "${part.textContent.trim()}" runs outside the row (${Math.round(box.left)}-${Math.round(box.right)} in ${Math.round(left + 1)}-${Math.round(right - 1)})`);
        }
      }
      // 曲名は省略せずに折り返して全部見せる（はみ出した文字が切れて見えなくならない）。
      for (const title of text.querySelectorAll('.audio-title')) {
        if (title.scrollWidth > title.clientWidth + 1) {
          problems.push(`${label}: the title is cut off (${title.scrollWidth}px of text in ${title.clientWidth}px)`);
        }
      }
    }
    return problems;
  });
}

// 曲の行は共通部品 SoundClipComponent、ほかは一覧ごとの部品を使う。
const SCREENS = [
  { name: 'search', path: '/search?SearchWord=Synthetic', rows: '.audio-list > button.audio-item', count: TRACKS.length },
  { name: 'history', path: '/history_list', rows: '.history-list > button.audio-item', count: TRACKS.length },
  { name: 'album sounds', path: '/album?AlbumHash=long-album-2', rows: '.audio-list > button.audio-item', count: TRACKS.length },
  { name: 'artist sounds', path: '/artist?ArtistHash=long-artist-3', rows: '.audio-list > button.audio-item', count: TRACKS.length },
  { name: 'playlist sounds', path: '/playlists/sounds?list=Short%20Playlist', rows: '.audio-list > button.audio-item', count: TRACKS.length },
  { name: 'album list', path: '/album_list', rows: '.audio-list > button.audio-item', count: ALBUMS.length },
  { name: 'artist list', path: '/artist_list', rows: '.audio-list > button.audio-item', count: ARTISTS.length },
  { name: 'playlist list', path: '/playlists', rows: '.audio-list > button.audio-item', count: PLAYLIST_NAMES.length },
];

for (const screen of SCREENS) {
  test(`${screen.name} keeps long names beside the image and inside the row`, async ({ page }, testInfo) => {
    await openRoute(page, testInfo, screen.path);
    const rows = page.locator(screen.rows);
    await expect(rows).toHaveCount(screen.count);
    await expect(rows.last().locator('.audio-title')).toBeVisible();
    expect(await rowLayoutProblems(rows)).toEqual([]);
  });
}

test('the footer and its playing list keep long names inside the screen', async ({ page }, testInfo) => {
  await openRoute(page, testInfo, '/search?SearchWord=Synthetic');
  const searchRows = page.locator('.audio-list > button.audio-item');
  await expect(searchRows).toHaveCount(TRACKS.length);
  // 検索結果の曲を押すと、検索結果が再生の順番になる。名前がすべて長い曲を押して、フッターにも長い名前を出す。
  await searchRows.nth(3).click();
  await expect(page.locator('.track-info .audio-title').first()).toContainText(UNBROKEN_NAME);
  // フッターの曲名・アーティスト名・アルバム名は、長くても画面の幅からはみ出さない（流れる文字で見せる）。
  const footerOverflow = await page.locator('.track-info .audio-title').evaluateAll((titles) => {
    const viewportWidth = document.documentElement.clientWidth;
    return titles
      .map((title) => title.getBoundingClientRect())
      .filter((box) => box.width > 0 && (box.right > viewportWidth + 1 || box.left < -1))
      .map((box) => `${Math.round(box.left)}-${Math.round(box.right)} in 0-${viewportWidth}`);
  });
  expect(footerOverflow).toEqual([]);
  await page.locator('.control-button', { has: page.locator('.mdi-playlist-music') }).first().click();
  const rows = page.locator('#current-audio-list button.draggable-item');
  await expect(rows).toHaveCount(TRACKS.length);
  await expect(rows.last().locator('.audio-title')).toBeVisible();
  expect(await rowLayoutProblems(rows)).toEqual([]);
});
