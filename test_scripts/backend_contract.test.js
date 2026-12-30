const test = require('node:test');
const assert = require('node:assert/strict');
const WebSocket = require('../frontend/node_modules/ws');

const BASE_URL = process.env.SOUNDOWL_BASE_URL || 'http://127.0.0.1';
const WS_URL = process.env.SOUNDOWL_WS_URL || 'ws://127.0.0.1:8080/';
const CONTRACT_MODE = process.env.SOUNDOWL_CONTRACT_MODE || 'live';
const IS_FIXTURE = CONTRACT_MODE === 'fixture';
const COMPRESS_TABLE = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ@,.<>[]:;!$()';

const FIXTURE = {
  settings: {
    db_ip_address: 'soundowl-db',
    db_name: 'sound',
    db_user: 'root',
    db_pass: 'sound',
    redis_ip_address: 'soundowl-redis',
    sound_directory: '/music/contract-fixture',
    exclusionPaths: ['RECYCLE.BIN', 'JRiver Conversion Cache'],
    websocket_retry_count: '7',
    websocket_retry_interval: '1234',
  },
  hashes: {
    h01: '8e002bf5f50db0553d82bc67e9225ef2b7ab1611',
    h02: '206f8970206ca2be1c578654d323c4783e58b5bb',
    h03: '8ee9a84fa1a11e5dcf6598db5f013c492e3c0dd6',
    h04: '6f73891510e6784d079b2d85a65fdd0853c17ce8',
    h05: '3bc9837935760d7094815b18a6fd929a7a133ff8',
    h06: 'fd72d48dc615f30ace4105d753fc261dadd2d029',
    h07: '08fac533681b60e6edc3035652833f49096529c4',
    h08: '9ce0b98bbf081981bf7b7c990723e7c582c7a44e',
    album1: '1111111111111111111111111111111111111111',
    album2: '2222222222222222222222222222222222222222',
    album3: '3333333333333333333333333333333333333333',
    artistAlpha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  },
  addTimeTitles: [
    'Orphan Artist Song',
    'No Album Song',
    'Needle Song Two',
    'Needle Song One',
    'Beta Exact Match',
    'Alpha Track Ten',
    'Alpha Track Two',
    'Alpha Track One',
  ],
  playCountTitles: [
    'Beta Exact Match',
    'Orphan Artist Song',
    'Alpha Track Two',
    'Needle Song One',
    'Alpha Track Ten',
    'Alpha Track One',
    'Needle Song Two',
    'No Album Song',
  ],
  historyTitles: ['Orphan Artist Song', 'Beta Exact Match'],
};

let fixturePromise;

async function getFixture() {
  if (!fixturePromise) {
    fixturePromise = loadFixture();
  }
  return fixturePromise;
}

async function loadFixture() {
  const addTime = await fetchJson('/api/sound_addtime_list');
  assert.ok(Array.isArray(addTime.json), 'sound_addtime_list should return an array');
  assert.ok(addTime.json.length > 0, 'test deployment should have at least one sound');

  const playableSound = addTime.json.find((record) => (
    record
    && typeof record.sound_hash === 'string'
    && record.sound_hash.length > 0
    && typeof record.title === 'string'
    && record.title.length > 0
  ));
  assert.ok(playableSound, 'fixture needs a playable sound with hash and title');

  const albumSound = addTime.json.find((record) => (
    record
    && typeof record.album_hash === 'string'
    && record.album_hash.length > 0
    && record.album
    && record.album.album_hash === record.album_hash
  ));
  assert.ok(albumSound, 'fixture needs a sound linked to an album');

  return {
    addTimeList: addTime.json,
    playableSound,
    albumSound,
  };
}

async function fetchText(path, options = {}) {
  const response = await fetch(`${BASE_URL}${path}`, options);
  const text = await response.text();
  return { response, text };
}

async function fetchJson(path, options = {}) {
  const { response, text } = await fetchText(path, options);
  assert.equal(response.status, 200, `${path} should return HTTP 200`);
  assert.doesNotThrow(() => JSON.parse(text), `${path} should return JSON. Body head: ${text.slice(0, 120)}`);
  return { response, json: JSON.parse(text), text };
}

function formRequest(data) {
  return {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(data),
  };
}

function playlistCreateRequest(name, soundHashes) {
  const body = new URLSearchParams({ method: 'create', playlist_name: name });
  for (const soundHash of soundHashes) {
    body.append('sounds[]', soundHash);
  }
  return {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
  };
}

function assertJsonContentType(response) {
  assert.match(response.headers.get('content-type') || '', /json/i);
}

// #480: 曲・履歴・プレイリストの応答は、公開すると決めた項目だけを返す（DB の列が増えても応答に出ない）。
const SOUND_RECORD_KEYS = ['sound_hash', 'add_time', 'title', 'genre', 'lyrics', 'album_hash', 'album_title',
  'artist_id', 'artist_name', 'track_no', 'play_count', 'loudness_target', 'bpm', 'album'];
const HISTORY_RECORD_KEYS = ['id', 'sound_hash', 'play_date', 'title', 'genre', 'lyrics', 'album_hash', 'album_title',
  'artist_id', 'artist_name', 'track_no', 'play_count', 'loudness_target'];
const PLAYLIST_SOUND_RECORD_KEYS = ['play_list', 'sound_point', 'sound_hash', 'title', 'genre', 'lyrics', 'album_hash',
  'album_title', 'artist_id', 'artist_name', 'track_no', 'play_count'];

function assertOnlyKeys(record, allowedKeys, label) {
  const unexpected = Object.keys(record).filter((key) => !allowedKeys.includes(key));
  assert.deepEqual(unexpected, [], `${label} must return only its public fields`);
}

function assertSoundRecord(record) {
  assertOnlyKeys(record, SOUND_RECORD_KEYS, 'sound record');
  assert.equal(Object.hasOwn(record, 'data_link'), false, 'data_link must not be exposed');
  assert.equal(typeof record.sound_hash, 'string');
  assert.ok(record.sound_hash.length > 0);
  assertDateTimeString(record.add_time, 'add_time');
  assertNullableString(record.title, 'title');
  assertNullableString(record.lyrics, 'lyrics');
  assertNullableString(record.genre, 'genre');
  assertNullableString(record.album_hash, 'album_hash');
  assertNullableString(record.album_title, 'album_title');
  assertNullableString(record.artist_id, 'artist_id');
  assertNullableString(record.artist_name, 'artist_name');
  assertNullableString(record.track_no, 'track_no');
  assert.ok(numberValue(record.play_count, 'play_count') >= 0);
  assert.ok(numberValue(record.loudness_target, 'loudness_target') <= 0);
  assertBpm(record.bpm);
  assert.ok(Object.hasOwn(record, 'album'));
  assert.equal(typeof record.album, 'object');
  assertNullableString(record.album.album_hash, 'album.album_hash');
  assertNullableString(record.album.album_title, 'album.album_title');
  assert.equal(record.album.album_hash, record.album_hash);
  assert.equal(record.album.album_title, record.album_title);
}

