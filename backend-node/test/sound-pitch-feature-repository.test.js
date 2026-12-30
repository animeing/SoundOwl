import assert from 'node:assert/strict';
import { ArtistRepository } from '../src/db/repositories/artistRepository.js';
import { SoundCatalogRepository } from '../src/db/repositories/soundCatalogRepository.js';
import { SoundOwlRepository } from '../src/db/soundOwlRepository.js';

/** 投げられた SQL と値を記録し、SELECT には rows を返す DB の代役。 */
function recordingDb(rows = []) {
  const queries = [];
  return {
    queries,
    query: async (sql, params) => {
      queries.push([sql, params]);
      return [sql.startsWith('SELECT') ? rows : []];
    },
  };
}

const SELECT_PITCHES = 'SELECT vocal_pitch FROM sound_link WHERE artist_id = ? AND vocal_pitch > 0 ORDER BY vocal_pitch';
const UPDATE_ARTIST = 'UPDATE artist SET vocal_pitch = ? WHERE artist_id = ?';

test('updatePitchFeatures: sound_hash・調・歌の高さ → その曲の music_key と vocal_pitch だけを更新する', async () => {
  const db = recordingDb();
  await new SoundCatalogRepository(db).updatePitchFeatures('h', 21, 64.3);
  assert.deepEqual(db.queries, [['UPDATE sound_link SET music_key = ?, vocal_pitch = ? WHERE sound_hash = ?', [21, 64.3, 'h']]]);
});

test('ArtistRepository.refreshVocalPitch: 曲の歌の高さ（0 と NULL を除く）が奇数件 → 真ん中の値を保存する', async () => {
  // MariaDB の decimal は文字列で届く。
  const db = recordingDb([{ vocal_pitch: '55.0' }, { vocal_pitch: '60.2' }, { vocal_pitch: '71.4' }]);
  assert.equal(await new ArtistRepository(db).refreshVocalPitch('a'), 60.2);
  assert.deepEqual(db.queries, [[SELECT_PITCHES, ['a']], [UPDATE_ARTIST, [60.2, 'a']]]);
});

test('ArtistRepository.refreshVocalPitch: 偶数件 → 真ん中の2つの平均を小数第1位に丸める。曲が無い → NULL にする', async () => {
  const even = recordingDb([{ vocal_pitch: '60.0' }, { vocal_pitch: '61.3' }]);
  assert.equal(await new ArtistRepository(even).refreshVocalPitch('a'), 60.7);
  assert.deepEqual(even.queries[1], [UPDATE_ARTIST, [60.7, 'a']]);
  const none = recordingDb([]);
  assert.equal(await new ArtistRepository(none).refreshVocalPitch('a'), null);
  assert.deepEqual(none.queries[1], [UPDATE_ARTIST, [null, 'a']]);
});

test('SoundOwlRepository: updatePitchFeatures と refreshArtistVocalPitch を曲カタログ・アーティストへ同じ引数で渡す', async () => {
  const db = recordingDb([{ vocal_pitch: '62.0' }]);
  const repository = new SoundOwlRepository(db);
  await repository.updatePitchFeatures('h', -1, 0);
  assert.equal(await repository.refreshArtistVocalPitch('a'), 62);
  assert.deepEqual(db.queries, [
    ['UPDATE sound_link SET music_key = ?, vocal_pitch = ? WHERE sound_hash = ?', [-1, 0, 'h']],
    [SELECT_PITCHES, ['a']],
    [UPDATE_ARTIST, [62, 'a']],
  ]);
});

test('upsertSound: 登録済みの曲を再登録 → 計測済みの music_key・vocal_pitch は上書きしない', async () => {
  const db = recordingDb();
  const repository = new SoundCatalogRepository(db);
  repository.findSoundByHash = async () => ({ sound_hash: 'h', play_count: 3, loudness_target: '-9.00', music_key: 21, vocal_pitch: '64.0' });
  await repository.upsertSound({ sound_hash: 'h', title: 't', data_link: '/music/a.mp3' });
  const [sql] = db.queries[0];
  assert.match(sql, /^UPDATE sound_link/);
  assert.doesNotMatch(sql, /music_key|vocal_pitch/);
});

const SELECT_SONG_PITCHES = 'SELECT artist_id, vocal_pitch FROM sound_link WHERE artist_id IS NOT NULL AND vocal_pitch > 0 ORDER BY artist_id, vocal_pitch';
const SELECT_ARTISTS = 'SELECT artist_id, vocal_pitch FROM artist';

/** 曲の歌の高さとアーティストの行を SQL ごとに返し、投げられた SQL を記録する DB の代役。 */
function staleDb(songs, artists) {
  const queries = [];
  return {
    queries,
    query: async (sql, params) => {
      queries.push([sql, params]);
      if (sql === SELECT_SONG_PITCHES) return [songs];
      if (sql === SELECT_ARTISTS) return [artists];
      return [[]];
    },
  };
}

test('ArtistRepository.refreshStaleVocalPitches: 曲の中央値と食い違うアーティストだけを更新する（古い値・NULL のまま・曲が無くなった）', async () => {
  const db = staleDb(
    [{ artist_id: 'a', vocal_pitch: '60.0' }, { artist_id: 'a', vocal_pitch: '62.0' }, { artist_id: 'b', vocal_pitch: '64.0' }],
    [
      { artist_id: 'a', vocal_pitch: '61.0' }, // 中央値どおり → 更新しない
      { artist_id: 'b', vocal_pitch: null }, // 曲を保存した後の集計が失敗した → 64.0 にする
      { artist_id: 'c', vocal_pitch: '70.0' }, // 数える曲が無い → NULL にする
      { artist_id: 'd', vocal_pitch: null }, // 数える曲が無く NULL のまま → 更新しない
    ],
  );
  assert.deepEqual(await new ArtistRepository(db).refreshStaleVocalPitches(), ['b', 'c']);
  assert.deepEqual(db.queries, [
    [SELECT_SONG_PITCHES, []],
    [SELECT_ARTISTS, []],
    [UPDATE_ARTIST, [64, 'b']],
    [UPDATE_ARTIST, [null, 'c']],
  ]);
});

test('SoundOwlRepository.refreshStaleArtistVocalPitches: アーティストの集計へそのまま渡す', async () => {
  const db = staleDb([], [{ artist_id: 'c', vocal_pitch: '70.0' }]);
  assert.deepEqual(await new SoundOwlRepository(db).refreshStaleArtistVocalPitches(), ['c']);
});
