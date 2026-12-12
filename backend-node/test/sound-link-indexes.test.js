import assert from 'node:assert/strict';
import { ensureSoundLinkAlbumIndex, ALBUM_HASH_INDEX_DDL } from '../src/db/soundLinkIndexes.js';

/** information_schema の答えと ALTER の結果を決めて、投げられた SQL を記録する DB の代役。 */
function fakeDb({ tableExists = true, indexExists = false, alterError = null } = {}) {
  const queries = [];
  return {
    queries,
    async query(sql, params) {
      queries.push(sql);
      if (sql.includes('information_schema.TABLES')) return [[{ count: tableExists ? 1 : 0 }]];
      if (sql.includes('information_schema.STATISTICS')) {
        assert.deepEqual(params, ['album_hash']);
        return [[{ count: indexExists ? 1 : 0 }]];
      }
      if (sql === ALBUM_HASH_INDEX_DDL) {
        if (alterError) throw alterError;
        return [[]];
      }
      assert.fail('Unexpected query: ' + sql);
    },
  };
}

test('an existing database without the album_hash index gets it once', async () => {
  const db = fakeDb();
  assert.equal(await ensureSoundLinkAlbumIndex(db), true);
  assert.ok(db.queries.includes(ALBUM_HASH_INDEX_DDL));
});

test('a database that already has the index is left as it is', async () => {
  const db = fakeDb({ indexExists: true });
  assert.equal(await ensureSoundLinkAlbumIndex(db), false);
  assert.ok(!db.queries.includes(ALBUM_HASH_INDEX_DDL));
});

test('a database before setup has no sound_link and is not changed', async () => {
  const db = fakeDb({ tableExists: false });
  assert.equal(await ensureSoundLinkAlbumIndex(db), false);
  assert.equal(db.queries.length, 1);
});

test('another backend adding the same index at the same time is not an error', async () => {
  const duplicate = Object.assign(new Error('Duplicate key name'), { errno: 1061 });
  assert.equal(await ensureSoundLinkAlbumIndex(fakeDb({ alterError: duplicate })), false);
  const other = Object.assign(new Error('lock wait timeout'), { errno: 1205 });
  await assert.rejects(ensureSoundLinkAlbumIndex(fakeDb({ alterError: other })), /lock wait timeout/);
});
