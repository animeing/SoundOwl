import { test, expect } from '@playwright/test';

// #541: バックエンドは、ブラウザから届いた要求のうち、同じホスト名のページからのものだけを処理する。
// 実際のブラウザと実 DB を使い、いつもの開き方では画面が普段どおり動くこと、
// 別のホスト名のページからは書き込みも読み取りもできないことを確かめる。
const backendUrl = 'http://127.0.0.1:3000';
// playwright.real-db.config.mjs のフロントエンドは 127.0.0.1:18080 で待ち受ける。
// 別名のホスト名を同じ 127.0.0.1 へ向け、同じサーバーを「別サイトのページ」として開く。
const otherHostName = 'soundowl-other-site.test';
const sameHostPage = 'http://127.0.0.1:18080/front-config.js';
const otherHostPage = `http://${otherHostName}:18080/front-config.js`;

test.use({ launchOptions: { args: [`--host-resolver-rules=MAP ${otherHostName} 127.0.0.1`] } });

/** Ask the real backend (without an Origin header) whether a playlist exists. */
async function playlistExists(request, playlistName) {
  const response = await request.post(`${backendUrl}/api/playlist_action.php`, {
    form: { method: 'names' },
  });
  expect(response.status()).toBe(200);
  return (await response.json()).some((item) => item.play_list === playlistName);
}

/** Return the compressed hash of a registered sound from the seeded play history. */
async function registeredSoundHash(request) {
  const response = await request.post(`${backendUrl}/api/history_range_list.php`, {
    data: { start: 0, end: 50 },
  });
  expect(response.status()).toBe(200);
  const history = await response.json();
  expect(history.length).toBeGreaterThan(0);
  return history[0].sound_hash;
}

/** Send the same form-encoded playlist creation the app sends, from the page's own origin. */
function createPlaylistFromPage(page, playlistName, soundHash, mode) {
  return page.evaluate(async ({ url, name, hash, fetchMode }) => {
    const body = new URLSearchParams();
    body.append('method', 'create');
    body.append('playlist_name', name);
    body.append('sounds[]', hash);
    try {
      const response = await fetch(url, { method: 'POST', mode: fetchMode, body });
      return { type: response.type, status: response.status };
    } catch (error) {
      return { error: String(error) };
    }
  }, { url: `${backendUrl}/api/playlist_action.php`, name: playlistName, hash: soundHash, fetchMode: mode });
}

/** Read the settings API from the page's own origin. */
function readSettingsFromPage(page) {
  return page.evaluate(async (url) => {
    try {
      const response = await fetch(url);
      return { status: response.status, body: await response.json() };
    } catch (error) {
      return { error: String(error) };
    }
  }, `${backendUrl}/api/get_setting.php`);
}

test('the app opens as usual from the same host and no backend request is refused', async ({ page }) => {
  const backendResponses = [];
  page.on('response', (response) => {
    if (response.url().startsWith(`${backendUrl}/`)) {
      backendResponses.push({ path: new URL(response.url()).pathname, status: response.status() });
    }
  });

  await page.goto('/#/history_list');
  await expect(page.locator('#base button.audio-item').first()).toBeVisible();

  const settingsResponse = page.waitForResponse((response) =>
    response.url().startsWith(`${backendUrl}/api/get_setting.php`));
  await page.goto('/#/setting');
  expect((await settingsResponse).status()).toBe(200);

  const paths = backendResponses.map((response) => response.path);
  expect(paths).toContain('/api/history_range_list.php');
  expect(paths).toContain('/api/get_setting.php');
  expect(backendResponses.filter((response) => response.status === 403)).toEqual([]);
  await expect(page.getByText('Request origin is not allowed', { exact: false })).toHaveCount(0);
});

test('a page on the same host name can write and read through the browser', async ({ page, request }) => {
  const playlistName = `e2e-origin-same-${Date.now()}`;
  const soundHash = await registeredSoundHash(request);
  await page.goto(sameHostPage);

  const created = await createPlaylistFromPage(page, playlistName, soundHash, 'cors');
  expect(created).toEqual({ type: 'cors', status: 200 });
  expect(await playlistExists(request, playlistName)).toBe(true);

  const settings = await readSettingsFromPage(page);
  expect(settings.status).toBe(200);
});