function assertSoundDetailRecord(record) {
  assertOnlyKeys(record, [...SOUND_RECORD_KEYS, 'mime'], 'sound detail');
  assert.equal(Object.hasOwn(record, 'data_link'), false, 'data_link must not be exposed');
  assert.equal(typeof record.sound_hash, 'string');
  assert.ok(record.sound_hash.length > 0);
  assertDateTimeString(record.add_time, 'add_time');
  assertNullableString(record.title, 'title');
  assertNullableString(record.lyrics, 'lyrics');
  assertNullableString(record.genre, 'genre');
  assertNullableString(record.album_hash, 'album_hash');
  assertNullableString(record.album_title, 'album_title');
  assertNullableString(record.artist_id, 'artist_id');
  assertNullableString(record.artist_name, 'artist_name');
  assertNullableString(record.track_no, 'track_no');
  assert.ok(numberValue(record.play_count, 'play_count') >= 0);
  assert.ok(numberValue(record.loudness_target, 'loudness_target') <= 0);
  assertBpm(record.bpm);
  assert.equal(typeof record.mime, 'string');
  assert.match(record.mime, /^audio\//);
}

function assertArtistListItem(record) {
  assert.equal(typeof record.artist_id, 'string');
  assert.ok(record.artist_id.length > 0);
  assert.equal(typeof record.artist_name, 'string');
  assert.ok(Object.hasOwn(record, 'album'));
  assert.equal(typeof record.album, 'object');
  assert.equal(typeof record.album.album_key, 'string');
  assert.equal(typeof record.album.title, 'string');
}

function assertAlbumListItem(record) {
  assert.equal(typeof record.album_key, 'string');
  assert.ok(record.album_key.length > 0);
  assert.equal(typeof record.title, 'string');
  assert.ok(record.title.length > 0);
  assert.equal(typeof record.artist, 'object');
  assertNullableString(record.artist.artist_id, 'artist.artist_id');
  assert.equal(typeof record.artist.artist_name, 'string');
  assert.ok(Array.isArray(record.artists), 'artists lists every artist of the album');
  for (const artist of record.artists) {
    assert.equal(typeof artist.artist_id, 'string');
    assert.equal(typeof artist.artist_name, 'string');
  }
}

function assertHistoryRecord(record) {
  assertOnlyKeys(record, HISTORY_RECORD_KEYS, 'history record');
  assert.equal(Object.hasOwn(record, 'data_link'), false, 'data_link must not be exposed');
  assert.equal(typeof record.id, 'number');
  assert.equal(typeof record.sound_hash, 'string');
  assert.ok(record.sound_hash.length > 0);
  assertDateTimeString(record.play_date, 'play_date');
  assertNullableString(record.title, 'title');
  assertNullableString(record.genre, 'genre');
  assertNullableString(record.lyrics, 'lyrics');
  assertNullableString(record.album_hash, 'album_hash');
  assertNullableString(record.album_title, 'album_title');
  assertNullableString(record.artist_id, 'artist_id');
  assertNullableString(record.artist_name, 'artist_name');
  assertNullableString(record.track_no, 'track_no');
  assert.ok(numberValue(record.play_count, 'play_count') >= 0);
  assert.ok(numberValue(record.loudness_target, 'loudness_target') <= 0);
}

function assertStatusPayload(json, includeCounts = false) {
  assert.equal(typeof json.regist_status, 'boolean');
  assert.equal(typeof json.regist_status_step1, 'boolean');
  assert.equal(typeof json.regist_status_step2, 'boolean');
  if (includeCounts) {
    assert.equal(typeof json.regist_data_count, 'object');
    assert.ok(numberValue(json.regist_data_count.sound, 'regist_data_count.sound') >= 0);
    assert.ok(numberValue(json.regist_data_count.artist, 'regist_data_count.artist') >= 0);
    assert.ok(numberValue(json.regist_data_count.album, 'regist_data_count.album') >= 0);
    if (IS_FIXTURE) {
      assert.equal(json.regist_data_count.sound, 8);
      assert.equal(json.regist_data_count.artist, 4);
      assert.equal(json.regist_data_count.album, 3);
    }
  }
}

function assertNullableString(value, label) {
  assert.ok(value === null || typeof value === 'string', `${label} should be string or null`);
}

// bpm は未計測なら null、測ってテンポが無ければ 0、それ以外は曲のテンポ（MariaDB の decimal は文字列で届く）。
function assertBpm(value) {
  assert.ok(value === null || numberValue(value, 'bpm') >= 0, `bpm should be null or a non-negative number: ${value}`);
}

function assertDateTimeString(value, label) {
  assert.equal(typeof value, 'string', `${label} should be a string`);
  assert.match(value, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/, `${label} should use YYYY-MM-DD HH:mm:ss`);
  timestampValue(value);
}

function assertPngResponse(response, buffer) {
  assert.match(response.headers.get('content-type') || '', /image\/png/i);
  assert.ok(buffer.length > 8);
  assert.deepEqual([...buffer.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
}

function parseJsonSuffix(text) {
  const start = text.lastIndexOf('{');
  assert.ok(start >= 0, `JSON object not found in response: ${text.slice(0, 120)}`);
  return JSON.parse(text.slice(start));
}

function timestampValue(value) {
  const time = Date.parse(String(value).replace(' ', 'T'));
  assert.ok(Number.isFinite(time), `invalid timestamp: ${value}`);
  return time;
}

function encodeHash(hash) {
  return encodeURIComponent(hash);
}

function compressedHash(rawHash) {
  return rawHash.match(/.{1,9}/g).map((chunk) => {
    const trimmed = chunk.replace(/^0+/, '');
    const prefix = '-'.repeat(chunk.length - trimmed.length);
    return `${prefix}${toCustomBase(trimmed === '' ? 0n : BigInt(`0x${trimmed}`))}`;
  }).join('_');
}

function toCustomBase(value) {
  if (value === 0n) {
    return '';
  }

  const base = BigInt(COMPRESS_TABLE.length);
  let current = value;
  let result = '';
  while (current > 0n) {
    const mod = current % base;
    result = `${COMPRESS_TABLE[Number(mod)]}${result}`;
    current = (current - mod) / base;
  }
  return result;
}

function fixtureHash(name) {
  return compressedHash(FIXTURE.hashes[name]);
}

function assertFixtureTitles(records, expectedTitles, label) {
  assert.equal(records.length, expectedTitles.length, `${label} should have fixture row count`);
  assert.deepEqual(records.map((record) => record.title), expectedTitles);
}

function numberValue(value, label) {
  const numeric = Number(value);
  assert.ok(Number.isFinite(numeric), `${label} should be numeric: ${value}`);
  return numeric;
}

function searchTokenFrom(record) {
  if (IS_FIXTURE) {
    return 'Needle';
  }

  const haystack = [
    record.title,
    record.album_title,
    record.artist_name,
  ].filter(Boolean).join(' ');
  const token = haystack
    .split(/[^A-Za-z0-9\u3040-\u30ff\u3400-\u9fff]+/)
    .find((part) => part.length >= 2);
  assert.ok(token, `could not derive search token from: ${haystack}`);
  return token;
}

test('sound_addtime_list returns sound records ordered by add_time descending', async () => {
  const { addTimeList } = await getFixture();

  assert.ok(addTimeList.length > 0);
  assertSoundRecord(addTimeList[0]);
  if (IS_FIXTURE) {
    assertFixtureTitles(addTimeList, FIXTURE.addTimeTitles, 'sound_addtime_list');
    assert.equal(addTimeList[0].sound_hash, fixtureHash('h08'));
    assert.equal(addTimeList[3].sound_hash, fixtureHash('h05'));
    assert.equal(addTimeList[3].album_hash, fixtureHash('album3'));
    assert.equal(addTimeList[6].album.album_title, 'Fixture Album One');
  }

  for (let index = 1; index < addTimeList.length; index += 1) {
    assert.ok(
      timestampValue(addTimeList[index - 1].add_time) >= timestampValue(addTimeList[index].add_time),
      `add_time should be descending at index ${index}`,
    );
  }
});

test('play_count_list returns sound records ordered by play_count descending', async () => {
  const { response, json } = await fetchJson('/api/play_count_list');
  assertJsonContentType(response);
  assert.ok(Array.isArray(json));
  assert.ok(json.length > 0);
  assertSoundRecord(json[0]);
  if (IS_FIXTURE) {
    assertFixtureTitles(json, FIXTURE.playCountTitles, 'play_count_list');
    assert.deepEqual(json.map((record) => Number(record.play_count)), [11, 9, 7, 5, 3, 2, 1, 0]);
  }

  for (let index = 1; index < json.length; index += 1) {
    assert.ok(
      numberValue(json[index - 1].play_count, 'previous play_count') >= numberValue(json[index].play_count, 'play_count'),
      `play_count should be descending at index ${index}`,
    );
  }
});

test('sound_data returns detail for a sound discovered from the current list', async () => {
  const { playableSound } = await getFixture();
  const { response, json } = await fetchJson(`/api/sound_data?SoundHash=${encodeHash(playableSound.sound_hash)}`);

  assertJsonContentType(response);
  assertSoundDetailRecord(json);
  assert.equal(json.sound_hash, playableSound.sound_hash);
  assert.equal(json.title, playableSound.title);
  assert.equal(json.album_hash, playableSound.album_hash);
  if (IS_FIXTURE) {
    assert.equal(json.sound_hash, fixtureHash('h08'));
    assert.equal(json.title, 'Orphan Artist Song');
    assert.equal(json.track_no, 'A1');
    assert.equal(json.play_count, 9);
  }
});

test('sound_data missing SoundHash returns an empty array', async () => {
  const missing = await fetchJson('/api/sound_data');
  assert.deepEqual(missing.json, []);
});

test('sound_data malformed SoundHash preserves the current API fatal-error response', async () => {
  const { response, text } = await fetchText('/api/sound_data?SoundHash=not-a-real-sound');
  assert.ok([200, 500].includes(response.status));
});

test('sound_search finds a current sound by a token derived from live data', async () => {
  const { playableSound } = await getFixture();
  const token = searchTokenFrom(playableSound);
  const { response, json } = await fetchJson('/api/sound_search', formRequest({ SearchWord: token }));

  assertJsonContentType(response);
  assert.ok(Array.isArray(json));
  assert.ok(json.length > 0, `search should return results for token: ${token}`);
  if (IS_FIXTURE) {
    assert.deepEqual(new Set(json.map((record) => record.title)), new Set(['Needle Song One', 'Needle Song Two']));
    assert.ok(json.every((record) => record.album_title === 'Shared Search Album'));
  } else {
    assert.ok(
      json.some((record) => record.sound_hash === playableSound.sound_hash),
      `search results should include selected sound ${playableSound.sound_hash}`,
    );
  }
  for (const record of json) {
    assertSoundRecord(record);
  }
});

test('sound_search handles missing and empty SearchWord according to current API behavior', async () => {
  const missing = await fetchJson('/api/sound_search', { method: 'POST' });
  assert.deepEqual(missing.json, []);

  const empty = await fetchJson('/api/sound_search', formRequest({ SearchWord: '' }));
  assert.ok(Array.isArray(empty.json));
  assert.ok(empty.json.length > 0);
  assertSoundRecord(empty.json[0]);
  if (IS_FIXTURE) {
    assert.equal(empty.json.length, 8);
  }
});

test('sound_search returns one page at a time without duplicates or gaps (#477)', async () => {
  const all = await fetchJson('/api/sound_search', formRequest({ SearchWord: '', limit: '200' }));
  assert.ok(all.json.length > 0);
  assert.ok(all.json.length <= 200);
  const paged = [];
  for (let offset = 0; offset < all.json.length + 3; offset += 3) {
    const page = await fetchJson('/api/sound_search', formRequest({ SearchWord: '', limit: '3', offset: String(offset) }));
    assert.ok(page.json.length <= 3);
    paged.push(...page.json.map((record) => record.sound_hash));
    if (page.json.length < 3) {
      break;
    }
  }
  assert.deepEqual(paged, all.json.map((record) => record.sound_hash));

  const defaultPage = await fetchJson('/api/sound_search', formRequest({ SearchWord: '' }));
  assert.ok(defaultPage.json.length <= 100);
  assert.deepEqual(defaultPage.json.map((record) => record.sound_hash), all.json.slice(0, 100).map((record) => record.sound_hash));

  for (const body of [{ SearchWord: '', limit: '201' }, { SearchWord: '', limit: '0' }, { SearchWord: '', offset: '-1' }]) {
    const refused = await fetch(`${BASE_URL}/api/sound_search`, formRequest(body));
    assert.equal(refused.status, 400, JSON.stringify(body));
  }
});

test('sound_played increments play_count for a discovered sound', async () => {
  const { playableSound } = await getFixture();
  const before = await fetchJson(`/api/sound_data?SoundHash=${encodeHash(playableSound.sound_hash)}`);
  const beforeCount = numberValue(before.json.play_count, 'play_count before sound_played');

  const { response, text } = await fetchText(`/api/action/sound_played?SoundHash=${encodeHash(playableSound.sound_hash)}`);
  assert.equal(response.status, 200);
  assert.equal(text, '');

  const after = await fetchJson(`/api/sound_data?SoundHash=${encodeHash(playableSound.sound_hash)}`);
  const afterCount = numberValue(after.json.play_count, 'play_count after sound_played');
  assert.ok(afterCount >= beforeCount + 1, `play_count should increment from ${beforeCount} to at least ${beforeCount + 1}`);
  if (IS_FIXTURE) {
    assert.equal(afterCount, beforeCount + 1);
  }
});

test('sound_played missing SoundHash returns an empty array without failing', async () => {
  const { response, json } = await fetchJson('/api/action/sound_played');
  assertJsonContentType(response);
  assert.deepEqual(json, []);
});

test('sound_played unknown SoundHash returns 404 instead of an orphaned history row', async () => {
  const missingSoundHash = compressedHash('f'.repeat(40));
  const { response, text } = await fetchText(
    '/api/action/sound_played?SoundHash=' + encodeHash(missingSoundHash),
  );
  assert.equal(response.status, 404);
  assert.deepEqual(JSON.parse(text), { status: 'error', detail: 'Sound not found.' });
});

test('album_sounds returns sounds for an album discovered from the current list', async () => {
  const { albumSound } = await getFixture();
  const { json } = await fetchJson(`/api/album_sounds?AlbumHash=${encodeHash(albumSound.album_hash)}`);

  assert.ok(Array.isArray(json));
  assert.ok(json.length > 0);
  if (IS_FIXTURE) {
    assert.deepEqual(json.map((record) => record.title), ['Needle Song One', 'Needle Song Two']);
    assert.deepEqual(json.map((record) => record.track_no), ['1', '2']);
  }
  for (const record of json) {
    assertSoundRecord(record);
    assert.equal(record.album.album_hash, albumSound.album_hash);
  }
});

test('album_sounds handles missing and empty AlbumHash as empty results', async () => {
  const missing = await fetchJson('/api/album_sounds');
  assert.deepEqual(missing.json, []);

  const empty = await fetchJson('/api/album_sounds?AlbumHash=');
  assert.deepEqual(empty.json, []);
});

test('album_sounds malformed AlbumHash preserves the current API fatal-error response', async () => {
  const { response, text } = await fetchText('/api/album_sounds?AlbumHash=not-a-real-album');
  assert.ok([200, 500].includes(response.status));
});

test('album_list returns fixture albums with artist data and range boundaries', async () => {
  const normal = await fetchJson('/api/album_list', formRequest({ start: '0', end: '3' }));
  assert.ok(Array.isArray(normal.json));
  for (const album of normal.json) {
    assertAlbumListItem(album);
  }
  if (IS_FIXTURE) {
    assert.equal(normal.json.length, 3);
    assert.deepEqual(new Set(normal.json.map((album) => album.title)), new Set([
      'Fixture Album One',
      'Fixture Album Two',
      'Shared Search Album',
    ]));
    assert.ok(normal.json.some((album) => album.album_key === fixtureHash('album1') && album.artist.artist_name === 'Alpha Artist'));
    assert.ok(normal.json.some((album) => album.album_key === fixtureHash('album2') && album.artist.artist_name === 'Beta Artist'));
    assert.ok(normal.json.some((album) => album.album_key === fixtureHash('album3') && album.artist.artist_name === 'Gamma Artist'));
    for (const album of normal.json) {
      assert.deepEqual(album.artists.map((artist) => artist.artist_name), [album.artist.artist_name],
        'each fixture album has songs by its representative artist only');
    }
  }

  const zero = await fetchJson('/api/album_list', formRequest({ start: '0', end: '0' }));
  assert.deepEqual(zero.json, []);
});

test('album_count_list returns albums ordered by aggregate play count and skips empty album hashes', async () => {
  const { response, json } = await fetchJson('/api/album_count_list');
  assertJsonContentType(response);
  assert.ok(Array.isArray(json));
  assert.ok(json.length > 0);
  for (const item of json) {
    assert.equal(typeof item.title, 'string');
    assert.ok(item.title.length > 0);
    assert.equal(typeof item.albumKey, 'string');
    assert.ok(item.albumKey.length > 0);
  }
  if (IS_FIXTURE) {
    assert.deepEqual(json, [
      { title: 'Fixture Album One', albumKey: fixtureHash('album1') },
      { title: 'Fixture Album Two', albumKey: fixtureHash('album2') },
      { title: 'Shared Search Album', albumKey: fixtureHash('album3') },
    ]);
  }
});

test('artist_sounds returns artist tracks in track order and handles missing inputs', async () => {
  const alpha = await fetchJson('/api/artist_sounds', formRequest({ ArtistHash: fixtureHash('artistAlpha') }));
  assert.ok(Array.isArray(alpha.json));
  if (IS_FIXTURE) {
    assert.deepEqual(alpha.json.map((record) => record.title), ['Alpha Track One', 'Alpha Track Two', 'Alpha Track Ten']);
    assert.deepEqual(alpha.json.map((record) => record.track_no), ['1', '2', '10']);
  }
  for (const record of alpha.json) {
    assertSoundRecord(record);
  }

  const missing = await fetchJson('/api/artist_sounds', { method: 'POST' });
  assert.deepEqual(missing.json, []);
});

test('artist_sounds malformed ArtistHash preserves the current API fatal-error response', async () => {
  const { response, text } = await fetchText('/api/artist_sounds', formRequest({ ArtistHash: 'not-a-real-artist' }));
  assert.ok([200, 500].includes(response.status));
});

test('artist_list range boundaries return current API range behavior', async () => {
  const normal = await fetchJson('/api/artist_list', formRequest({ start: '0', end: '1' }));
  assert.ok(Array.isArray(normal.json));
  assert.equal(normal.json.length, 1);
  assertArtistListItem(normal.json[0]);
  if (IS_FIXTURE) {
    assert.equal(normal.json[0].artist_name, 'Alpha Artist');
    assert.equal(normal.json[0].album.title, 'Fixture Album One');
  }

  const upperBoundary = await fetchJson('/api/artist_list', formRequest({ start: '0', end: '0' }));
  assert.deepEqual(upperBoundary.json, []);

  const lowerBoundary = await fetchJson('/api/artist_list', formRequest({ start: '-1', end: '1' }));
  assert.deepEqual(lowerBoundary.json, []);

  const missingRange = await fetchJson('/api/artist_list', { method: 'POST' });
  assert.deepEqual(missingRange.json, []);
});

test('history_range_list returns fixture history in descending play_date order', async () => {
  const { response, json } = await fetchJson('/api/history_range_list', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ start: 0, end: 2 }),
  });
  assertJsonContentType(response);
  assert.ok(Array.isArray(json));
  for (const record of json) {
    assertHistoryRecord(record);
  }
  if (IS_FIXTURE) {
    assert.equal(json.length, 2);
    assert.deepEqual(json.map((record) => record.title), FIXTURE.historyTitles);
    assert.ok(timestampValue(json[0].play_date) >= timestampValue(json[1].play_date));
  }
});

