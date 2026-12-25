import assert from 'node:assert/strict';
import {
  DEFAULT_BODY_LIMIT_BYTES,
  IMPULSE_RESPONSE_UPLOAD_BODY_LIMIT_BYTES,
  IMPULSE_RESPONSE_UPLOAD_PATH,
  MAX_IMPULSE_RESPONSE_FILE_BYTES,
} from '../src/api/bodyLimits.js';
import { createHttpServer } from '../src/api/httpServer.js';

// #544: IR のアップロードだけ大きな本文を受け取り、ほかの API は 1MiB までにする。

test('the limits are 1 MiB for most APIs and 20 MiB for an impulse response file', () => {
  assert.equal(DEFAULT_BODY_LIMIT_BYTES, 1024 * 1024);
  assert.equal(MAX_IMPULSE_RESPONSE_FILE_BYTES, 20 * 1024 * 1024);
  assert.ok(IMPULSE_RESPONSE_UPLOAD_BODY_LIMIT_BYTES > MAX_IMPULSE_RESPONSE_FILE_BYTES,
    'the upload body leaves room for the multipart boundaries');
  assert.equal(IMPULSE_RESPONSE_UPLOAD_PATH, '/api/audio_pulse_data_upload.php');
});

/** 受け取った本文の大きさを返す handler を並べた server を起動する。 */
async function startServer(options) {
  const received = [];
  const record = (name) => async (request) => {
    received.push({ name, file: request.file?.buffer?.length ?? null, form: request.form });
    return { status: 200, headers: { 'content-type': 'application/json' }, body: { status: 'success' } };
  };
  const server = createHttpServer({
    updateSetting: record('updateSetting'),
    playlistAction: record('playlistAction'),
    audioPulseDataUpload: record('audioPulseDataUpload'),
  }, options);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    received,
    close: () => new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}

function impulseResponseForm(size) {
  const form = new FormData();
  form.append('impulseResponse', new Blob([Buffer.alloc(size)], { type: 'audio/wav' }), 'ir.wav');
  return form;
}

test('an API other than the IR upload accepts 1 MiB and refuses more with 413 and CORS headers', async () => {
  const server = await startServer();
  try {
    const atLimit = await fetch(`${server.baseUrl}/api/update_setting.php`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: Buffer.alloc(DEFAULT_BODY_LIMIT_BYTES),
    });
    assert.equal(atLimit.status, 200);

    const overLimit = await fetch(`${server.baseUrl}/api/update_setting.php`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', origin: 'http://127.0.0.1' },
      body: Buffer.alloc(DEFAULT_BODY_LIMIT_BYTES + 1),
    });
    assert.equal(overLimit.status, 413);
    // ブラウザが 413 を読めるよう、許可した送信元には CORS header を付ける。
    assert.equal(overLimit.headers.get('access-control-allow-origin'), 'http://127.0.0.1');
    assert.equal((await overLimit.json()).status, 'error');
    assert.deepEqual(server.received.map((item) => item.name), ['updateSetting']);
  } finally {
    await server.close();
  }
});

test('a playlist of 8,000 songs still fits in the 1 MiB limit', async () => {
  const server = await startServer();
  try {
    const form = new FormData();
    form.append('method', 'create');
    form.append('playlist_name', 'large playlist');
    // 圧縮したハッシュは31文字前後。曲数を数えやすいよう34文字（実測の最大）で揃える。
    for (let index = 0; index < 8000; index += 1) {
      form.append('sounds[]', String(index).padStart(34, 'x'));
    }
    const response = await fetch(`${server.baseUrl}/api/playlist_action.php`, { method: 'POST', body: form });
    assert.equal(response.status, 200);
    assert.equal(server.received[0].form.sounds.length, 8000);
  } finally {
    await server.close();
  }
});

test('the IR upload accepts a 20 MiB file and refuses a larger body with 413', async () => {
  const server = await startServer();
  try {
    const atLimit = await fetch(`${server.baseUrl}${IMPULSE_RESPONSE_UPLOAD_PATH}`, {
      method: 'POST',
      body: impulseResponseForm(MAX_IMPULSE_RESPONSE_FILE_BYTES),
    });
    assert.equal(atLimit.status, 200);
    assert.deepEqual(server.received.map((item) => [item.name, item.file]),
      [['audioPulseDataUpload', MAX_IMPULSE_RESPONSE_FILE_BYTES]]);

    const overLimit = await fetch(`${server.baseUrl}${IMPULSE_RESPONSE_UPLOAD_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: Buffer.alloc(IMPULSE_RESPONSE_UPLOAD_BODY_LIMIT_BYTES + 1),
    });
    assert.equal(overLimit.status, 413);
    assert.equal(server.received.length, 1);
  } finally {
    await server.close();
  }
});

test('the limits can be overridden for tests', async () => {
  const server = await startServer({ bodyLimit: 4, impulseResponseUploadBodyLimit: 8 });
  try {
    const post = (path, size) => fetch(`${server.baseUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: Buffer.alloc(size),
    }).then((response) => response.status);
    assert.equal(await post('/api/update_setting.php', 4), 200);
    assert.equal(await post('/api/update_setting.php', 5), 413);
    assert.equal(await post(IMPULSE_RESPONSE_UPLOAD_PATH, 8), 200);
    assert.equal(await post(IMPULSE_RESPONSE_UPLOAD_PATH, 9), 413);
  } finally {
    await server.close();
  }
});
