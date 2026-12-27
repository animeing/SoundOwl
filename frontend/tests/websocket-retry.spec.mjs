import { test, expect } from '@playwright/test';
import { buildRouteUrl } from './layout-regression-config.mjs';
import {
  DEFAULT_SYNTHETIC_BACKEND_URL,
  installSyntheticFrontendConfigMock,
  installSyntheticNetworkMocks,
} from './layout-synthetic-mocks.mjs';
import { LAYOUT_WEBSOCKET_STATUS } from './mocks/layout-websocket/status.mjs';

const JSON_HEADERS = { 'access-control-allow-origin': '*', 'content-type': 'application/json' };
const WEBSOCKET_PATTERN = /^ws:\/\/127\.0\.0\.1:8080\//;
const MAX_RETRY_TEXT = 'Failed to connect to the server after maximum retries. If the database is not set up yet, finish the setup. Otherwise, reload the page to reconnect.';

// 状態を送らずに閉じる接続は、既定の回数（7回）と間隔（1秒）で上限に届く。
const GIVE_UP_TIMEOUT_MS = 20_000;

test.beforeEach(async ({ page }, testInfo) => {
  const frontendUrl = testInfo.project.use.baseURL;
  await installSyntheticNetworkMocks(page, DEFAULT_SYNTHETIC_BACKEND_URL);
  await installSyntheticFrontendConfigMock(page, frontendUrl, DEFAULT_SYNTHETIC_BACKEND_URL);
});

/**
 * WebSocket の接続を数える。statusFor が状態を返した接続ではそれを送り、どの接続も送った後に閉じる。
 * @param {import('@playwright/test').Page} page
 * @param {(attempt:number)=>object|null} statusFor 何回目の接続か（1から）を受け取り、送る状態か null を返す。
 */
async function routeClosingWebSocket(page, statusFor) {
  const connections = { count: 0 };
  await page.routeWebSocket(WEBSOCKET_PATTERN, (webSocket) => {
    connections.count += 1;
    const status = statusFor(connections.count);
    if (status) {
      webSocket.send(JSON.stringify(status));
    }
    // バックエンドが状態の取得に失敗したときと同じく、1011 で閉じる（#566）。
    webSocket.close({ code: 1011, reason: 'Status is unavailable.' });
  });
  return connections;
}

function statusWithRetry(retryCount, retryInterval) {
  return {
    ...LAYOUT_WEBSOCKET_STATUS,
    context: {
      ...LAYOUT_WEBSOCKET_STATUS.context,
      websocket: { retry_count: retryCount, retry_interval: retryInterval },
    },
  };
}

const maxRetryMessage = (page) => page.locator('sw-message-button').filter({ hasText: MAX_RETRY_TEXT });

test('connections closed before any status stop at the retry limit and say how to recover (#584)', async ({ page }, testInfo) => {
  const connections = await routeClosingWebSocket(page, () => null);
  await page.goto(buildRouteUrl(testInfo.project.use.baseURL, '/setup'), { waitUntil: 'domcontentloaded' });
  await expect(maxRetryMessage(page)).toBeVisible({ timeout: GIVE_UP_TIMEOUT_MS });
  const attemptsAtLimit = connections.count;
  expect(attemptsAtLimit).toBe(7);
  // 上限の後は接続し直さない。
  await page.waitForTimeout(1500);
  expect(connections.count).toBe(attemptsAtLimit);
});

test('connections that deliver a status keep reconnecting past the retry count', async ({ page }, testInfo) => {
  const connections = await routeClosingWebSocket(page, () => statusWithRetry(2, 100));
  await page.goto(buildRouteUrl(testInfo.project.use.baseURL, '/setup'), { waitUntil: 'domcontentloaded' });
  await expect.poll(() => connections.count, { timeout: GIVE_UP_TIMEOUT_MS }).toBeGreaterThan(5);
  await expect(maxRetryMessage(page)).toHaveCount(0);
});

test('a successful setup reconnects after the retry limit was reached and closes the warning', async ({ page }, testInfo) => {
  let databaseReady = false;
  const connections = await routeClosingWebSocket(page, () => (databaseReady ? statusWithRetry(2, 100) : null));
  await page.route('**/api/setup_database_table', async (route) => {
    databaseReady = true;
    await route.fulfill({ status: 200, headers: JSON_HEADERS, body: JSON.stringify({ status: 'success' }) });
  });
  await page.goto(buildRouteUrl(testInfo.project.use.baseURL, '/setup'), { waitUntil: 'domcontentloaded' });
  await expect(maxRetryMessage(page)).toBeVisible({ timeout: GIVE_UP_TIMEOUT_MS });
  const attemptsAtLimit = connections.count;
  await page.locator('input[value="SetUp"]').click();
  await expect(page.getByText('Created DB')).toBeVisible();
  await expect.poll(() => connections.count).toBeGreaterThan(attemptsAtLimit);
  // つながったので、上限の警告は閉じる。
  await expect(maxRetryMessage(page)).toHaveCount(0);
});

test('reaching the retry limit again leaves only one warning, and it closes once connected', async ({ page }, testInfo) => {
  let databaseReady = false;
  let setupRequests = 0;
  const connections = await routeClosingWebSocket(page, () => (databaseReady ? statusWithRetry(2, 100) : null));
  await page.route('**/api/setup_database_table', async (route) => {
    setupRequests += 1;
    // 1回目のセットアップの後も状態はまだ届かず、もう一度上限に届く。2回目で届くようになる。
    databaseReady = setupRequests >= 2;
    await route.fulfill({ status: 200, headers: JSON_HEADERS, body: JSON.stringify({ status: 'success' }) });
  });
  await page.goto(buildRouteUrl(testInfo.project.use.baseURL, '/setup'), { waitUntil: 'domcontentloaded' });
  await expect(maxRetryMessage(page)).toBeVisible({ timeout: GIVE_UP_TIMEOUT_MS });
  const firstLimit = connections.count;
  await page.locator('input[value="SetUp"]').click();
  await expect.poll(() => connections.count, { timeout: GIVE_UP_TIMEOUT_MS }).toBeGreaterThanOrEqual(firstLimit * 2);
  // 最後の接続が閉じられてから、再接続の間隔（1秒）の後に2回目の警告が出る。
  await page.waitForTimeout(1500);
  expect(connections.count).toBe(firstLimit * 2);
  await expect(maxRetryMessage(page)).toHaveCount(1);
  // 狭い画面では1回目のセットアップの通知がボタンに重なるので、ボタンに直接クリックを送る。
  // ここで確かめたいのは警告の数で、ボタンの押しやすさではない。
  await page.locator('input[value="SetUp"]').dispatchEvent('click');
  await expect.poll(() => connections.count).toBeGreaterThan(firstLimit * 2);
  await expect(maxRetryMessage(page)).toHaveCount(0);
});