test('history_range_list continues after the last history it returned (#587)', async () => {
  if (!IS_FIXTURE) {
    return;
  }
  const historyRange = (body) => fetchJson('/api/history_range_list', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const firstThree = await historyRange({ start: 0, end: 3 });
  assert.equal(firstThree.json.length, 3);
  assert.deepEqual(firstThree.json.slice(0, 2).map((record) => record.title), FIXTURE.historyTitles);
  // 2ページ目からは件数ではなく、最後に受け取った履歴の play_date と id を基準に1件ずつ取る。
  const pages = [];
  let lastRecord = null;
  for (let page = 0; page < 3; page += 1) {
    const body = lastRecord
      ? { start: page, end: 1, before_date: lastRecord.play_date, before_id: lastRecord.id }
      : { start: 0, end: 1 };
    const result = await historyRange(body);
    assertJsonContentType(result.response);
    assert.equal(result.json.length, 1);
    assertHistoryRecord(result.json[0]);
    [lastRecord] = result.json;
    pages.push(lastRecord);
  }
  assert.deepEqual(pages.map((record) => record.id), firstThree.json.map((record) => record.id));
  const halfCursor = await fetch(`${BASE_URL}/api/history_range_list`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ start: 1, end: 1, before_date: pages[0].play_date }),
  });
  assert.equal(halfCursor.status, 400);
});

