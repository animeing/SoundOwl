import assert from 'node:assert/strict';
import { SoundCatalogRepository } from '../src/db/repositories/soundCatalogRepository.js';
import { SoundOwlRepository } from '../src/db/soundOwlRepository.js';

/** 投げられた SQL と値を記録する DB の代役。 */
function recordingDb() {
  const queries = [];
  return {
    queries,
    query: async (sql, params) => {
      queries.push([sql.replace(/\s+/g, ' '), params]);
      return [{ affectedRows: 1 }];
    },
  };
}

test('updateEnergyFeatures: sound_hash と3つの値 → その曲の onset_rate・loudness_range・brightness だけを更新する', async () => {
  const db = recordingDb();
  await new SoundCatalogRepository(db).updateEnergyFeatures('h', 5.25, 8.4, 0.412);
  assert.deepEqual(db.queries, [['UPDATE sound_link SET onset_rate = ?, loudness_range = ?, brightness = ? WHERE sound_hash = ?', [5.25, 8.4, 0.412, 'h']]]);
});

test('SoundOwlRepository: updateEnergyFeatures を曲カタログへ同じ引数で渡す', async () => {
  const db = recordingDb();
  await new SoundOwlRepository(db).updateEnergyFeatures('h', -1, -1, -1);
  assert.deepEqual(db.queries, [['UPDATE sound_link SET onset_rate = ?, loudness_range = ?, brightness = ? WHERE sound_hash = ?', [-1, -1, -1, 'h']]]);
});
