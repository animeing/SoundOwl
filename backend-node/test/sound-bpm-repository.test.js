import assert from 'node:assert/strict';
import { SoundCatalogRepository } from '../src/db/repositories/soundCatalogRepository.js';
import { SoundOwlRepository } from '../src/db/soundOwlRepository.js';

/** 投げられた SQL と値を記録する DB の代役。 */
function recordingDb() {
  const queries = [];
  return { queries, query: async (sql, params) => { queries.push([sql, params]); return [[]]; } };
}

test('updateBpm: sound_hash・BPM・方式の版 → その曲の bpm と bpm_version だけを更新する SQL を実行する', async () => {
  const db = recordingDb();
  await new SoundCatalogRepository(db).updateBpm('h', 128, 2);
  assert.deepEqual(db.queries, [['UPDATE sound_link SET bpm = ?, bpm_version = ? WHERE sound_hash = ?', [128, 2, 'h']]]);
});

test('updateBpm: bpm_version 列の無い DB（1054）→ bpm だけを更新する。それ以外の失敗はそのまま投げる', async () => {
  const queries = [];
  const missingColumn = {
    query: async (sql, params) => {
      queries.push([sql, params]);
      if (sql.includes('bpm_version')) throw Object.assign(new Error("Unknown column 'bpm_version'"), { errno: 1054 });
      return [[]];
    },
  };
  await new SoundCatalogRepository(missingColumn).updateBpm('h', 0, 2);
  assert.deepEqual(queries.at(-1), ['UPDATE sound_link SET bpm = ? WHERE sound_hash = ?', [0, 'h']]);

  const lockTimeout = { query: async () => { throw Object.assign(new Error('lock wait timeout'), { errno: 1205 }); } };
  await assert.rejects(new SoundCatalogRepository(lockTimeout).updateBpm('h', 0, 2), /lock wait timeout/);
});

test('SoundOwlRepository.updateBpm: 曲カタログの updateBpm に同じ引数で渡す', async () => {
  const db = recordingDb();
  await new SoundOwlRepository(db).updateBpm('h', 0, 2);
  assert.deepEqual(db.queries, [['UPDATE sound_link SET bpm = ?, bpm_version = ? WHERE sound_hash = ?', [0, 2, 'h']]]);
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