// 再生の記録を足すので、再生履歴の並びを確かめるテスト（history_range_list）より後に置く。
test('sound_played with PreviousSoundHash records the sound played next, and next_sounds counts it', async () => {
  const { addTimeList } = await getFixture();
  const [previous, next] = addTimeList.filter((record) => typeof record.sound_hash === 'string' && record.sound_hash.length > 0);
  assert.ok(next, 'fixture needs two sounds');
  const nextSoundsPath = `/api/next_sounds?SoundHash=${encodeHash(previous.sound_hash)}`;
  const countOf = (list) => list.find((record) => record.sound_hash === next.sound_hash)?.next_play_count ?? 0;

  const before = await fetchJson(nextSoundsPath);
  assertJsonContentType(before.response);
  assert.ok(Array.isArray(before.json));

  const played = await fetchText(
    `/api/action/sound_played?SoundHash=${encodeHash(next.sound_hash)}&PreviousSoundHash=${encodeHash(previous.sound_hash)}`,
  );
  assert.equal(played.response.status, 200);
  assert.equal(played.text, '');

  // 登録されていない前の曲は前の曲なしで記録し、再生の記録は失敗させない。
  const unknownPrevious = await fetchText(
    `/api/action/sound_played?SoundHash=${encodeHash(next.sound_hash)}&PreviousSoundHash=${encodeHash(compressedHash('e'.repeat(40)))}`,
  );
  assert.equal(unknownPrevious.response.status, 200);
  const unknownList = await fetchJson(`/api/next_sounds?SoundHash=${encodeHash(compressedHash('e'.repeat(40)))}`);
  assert.deepEqual(unknownList.json, []);

  const after = await fetchJson(nextSoundsPath);
  const record = after.json.find((item) => item.sound_hash === next.sound_hash);
  assert.ok(record, 'the sound played next should be listed');
  const { next_play_count: nextPlayCount, ...soundRecord } = record;
  assertSoundRecord(soundRecord);
  assert.equal(typeof nextPlayCount, 'number');
  if (IS_FIXTURE) {
    assert.equal(nextPlayCount, countOf(before.json) + 1);
  } else {
    assert.ok(nextPlayCount >= countOf(before.json) + 1);
  }
  const counts = after.json.map((item) => item.next_play_count);
  assert.deepEqual(counts, [...counts].sort((a, b) => b - a), 'next sounds are listed most often first');
});

