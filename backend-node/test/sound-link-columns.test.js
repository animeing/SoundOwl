import assert from 'node:assert/strict';
import {
  BPM_COLUMN,
  BPM_COLUMN_DDL,
  BPM_VERSION_COLUMN,
  BPM_VERSION_COLUMN_DDL,
  ensureSoundLinkBpmColumn,
  ensureSoundLinkBpmVersionColumn,
} from '../src/db/soundLinkColumns.js';

/** information_schema の答えと ALTER の結果を決めて、投げられた SQL を記録する DB の代役。 */
function fakeDb({ tableExists = true, columnExists = false, alterError = null, column = BPM_COLUMN, ddl = BPM_COLUMN_DDL } = {}) {
  const queries = [];
  return {
    queries,
    async query(sql, params) {
      queries.push(sql);
      if (sql.includes('information_schema.TABLES')) return [[{ count: tableExists ? 1 : 0 }]];
      if (sql.includes('information_schema.COLUMNS')) {
        assert.deepEqual(params, [column]);
        return [[{ count: columnExists ? 1 : 0 }]];
      }
      if (sql === ddl) {
        if (alterError) throw alterError;
        return [[]];
      }
      assert.fail('Unexpected query: ' + sql);
    },
  };
}

test('ensureSoundLinkBpmColumn: bpm 列の無い既存 DB → 既定 NULL（未計測）の decimal(5,1) 列を足して true を返す', async () => {
  const db = fakeDb();
  assert.equal(await ensureSoundLinkBpmColumn(db), true);
  assert.ok(db.queries.includes(BPM_COLUMN_DDL));
  // 既存の曲は NULL（未計測）で始まり、loudness_target の後ろに足す。
  assert.match(BPM_COLUMN_DDL, /ADD COLUMN `bpm` decimal\(5,1\) DEFAULT NULL AFTER `loudness_target`/);
});

test('ensureSoundLinkBpmColumn: bpm 列のある DB → ALTER せず false を返す', async () => {
  const db = fakeDb({ columnExists: true });
  assert.equal(await ensureSoundLinkBpmColumn(db), false);
  assert.ok(!db.queries.includes(BPM_COLUMN_DDL));
});

test('ensureSoundLinkBpmColumn: 初期設定前で sound_link の無い DB → 何もせず false を返す', async () => {
  const db = fakeDb({ tableExists: false });
  assert.equal(await ensureSoundLinkBpmColumn(db), false);
  assert.equal(db.queries.length, 1);
});

test('ensureSoundLinkBpmColumn: 別の backend が同時に列を足した（1060）→ false を返し、それ以外の失敗（1205）は例外にする', async () => {
  const duplicate = Object.assign(new Error('Duplicate column name'), { errno: 1060 });
  assert.equal(await ensureSoundLinkBpmColumn(fakeDb({ alterError: duplicate })), false);
  const other = Object.assign(new Error('lock wait timeout'), { errno: 1205 });
  await assert.rejects(ensureSoundLinkBpmColumn(fakeDb({ alterError: other })), /lock wait timeout/);
});

test('ensureSoundLinkBpmVersionColumn: bpm_version 列の無い既存 DB → bpm の後ろに既定 NULL の列を足して true、ある DB では false', async () => {
  const options = { column: BPM_VERSION_COLUMN, ddl: BPM_VERSION_COLUMN_DDL };
  const db = fakeDb(options);
  assert.equal(await ensureSoundLinkBpmVersionColumn(db), true);
  assert.ok(db.queries.includes(BPM_VERSION_COLUMN_DDL));
  // 既存の曲は NULL（最初の方式で測ったか、未計測）で始まる。
  assert.match(BPM_VERSION_COLUMN_DDL, /ADD COLUMN `bpm_version` tinyint unsigned DEFAULT NULL AFTER `bpm`/);
  const existing = fakeDb({ ...options, columnExists: true });
  assert.equal(await ensureSoundLinkBpmVersionColumn(existing), false);
  assert.ok(!existing.queries.includes(BPM_VERSION_COLUMN_DDL));
});
