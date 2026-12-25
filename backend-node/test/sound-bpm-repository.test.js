import assert from 'node:assert/strict';
import { SoundCatalogRepository } from '../src/db/repositories/soundCatalogRepository.js';
import { SoundOwlRepository } from '../src/db/soundOwlRepository.js';

/** 投げられた SQL と値を記録する DB の代役。 */
function recordingDb() {
  const queries = [];
  return { queries, query: async (sql, params) => { queries.push([sql, params]); return [[]]; } };
}

test('updateBpm: sound_hash と BPM → その曲の bpm だけを更新する SQL を実行する', async () => {
  const db = recordingDb();
  await new SoundCatalogRepository(db).updateBpm('h', 128);
  assert.deepEqual(db.queries, [['UPDATE sound_link SET bpm = ? WHERE sound_hash = ?', [128, 'h']]]);
});

test('SoundOwlRepository.updateBpm: 曲カタログの updateBpm に同じ引数で渡す', async () => {
  const db = recordingDb();
  await new SoundOwlRepository(db).updateBpm('h', 0);
  assert.deepEqual(db.queries, [['UPDATE sound_link SET bpm = ? WHERE sound_hash = ?', [0, 'h']]]);
});

test('upsertSound: 登録済みの曲を再登録 → 計測済みの bpm は上書きしない', async () => {
  const db = recordingDb();
  const repository = new SoundCatalogRepository(db);
  repository.findSoundByHash = async () => ({ sound_hash: 'h', play_count: 3, loudness_target: '-9.00', bpm: '128.0' });
  await repository.upsertSound({ sound_hash: 'h', title: 't', data_link: '/music/a.mp3' });
  const [sql] = db.queries[0];
  assert.match(sql, /^UPDATE sound_link/);
  assert.doesNotMatch(sql, /bpm/);
});