test('sound_played with the same sound as PreviousSoundHash records the play but not the sound as its own next sound', async () => {
  const { addTimeList } = await getFixture();
  const sound = addTimeList.find((record) => typeof record.sound_hash === 'string' && record.sound_hash.length > 0);
  const soundDataPath = `/api/sound_data?SoundHash=${encodeHash(sound.sound_hash)}`;
  const before = await fetchJson(soundDataPath);
  const beforeCount = numberValue(before.json.play_count, 'play_count before sound_played');

  const played = await fetchText(
    `/api/action/sound_played?SoundHash=${encodeHash(sound.sound_hash)}&PreviousSoundHash=${encodeHash(sound.sound_hash)}`,
  );
  assert.equal(played.response.status, 200);

  const after = await fetchJson(soundDataPath);
  assert.ok(numberValue(after.json.play_count, 'play_count after sound_played') >= beforeCount + 1);
  // 再生回数と同じトランザクションで、履歴にもこの曲の行が足されている（最新の1件）。
  const latest = await fetchJson('/api/history_range_list', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ start: 0, end: 1 }),
  });
  if (IS_FIXTURE) {
    assert.equal(latest.json[0].sound_hash, sound.sound_hash);
  }
  const nextSounds = await fetchJson(`/api/next_sounds?SoundHash=${encodeHash(sound.sound_hash)}`);
  assert.equal(nextSounds.json.some((record) => record.sound_hash === sound.sound_hash), false);
});

test('next_sounds missing SoundHash returns an empty array', async () => {
  const { response, json } = await fetchJson('/api/next_sounds');
  assertJsonContentType(response);
  assert.deepEqual(json, []);
});

test('playlist_action covers names, sounds, create, validation, and delete', async () => {
  if (!IS_FIXTURE) {
    return;
  }

  const missingMethod = await fetch(`${BASE_URL}/api/playlist_action`, { method: 'POST' });
  assert.equal(missingMethod.status, 400);

  const names = await fetchJson('/api/playlist_action', formRequest({ method: 'names' }));
  assert.ok(Array.isArray(names.json));
  assert.ok(names.json.some((item) => item.play_list === 'fixture-list'));
  // #586: 一覧はプレイリスト名と曲数だけを返す。fixture-list は2曲。
  assert.deepEqual(names.json.find((item) => item.play_list === 'fixture-list'), { play_list: 'fixture-list', sound_count: 2 });
  for (const item of names.json) {
    assert.deepEqual(Object.keys(item).sort(), ['play_list', 'sound_count']);
    assert.ok(Number.isInteger(item.sound_count) && item.sound_count >= 0);
  }

  const sounds = await fetchJson('/api/playlist_action', formRequest({ method: 'sounds', name: 'fixture-list' }));
  assert.deepEqual(sounds.json.map((record) => record.title), ['Alpha Track Two', 'Needle Song One']);
  assert.deepEqual(sounds.json.map((record) => record.sound_hash), [fixtureHash('h02'), fixtureHash('h05')]);
  assert.ok(sounds.json.every((record) => !Object.hasOwn(record, 'data_link')), 'playlist sounds must not expose data_link');
  for (const record of sounds.json) {
    assertOnlyKeys(record, PLAYLIST_SOUND_RECORD_KEYS, 'playlist sound');
  }

  const missingName = await fetch(`${BASE_URL}/api/playlist_action`, formRequest({ method: 'sounds' }));
  assert.equal(missingName.status, 400);

  const createMissingSounds = await fetch(`${BASE_URL}/api/playlist_action`, formRequest({
    method: 'create',
    playlist_name: 'contract-created',
  }));
  assert.equal(createMissingSounds.status, 400);
  assert.deepEqual(await createMissingSounds.json(), {
    status: 'error',
    detail: 'Enter a playlist name and add at least one song.',
  });

  const createMissingName = await fetch(`${BASE_URL}/api/playlist_action`, playlistCreateRequest(
    '',
    [fixtureHash('h01')],
  ));
  assert.equal(createMissingName.status, 400);
  assert.deepEqual(await createMissingName.json(), {
    status: 'error',
    detail: 'Enter a playlist name and add at least one song.',
  });

  const created = await fetchJson('/api/playlist_action', playlistCreateRequest(
    'contract-created',
    [fixtureHash('h01'), fixtureHash('h05')],
  ));
  assert.deepEqual(created.json, { status: 'success', detail: 'playlist created.' });

  const createdSounds = await fetchJson('/api/playlist_action', formRequest({ method: 'sounds', name: 'contract-created' }));
  assert.deepEqual(createdSounds.json.map((record) => record.sound_hash), [fixtureHash('h01'), fixtureHash('h05')]);

  // PHP版と同じく、作成時に200x200の代表画像を作って保存する。
  const createdArt = await fetch(`${BASE_URL}/img/playlist_art?playlist=contract-created`);
  const createdArtBuffer = Buffer.from(await createdArt.arrayBuffer());
  assert.equal(createdArt.status, 200);
  assertPngResponse(createdArt, createdArtBuffer);
  assert.equal(createdArtBuffer.readUInt32BE(16), 200, 'playlist art width');
  assert.equal(createdArtBuffer.readUInt32BE(20), 200, 'playlist art height');

  const duplicate = await fetchText('/api/playlist_action', playlistCreateRequest(
    'contract-created',
    [fixtureHash('h02')],
  ));
  assert.equal(duplicate.response.status, 409, 'same-name creation should fail without replacing the existing playlist');
  assert.deepEqual(JSON.parse(duplicate.text), {
    status: 'error',
    detail: 'This playlist name is already in use. Choose another name.',
  });
  const soundsAfterDuplicate = await fetchJson('/api/playlist_action', formRequest({ method: 'sounds', name: 'contract-created' }));
  assert.deepEqual(soundsAfterDuplicate.json.map((record) => record.sound_hash), [fixtureHash('h01'), fixtureHash('h05')]);

  const missingSoundHash = compressedHash('f'.repeat(40));
  for (const [name, hashes] of [
    ['contract-invalid-first', [missingSoundHash]],
    ['contract-invalid-later', [fixtureHash('h01'), missingSoundHash]],
  ]) {
    const failed = await fetchText('/api/playlist_action', playlistCreateRequest(name, hashes));
    assert.equal(failed.response.status, 422, name + ' should fail on the sound foreign key');
    assert.deepEqual(JSON.parse(failed.text), {
      status: 'error',
      detail: 'A song is no longer available. Refresh the playlist and try again.',
    });
    const namesAfterFailure = await fetchJson('/api/playlist_action', formRequest({ method: 'names' }));
    assert.ok(!namesAfterFailure.json.some((item) => item.play_list === name), name + ' parent must roll back');
    const soundsAfterFailure = await fetchJson('/api/playlist_action', formRequest({ method: 'sounds', name }));
    assert.deepEqual(soundsAfterFailure.json, [], name + ' details must roll back');
  }

  const deleteResponse = await fetchText('/api/playlist_action', formRequest({ method: 'delete', name: 'contract-created' }));
  assert.equal(deleteResponse.response.status, 200);
  assert.equal(deleteResponse.text, '');
});

test('site_status and lock_status return registration state and fixture counts', async () => {
  const site = await fetchJson('/api/site_status');
  assertStatusPayload(site.json, true);

  const lock = await fetchJson('/api/lock_status');
  assertStatusPayload(lock.json, false);
  assert.equal(lock.json.regist_status, site.json.regist_status);
  assert.equal(lock.json.regist_status_step1, site.json.regist_status_step1);
  assert.equal(lock.json.regist_status_step2, site.json.regist_status_step2);
});

