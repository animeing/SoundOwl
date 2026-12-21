import assert from 'node:assert/strict';
import { BPM_COLUMN, BPM_COLUMN_DDL, ensureSoundLinkBpmColumn } from '../src/db/soundLinkColumns.js';

/** information_schema の答えと ALTER の結果を決めて、投げられた SQL を記録する DB の代役。 */
function fakeDb({ tableExists = true, columnExists = false, alterError = null } = {}) {
  const queries = [];
  return {
    queries,
    async query(sql, params) {
      queries.push(sql);
      if (sql.includes('information_schema.TABLES')) return [[{ count: tableExists ? 1 : 0 }]];
      if (sql.includes('information_schema.COLUMNS')) {
        assert.deepEqual(params, [BPM_COLUMN]);
        return [[{ count: columnExists ? 1 : 0 }]];
      }
      if (sql === BPM_COLUMN_DDL) {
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
