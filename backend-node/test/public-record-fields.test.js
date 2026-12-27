import assert from 'node:assert/strict';
import { compressHash } from '../src/utils/hash.js';
import {
  HISTORY_RECORD_FIELDS,
  PLAYLIST_SOUND_RECORD_FIELDS,
  SOUND_RECORD_FIELDS,
  mapHistoryRecord,
  mapPlaylistSummaryRecord,
  mapPlaylistSoundRecord,
  mapSoundRecord,
  mimeFromPath,
  queryRows,
} from '../src/db/repositories/common.js';

// 公開する項目の期待値は、実装の一覧を使わずに書く。一覧から項目を消すと、ここで気付けるようにするため。
const EXPECTED_SOUND_FIELDS = [
  'sound_hash', 'add_time', 'title', 'genre', 'lyrics', 'album_hash', 'album_title',
  'artist_id', 'artist_name', 'track_no', 'play_count', 'loudness_target', 'bpm',
];
const EXPECTED_HISTORY_FIELDS = [
  'id', 'sound_hash', 'play_date', 'title', 'genre', 'lyrics', 'album_hash', 'album_title',
  'artist_id', 'artist_name', 'track_no', 'play_count', 'loudness_target',
];
const EXPECTED_PLAYLIST_SOUND_FIELDS = [
  'play_list', 'sound_point', 'sound_hash', 'title', 'genre', 'lyrics', 'album_hash', 'album_title',
  'artist_id', 'artist_name', 'track_no', 'play_count',
];

// #480: DB の行を展開せず、公開する列だけを曲・履歴・プレイリストの応答に写すことを確かめる。

const SOUND_HASH = '0123456789012345678901234567890123456789';
const ALBUM_HASH = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const ARTIST_ID = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const ADDED = new Date(2026, 11, 25, 9, 8, 7);

/** sound_link の全列に、内部の列と DB に後から足した列を加えた行。 */
const soundRow = () => ({
  sound_hash: SOUND_HASH,
  add_time: ADDED,
  title: 'Track',
  genre: 'Rock',
  lyrics: 'a\r\nb',
  album_hash: ALBUM_HASH,
  album_title: 'Album',
  artist_id: ARTIST_ID,
  artist_name: 'Artist',
  track_no: '3',
  play_count: 2,
  data_link: '/music/private/track.flac',
  loudness_target: '-14.00',
  bpm: '120.0',
  future_internal_column: 'secret',
});

test('mapSoundRecord returns exactly the public sound fields and the album object', () => {
  const record = mapSoundRecord(soundRow());
  assert.deepEqual(Object.keys(record), [...EXPECTED_SOUND_FIELDS, 'album']);
  assert.equal(record.sound_hash, compressHash(SOUND_HASH));
  assert.equal(record.album_hash, compressHash(ALBUM_HASH));
  assert.equal(record.artist_id, compressHash(ARTIST_ID));
  assert.equal(record.add_time, '2026-12-25 09:08:07');
  assert.equal(record.lyrics, 'a\nb');
  assert.deepEqual(record.album, { album_hash: compressHash(ALBUM_HASH), album_title: 'Album' });
});

test('mapSoundRecord keeps null hashes and text dates, and does not add missing columns', () => {
  const record = mapSoundRecord({ sound_hash: SOUND_HASH, album_hash: null, artist_id: null, add_time: '2026-01-02 03:04:05', lyrics: null });
  assert.deepEqual(Object.keys(record), ['sound_hash', 'add_time', 'lyrics', 'album_hash', 'artist_id', 'album']);
  assert.equal(record.album_hash, null);
  assert.equal(record.artist_id, null);
  assert.equal(record.add_time, '2026-01-02 03:04:05');
  assert.equal(record.lyrics, null);
  assert.deepEqual(record.album, { album_hash: null, album_title: null });
});

test('mapHistoryRecord returns only the public history fields', () => {
  const played = new Date(2026, 11, 24, 23, 59, 0);
  const record = mapHistoryRecord({ ...soundRow(), id: 7, play_date: played });
  assert.deepEqual(Object.keys(record), EXPECTED_HISTORY_FIELDS);
  assert.equal(record.play_date, '2026-12-24 23:59:00');
  assert.equal(record.sound_hash, compressHash(SOUND_HASH));
  assert.equal(record.id, 7);
});

test('mapPlaylistSoundRecord returns only the public playlist fields', () => {
  const record = mapPlaylistSoundRecord({ ...soundRow(), play_list: 'Mix', sound_point: 0 });
  assert.deepEqual(Object.keys(record), EXPECTED_PLAYLIST_SOUND_FIELDS);
  assert.equal(record.play_list, 'Mix');
  assert.equal(record.sound_point, 0);
  assert.equal(record.album_hash, compressHash(ALBUM_HASH));
});

test('no public field list includes the server-side path', () => {
  for (const fields of [SOUND_RECORD_FIELDS, HISTORY_RECORD_FIELDS, PLAYLIST_SOUND_RECORD_FIELDS]) {
    assert.equal(fields.includes('data_link'), false);
  }
});

// 同じファイルの他の小さな関数も、網羅率の確認対象に含めるためここで確かめる。
test('queryRows returns the rows from a mysql2 result and from a fake that returns rows directly', async () => {
  const rows = [{ a: 1 }];
  assert.equal(await queryRows({ query: async () => [rows, []] }, 'SELECT 1'), rows);
  assert.equal(await queryRows({ query: async () => rows }, 'SELECT 1'), rows);
  const okPacket = { affectedRows: 1 };
  assert.equal(await queryRows({ query: async () => okPacket }, 'UPDATE t SET a = 1'), okPacket);
});

test('mimeFromPath maps known audio extensions and falls back for others', () => {
  assert.equal(mimeFromPath('/m/a.WAV'), 'audio/wav');
  assert.equal(mimeFromPath('/m/a.mp3'), 'audio/mpeg');
  assert.equal(mimeFromPath('/m/a.m4a'), 'audio/mp4');
  assert.equal(mimeFromPath('/m/a.ogg'), 'audio/ogg');
  assert.equal(mimeFromPath('/m/a.flac'), 'audio/flac');
  assert.equal(mimeFromPath('/m/a.ape'), 'audio/ape');
  assert.equal(mimeFromPath('/m/a.txt'), 'audio/octet-stream');
  assert.equal(mimeFromPath(undefined), 'audio/octet-stream');
});

test('a row without hash or date columns is copied without adding them', () => {
  assert.deepEqual(mapPlaylistSoundRecord({ play_list: 'Mix', sound_point: 1, data_link: '/m/a.flac' }), { play_list: 'Mix', sound_point: 1 });
});

test('a playlist name record keeps only the name and the sound count as a number (#586)', () => {
  assert.deepEqual(mapPlaylistSummaryRecord({ play_list: 'R&B', sound_count: '12', update_datetime: '2026-12-26', art: 'binary' }), {
    play_list: 'R&B',
    sound_count: 12,
  });
  assert.deepEqual(mapPlaylistSummaryRecord({ play_list: 'empty', sound_count: 0 }), { play_list: 'empty', sound_count: 0 });
});
