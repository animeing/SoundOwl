import { test, expect } from '@playwright/test';
import { buildRouteUrl } from './layout-regression-config.mjs';
import {
  DEFAULT_SYNTHETIC_BACKEND_URL,
  installSyntheticFrontendConfigMock,
  installSyntheticNetworkMocks,
} from './layout-synthetic-mocks.mjs';

const JSON_HEADERS = { 'access-control-allow-origin': '*', 'content-type': 'application/json' };
const LOCK_OUT_TEXT = 'cannot use the backend. Save anyway?';

/**
 * 設定画面を開き、許可一覧の保存要求を記録する。保存 API は既定で送られた一覧を saved として返す。
 * @param {import('@playwright/test').Page} page
 * @param {import('@playwright/test').TestInfo} testInfo
 * @param {{environment?:string[],saved?:string[],loadStatus?:number,saveResponse?:{status:number,body:unknown}}} [options]
 *   environment と saved は読み込み API が返す一覧。loadStatus は読み込み API の HTTP ステータス。
 * @returns {Promise<string[][]>} 保存要求ごとの origins[] の値。
 */
async function openSettings(page, testInfo, { environment = ['*'], saved = [], loadStatus = 200, saveResponse } = {}) {
  const frontendUrl = testInfo.project.use.baseURL;
  const requests = [];
  await installSyntheticNetworkMocks(page, DEFAULT_SYNTHETIC_BACKEND_URL);
  await installSyntheticFrontendConfigMock(page, frontendUrl, DEFAULT_SYNTHETIC_BACKEND_URL);
  await page.route('**/api/allowed_origins', (route) => route.fulfill({
    status: loadStatus,
    headers: JSON_HEADERS,
    body: JSON.stringify(loadStatus === 200 ? { environment, saved } : { status: 'error', message: 'Request origin is not allowed.' }),
  }));
  await page.route('**/api/update_allowed_origins', async (route) => {
    const origins = new URLSearchParams(route.request().postData() || '').getAll('origins[]');
    requests.push(origins);
    const response = saveResponse ?? { status: 200, body: { status: 'success', environment, saved: origins } };
    await route.fulfill({ status: response.status, headers: JSON_HEADERS, body: JSON.stringify(response.body) });
  });
  await page.goto(buildRouteUrl(frontendUrl, '/setting'), { waitUntil: 'domcontentloaded' });
  await expect(card(page).getByText('This page:', { exact: false })).toBeVisible();
  return requests;
}

const card = (page) => page.getByRole('group', { name: 'Allowed Origins' });
const fields = (page) => card(page).locator('.allowed-origin-input input');
const updateButton = (page) => card(page).getByRole('button', { name: 'update allowed origins' });

test('the card shows the environment origins and one field per added origin', async ({ page }, testInfo) => {
  await openSettings(page, testInfo, { environment: ['*', 'http://env.lan'], saved: ['http://soundowl.lan', 'http://other.lan:8080'] });
  const environment = card(page).locator('.allowed-origins-environment .v-chip');
  await expect(environment).toHaveText(['* (same host name)', 'http://env.lan']);
  await expect(fields(page)).toHaveCount(2);
  await expect(fields(page).nth(0)).toHaveValue('http://soundowl.lan');
  await expect(fields(page).nth(1)).toHaveValue('http://other.lan:8080');
  await expect(card(page).getByText(`This page: ${new URL(testInfo.project.use.baseURL).origin}`)).toBeVisible();
});

test('adding, editing and removing fields saves the list and shows what the backend saved', async ({ page }, testInfo) => {
  const requests = await openSettings(page, testInfo, { saved: ['http://soundowl.lan', 'http://old.lan'] });
  await card(page).getByRole('button', { name: 'Remove http://old.lan' }).click();
  await card(page).getByRole('button', { name: 'add origin' }).click();
  await expect(fields(page).nth(1)).toBeFocused();
  await fields(page).nth(1).fill(' http://new.lan:8080/ ');
  await card(page).getByRole('button', { name: 'add origin' }).click();
  await updateButton(page).click();
  await expect.poll(() => requests.length).toBe(1);
  // 空のまま残した欄は送らず、前後の空白は除いて送る。
  expect(requests[0]).toEqual(['http://soundowl.lan', 'http://new.lan:8080/']);
  await expect(page.getByText('Allowed origins updated.')).toBeVisible();
  // 保存後は API の応答で欄を作り直すので、空の欄は残らない。
  await expect(fields(page)).toHaveCount(2);
});