test('a page on another host name can neither write nor read through the browser', async ({ page, request }) => {
  const playlistName = `e2e-origin-other-${Date.now()}`;
  const soundHash = await registeredSoundHash(request);
  await page.goto(otherHostPage);

  // ブラウザは事前確認なしでフォーム形式の POST を送る。バックエンドが処理前に断ることを確かめる。
  const refusedWrite = page.waitForResponse((response) =>
    response.url() === `${backendUrl}/api/playlist_action.php` && response.request().method() === 'POST');
  const created = await createPlaylistFromPage(page, playlistName, soundHash, 'no-cors');
  expect(created).toEqual({ type: 'opaque', status: 0 });
  const writeResponse = await refusedWrite;
  // 同じ要求を同じホストのページから送ると作成できる（前のテスト）ので、403 は送信元の違いによる。
  expect(writeResponse.status()).toBe(403);
  expect(await playlistExists(request, playlistName)).toBe(false);

  const settings = await readSettingsFromPage(page);
  expect(settings.error).toBeTruthy();
  expect(settings.body).toBeUndefined();
});

/** Replace the saved allowed origins from the page's own origin, as a settings screen would. */
function updateAllowedOriginsFromPage(page, origins, mode) {
  return page.evaluate(async ({ url, values, fetchMode }) => {
    const body = new URLSearchParams();
    for (const value of values) {
      body.append('origins[]', value);
    }
    try {
      const response = await fetch(url, { method: 'POST', mode: fetchMode, body });
      return { type: response.type, status: response.status };
    } catch (error) {
      return { error: String(error) };
    }
  }, { url: `${backendUrl}/api/update_allowed_origins`, values: origins, fetchMode: mode });
}

/** Read the saved allowed origins from the backend without an Origin header. */
async function savedAllowedOrigins(request) {
  const response = await request.get(`${backendUrl}/api/allowed_origins`);
  expect(response.status()).toBe(200);
  return (await response.json()).saved;
}

test('a page on another host name cannot add itself to the allowed origins', async ({ page, request }) => {
  await page.goto(otherHostPage);
  const refusedUpdate = page.waitForResponse((response) =>
    response.url() === `${backendUrl}/api/update_allowed_origins` && response.request().method() === 'POST');
  const result = await updateAllowedOriginsFromPage(page, [`http://${otherHostName}:18080`], 'no-cors');
  expect(result).toEqual({ type: 'opaque', status: 0 });
  expect((await refusedUpdate).status()).toBe(403);
  expect(await savedAllowedOrigins(request)).toEqual([]);
});

test('an origin added from the same host is accepted at once without restarting the backend', async ({ page, request }) => {
  const otherOrigin = `http://${otherHostName}:18080`;
  const playlistName = `e2e-origin-added-${Date.now()}`;
  const soundHash = await registeredSoundHash(request);
  try {
    await page.goto(sameHostPage);
    expect(await updateAllowedOriginsFromPage(page, [otherOrigin], 'cors')).toEqual({ type: 'cors', status: 200 });
    expect(await savedAllowedOrigins(request)).toEqual([otherOrigin]);

    await page.goto(otherHostPage);
    const settings = await readSettingsFromPage(page);
    expect(settings.status).toBe(200);
    expect(await createPlaylistFromPage(page, playlistName, soundHash, 'cors')).toEqual({ type: 'cors', status: 200 });
    expect(await playlistExists(request, playlistName)).toBe(true);
  } finally {
    const cleared = await request.post(`${backendUrl}/api/update_allowed_origins`, { form: {} });
    expect(cleared.status()).toBe(200);
  }
  expect(await savedAllowedOrigins(request)).toEqual([]);
});

/** Open the status WebSocket from the page and report whether a status message arrived before it closed. */
function openStatusSocketFromPage(page) {
  return page.evaluate((url) => new Promise((resolve) => {
    const socket = new WebSocket(url);
    const timer = setTimeout(() => resolve({ result: 'timeout' }), 5000);
    socket.onmessage = (event) => {
      clearTimeout(timer);
      const status = JSON.parse(event.data);
      socket.close();
      resolve({ result: 'message', hasContext: typeof status.context === 'object' });
    };
    socket.onclose = () => {
      clearTimeout(timer);
      resolve({ result: 'closed' });
    };
  }), 'ws://127.0.0.1:8080/');
}

// #543: WebSocket も API と同じ許可一覧で接続元を確かめる。
test('the status WebSocket opens from the same host and is refused from another host name', async ({ page }) => {
  await page.goto(sameHostPage);
  expect(await openStatusSocketFromPage(page)).toEqual({ result: 'message', hasContext: true });

  await page.goto(otherHostPage);
  expect(await openStatusSocketFromPage(page)).toEqual({ result: 'closed' });
});