test('get_setting returns required runtime configuration keys', async () => {
  const { response, json } = await fetchJson('/api/get_setting');
  assertJsonContentType(response);
  for (const key of ['db_ip_address', 'db_name', 'db_user', 'db_pass', 'redis_ip_address', 'sound_directory']) {
    assert.ok(Object.hasOwn(json, key), `missing setting: ${key}`);
    assert.equal(typeof json[key], 'string', `${key} should be a string`);
  }
  assert.ok(json.db_ip_address.length > 0);
  assert.ok(json.db_name.length > 0);
  assert.ok(json.db_user.length > 0);
  assert.ok(json.redis_ip_address.length > 0);
  if (IS_FIXTURE) {
    assert.equal(json.effective_sound_directory, FIXTURE.settings.sound_directory);
    assert.equal(json.sound_directory_source, 'settings');
    for (const [key, value] of Object.entries(FIXTURE.settings)) {
      assert.deepEqual(json[key], value, `setting ${key} should match CI fixture`);
    }
  }
});

test('audio_pulse_data_list returns an array of supported uploaded pulse filenames', async () => {
  const { response, json } = await fetchJson('/api/audio_pulse_data_list');
  assertJsonContentType(response);
  assert.ok(Array.isArray(json));
  for (const fileName of json) {
    assert.equal(typeof fileName, 'string');
    assert.match(fileName, /\.(wav|mp3)$/i);
    assert.equal(fileName.includes('/'), false);
    assert.equal(fileName.includes('\\'), false);
  }
});

test('audio_pulse upload, list, and delete cover success and error branches', async () => {
  if (!IS_FIXTURE) {
    return;
  }

  const missingUpload = await fetchJson('/api/audio_pulse_data_upload', { method: 'POST' });
  assert.equal(missingUpload.json.status, 'error');
  assert.equal(typeof missingUpload.json.message, 'string');
  assert.ok(missingUpload.json.message.length > 0);

  const badForm = new FormData();
  badForm.append('impulseResponse', new Blob(['not audio'], { type: 'text/plain' }), 'bad.txt');
  const badUpload = await fetchJson('/api/audio_pulse_data_upload', { method: 'POST', body: badForm });
  assert.equal(badUpload.json.status, 'error');

  const wavResponse = await fetch(`${BASE_URL}/sound_create/sound?media_hash=${encodeHash(fixtureHash('h01'))}`);
  const wavBytes = Buffer.from(await wavResponse.arrayBuffer());
  const goodForm = new FormData();
  goodForm.append('impulseResponse', new Blob([wavBytes], { type: 'audio/wav' }), 'contract-pulse.wav');
  const goodUpload = await fetchJson('/api/audio_pulse_data_upload', { method: 'POST', body: goodForm });
  assert.equal(goodUpload.json.status, 'success');

  const listAfterUpload = await fetchJson('/api/audio_pulse_data_list');
  assert.ok(Array.isArray(listAfterUpload.json));

  const missingDelete = await fetchJson('/api/audio_pulse_data_delete', { method: 'POST' });
  assert.equal(missingDelete.json.status, 'error');

  const notFoundDeleteRaw = await fetchText('/api/audio_pulse_data_delete', formRequest({ preset: 'missing-contract-pulse.wav' }));
  const notFoundDelete = parseJsonSuffix(notFoundDeleteRaw.text);
  assert.equal(notFoundDelete.status, 'error');

  const deleteRaw = await fetchText('/api/audio_pulse_data_delete', formRequest({ preset: 'contract-pulse.wav' }));
  const deleteJson = parseJsonSuffix(deleteRaw.text);
  assert.equal(deleteJson.status, 'success');
});

test('request bodies are limited to 1 MiB except the impulse response upload (20 MiB file)', { timeout: 30000 }, async () => {
  // #544: IR のアップロード以外は 1MiB を超える本文を 413 で断る。
  const tooLargeSetting = await fetch(`${BASE_URL}/api/update_setting`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ padding: 'x'.repeat(1024 * 1024) }),
  });
  assert.equal(tooLargeSetting.status, 413);

  if (!IS_FIXTURE) {
    return;
  }
  // 1MiB を超える IR は受け付ける（上限は 20MiB）。
  const largeForm = new FormData();
  largeForm.append('impulseResponse', new Blob([Buffer.alloc(2 * 1024 * 1024)], { type: 'audio/wav' }), 'contract-large-pulse.wav');
  const largeUpload = await fetchJson('/api/audio_pulse_data_upload', { method: 'POST', body: largeForm });
  assert.equal(largeUpload.response.status, 200);
  assert.equal(largeUpload.json.status, 'success');
  const deleteRaw = await fetchText('/api/audio_pulse_data_delete', formRequest({ preset: 'contract-large-pulse.wav' }));
  assert.equal(parseJsonSuffix(deleteRaw.text).status, 'success');

  // 20MiB を1バイトでも超える IR は保存せず 413 で断る。
  const tooLargeForm = new FormData();
  tooLargeForm.append('impulseResponse', new Blob([Buffer.alloc(20 * 1024 * 1024 + 1)], { type: 'audio/wav' }), 'contract-too-large-pulse.wav');
  const tooLargeUpload = await fetchText('/api/audio_pulse_data_upload', { method: 'POST', body: tooLargeForm });
  assert.equal(tooLargeUpload.response.status, 413);
  assert.equal(JSON.parse(tooLargeUpload.text).status, 'error');
  const { json: pulseList } = await fetchJson('/api/audio_pulse_data_list');
  assert.equal(pulseList.includes('contract-too-large-pulse.wav'), false);
});

test('sound_equalizer_preset.json returns named presets with numeric band values', async () => {
  const { response, json } = await fetchJson('/api//sound_equalizer_preset.json');
  assertJsonContentType(response);
  assert.ok(Object.hasOwn(json, 'Flat'));
  for (const [presetName, bands] of Object.entries(json)) {
    assert.equal(typeof presetName, 'string');
    assert.ok(presetName.length > 0);
    assert.ok(Array.isArray(bands), `${presetName} should be an array`);
    assert.ok(bands.length > 0, `${presetName} should have at least one band`);
    for (const band of bands) {
      assert.equal(typeof band.hz, 'number');
      assert.ok(band.hz > 0);
      assert.ok(band.hz <= 24000);
      assert.equal(typeof band.gain, 'number');
      assert.ok(band.gain >= -100);
      assert.ok(band.gain <= 100);
    }
  }
});

test('album_art returns album art and blank fallback as PNG', async () => {
  if (!IS_FIXTURE) {
    return;
  }

  const found = await fetch(`${BASE_URL}/img/album_art?media_hash=${encodeHash(fixtureHash('album1'))}`);
  const foundBuffer = Buffer.from(await found.arrayBuffer());
  assert.equal(found.status, 200);
  assertPngResponse(found, foundBuffer);

  const noParam = await fetch(`${BASE_URL}/img/album_art`);
  const noParamBuffer = Buffer.from(await noParam.arrayBuffer());
  assert.equal(noParam.status, 200);
  assertPngResponse(noParam, noParamBuffer);

  const noArt = await fetch(`${BASE_URL}/img/album_art?media_hash=${encodeHash(fixtureHash('album2'))}`);
  const noArtBuffer = Buffer.from(await noArt.arrayBuffer());
  assert.equal(noArt.status, 200);
  assertPngResponse(noArt, noArtBuffer);
});

test('playlist_art returns playlist art and blank fallback as PNG', async () => {
  if (!IS_FIXTURE) {
    return;
  }

  const found = await fetch(`${BASE_URL}/img/playlist_art?playlist=fixture-list`);
  const foundBuffer = Buffer.from(await found.arrayBuffer());
  assert.equal(found.status, 200);
  assertPngResponse(found, foundBuffer);

  const missing = await fetch(`${BASE_URL}/img/playlist_art?playlist=missing-list`);
  const missingBuffer = Buffer.from(await missing.arrayBuffer());
  assert.equal(missing.status, 200);
  assertPngResponse(missing, missingBuffer);
});