test('an empty list shows that nothing was added and saves no origins', async ({ page }, testInfo) => {
  const requests = await openSettings(page, testInfo, { saved: ['http://soundowl.lan'] });
  await card(page).getByRole('button', { name: 'Remove http://soundowl.lan' }).click();
  await expect(card(page).getByText('No origins added here.')).toBeVisible();
  await updateButton(page).click();
  await expect.poll(() => requests.length).toBe(1);
  expect(requests[0]).toEqual([]);
});

test('a value that is not an origin is marked on its field and is not sent', async ({ page }, testInfo) => {
  const requests = await openSettings(page, testInfo);
  await card(page).getByRole('button', { name: 'add origin' }).click();
  await fields(page).first().fill('http://soundowl.lan/settings');
  await expect(card(page).getByText('Use http://host or http://host:port, with no path.')).toBeVisible();
  await updateButton(page).click();
  await expect(page.locator('sw-message-button').filter({ hasText: 'Some origins are not valid.' })).toBeVisible();
  expect(requests).toEqual([]);
});

test('values the backend refuses are marked until they are changed', async ({ page }, testInfo) => {
  const saveResponse = { status: 400, body: { status: 'error', detail: 'Each origin must look like http://host', invalid: ['http://refused.lan'] } };
  const requests = await openSettings(page, testInfo, { saveResponse });
  await card(page).getByRole('button', { name: 'add origin' }).click();
  await fields(page).first().fill('http://refused.lan');
  await updateButton(page).click();
  await expect.poll(() => requests.length).toBe(1);
  await expect(page.locator('sw-message-button').filter({ hasText: 'These are not valid origins: http://refused.lan' })).toBeVisible();
  await expect(card(page).getByText('Use http://host or http://host:port, with no path.')).toBeVisible();
  await fields(page).first().fill('http://refused.lan:8080');
  await expect(card(page).getByText('Use http://host or http://host:port, with no path.')).toHaveCount(0);
});

test('a failed save without a list of values says that nothing was saved', async ({ page }, testInfo) => {
  await openSettings(page, testInfo, { saveResponse: { status: 500, body: { status: 'error' } } });
  await updateButton(page).click();
  await expect(page.locator('sw-message-button').filter({ hasText: 'Could not save the allowed origins.' })).toBeVisible();
});

test('removing the origin that lets this page in asks first, and Cancel saves nothing', async ({ page }, testInfo) => {
  const pageOrigin = new URL(testInfo.project.use.baseURL).origin;
  const requests = await openSettings(page, testInfo, { environment: [], saved: [pageOrigin] });
  await card(page).getByRole('button', { name: `Remove ${pageOrigin}` }).click();
  await updateButton(page).click();
  const dialog = page.locator('sw-message-button').filter({ hasText: LOCK_OUT_TEXT });
  await expect(dialog).toBeVisible();
  await dialog.locator('input[value="Cancel"]').click();
  await expect(dialog).toHaveCount(0);
  expect(requests).toEqual([]);
  await updateButton(page).click();
  await page.locator('sw-message-button').filter({ hasText: LOCK_OUT_TEXT }).locator('input[value="Save"]').click();
  await expect.poll(() => requests.length).toBe(1);
  expect(requests[0]).toEqual([]);
  // 保存はできたので、以後この画面からは使えなくなることを伝える。
  await expect(page.locator('sw-message-button').filter({ hasText: `Saved. ${pageOrigin} is no longer allowed` })).toBeVisible();
});

