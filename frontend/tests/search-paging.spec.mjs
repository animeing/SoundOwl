// #477: 検索結果をページごとに読み、表示は100件ずつ増やし、再生したときは残りを再生の順番に足す。
import { test, expect } from '@playwright/test';
import { buildRouteUrl } from './layout-regression-config.mjs';
import {
  DEFAULT_SYNTHETIC_BACKEND_URL,
  installSyntheticFrontendConfigMock,
  installSyntheticNetworkMocks,
} from './layout-synthetic-mocks.mjs';

const JSON_HEADERS = { 'access-control-allow-origin': '*', 'content-type': 'application/json' };

function track(index) {
  return {
    sound_hash: `paging-sound-${index}`,
    title: `Paging Track ${index}`,
    artist_name: 'Paging Artist',
    artist_id: 'paging-artist',
    album: { album_hash: 'paging-album', album_title: 'Paging Album' },
  };
}

/**
 * 検索 API を count 件の結果として返し、届いた要求の offset・limit を記録する。
 * @param {import('@playwright/test').Page} page
 * @param {import('@playwright/test').TestInfo} testInfo
 * @param {number} count 一致する曲の数。
 * @param {{failOffsets?:number[],delayOffsets?:number[],delayMs?:number,failLimit?:number}} [options] 一度だけ失敗させる offset（failLimit を指定したらその件数の要求だけ）と、応答を delayMs（既定1.5秒）遅らせる offset。
 * @returns {Promise<Array<{offset:number,limit:number}>>} 届いた要求。
 */
async function openSearch(page, testInfo, count, { failOffsets = [], delayOffsets = [], delayMs = 1500, failLimit } = {}) {
  const requests = [];
  const failures = new Set(failOffsets);
  await installSyntheticNetworkMocks(page, DEFAULT_SYNTHETIC_BACKEND_URL);
  await installSyntheticFrontendConfigMock(page, testInfo.project.use.baseURL, DEFAULT_SYNTHETIC_BACKEND_URL);
  await page.route('**/api/sound_search', async (route) => {
    const params = new URLSearchParams(route.request().postData() || '');
    const offset = Number(params.get('offset'));
    const limit = Number(params.get('limit'));
    requests.push({ offset, limit });
    if (delayOffsets.includes(offset)) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    if ((failLimit === undefined || failLimit === limit) && failures.delete(offset)) {
      await route.fulfill({ status: 503, headers: JSON_HEADERS, body: JSON.stringify({ status: 'error' }) });
      return;
    }
    const items = Array.from({ length: Math.max(0, Math.min(limit, count - offset)) }, (_, index) => track(offset + index + 1));
    await route.fulfill({ status: 200, headers: JSON_HEADERS, body: JSON.stringify(items) });
  });
  await page.goto(buildRouteUrl(testInfo.project.use.baseURL, '/search?SearchWord=Paging'), { waitUntil: 'domcontentloaded' });
  return requests;
}

const items = (page) => page.locator('.audio-list button.audio-item');

/**
 * 再生の順番の一覧を開き、並んでいる曲の数が count になるのを待つ。
 * 一覧は曲ごとに部品を描くので、450曲を描き終えるまで待てるよう時間を長めにとる。
 */
async function expectQueueLength(page, count) {
  const overlay = page.locator('.audio-list-overlay');
  if (!(await overlay.isVisible())) {
    await page.locator('.secondary-controls .control-button').first().click();
    await expect(overlay).toBeVisible();
  }
  await expect(overlay.locator('.draggable-item')).toHaveCount(count, { timeout: 20000 });
}

/**
 * 一覧の index 番目の曲を再生する。曲の中にはアーティスト名とアルバム名のリンクがあり、
 * 幅の狭い画面では曲の真ん中がそのリンクに重なるので、曲名を押す。
 */
async function play(page, index) {
  await items(page).nth(index).locator('.audio-title').click();
}

async function scrollToEnd(page) {
  await page.locator('.search-more-sentinel').scrollIntoViewIfNeeded();
}