test('fontisto endpoint returns font bytes', async () => {
  const response = await fetch(`${BASE_URL}/img/fontisto`);
  const buffer = Buffer.from(await response.arrayBuffer());
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') || '', /font\/ttf|application\/octet-stream/i);
  assert.ok(buffer.length > 1000);
});

test('sound stream supports byte-range boundary requests for a discovered sound', async () => {
  const { playableSound } = await getFixture();
  const path = `${BASE_URL}/sound_create/sound?media_hash=${encodeHash(playableSound.sound_hash)}`;

  const firstByte = await fetch(path, { headers: { Range: 'bytes=0-0' } });
  const firstBuffer = Buffer.from(await firstByte.arrayBuffer());
  assert.equal(firstByte.status, 206);
  assert.match(firstByte.headers.get('content-type') || '', /^audio\//);
  assert.equal(firstByte.headers.get('accept-ranges'), 'bytes');
  assert.equal(firstByte.headers.get('content-length'), '1');
  assert.equal(firstBuffer.length, 1);

  const secondByte = await fetch(path, { headers: { Range: 'bytes=1-1' } });
  const secondBuffer = Buffer.from(await secondByte.arrayBuffer());
  assert.equal(secondByte.status, 206);
  assert.match(secondByte.headers.get('content-range') || '', /^bytes 1-1\/\d+$/);
  assert.equal(secondByte.headers.get('content-length'), '1');
  assert.equal(secondBuffer.length, 1);
});

test('sound stream returns 404 when media_hash is omitted', async () => {
  const response = await fetch(`${BASE_URL}/sound_create/sound`);
  assert.equal(response.status, 404);
});

test('sound stream malformed media_hash preserves the current API fatal-error response', async () => {
  const response = await fetch(`${BASE_URL}/sound_create/sound?media_hash=not-a-real-sound`);
  const text = await response.text();
  assert.ok([200, 500].includes(response.status));
});

test('sound_regist reports scan failures and returns current count for successful single-sound refresh', async () => {
  if (!IS_FIXTURE) {
    return;
  }

  const fullScan = await fetchJson('/api/sound_regist');
  assert.deepEqual(fullScan.json, { count: 8, failedCount: 0, failures: [] });

  const single = await fetchJson(`/api/sound_regist?soundhash=${encodeHash(fixtureHash('h01'))}`);
  assert.deepEqual(single.json, { count: 8 });

  const missingHash = 'f'.repeat(40);
  const missing = await fetchText(`/api/sound_regist?soundhash=${encodeURIComponent(compressedHash(missingHash))}`);
  assert.equal(missing.response.status, 404);
  assert.deepEqual(JSON.parse(missing.text).failure, {
    target: missingHash,
    reason: 'Sound not found.',
    code: 'SOUND_NOT_FOUND',
  });
});

test('registration failure API serves bounded Step1 and Step2 pages from the deployed database', async () => {
  const { json: all } = await fetchJson('/api/registration_failures?step=all&limit=2&offset=0');
  assert.equal(Number.isInteger(all.counts.step1), true);
  assert.equal(Number.isInteger(all.counts.step2), true);
  assert.equal(all.total, all.counts.step1 + all.counts.step2);
  assert.ok(Array.isArray(all.failures));
  assert.ok(all.failures.length <= 2);
  for (const failure of all.failures) {
    assert.ok([1, 2].includes(failure.step));
    assert.equal(typeof failure.target, 'string');
    assert.equal(typeof failure.reason, 'string');
  }
  const { json: step1 } = await fetchJson('/api/registration_failures?step=step1&limit=2&offset=0');
  assert.equal(step1.total, step1.counts.step1);
  assert.ok(step1.failures.every((failure) => failure.step === 1));
  const invalid = await fetch(`${BASE_URL}/api/registration_failures?limit=51`);
  assert.equal(invalid.status, 400);
});

test('unanalysed sound API explains the Analysis/Sound Count gap with bounded DB rows', async () => {
  const { json: site } = await fetchJson('/api/site_status');
  const { json: firstPage } = await fetchJson('/api/unanalysed_sounds?limit=1&offset=0');
  assert.ok(Number.isInteger(firstPage.total) && firstPage.total >= 0);
  assert.equal(firstPage.sounds.length, Math.min(1, firstPage.total));
  for (const sound of firstPage.sounds) {
    assert.equal(typeof sound.hash, 'string');
    assert.equal(typeof sound.title, 'string');
    assert.equal(typeof sound.path, 'string');
  }
  if (IS_FIXTURE) {
    assert.equal(firstPage.total, site.regist_data_count.sound - site.regist_data_count.analysis_sound);
    assert.equal(firstPage.total, 2);
    const { json: secondPage } = await fetchJson('/api/unanalysed_sounds?limit=1&offset=1');
    assert.deepEqual([firstPage.sounds[0].title, secondPage.sounds[0].title], ['No Album Song', 'Alpha Track Ten']);
    const { json: byTitle } = await fetchJson('/api/unanalysed_sounds?search=No%20Album');
    assert.deepEqual(byTitle.sounds.map((sound) => sound.title), ['No Album Song']);
    const { json: byPath } = await fetchJson('/api/unanalysed_sounds?search=track-03');
    assert.deepEqual(byPath.sounds.map((sound) => sound.title), ['Alpha Track Ten']);
    const { json: literalPercent } = await fetchJson('/api/unanalysed_sounds?search=%25');
    assert.equal(literalPercent.total, 0);
  }
  const { json: countOnly } = await fetchJson('/api/unanalysed_sounds?limit=0');
  assert.equal(countOnly.total, firstPage.total);
  assert.deepEqual(countOnly.sounds, []);
  assert.equal((await fetch(`${BASE_URL}/api/unanalysed_sounds?limit=51`)).status, 400);
});

test('websocket sends status on open and does not relay client messages', { timeout: 10000 }, async () => {
  const first = new WebSocket(WS_URL);
  const second = new WebSocket(WS_URL);
  const firstMessages = [];
  const secondMessages = [];

  try {
    first.on('message', (data) => firstMessages.push(JSON.parse(data.toString())));
    second.on('message', (data) => secondMessages.push(JSON.parse(data.toString())));

    await Promise.all([waitForOpen(first), waitForOpen(second)]);
    await waitFor(() => firstMessages.length > 0 && secondMessages.length > 0);

    assertStatusEnvelope(firstMessages[0]);
    assertStatusEnvelope(secondMessages[0]);

    // #543: 件数やロックの変化はサーバーが通知するため、画面から届いたメッセージは中継しない。
    first.send(JSON.stringify({ contractTest: true, boundary: 'no-relay', time: Date.now() }));
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(secondMessages.some((item) => item.context && Object.hasOwn(item.context, 'message')), false);
    assert.equal(first.readyState, WebSocket.OPEN, 'a small message does not close the connection');
  } finally {
    first.close();
    second.close();
  }
});

test('websocket refuses a page from another site', { timeout: 10000 }, async () => {
  const socket = new WebSocket(WS_URL, { origin: 'http://soundowl-other-site.test' });
  const status = await new Promise((resolve, reject) => {
    socket.once('unexpected-response', (_request, response) => resolve(response.statusCode));
    socket.once('open', () => reject(new Error('a page from another site should not connect')));
    // 403 は unexpected-response で受け取る。それ以外の接続失敗は元のエラーのまま失敗させる。
    socket.once('error', reject);
  });
  assert.equal(status, 403);
});

test('websocket sends no periodic status and sends a changed status when the settings change', { timeout: 20000 }, async () => {
  if (!IS_FIXTURE) {
    return;
  }

  const socket = new WebSocket(WS_URL);
  const messages = [];

  try {
    socket.on('message', (data) => messages.push(JSON.parse(data.toString())));
    await waitForOpen(socket);
    await waitFor(() => messages.length > 0);
    assertStatusEnvelope(messages[0]);

    // 一定間隔では送らない（以前の既定は5秒ごと）。解析が動いていれば変わった状態は届くが、同じ状態は続けて届かない。
    await new Promise((resolve) => setTimeout(resolve, 6000));
    for (let index = 1; index < messages.length; index += 1) {
      assert.notDeepEqual(messages[index].context, messages[index - 1].context, 'an unchanged status is not sent again');
    }
    const sentBeforeUpdate = messages.length;

    // 再接続の設定を変えると、変わった状態がすぐ届く。
    const { json: current } = await fetchJson('/api/get_setting');
    const retryCount = String(current.websocket_retry_count) === '9' ? '8' : '9';
    const update = await fetchText('/api/update_setting', formRequest({
      db_ip_address: 'soundowl-db',
      db_name: 'sound',
      db_user: 'root',
      db_pass: 'sound',
      redis_ip_address: 'soundowl-redis',
      sound_directory: '/music',
      exclusionPaths: 'NONE',
      websocket_retry_count: retryCount,
      websocket_retry_interval: '4321',
    }));
    assert.equal(update.response.status, 200);
    await waitFor(() => messages.slice(sentBeforeUpdate).some((message) => String(message.context.websocket.retry_count) === retryCount));
    for (const message of messages.slice(sentBeforeUpdate)) assertStatusEnvelope(message);
  } finally {
    socket.close();
  }
});

test('setup_database_table asks for confirmation and keeps data when the database has rows', async () => {
  if (!IS_FIXTURE) {
    return;
  }

  const { json: before } = await fetchJson('/api/sound_addtime_list');
  assert.ok(before.length > 0, 'fixture data should be present before setup');
  const { response, json } = await fetchJson('/api/setup_database_table', { method: 'POST' });
  assertJsonContentType(response);
  assert.equal(json.status, 'confirm_required');
  const { json: after } = await fetchJson('/api/sound_addtime_list');
  assert.equal(after.length, before.length);

  const getResponse = await fetch(`${BASE_URL}/api/setup_database_table`);
  assert.equal(getResponse.status, 405);
});

test('setup_database_table recreates schema successfully after confirmation in fixture environment', async () => {
  if (!IS_FIXTURE) {
    return;
  }

  // The confirmation names the DB it was shown for; a bare confirmation is asked again.
  const { json: asked } = await fetchJson('/api/setup_database_table', formRequest({ confirm_rebuild: '1' }));
  assert.equal(asked.status, 'confirm_required');
  assert.equal(typeof asked.database_id, 'string');
  const { response, json } = await fetchJson('/api/setup_database_table', formRequest({
    confirm_rebuild: '1',
    confirm_database: asked.database_id,
  }));
  assertJsonContentType(response);
  assert.deepEqual(json, { status: 'success' });
});

test('update_setting rewrites settings.json with posted values', async () => {
  if (!IS_FIXTURE) {
    return;
  }

  const update = await fetchText('/api/update_setting', formRequest({
    db_ip_address: 'soundowl-db',
    db_name: 'sound',
    db_user: 'root',
    db_pass: 'sound',
    redis_ip_address: 'soundowl-redis',
    sound_directory: '/music',
    exclusionPaths: 'NONE',
    websocket_retry_count: '9',
    websocket_retry_interval: '4321',
  }));
  assert.equal(update.response.status, 200);
  assert.equal(update.text, '');

  const setting = await fetchJson('/api/get_setting');
  assert.equal(setting.json.websocket_retry_count, '9');
  assert.equal(setting.json.websocket_retry_interval, '4321');
  assert.equal(setting.json.effective_sound_directory, '/music');
  assert.equal(setting.json.sound_directory_source, 'settings');
  assert.deepEqual(setting.json.exclusionPaths, ['NONE']);
});

test('update_setting switches the running backend to the DB fields saved on the settings page', async () => {
  if (!IS_FIXTURE) {
    return;
  }
  const fields = {
    redis_ip_address: 'soundowl-redis',
    sound_directory: '/music',
    exclusionPaths: 'NONE',
    websocket_retry_count: '9',
    websocket_retry_interval: '4321',
  };
  const before = (await fetchJson('/api/site_status')).json.regist_data_count.sound;
  try {
    // The MariaDB image creates the sound user with full rights on the sound database.
    // Analysis jobs queued by earlier registration tests keep the DB from switching until the worker finishes them.
    const switched = await updateSettingWhenIdle({
      ...fields, db_ip_address: 'soundowl-db', db_name: 'sound', db_user: 'sound', db_pass: 'sound',
    });
    assert.equal(switched.response.status, 200, switched.text);
    const setting = (await fetchJson('/api/get_setting')).json;
    assert.equal(setting.db_user, 'sound');
    assert.equal(setting.db_source, 'settings');
    assert.equal((await fetchJson('/api/site_status')).json.regist_data_count.sound, before);

    const refused = await fetchText('/api/update_setting', formRequest({
      ...fields, db_ip_address: 'unreachable.invalid', db_name: 'sound', db_user: 'sound', db_pass: 'sound',
    }));
    assert.equal(refused.response.status, 400);
    assert.equal(JSON.parse(refused.text).status, 'error');
    assert.equal((await fetchJson('/api/get_setting')).json.db_ip_address, 'soundowl-db');
    assert.equal((await fetchJson('/api/site_status')).json.regist_data_count.sound, before);
  } finally {
    // Later steps reset the schema, which needs the root user.
    const restored = await updateSettingWhenIdle({
      ...fields, db_ip_address: 'soundowl-db', db_name: 'sound', db_user: 'root', db_pass: 'sound',
    });
    assert.equal(restored.response.status, 200, restored.text);
  }
  assert.equal((await fetchJson('/api/get_setting')).json.db_user, 'root');
});

/** Save settings, retrying while the backend refuses a DB change because registration or analysis is still running. */
async function updateSettingWhenIdle(data, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await fetchText('/api/update_setting', formRequest(data));
    if (result.response.status !== 409 || Date.now() >= deadline) {
      return result;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

function waitForOpen(socket) {
  return new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
}

function waitFor(predicate, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
        return;
      }
      if (Date.now() - startedAt > timeoutMs) {
        clearInterval(timer);
        reject(new Error('Timed out waiting for condition'));
      }
    }, 50);
  });
}