test('after Backend Server is changed, the card shows and saves the list of the new backend', async ({ page }, testInfo) => {
  const newBackend = 'http://soundowl-new-backend.test:3000/';
  const requests = await openSettings(page, testInfo, { saved: ['http://old-backend-list.lan'] });
  await expect(fields(page).first()).toHaveValue('http://old-backend-list.lan');
  const loadedFrom = [];
  await page.route('**/api/allowed_origins', (route) => {
    loadedFrom.push(new URL(route.request().url()).origin);
    return route.fulfill({ status: 200, headers: JSON_HEADERS, body: JSON.stringify({ environment: ['*'], saved: ['http://new-backend-list.lan'] }) });
  });
  const savedTo = [];
  await page.route('**/api/update_allowed_origins', (route) => {
    savedTo.push(new URL(route.request().url()).origin);
    return route.fulfill({ status: 200, headers: JSON_HEADERS, body: JSON.stringify({ status: 'success', environment: ['*'], saved: [] }) });
  });
  let releaseSettings;
  const settingsReleased = new Promise((resolve) => {
    releaseSettings = resolve;
  });
  await page.route('**/front-api/settings', async (route) => {
    // 接続先の保存を待つ間に、カードが止まっていることを確かめる。
    await settingsReleased;
    await route.fulfill({
      status: 200,
      headers: JSON_HEADERS,
      body: JSON.stringify({ backendServer: newBackend, websocketServer: 'ws://soundowl-new-backend.test:8080' }),
    });
  });
  await page.route('**/api/get_setting', (route) => route.fulfill({
    status: 200,
    headers: JSON_HEADERS,
    body: JSON.stringify({ db_ip_address: 'db', db_name: 'sound', db_user: 'sound', db_pass: 'sound', exclusionPaths: [] }),
  }));
  await page.locator('input[name="backend_server"]').fill(newBackend);
  await page.getByRole('button', { name: 'backend update' }).click();
  await expect(updateButton(page)).toBeDisabled();
  await expect(fields(page).first()).toBeDisabled();
  releaseSettings();
  await expect(fields(page).first()).toHaveValue('http://new-backend-list.lan');
  await expect(updateButton(page)).toBeEnabled();
  expect(loadedFrom).toEqual([new URL(newBackend).origin]);
  await updateButton(page).click();
  await expect.poll(() => savedTo.length).toBe(1);
  expect(savedTo).toEqual([new URL(newBackend).origin]);
  expect(requests).toEqual([]);
});

test('a Backend Server change that finishes after moving to another tab and back reloads the card from the new backend', async ({ page }, testInfo) => {
  const newBackend = 'http://soundowl-new-backend.test:3000/';
  const requests = await openSettings(page, testInfo, { saved: ['http://old-backend-list.lan'] });
  await expect(fields(page).first()).toHaveValue('http://old-backend-list.lan');
  await page.route(`${newBackend}api/allowed_origins`, (route) => route.fulfill({
    status: 200, headers: JSON_HEADERS, body: JSON.stringify({ environment: ['*'], saved: ['http://new-backend-list.lan'] }),
  }));
  const savedTo = [];
  await page.route('**/api/update_allowed_origins', (route) => {
    savedTo.push(new URL(route.request().url()).origin);
    return route.fulfill({ status: 200, headers: JSON_HEADERS, body: JSON.stringify({ status: 'success', environment: ['*'], saved: [] }) });
  });
  let releaseSettings;
  const settingsReleased = new Promise((resolve) => {
    releaseSettings = resolve;
  });
  await page.route('**/front-api/settings', async (route) => {
    await settingsReleased;
    await route.fulfill({
      status: 200,
      headers: JSON_HEADERS,
      body: JSON.stringify({ backendServer: newBackend, websocketServer: 'ws://soundowl-new-backend.test:8080' }),
    });
  });
  await page.route(`${newBackend}api/get_setting`, (route) => route.fulfill({
    status: 200,
    headers: JSON_HEADERS,
    body: JSON.stringify({ db_ip_address: 'db', db_name: 'sound', db_user: 'sound', db_pass: 'sound', exclusionPaths: [] }),
  }));
  await page.locator('input[name="backend_server"]').fill(newBackend);
  await page.getByRole('button', { name: 'backend update' }).click();
  // 接続先の保存を待つ間に、別のタブへ移って戻る。戻ったカードは、変え終えるまで止まっている。
  await page.getByRole('tab', { name: /equalizer/i }).click();
  await page.getByRole('tab', { name: /general/i }).click();
  await expect(card(page).getByText('This page:', { exact: false })).toBeVisible();
  await expect(updateButton(page)).toBeDisabled();
  releaseSettings();
  await expect(fields(page).first()).toHaveValue('http://new-backend-list.lan');
  await expect(updateButton(page)).toBeEnabled();
  await updateButton(page).click();
  await expect.poll(() => savedTo.length).toBe(1);
  expect(savedTo).toEqual([new URL(newBackend).origin]);
  expect(requests).toEqual([]);
});

