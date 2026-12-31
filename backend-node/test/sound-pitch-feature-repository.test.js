import assert from 'node:assert/strict';
import { ArtistRepository } from '../src/db/repositories/artistRepository.js';
import { SoundCatalogRepository } from '../src/db/repositories/soundCatalogRepository.js';
import { SoundOwlRepository } from '../src/db/soundOwlRepository.js';

/** 投げられた SQL と値を記録し、UPDATE には影響した行数を返す DB の代役。 */
function recordingDb(affectedRows = 0) {
  const queries = [];
  return {
    queries,
    query: async (sql, params) => {
      queries.push([sql.replace(/\s+/g, ' '), params]);
      return [{ affectedRows }];
    },
  };
}

// アーティストの曲の歌の高さ（0 と NULL を除く）の中央値。中央値の値そのもの（奇数・偶数・0件・0 と NULL を除く）は、
// MariaDB の MEDIAN を使うため結合テスト（integration/pitch-features.test.mjs）で確かめる。
const ARTIST_MEDIAN = '(SELECT DISTINCT ROUND(CAST(MEDIAN(s.vocal_pitch) OVER () AS DECIMAL(6,2)), 1) FROM sound_link s WHERE s.artist_id = a.artist_id AND s.vocal_pitch > 0)';

test('updatePitchFeatures: sound_hash・調・歌の高さ → その曲の music_key と vocal_pitch だけを更新する', async () => {
  const db = recordingDb();
  await new SoundCatalogRepository(db).updatePitchFeatures('h', 21, 64.3);
  assert.deepEqual(db.queries, [['UPDATE sound_link SET music_key = ?, vocal_pitch = ? WHERE sound_hash = ?', [21, 64.3, 'h']]]);
});

test('ArtistRepository.refreshVocalPitch: そのアーティストの曲を読むのと書くのを1つの UPDATE で行う', async () => {
  const db = recordingDb(1);
  assert.equal(await new ArtistRepository(db).refreshVocalPitch('a'), undefined);
  assert.deepEqual(db.queries, [[`UPDATE artist a SET a.vocal_pitch = ${ARTIST_MEDIAN} WHERE a.artist_id = ?`, ['a']]]);
});

test('ArtistRepository.refreshStaleVocalPitches: 中央値と食い違うアーティストだけを1つの UPDATE で直し、直した数を返す', async () => {
  const db = recordingDb(2);
  assert.equal(await new ArtistRepository(db).refreshStaleVocalPitches(), 2);
  assert.deepEqual(db.queries, [[`UPDATE artist a SET a.vocal_pitch = ${ARTIST_MEDIAN} WHERE NOT (a.vocal_pitch <=> ${ARTIST_MEDIAN})`, undefined]]);
});

test('SoundOwlRepository: updatePitchFeatures・refreshArtistVocalPitch・refreshStaleArtistVocalPitches を曲カタログ・アーティストへ同じ引数で渡す', async () => {
  const db = recordingDb(3);
  const repository = new SoundOwlRepository(db);
  await repository.updatePitchFeatures('h', -1, 0);
  await repository.refreshArtistVocalPitch('a');
  assert.equal(await repository.refreshStaleArtistVocalPitches(), 3);
  assert.deepEqual(db.queries.map(([sql, params]) => [sql.slice(0, 40), params]), [
    ['UPDATE sound_link SET music_key = ?, voc', [-1, 0, 'h']],
    ['UPDATE artist a SET a.vocal_pitch = (SEL', ['a']],
    ['UPDATE artist a SET a.vocal_pitch = (SEL', undefined],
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

