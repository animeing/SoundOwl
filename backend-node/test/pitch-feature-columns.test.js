import assert from 'node:assert/strict';
import { PITCH_FEATURE_COLUMNS, ensurePitchFeatureColumns } from '../src/db/soundLinkColumns.js';

/** 表ごとの有無・列ごとの有無と ALTER の結果を決めて、流した ALTER を記録する DB の代役。 */
function fakeDb({ missingTables = [], existingColumns = [], failingDdl = null } = {}) {
  const altered = [];
  return {
    altered,
    async query(sql, params) {
      if (sql.includes('information_schema.TABLES')) {
        const table = sql.match(/TABLE_NAME = '([a-z_]+)'/)[1];
        return [[{ count: missingTables.includes(table) ? 0 : 1 }]];
      }
      if (sql.includes('information_schema.COLUMNS')) {
        const table = sql.match(/TABLE_NAME = '([a-z_]+)'/)[1];
        return [[{ count: existingColumns.includes(`${table}.${params[0]}`) ? 1 : 0 }]];
      }
      if (sql === failingDdl) throw Object.assign(new Error('lock wait timeout'), { errno: 1205 });
      altered.push(sql);
      return [[]];
    },
  };
}

test('ensurePitchFeatureColumns: 列の無い既存 DB → sound_link に music_key・vocal_pitch、artist に vocal_pitch を既定 NULL で足す', async () => {
  const db = fakeDb();
  assert.deepEqual(await ensurePitchFeatureColumns(db), ['sound_link.music_key', 'sound_link.vocal_pitch', 'artist.vocal_pitch']);
  assert.deepEqual(db.altered, [
    'ALTER TABLE sound_link ADD COLUMN `music_key` tinyint(4) DEFAULT NULL AFTER `bpm`',
    'ALTER TABLE sound_link ADD COLUMN `vocal_pitch` decimal(4,1) DEFAULT NULL AFTER `music_key`',
    'ALTER TABLE artist ADD COLUMN `vocal_pitch` decimal(4,1) DEFAULT NULL AFTER `artist_name`',
  ]);
  assert.equal(PITCH_FEATURE_COLUMNS.length, 3);
});

test('ensurePitchFeatureColumns: 一部の列がある DB → 無い列だけ足す。初期設定前（表なし）→ 何も足さない', async () => {
  const partial = fakeDb({ existingColumns: ['sound_link.music_key', 'sound_link.vocal_pitch'] });
  assert.deepEqual(await ensurePitchFeatureColumns(partial), ['artist.vocal_pitch']);
  const empty = fakeDb({ missingTables: ['sound_link', 'artist'] });
  assert.deepEqual(await ensurePitchFeatureColumns(empty), []);
  assert.deepEqual(empty.altered, []);
});

test('ensurePitchFeatureColumns: 1つ目の列を足せない → 残りも足さずに例外にする', async () => {
  const db = fakeDb({ failingDdl: PITCH_FEATURE_COLUMNS[0].ddl });
  await assert.rejects(ensurePitchFeatureColumns(db), /lock wait timeout/);
  assert.deepEqual(db.altered, []);
});