test('when the new backend refuses this page, the card shows how to allow it instead of staying locked', async ({ page }, testInfo) => {
  const newBackend = 'http://soundowl-new-backend.test:3000/';
  await openSettings(page, testInfo, { saved: ['http://old-backend-list.lan'] });
  await page.route('**/front-api/settings', (route) => route.fulfill({
    status: 200,
    headers: JSON_HEADERS,
    body: JSON.stringify({ backendServer: newBackend, websocketServer: 'ws://soundowl-new-backend.test:8080' }),
  }));
  const refused = { status: 403, headers: JSON_HEADERS, body: JSON.stringify({ status: 'error', message: 'Request origin is not allowed.' }) };
  await page.route(`${newBackend}api/get_setting`, (route) => route.fulfill(refused));
  await page.route(`${newBackend}api/allowed_origins`, (route) => route.fulfill(refused));
  await page.locator('input[name="backend_server"]').fill(newBackend);
  await page.getByRole('button', { name: 'backend update' }).click();
  await expect(page.locator('sw-message-button').filter({ hasText: 'Could not load the settings from the backend.' })).toBeVisible();
  await expect(card(page).locator('.allowed-origins-load-error')).toBeVisible();
  await expect(page.getByRole('button', { name: 'backend update' })).toBeEnabled();
});

test('when Backend Server itself cannot be saved, the message says so and the card keeps the current backend\'s list', async ({ page }, testInfo) => {
  await openSettings(page, testInfo, { saved: ['http://current-backend-list.lan'] });
  await page.route('**/front-api/settings', (route) => (route.request().method() === 'POST'
    ? route.fulfill({ status: 500, headers: JSON_HEADERS, body: JSON.stringify({ error: 'write failed' }) })
    : route.fallback()));
  await page.locator('input[name="backend_server"]').fill('http://soundowl-new-backend.test:3000/');
  await page.getByRole('button', { name: 'backend update' }).click();
  await expect(page.locator('sw-message-button').filter({ hasText: 'Could not save Backend Server.' })).toBeVisible();
  await expect(page.locator('sw-message-button').filter({ hasText: 'Could not load the settings from the backend.' })).toHaveCount(0);
  await expect(fields(page).first()).toHaveValue('http://current-backend-list.lan');
  await expect(updateButton(page)).toBeEnabled();
  await expect(page.getByRole('button', { name: 'backend update' })).toBeEnabled();
});

