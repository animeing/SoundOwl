import { test, expect } from '@playwright/test';
import { buildRouteUrl } from './layout-regression-config.mjs';
import {
  DEFAULT_SYNTHETIC_BACKEND_URL,
  installSyntheticFrontendConfigMock,
  installSyntheticNetworkMocks,
} from './layout-synthetic-mocks.mjs';
import { LAYOUT_WEBSOCKET_STATUS } from './mocks/layout-websocket/status.mjs';

// 設定の「Registration and analysis」で、BPM が 0 の曲を一覧し、1曲ずつ・まとめて測り直す。

const HEADERS = { 'access-control-allow-origin': '*', 'content-type': 'application/json' };
const WEBSOCKET_PATTERN = /^ws:\/\/127\.0\.0\.1:8080\//;

/** 40桁の sound_hash を番号から作る。 */
function hashOf(index) {
  return String(index).padStart(40, '0');
}

/**
 * BPM が 0 の曲を持つ backend の代役を用意して設定画面を開く。
 * 測り直した曲は一覧から外れ（未計測に戻る）、送られた要求を remeasureRequests に残す。
 */
async function openSettings(page, testInfo, { soundCount = 2, remeasureResponse = null, listFails = false, holdList = null } = {}) {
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
    // The list is read when the request arrives. holdList can delay only the answer, like a slow response.
    if (holdList) await holdList();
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
  // 開く動きの間は、中身の高さが開き始めの高さに固定され、後から出た一覧がはみ出して切れている。
  // その間に押すと押した先がずれるおそれがあるので、開き終わるのを待つ（Firefox 320x667 で1度、結果の文が出ずに落ちた）。
  await expect(page.locator('.status-detail-panel .v-expansion-panel-text')).toHaveCount(1);
  await expect(page.locator('.status-detail-panel .v-expansion-panel-text.expand-transition-enter-active')).toHaveCount(0);
  return { remeasureRequests, setSounds: (next) => { sounds = next; } };
}

/** 状態の WebSocket を代わりに開き、送り口を返す。開いた直後に待機中の状態を送る。 */
async function routeStatusSocket(page) {
  const socket = {};
  await page.routeWebSocket(WEBSOCKET_PATTERN, (webSocket) => {
    socket.current = webSocket;
    webSocket.send(JSON.stringify(LAYOUT_WEBSOCKET_STATUS));
  });
  return (context = {}) => socket.current.send(JSON.stringify({ ...LAYOUT_WEBSOCKET_STATUS, context: { ...LAYOUT_WEBSOCKET_STATUS.context, ...context } }));
}

/** BPM 0 の一覧の枠。 */
function bpmSection(page) {
  return page.locator('section[aria-labelledby="bpm-gap-heading"]');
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
  // 設定画面には入力欄など他にも alert があるため、一覧の枠の中で探す。
  await expect(bpmSection(page).getByRole('alert')).toContainText('Could not re-measure BPM. Check the backend connection and try again.');
});

test('BPM 0 の曲が無い → 一覧の見出しも出さない。一覧を読めない → 読み直しのボタンを出す', async ({ page }, testInfo) => {
  await openSettings(page, testInfo, { soundCount: 0 });
  await expect(page.getByRole('heading', { name: /Recorded file failures/ })).toBeVisible();
  await expect(page.getByRole('heading', { name: /Sounds with BPM 0/ })).toHaveCount(0);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  // 同じ URL を開き直すだけでは画面が読み直されず、前の一覧が残るため、いったん空のページを開く。
  await page.goto('about:blank');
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

test('測り直した曲の解析が終わる → 一覧を読み直し、テンポが無かった曲が戻る（短い解析・解析中の表示の両方）', async ({ page }, testInfo) => {
  const sendStatus = await routeStatusSocket(page);
  const { setSounds } = await openSettings(page, testInfo);
  await page.getByRole('button', { name: 'Re-measure all 2' }).click();
  await expect(page.getByRole('heading', { name: 'Sounds with BPM 0 (0)' })).toBeVisible();
  // 検索していないので、検索に当たらないという文は出さない。
  await expect(page.getByText('No songs match this search.', { exact: false })).toHaveCount(0);
  // 状態は値が変わった時だけ届く。BPM 0 の曲の数が変わった状態が届いたら読み直す（放送の間に終わった短い解析）。
  setSounds([{ hash: hashOf(0), title: 'Quiet ballad 0', path: '/music/ballad-0.flac' }]);
  sendStatus({ regist_data_count: { ...LAYOUT_WEBSOCKET_STATUS.context.regist_data_count, undetected_bpm: 1 } });
  await expect(page.getByRole('heading', { name: 'Sounds with BPM 0 (1)' })).toBeVisible();
  await expect(page.getByText('Quiet ballad 0', { exact: true })).toBeVisible();
  // 解析中の表示が出てから終わった時も、BPM 0 の曲の数が変わった状態で読み直す。
  setSounds([{ hash: hashOf(0), title: 'Quiet ballad 0', path: '/music/ballad-0.flac' }, { hash: hashOf(1), title: 'Quiet ballad 1', path: '/music/ballad-1.flac' }]);
  sendStatus({ regist_status: true, regist_status_step2: true, regist_data_count: { ...LAYOUT_WEBSOCKET_STATUS.context.regist_data_count, undetected_bpm: 1 } });
  sendStatus({ regist_data_count: { ...LAYOUT_WEBSOCKET_STATUS.context.regist_data_count, undetected_bpm: 2 } });
  await expect(page.getByRole('heading', { name: 'Sounds with BPM 0 (2)' })).toBeVisible();
});

test('一覧の読み込み中に BPM 0 の曲の数が変わる → 読み込みの後にもう一度読み、変わった後の一覧を出す', async ({ page }, testInfo) => {
  const sendStatus = await routeStatusSocket(page);
  let holding = true;
  const heldAnswers = [];
  const { setSounds } = await openSettings(page, testInfo, {
    holdList: async () => {
      if (holding) await new Promise((resolve) => { heldAnswers.push(resolve); });
    },
  });
  // 詳細を開いた時の読み込みが、2曲の一覧を読んだまま応答を待っている。
  await expect.poll(() => heldAnswers.length).toBeGreaterThanOrEqual(1);
  await expect(bpmSection(page)).toHaveCount(0);
  holding = false;
  // その間に解析が終わり、BPM 0 の曲が1曲になった状態が届く。
  setSounds([{ hash: hashOf(0), title: 'Quiet ballad 0', path: '/music/ballad-0.flac' }]);
  sendStatus({ regist_data_count: { ...LAYOUT_WEBSOCKET_STATUS.context.regist_data_count, undetected_bpm: 1 } });
  // 遅れて古い2曲の応答が届いても、その後にもう一度読んで1曲の一覧を出す。
  for (const release of heldAnswers) release();
  await expect(page.getByRole('heading', { name: 'Sounds with BPM 0 (1)' })).toBeVisible();
  await expect(page.getByText('Quiet ballad 1', { exact: true })).toHaveCount(0);
});

test('BPM が 0 でなくなっていた曲を測り直す → その理由を出し、接続を確かめるようには言わない', async ({ page }, testInfo) => {
  await openSettings(page, testInfo, {
    remeasureResponse: () => ({ status: 404, body: { status: 'error', detail: 'This sound does not have a BPM of 0.' } }),
  });
  await page.getByRole('button', { name: 'Re-measure Quiet ballad 0' }).click();
  const alert = bpmSection(page).getByRole('alert');
  await expect(alert).toHaveText('This sound does not have a BPM of 0. The list was refreshed.');
});