test('a large result shows the first 100 songs and adds 100 more each time the list is scrolled to the end', async ({ page }, testInfo) => {
  const requests = await openSearch(page, testInfo, 250);
  await expect(items(page).first()).toContainText('Paging Track 1');
  await expect(items(page)).toHaveCount(100);
  expect(requests[0]).toEqual({ offset: 0, limit: 100 });
  await scrollToEnd(page);
  await expect(items(page)).toHaveCount(200);
  await scrollToEnd(page);
  await expect(items(page)).toHaveCount(250);
  await expect(items(page).last()).toContainText('Paging Track 250');
  await scrollToEnd(page);
  // 最後のページが100件に満たなかったので、それ以上は読まない。
  await page.waitForTimeout(300);
  expect(requests).toEqual([{ offset: 0, limit: 100 }, { offset: 100, limit: 100 }, { offset: 200, limit: 100 }]);
  const texts = await items(page).allTextContents();
  expect(texts).toHaveLength(250);
  expect(new Set(texts).size).toBe(250);
});

test('a small result is read with one request', async ({ page }, testInfo) => {
  const requests = await openSearch(page, testInfo, 12);
  await expect(items(page)).toHaveCount(12);
  await scrollToEnd(page);
  await page.waitForTimeout(300);
  expect(requests).toEqual([{ offset: 0, limit: 100 }]);
});

test('playing a song reads the rest of the result for the play order without adding it to the list', async ({ page }, testInfo) => {
  const requests = await openSearch(page, testInfo, 450);
  await expect(items(page)).toHaveCount(100);
  await play(page, 2);
  await expect.poll(() => requests.length).toBe(3);
  expect(requests.slice(1)).toEqual([{ offset: 100, limit: 200 }, { offset: 300, limit: 200 }]);
  // 再生の順番のために読んだ結果は、画面には下まで見たときに出す。
  await expect(items(page)).toHaveCount(100);
  await scrollToEnd(page);
  await expect(items(page)).toHaveCount(200);
  await page.waitForTimeout(300);
  expect(requests).toHaveLength(3);
  await expectQueueLength(page, 450);
});

test('playing while a list page is still loading also puts that page and the rest in the play order', async ({ page }, testInfo) => {
  const requests = await openSearch(page, testInfo, 450, { delayOffsets: [100] });
  await expect(items(page)).toHaveCount(100);
  await scrollToEnd(page);
  await expect.poll(() => requests.length).toBe(2);
  await items(page).first().scrollIntoViewIfNeeded();
  await play(page, 1);
  await expect.poll(() => requests.length).toBe(4);
  expect(requests.slice(1)).toEqual([{ offset: 100, limit: 100 }, { offset: 200, limit: 200 }, { offset: 400, limit: 200 }]);
  await expectQueueLength(page, 450);
});

/** フッターに出ている、今の曲の曲名。 */
const nowPlayingTitle = (page) => page.locator('.audio-controller-bar .track-text .audio-title').first();

test('pressing Next on the last loaded song while the rest is loading moves to the next song once it arrives', async ({ page }, testInfo) => {
  const requests = await openSearch(page, testInfo, 250, { delayOffsets: [100] });
  await expect(items(page)).toHaveCount(100);
  await items(page).nth(99).scrollIntoViewIfNeeded();
  await play(page, 99);
  await expect(nowPlayingTitle(page)).toHaveAttribute('title', 'Paging Track 100');
  await expect.poll(() => requests.length).toBe(2);
  // 続きはまだ届いていない（応答を遅らせている）。区切りでは先頭にも戻らず、そのまま待つ。
  await page.locator('.audio-controller-bar .control-button[data-hint="Next"]').click();
  await expect(nowPlayingTitle(page)).toHaveAttribute('title', 'Paging Track 100');
  // 続きが届いたら、押した「次へ」のとおり次の曲へ進む。
  await expect(nowPlayingTitle(page)).toHaveAttribute('title', 'Paging Track 101', { timeout: 10000 });
});

test('removing another song from the play order while waiting at the end of the loaded songs still moves on once the rest arrives', async ({ page }, testInfo) => {
  const requests = await openSearch(page, testInfo, 250, { delayOffsets: [100], delayMs: 6000 });
  await expect(items(page)).toHaveCount(100);
  await items(page).nth(99).scrollIntoViewIfNeeded();
  await play(page, 99);
  await expect(nowPlayingTitle(page)).toHaveAttribute('title', 'Paging Track 100');
  await expect.poll(() => requests.length).toBe(2);
  await page.locator('.audio-controller-bar .control-button[data-hint="Next"]').click();
  // 続きを待つ間に、再生中ではない曲を再生の順番から消す（再生位置の数え直しだけで、曲は選び直さない）。
  await expectQueueLength(page, 100);
  const overlay = page.locator('.audio-list-overlay');
  await overlay.locator('.draggable-item').first().click({ button: 'right' });
  await page.getByText('Remove', { exact: true }).locator('visible=true').first().click();
  await expect(overlay.locator('.draggable-item')).toHaveCount(99);
  await expect(nowPlayingTitle(page)).toHaveAttribute('title', 'Paging Track 100');
  await expect(nowPlayingTitle(page)).toHaveAttribute('title', 'Paging Track 101', { timeout: 15000 });
});

