import assert from 'node:assert/strict';
import { IMPULSE_RESPONSE_UPLOAD_PATH } from '../src/api/bodyLimits.js';
import { canonicalRoutePath, createHttpServer, ROUTES } from '../src/api/httpServer.js';

// #389: API の URL から旧 PHP 版の名残の `.php` を外す。
// 古いフロントやブックマークが `.php` 付きの URL を使っても動くよう、`.php` 付きも同じ API として受ける。

test('no route key keeps the legacy .php extension', () => {
  assert.deepEqual(Object.keys(ROUTES).filter((path) => path.endsWith('.php')), []);
});

// 移行前（main 3688c74）の ROUTES にあった `.php` 付きの27件。
// 今の ROUTES から作ると、将来名前を変えたときに旧 URL も検査から消えてしまうので、固定の一覧として持つ。
const LEGACY_PHP_ROUTES = [
  ['/api/site_status.php', 'siteStatus'],
  ['/api/lock_status.php', 'lockStatus'],
  ['/api/get_setting.php', 'getSetting'],
  ['/api/update_setting.php', 'updateSetting'],
  ['/api/setup_database_table.php', 'setupDatabaseTable'],
  ['/api/sound_addtime_list.php', 'soundAddtimeList'],
  ['/api/play_count_list.php', 'playCountList'],
  ['/api/sound_data.php', 'soundData'],
  ['/api/sound_search.php', 'soundSearch'],
  ['/api/sound_regist.php', 'soundRegist'],
  ['/api/registration_failures.php', 'registrationFailures'],
  ['/api/unanalysed_sounds.php', 'unanalysedSounds'],
  ['/api/action/sound_played.php', 'soundPlayed'],
  ['/api/artist_list.php', 'artistList'],
  ['/api/artist_sounds.php', 'artistSounds'],
  ['/api/album_list.php', 'albumList'],
  ['/api/album_sounds.php', 'albumSounds'],
  ['/api/album_count_list.php', 'albumCountList'],
  ['/api/history_range_list.php', 'historyRangeList'],
  ['/api/playlist_action.php', 'playlistAction'],
  ['/api/audio_pulse_data_list.php', 'audioPulseDataList'],
  ['/api/audio_pulse_data_upload.php', 'audioPulseDataUpload'],
  ['/api/audio_pulse_data_delete.php', 'audioPulseDataDelete'],
  ['/img/album_art.php', 'albumArt'],
  ['/img/playlist_art.php', 'playlistArt'],
  ['/img/fontisto.php', 'fontisto'],
  ['/sound_create/sound.php', 'soundStream'],
];

test('every legacy .php URL from before the migration still reaches the same handler', () => {
  assert.equal(LEGACY_PHP_ROUTES.length, 27);
  for (const [legacyPath, handlerName] of LEGACY_PHP_ROUTES) {
    assert.equal(ROUTES[canonicalRoutePath(legacyPath)], handlerName, legacyPath);
    assert.equal(ROUTES[legacyPath.slice(0, -'.php'.length)], handlerName, legacyPath);
  }
});

test('canonicalRoutePath strips .php only when the rest is a known route', () => {
  // 拡張子なし: そのまま。
  assert.equal(canonicalRoutePath('/api/get_setting'), '/api/get_setting');
  // `.php` 付きで、外した名前が ROUTES にある: 外す。
  assert.equal(canonicalRoutePath('/api/get_setting.php'), '/api/get_setting');
  assert.equal(canonicalRoutePath('/sound_create/sound.php'), '/sound_create/sound');
  // `.php` 付きでも、外した名前が ROUTES に無い: そのまま（404 になる）。
  assert.equal(canonicalRoutePath('/api/unknown.php'), '/api/unknown.php');
  // `.php` 以外の拡張子は触らない。
  assert.equal(canonicalRoutePath('/img/placeholder-image.webp'), '/img/placeholder-image.webp');
  // `.php` を二重に付けたものは、1つ外しても ROUTES に無いのでそのまま。
  assert.equal(canonicalRoutePath('/api/get_setting.php.php'), '/api/get_setting.php.php');
});

/** 受け取った要求を記録する handler を並べた server を起動する。 */
async function startServer(options) {
  const received = [];
  const record = (name) => async (request) => {
    received.push({ name, path: request.path, file: request.file?.buffer?.length ?? null });
    return { status: 200, headers: { 'content-type': 'application/json' }, body: { status: 'success' } };
  };
  const server = createHttpServer({
    getSetting: record('getSetting'),
    soundStream: record('soundStream'),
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

test('the same handler answers both the extensionless URL and the legacy .php URL', async () => {
  const server = await startServer();
  try {
    assert.equal((await fetch(`${server.baseUrl}/api/get_setting`)).status, 200);
    assert.equal((await fetch(`${server.baseUrl}/api/get_setting.php`)).status, 200);
    assert.equal((await fetch(`${server.baseUrl}/sound_create/sound.php?media_hash=x`)).status, 200);
    const unknown = await fetch(`${server.baseUrl}/api/unknown.php`);
    assert.equal(unknown.status, 404);
    assert.equal(await unknown.text(), 'not found');
    // handler には要求どおりのパスを渡す（handler はパスを見ないが、ログなどで元の URL が分かるように）。
    assert.deepEqual(server.received.map((item) => [item.name, item.path]), [
      ['getSetting', '/api/get_setting'],
      ['getSetting', '/api/get_setting.php'],
      ['soundStream', '/sound_create/sound.php'],
    ]);
  } finally {
    await server.close();
  }
});

test('the legacy .php IR upload URL gets the IR body limit, not the default one', async () => {
  const server = await startServer({ bodyLimit: 4, impulseResponseUploadBodyLimit: 8 });
  try {
    const post = (path, size) => fetch(`${server.baseUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: Buffer.alloc(size),
    }).then((response) => response.status);
    assert.equal(await post(`${IMPULSE_RESPONSE_UPLOAD_PATH}.php`, 8), 200);
    assert.equal(await post(`${IMPULSE_RESPONSE_UPLOAD_PATH}.php`, 9), 413);
    assert.equal(await post('/api/get_setting.php', 4), 200);
    assert.equal(await post('/api/get_setting.php', 5), 413);
  } finally {
    await server.close();
  }
});
