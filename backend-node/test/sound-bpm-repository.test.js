import assert from 'node:assert/strict';
import { SoundCatalogRepository } from '../src/db/repositories/soundCatalogRepository.js';
import { SoundOwlRepository } from '../src/db/soundOwlRepository.js';

/** 投げられた SQL と値を記録する DB の代役。 */
function recordingDb() {
  const queries = [];
  return { queries, query: async (sql, params) => { queries.push([sql, params]); return [[]]; } };
}

test('updateBpm stores the measured BPM of one sound', async () => {
  const db = recordingDb();
  await new SoundCatalogRepository(db).updateBpm('h', 128);
  assert.deepEqual(db.queries, [['UPDATE sound_link SET bpm = ? WHERE sound_hash = ?', [128, 'h']]]);
});

test('SoundOwlRepository passes BPM updates to the sound catalog', async () => {
  const db = recordingDb();
  await new SoundOwlRepository(db).updateBpm('h', 0);
  assert.deepEqual(db.queries, [['UPDATE sound_link SET bpm = ? WHERE sound_hash = ?', [0, 'h']]]);
});

test('re-registering a sound does not overwrite its measured BPM', async () => {
  const db = recordingDb();
  const repository = new SoundCatalogRepository(db);
  repository.findSoundByHash = async () => ({ sound_hash: 'h', play_count: 3, loudness_target: '-9.00', bpm: '128.0' });
  await repository.upsertSound({ sound_hash: 'h', title: 't', data_link: '/music/a.mp3' });
  const [sql] = db.queries[0];
  assert.match(sql, /^UPDATE sound_link/);
  assert.doesNotMatch(sql, /bpm/);
});
