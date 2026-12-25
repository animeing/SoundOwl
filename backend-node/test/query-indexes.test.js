import assert from 'node:assert/strict';
import { ensureQueryIndexes, QUERY_INDEX_CHANGES } from '../src/db/queryIndexes.js';

/**
 * information_schema に見せる DB の形を決め、投げられた SQL を記録する DB の代役。
 * tables: 存在するテーブル。indexes: 「テーブル.索引」の一覧。leading: 「テーブル.索引.先頭列」の一覧。
 * ddlErrors: DDL ごとに投げるエラー。
 */
function fakeDb({
  tables = ['sound_link', 'sound_play_history', 'playlist'],
  indexes = ['playlist.play_list', 'playlist.idx_playlist_play_list', 'playlist.Uni_Playlist'],
  leading = ['playlist.Uni_Playlist.play_list'],
  ddlErrors = {},
  emptyRows = false,
} = {}) {
  const ddl = [];
  return {
    ddl,
    async query(sql, params) {
      if (emptyRows) return [[]];
      if (sql.includes('information_schema.TABLES')) {
        return [[{ count: tables.includes(params[0]) ? 1 : 0 }]];
      }
      if (sql.includes('SEQ_IN_INDEX = 1')) {
        return [[{ count: leading.includes(params.join('.')) ? 1 : 0 }]];
      }
      if (sql.includes('information_schema.STATISTICS')) {
        return [[{ count: indexes.includes(params.join('.')) ? 1 : 0 }]];
      }
      ddl.push(sql);
      if (ddlErrors[sql]) throw ddlErrors[sql];
      return [[]];
    },
  };
}

const ADDS = QUERY_INDEX_CHANGES.filter((change) => change.action === 'add').map((change) => change.ddl);
const DROPS = QUERY_INDEX_CHANGES.filter((change) => change.action === 'drop').map((change) => change.ddl);

function silentLog() {
  const calls = [];
  const log = (...args) => calls.push(args);
  log.calls = calls;
  return log;
}

test('a database from before #475 gets the three indexes and loses both duplicate playlist indexes', async () => {
  const db = fakeDb();
  const log = silentLog();
  const changed = await ensureQueryIndexes(db, { log });
  assert.deepEqual(changed, [
    'sound_link.add_time',
    'sound_link.artist_id',
    'sound_play_history.play_date',
    'playlist.play_list',
    'playlist.idx_playlist_play_list',
  ]);
  assert.deepEqual(db.ddl, [...ADDS, ...DROPS]);
  assert.equal(log.calls.length, 0);
});

test('a database already in the new shape is not changed', async () => {
  const db = fakeDb({
    indexes: ['sound_link.add_time', 'sound_link.artist_id', 'sound_play_history.play_date', 'playlist.Uni_Playlist'],
  });
  assert.deepEqual(await ensureQueryIndexes(db, { log: silentLog() }), []);
  assert.deepEqual(db.ddl, []);
});

test('a database before setup has no tables and is not changed', async () => {
  const db = fakeDb({ tables: [] });
  assert.deepEqual(await ensureQueryIndexes(db, { log: silentLog() }), []);
  assert.deepEqual(db.ddl, []);
});

test('an information_schema answer without rows counts as nothing there', async () => {
  const db = fakeDb({ emptyRows: true });
  assert.deepEqual(await ensureQueryIndexes(db, { log: silentLog() }), []);
});

test('a duplicate playlist index is kept when no index starting with play_list would remain for the foreign key', async () => {
  const db = fakeDb({ leading: [] });
  const changed = await ensureQueryIndexes(db, { log: silentLog() });
  assert.deepEqual(changed, ['sound_link.add_time', 'sound_link.artist_id', 'sound_play_history.play_date']);
  assert.deepEqual(db.ddl, ADDS);
});

test('another backend adding or dropping the same index at the same time is not an error', async () => {
  const ddlErrors = {
    [ADDS[0]]: Object.assign(new Error('Duplicate key name'), { errno: 1061 }),
    [DROPS[0]]: Object.assign(new Error("Can't DROP INDEX"), { errno: 1091 }),
  };
  const log = silentLog();
  const changed = await ensureQueryIndexes(fakeDb({ ddlErrors }), { log });
  assert.deepEqual(changed, ['sound_link.artist_id', 'sound_play_history.play_date', 'playlist.idx_playlist_play_list']);
  assert.equal(log.calls.length, 0);
});

test('an error code that means done for adding is still a failure for dropping, and the other way round', async () => {
  const ddlErrors = {
    [ADDS[0]]: Object.assign(new Error("Can't DROP INDEX"), { errno: 1091 }),
    [DROPS[0]]: Object.assign(new Error('Duplicate key name'), { errno: 1061 }),
  };
  const log = silentLog();
  await ensureQueryIndexes(fakeDb({ ddlErrors }), { log });
  assert.deepEqual(log.calls.map(([message]) => message), [
    'Query index maintenance failed (add sound_link.add_time):',
    'Query index maintenance failed (drop playlist.play_list):',
  ]);
});

test('one failed change is logged and the remaining changes still run', async () => {
  const lockTimeout = Object.assign(new Error('Lock wait timeout exceeded'), { errno: 1205 });
  const log = silentLog();
  const db = fakeDb({ ddlErrors: { [ADDS[2]]: lockTimeout } });
  const changed = await ensureQueryIndexes(db, { log });
  assert.deepEqual(changed, ['sound_link.add_time', 'sound_link.artist_id', 'playlist.play_list', 'playlist.idx_playlist_play_list']);
  assert.equal(log.calls.length, 1);
  assert.equal(log.calls[0][0], 'Query index maintenance failed (add sound_play_history.play_date):');
  assert.equal(log.calls[0][1], lockTimeout);
});

test('a failure while reading information_schema is logged without stopping startup', async () => {
  const log = silentLog();
  const broken = { async query() { throw new Error('connection lost'); } };
  assert.deepEqual(await ensureQueryIndexes(broken, { log, changes: [QUERY_INDEX_CHANGES[0]] }), []);
  assert.match(String(log.calls[0][1]), /connection lost/);
});

test('without options it uses the #475 change list and console.error', async () => {
  const original = console.error;
  const calls = [];
  console.error = (...args) => calls.push(args);
  try {
    const broken = { async query() { throw new Error('connection lost'); } };
    assert.deepEqual(await ensureQueryIndexes(broken), []);
  } finally {
    console.error = original;
  }
  assert.equal(calls.length, QUERY_INDEX_CHANGES.length);
});

test('the startup DDL matches the indexes in the setup SQL', async () => {
  const { readFile } = await import('node:fs/promises');
  const schema = await readFile(new URL('../../parts/setup/db/soundowl_table_mysql.sql', import.meta.url), 'utf8');
  assert.match(schema, /KEY `add_time` \(`add_time`\)/);
  assert.match(schema, /KEY `artist_id` \(`artist_id`\(64\)\)/);
  assert.match(schema, /KEY `play_date` \(`play_date`\)/);
  assert.doesNotMatch(schema, /KEY `play_list` \(`play_list`\)/);
  assert.doesNotMatch(schema, /idx_playlist_play_list/);
  assert.match(schema, /UNIQUE KEY `Uni_Playlist` \(`play_list`,`sound_point`\)/);
});