test('a song added with Play Next while waiting at the end of the loaded songs plays next once the rest arrives', async ({ page }, testInfo) => {
  const requests = await openSearch(page, testInfo, 250, { delayOffsets: [100], delayMs: 6000 });
  await expect(items(page)).toHaveCount(100);
  await items(page).nth(99).scrollIntoViewIfNeeded();
  await play(page, 99);
  await expect(nowPlayingTitle(page)).toHaveAttribute('title', 'Paging Track 100');
  await expect.poll(() => requests.length).toBe(2);
  await page.locator('.audio-controller-bar .control-button[data-hint="Next"]').click();
  // 続きを待つ間に、ほかの曲を今の曲の次に足す（再生の順番の曲数は増えるが、今の曲は止まった曲のまま）。
  // 「Play Next」は「Add to PlayList」の下の一覧にあり、Firefox では「Add to PlayList」に乗せないと出ない。
  await items(page).nth(5).locator('.audio-title').click({ button: 'right' });
  await page.locator('.custom-context-menu:visible').getByText('Add to PlayList', { exact: true }).hover();
  await page.getByText('Play Next', { exact: true }).locator('visible=true').first().click();
  await expect(nowPlayingTitle(page)).toHaveAttribute('title', 'Paging Track 100');
  // 続きが届いたら、今の曲の次（足した曲）へ進む。
  await expect(nowPlayingTitle(page)).toHaveAttribute('title', 'Paging Track 6', { timeout: 15000 });
});

test('playing from another screen whose list equals the play order stops the search from adding the rest to it', async ({ page }, testInfo) => {
  const requests = await openSearch(page, testInfo, 250, { delayOffsets: [100], delayMs: 6000 });
  // 再生履歴の一覧を、検索の最初の100件と同じ曲・同じ順にする（中身だけでは区別できない）。
  await page.route('**/api/history_range_list', (route) => route.fulfill({
    status: 200,
    headers: JSON_HEADERS,
    body: JSON.stringify(Array.from({ length: 100 }, (_, index) => {
      const { album, ...rest } = track(index + 1);
      return { ...rest, album_title: album.album_title, album_hash: album.album_hash };
    })),
  }));
  await expect(items(page)).toHaveCount(100);
  await play(page, 0);
  await expect.poll(() => requests.length).toBe(2);
  // 続きを待つ間に再生履歴へ移り、同じ一覧から再生する。
  await page.evaluate(() => { window.location.hash = '#/history_list'; });
  const history = page.locator('.history-list button');
  await expect(history).toHaveCount(100);
  await history.nth(1).locator('.audio-title').click();
  await expect(nowPlayingTitle(page)).toHaveAttribute('title', 'Paging Track 2');
  // 検索の続きが届いても、再生履歴から再生した再生の順番には足さない。
  await expect.poll(() => requests.length, { timeout: 10000 }).toBe(2);
  await page.waitForTimeout(7000);
  await expectQueueLength(page, 100);
  await page.waitForTimeout(500);
  await expect(page.locator('.audio-list-overlay .draggable-item')).toHaveCount(100);
});

test('leaving the search screen while playing keeps adding the rest of the result to the play order', async ({ page }, testInfo) => {
  const requests = await openSearch(page, testInfo, 450, { delayOffsets: [100] });
  await expect(items(page)).toHaveCount(100);
  await play(page, 0);
  await expect.poll(() => requests.length).toBe(2);
  // 残りを読んでいる途中で、別の画面へ移る。
  await page.goto(buildRouteUrl(testInfo.project.use.baseURL, '/history_list'), { waitUntil: 'domcontentloaded' });
  await expect.poll(() => requests.length).toBe(3);
  expect(requests.slice(1)).toEqual([{ offset: 100, limit: 200 }, { offset: 300, limit: 200 }]);
  await expectQueueLength(page, 450);
});