test('changing Backend Server closes an open save confirmation, so the old list is not sent to the new backend', async ({ page }, testInfo) => {
  const newBackend = 'http://soundowl-new-backend.test:3000/';
  const pageOrigin = new URL(testInfo.project.use.baseURL).origin;
  const requests = await openSettings(page, testInfo, { environment: [], saved: [pageOrigin] });
  await page.route('**/front-api/settings', (route) => route.fulfill({
    status: 200,
    headers: JSON_HEADERS,
    body: JSON.stringify({ backendServer: newBackend, websocketServer: 'ws://soundowl-new-backend.test:8080' }),
  }));
  await page.route(`${newBackend}api/get_setting`, (route) => route.fulfill({
    status: 200,
    headers: JSON_HEADERS,
    body: JSON.stringify({ db_ip_address: 'db', db_name: 'sound', db_user: 'sound', db_pass: 'sound', exclusionPaths: [] }),
  }));
  await card(page).getByRole('button', { name: `Remove ${pageOrigin}` }).click();
  await updateButton(page).click();
  const dialog = page.locator('sw-message-button').filter({ hasText: LOCK_OUT_TEXT });
  await expect(dialog).toBeVisible();
  // 確認を開いたまま、Backend Server を変える。
  await page.locator('input[name="backend_server"]').fill(newBackend);
  await page.getByRole('button', { name: 'backend update' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(updateButton(page)).toBeEnabled();
  await page.waitForTimeout(300);
  expect(requests).toEqual([]);
});

test('moving to another settings tab closes an open save confirmation', async ({ page }, testInfo) => {
  const pageOrigin = new URL(testInfo.project.use.baseURL).origin;
  const requests = await openSettings(page, testInfo, { environment: [], saved: [pageOrigin] });
  await card(page).getByRole('button', { name: `Remove ${pageOrigin}` }).click();
  await updateButton(page).click();
  const dialog = page.locator('sw-message-button').filter({ hasText: LOCK_OUT_TEXT });
  await expect(dialog).toBeVisible();
  // 狭い画面では確認がタブの上に重なるので、アドレス（戻る操作やメニューと同じ）で設定の別のタブへ移る。
  await page.evaluate(() => { window.location.hash = '#/setting/equalizer'; });
  await expect(dialog).toHaveCount(0);
  await page.getByRole('tab', { name: /general/i }).click();
  await expect(fields(page).first()).toHaveValue(pageOrigin);
  expect(requests).toEqual([]);
});

test('a late answer from the previous backend does not replace the list of the new backend', async ({ page }, testInfo) => {
  const newBackend = 'http://soundowl-new-backend.test:3000/';
  const frontendUrl = testInfo.project.use.baseURL;
  await installSyntheticNetworkMocks(page, DEFAULT_SYNTHETIC_BACKEND_URL);
  await installSyntheticFrontendConfigMock(page, frontendUrl, DEFAULT_SYNTHETIC_BACKEND_URL);
  // 前のバックエンドの一覧は、変えた先の一覧を出した後に返す。
  let releaseOld;
  const oldReleased = new Promise((resolve) => {
    releaseOld = resolve;
  });
  let oldAnswered = false;
  await page.route('**/api/allowed_origins', async (route) => {
    if (new URL(route.request().url()).origin === new URL(newBackend).origin) {
      await route.fulfill({ status: 200, headers: JSON_HEADERS, body: JSON.stringify({ environment: ['*'], saved: ['http://new-backend-list.lan'] }) });
      return;
    }
    await oldReleased;
    await route.fulfill({ status: 200, headers: JSON_HEADERS, body: JSON.stringify({ environment: ['*'], saved: ['http://old-backend-list.lan'] }) });
    oldAnswered = true;
  });
  await page.route('**/front-api/settings', (route) => route.fulfill({
    status: 200,
    headers: JSON_HEADERS,
    body: JSON.stringify({ backendServer: newBackend, websocketServer: 'ws://soundowl-new-backend.test:8080' }),
  }));
  await page.route(`${newBackend}api/get_setting`, (route) => route.fulfill({
    status: 200,
    headers: JSON_HEADERS,
    body: JSON.stringify({ db_ip_address: 'db', db_name: 'sound', db_user: 'sound', db_pass: 'sound', exclusionPaths: [] }),
  }));
  await page.goto(buildRouteUrl(frontendUrl, '/setting'), { waitUntil: 'domcontentloaded' });
  await expect(updateButton(page)).toBeDisabled();
  await page.locator('input[name="backend_server"]').fill(newBackend);
  await page.getByRole('button', { name: 'backend update' }).click();
  await expect(fields(page).first()).toHaveValue('http://new-backend-list.lan');
  await expect(updateButton(page)).toBeEnabled();
  releaseOld();
  await expect.poll(() => oldAnswered).toBe(true);
  await page.waitForTimeout(300);
  await expect(fields(page)).toHaveCount(1);
  await expect(fields(page).first()).toHaveValue('http://new-backend-list.lan');
  await expect(updateButton(page)).toBeEnabled();
});

test('with * the same host name stays allowed, so removing added origins does not ask', async ({ page }, testInfo) => {
  const requests = await openSettings(page, testInfo, { environment: ['*'], saved: ['http://soundowl.lan'] });
  await card(page).getByRole('button', { name: 'Remove http://soundowl.lan' }).click();
  await updateButton(page).click();
  await expect.poll(() => requests.length).toBe(1);
  await expect(page.locator('sw-message-button').filter({ hasText: LOCK_OUT_TEXT })).toHaveCount(0);
});

test('when the backend refuses this page, the card says how to allow it', async ({ page }, testInfo) => {
  const pageOrigin = new URL(testInfo.project.use.baseURL).origin;
  await openSettings(page, testInfo, { loadStatus: 403 });
  await expect(card(page).getByRole('alert')).toContainText(`add ${pageOrigin} to CORS_ALLOW_ORIGINS in .env`);
  await expect(updateButton(page)).toHaveCount(0);
});
