import assert from 'node:assert/strict';
import {
  ENERGY_FEATURE_COLUMNS,
  LAST_PLAY_DATE_BACKFILL,
  ensureEnergyFeatureColumns,
  ensureLastPlayDateColumn,
} from '../src/db/soundLinkColumns.js';

/** 表ごとの有無・列ごとの有無と SQL の結果を決めて、流した ALTER と UPDATE を記録する DB の代役。 */
function fakeDb({ missingTables = [], existingColumns = [], failingSql = null } = {}) {
  const executed = [];
  return {
    executed,
    async query(sql, params) {
      if (sql.includes('information_schema.TABLES')) {
        const table = sql.match(/TABLE_NAME = '([a-z_]+)'/)[1];
        return [[{ count: missingTables.includes(table) ? 0 : 1 }]];
      }
      if (sql.includes('information_schema.COLUMNS')) {
        const table = sql.match(/TABLE_NAME = '([a-z_]+)'/)[1];
        return [[{ count: existingColumns.includes(`${table}.${params[0]}`) ? 1 : 0 }]];
      }
      if (sql === failingSql) throw Object.assign(new Error('lock wait timeout'), { errno: 1205 });
      executed.push(sql);
      return [[]];
    },
  };
}

test('ensureEnergyFeatureColumns: 列の無い既存 DB → sound_link に onset_rate・loudness_range・brightness を既定 NULL で、この順に足す', async () => {
  const db = fakeDb();
  assert.deepEqual(await ensureEnergyFeatureColumns(db), ['sound_link.onset_rate', 'sound_link.loudness_range', 'sound_link.brightness']);
  assert.deepEqual(db.executed, [
    'ALTER TABLE sound_link ADD COLUMN `onset_rate` decimal(4,2) DEFAULT NULL AFTER `vocal_pitch`',
    'ALTER TABLE sound_link ADD COLUMN `loudness_range` decimal(4,1) DEFAULT NULL AFTER `onset_rate`',
    'ALTER TABLE sound_link ADD COLUMN `brightness` decimal(4,3) DEFAULT NULL AFTER `loudness_range`',
  ]);
  assert.equal(ENERGY_FEATURE_COLUMNS.length, 3);
});

test('ensureEnergyFeatureColumns: 一部の列がある DB → 無い列だけ足す。初期設定前（表なし）→ 何も足さない', async () => {
  const partial = fakeDb({ existingColumns: ['sound_link.onset_rate', 'sound_link.loudness_range'] });
  assert.deepEqual(await ensureEnergyFeatureColumns(partial), ['sound_link.brightness']);
  const empty = fakeDb({ missingTables: ['sound_link'] });
  assert.deepEqual(await ensureEnergyFeatureColumns(empty), []);
  assert.deepEqual(empty.executed, []);
});

test('ensureEnergyFeatureColumns: 1つ目の列を足せない → 残りも足さずに例外にする', async () => {
  const db = fakeDb({ failingSql: ENERGY_FEATURE_COLUMNS[0].ddl });
  await assert.rejects(ensureEnergyFeatureColumns(db), /lock wait timeout/);
  assert.deepEqual(db.executed, []);
});

test('ensureLastPlayDateColumn: 列の無い既存 DB → play_count の後に last_play_date を足し、残っている再生履歴の最後の日時を入れる', async () => {
  const db = fakeDb();
  assert.equal(await ensureLastPlayDateColumn(db), true);
  assert.deepEqual(db.executed, [
    'ALTER TABLE sound_link ADD COLUMN `last_play_date` datetime DEFAULT NULL AFTER `play_count`',
    LAST_PLAY_DATE_BACKFILL,
  ]);
  // 曲ごとの最後の再生日時を入れ、列を足した後に再生された（列の方が新しい）曲は変えない。
  assert.match(LAST_PLAY_DATE_BACKFILL, /MAX\(play_date\)/);
  assert.match(LAST_PLAY_DATE_BACKFILL, /WHERE s\.last_play_date IS NULL OR s\.last_play_date < h\.last_play_date/);
});

test('ensureLastPlayDateColumn: 列がある DB・初期設定前（表なし）→ 再生履歴を数え直さない。履歴を入れるのに失敗 → 例外にする（列は残る）', async () => {
  const existing = fakeDb({ existingColumns: ['sound_link.last_play_date'] });
  assert.equal(await ensureLastPlayDateColumn(existing), false);
  assert.deepEqual(existing.executed, []);
  const empty = fakeDb({ missingTables: ['sound_link'] });
  assert.equal(await ensureLastPlayDateColumn(empty), false);
  const failing = fakeDb({ failingSql: LAST_PLAY_DATE_BACKFILL });
  await assert.rejects(ensureLastPlayDateColumn(failing), /lock wait timeout/);
  assert.deepEqual(failing.executed, ['ALTER TABLE sound_link ADD COLUMN `last_play_date` datetime DEFAULT NULL AFTER `play_count`']);
});