test('after the rest fails to load for the play order, reading that page for the list puts the rest back in the play order', async ({ page }, testInfo) => {
  const requests = await openSearch(page, testInfo, 450, { failOffsets: [100], failLimit: 200 });
  await expect(items(page)).toHaveCount(100);
  await play(page, 0);
  await expect.poll(() => requests.length).toBe(2);
  await scrollToEnd(page);
  await expect(items(page)).toHaveCount(200);
  await expect.poll(() => requests.length).toBe(5);
  expect(requests.slice(1)).toEqual([
    { offset: 100, limit: 200 }, { offset: 100, limit: 100 }, { offset: 200, limit: 200 }, { offset: 400, limit: 200 },
  ]);
  await expectQueueLength(page, 450);
});

test('a page that fails to load is read again the next time the end of the list is reached', async ({ page }, testInfo) => {
  const requests = await openSearch(page, testInfo, 150, { failOffsets: [100] });
  await expect(items(page)).toHaveCount(100);
  await scrollToEnd(page);
  await expect.poll(() => requests.length).toBe(2);
  await expect(items(page)).toHaveCount(100);
  // 一度目印から離れて戻ると、読み直す。
  await items(page).first().scrollIntoViewIfNeeded();
  await scrollToEnd(page);
  await expect(items(page)).toHaveCount(150);
  expect(requests.map((request) => request.offset)).toEqual([0, 100, 100]);
});

test('a new search word starts again from the first page', async ({ page }, testInfo) => {
  const requests = await openSearch(page, testInfo, 250);
  await expect(items(page)).toHaveCount(100);
  await page.goto(buildRouteUrl(testInfo.project.use.baseURL, '/search?SearchWord=Other'), { waitUntil: 'domcontentloaded' });
  await expect.poll(() => requests.filter((request) => request.offset === 0).length).toBeGreaterThanOrEqual(2);
  await expect(items(page)).toHaveCount(100);
});

test('measure: time until the first song shows and how many songs are drawn for 20000 matches', async ({ page }, testInfo) => {
  const started = Date.now();
  await openSearch(page, testInfo, 20000);
  await expect(items(page).first()).toBeVisible();
  const firstVisibleMs = Date.now() - started;
  const drawn = await items(page).count();
  expect(drawn).toBe(100);
  // 計測値は記録だけにし、合否には使わない（CI の端末で変わるため）。
  testInfo.annotations.push({ type: 'search-paging-measure', description: JSON.stringify({ matches: 20000, drawn, firstVisibleMs }) });
  console.log(`search-paging-measure ${testInfo.project.name} ${JSON.stringify({ matches: 20000, drawn, firstVisibleMs })}`);
});

test('after Backend Server is changed in the settings, search reads from the new backend', async ({ page }, testInfo) => {
  const newBackend = 'http://soundowl-new-backend.test:3000/';
  await installSyntheticNetworkMocks(page, DEFAULT_SYNTHETIC_BACKEND_URL);
  await installSyntheticFrontendConfigMock(page, testInfo.project.use.baseURL, DEFAULT_SYNTHETIC_BACKEND_URL);
  await page.goto(buildRouteUrl(testInfo.project.use.baseURL, '/setting'), { waitUntil: 'domcontentloaded' });
  await page.route('**/front-api/settings', (route) => route.fulfill({
    status: 200,
    headers: JSON_HEADERS,
    body: JSON.stringify({ backendServer: newBackend, websocketServer: 'ws://soundowl-new-backend.test:8080' }),
  }));
  await page.route(`${newBackend}api/**`, (route) => route.fulfill({ status: 200, headers: JSON_HEADERS, body: JSON.stringify({}) }));
  const searchedAt = [];
  await page.route('**/api/sound_search', (route) => {
    searchedAt.push(new URL(route.request().url()).origin);
    return route.fulfill({ status: 200, headers: JSON_HEADERS, body: JSON.stringify([track(1)]) });
  });
  await page.locator('input[name="backend_server"]').fill(newBackend);
  await page.getByRole('button', { name: 'backend update' }).click();
  await expect(page.locator('input[name="backend_server"]')).toHaveValue(newBackend);
  // 画面を読み直さずに検索へ移る（読み直すと、保存した設定を最初から読むため確かめにならない）。
  await page.evaluate(() => { window.location.hash = '#/search?SearchWord=Paging'; });
  await expect(items(page)).toHaveCount(1);
  expect(searchedAt).toEqual([new URL(newBackend).origin]);
});
