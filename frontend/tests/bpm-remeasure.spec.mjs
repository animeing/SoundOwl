import { test, expect } from '@playwright/test';
import { buildRouteUrl } from './layout-regression-config.mjs';
import {
  DEFAULT_SYNTHETIC_BACKEND_URL,
  installSyntheticFrontendConfigMock,
  installSyntheticNetworkMocks,
} from './layout-synthetic-mocks.mjs';

// 設定の「Registration and analysis」で、BPM が 0 の曲を一覧し、1曲ずつ・まとめて測り直す。

const HEADERS = { 'access-control-allow-origin': '*', 'content-type': 'application/json' };

/** 40桁の sound_hash を番号から作る。 */
function hashOf(index) {
  return String(index).padStart(40, '0');
}

/**
 * BPM が 0 の曲を持つ backend の代役を用意して設定画面を開く。
 * 測り直した曲は一覧から外れ（未計測に戻る）、送られた要求を remeasureRequests に残す。
 */
async function openSettings(page, testInfo, { soundCount = 2, remeasureResponse = null, listFails = false } = {}) {
  const frontendUrl = testInfo.project.use.baseURL;
  let sounds = Array.from({ length: soundCount }, (_, index) => ({ hash: hashOf(index), title: `Quiet ballad ${index}`, path: `/music/ballad-${index}.flac` }));
  const remeasureRequests = [];
  await installSyntheticNetworkMocks(page, DEFAULT_SYNTHETIC_BACKEND_URL);
  await installSyntheticFrontendConfigMock(page, frontendUrl, DEFAULT_SYNTHETIC_BACKEND_URL);
  await page.route('**/api/undetected_bpm_sounds*', async (route) => {
    if (listFails) {
      await route.fulfill({ status: 503, headers: HEADERS, body: JSON.stringify({ status: 'error', detail: 'Could not load sounds without a BPM.' }) });
      return;
    }
    const url = new URL(route.request().url());
    const limit = Number(url.searchParams.get('limit'));
    const offset = Number(url.searchParams.get('offset'));
    const search = url.searchParams.get('search') ?? '';
    const matches = sounds.filter((sound) => sound.title.includes(search) || sound.path.includes(search));
    await route.fulfill({ status: 200, headers: HEADERS, body: JSON.stringify({ total: matches.length, sounds: matches.slice(offset, offset + limit), limit, offset }) });
  });
  await page.route('**/api/bpm_remeasure', async (route) => {
    const form = new URLSearchParams(route.request().postData() ?? '');
    remeasureRequests.push({ method: route.request().method(), form: Object.fromEntries(form) });
    if (remeasureResponse) {
      const result = remeasureResponse(form);
      await route.fulfill({ status: result.status ?? 200, headers: HEADERS, body: JSON.stringify(result.body) });
      return;
    }
    const removed = form.get('all') === '1' ? sounds : sounds.filter((sound) => sound.hash === form.get('hash'));
    sounds = sounds.filter((sound) => !removed.includes(sound));
    await route.fulfill({ status: 200, headers: HEADERS, body: JSON.stringify({ count: removed.length, queued: removed.length }) });
  });
  await page.goto(buildRouteUrl(frontendUrl, '/setting'), { waitUntil: 'domcontentloaded' });
  await page.locator('.status-detail-title').click();
  return { remeasureRequests };
}

test('BPM 0 の曲を一覧し、1曲を測り直すとその曲の hash を POST して一覧から外れる', async ({ page }, testInfo) => {
  const { remeasureRequests } = await openSettings(page, testInfo);
  await expect(page.getByRole('heading', { name: 'Sounds with BPM 0 (2)' })).toBeVisible();
  await expect(page.getByText('Quiet ballad 0', { exact: true })).toBeVisible();
  await expect(page.getByText('/music/ballad-1.flac')).toBeVisible();
  await page.getByRole('button', { name: 'Re-measure Quiet ballad 0' }).click();
  await expect(page.getByText('Queued 1 sound for BPM measurement. Sounds still without a tempo come back to this list after measurement.')).toBeVisible();
  expect(remeasureRequests).toEqual([{ method: 'POST', form: { hash: hashOf(0) } }]);
  await expect(page.getByRole('heading', { name: 'Sounds with BPM 0 (1)' })).toBeVisible();
  await expect(page.getByText('Quiet ballad 0', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Quiet ballad 1', { exact: true })).toBeVisible();
});

test('まとめて測り直す → all=1 を POST し、一覧が空になっても結果の文は残る', async ({ page }, testInfo) => {
  const { remeasureRequests } = await openSettings(page, testInfo);
  await page.getByRole('button', { name: 'Re-measure all 2' }).click();
  await expect(page.getByText('Queued 2 sounds for BPM measurement.', { exact: false })).toBeVisible();
  expect(remeasureRequests).toEqual([{ method: 'POST', form: { all: '1' } }]);
  await expect(page.getByRole('heading', { name: 'Sounds with BPM 0 (0)' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Sounds with BPM 0', exact: true })).toHaveCount(0);
});

test('一部を積めない・測り直しに失敗する → 残りは次の Sound Regist で測ると伝え、失敗は理由を出す', async ({ page }, testInfo) => {
  let call = 0;
  await openSettings(page, testInfo, {
    remeasureResponse: () => (++call === 1
      ? { body: { count: 2, queued: 1 } }
      : { status: 503, body: { status: 'error', detail: 'Could not re-measure BPM.' } }),
  });
  await page.getByRole('button', { name: 'Re-measure all 2' }).click();
  await expect(page.getByText('Queued 1 sound for BPM measurement. 1 could not be queued and will be measured by the next Sound Regist.', { exact: false })).toBeVisible();
  await page.getByRole('button', { name: 'Re-measure Quiet ballad 1' }).click();
  await expect(page.getByRole('alert')).toContainText('Could not re-measure BPM. Check the backend connection and try again.');
});

test('BPM 0 の曲が無い → 一覧の見出しも出さない。一覧を読めない → 読み直しのボタンを出す', async ({ page }, testInfo) => {
  await openSettings(page, testInfo, { soundCount: 0 });
  await expect(page.getByRole('heading', { name: /Recorded file failures/ })).toBeVisible();
  await expect(page.getByRole('heading', { name: /Sounds with BPM 0/ })).toHaveCount(0);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  await openSettings(page, testInfo, { listFails: true });
  await expect(page.getByText('Could not load sounds with BPM 0. Check the backend connection and refresh.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Refresh results' })).toBeVisible();
});

test('11曲以上 → 10曲ずつページを送り、検索はタイトルとパスに当てて最初のページから出す', async ({ page }, testInfo) => {
  await openSettings(page, testInfo, { soundCount: 12 });
  await expect(page.getByText('Showing 1–10 of 12 · newest first')).toBeVisible();
  await page.getByRole('button', { name: 'Next page' }).click();
  await expect(page.getByText('Showing 11–12 of 12 · newest first')).toBeVisible();
  await expect(page.getByText('Quiet ballad 11', { exact: true })).toBeVisible();
  await page.getByLabel('Search title or file path').fill('ballad-3');
  await page.getByRole('button', { name: 'Search all' }).click();
  await expect(page.getByRole('heading', { name: 'Sounds with BPM 0 (1 match)' })).toBeVisible();
  await expect(page.getByText('Quiet ballad 3', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /Re-measure all/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'Clear search' }).click();
  await expect(page.getByText('Showing 1–10 of 12 · newest first')).toBeVisible();
});