function assertStatusEnvelope(message) {
  assert.equal(typeof message.time, 'number');
  assertStatusContext(message.context);
}

function assertStatusContext(context) {
  assert.equal(typeof context.regist_status, 'boolean');
  assert.equal(typeof context.regist_status_step1, 'boolean');
  assert.equal(typeof context.regist_status_step2, 'boolean');
  assert.equal(typeof context.regist_data_count, 'object');
  assert.equal(typeof context.regist_data_count.sound, 'number');
  assert.equal(typeof context.regist_data_count.artist, 'number');
  assert.equal(typeof context.regist_data_count.album, 'number');
  assert.equal(typeof context.regist_data_count.analysis_sound, 'number');
  assert.ok(context.regist_data_count.sound >= 0);
  assert.ok(context.regist_data_count.artist >= 0);
  assert.ok(context.regist_data_count.album >= 0);
  assert.ok(context.regist_data_count.analysis_sound >= 0);
  assert.equal(typeof context.websocket, 'object');
  assert.ok(Object.hasOwn(context.websocket, 'retry_count'));
  assert.ok(Object.hasOwn(context.websocket, 'retry_interval'));
  assert.ok(numberValue(context.websocket.retry_count, 'websocket.retry_count') >= 0);
  assert.ok(numberValue(context.websocket.retry_interval, 'websocket.retry_interval') >= 0);
  if (IS_FIXTURE) {
    assert.equal(context.regist_data_count.sound, 8);
    assert.equal(context.regist_data_count.artist, 4);
    assert.equal(context.regist_data_count.album, 3);
    assert.equal(context.regist_data_count.analysis_sound, 6);
  }
}


