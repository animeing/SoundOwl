import assert from 'node:assert/strict';
import { SoundCatalogRepository } from '../src/db/repositories/soundCatalogRepository.js';

/** Record connection calls while simulating a mysql2 Pool with controlled failures. */
function transactionPool({ affectedRows = 1, queryErrorAt, beginError, commitError, rollbackError } = {}) {
  const operations = [];
  const queryError = new Error('query failed');
  const connection = {
    async beginTransaction() {
      operations.push(['begin']);
      if (beginError) throw beginError;
    },
    async query(sql, params) {
      const operation = sql.startsWith('UPDATE') ? 'update' : sql.startsWith('SELECT') ? 'select' : 'insert';
      operations.push([operation, params]);
      if (queryErrorAt === operation) throw queryError;
      if (operation === 'select') return [[{ sound_hash: params[0] }], []];
      return [{ affectedRows }, []];
    },
    async commit() {
      operations.push(['commit']);
      if (commitError) throw commitError;
    },
    async rollback() {
      operations.push(['rollback']);
      if (rollbackError) throw rollbackError;
    },
    release() {
      operations.push(['release']);
    },
    destroy() {
      operations.push(['destroy']);
    },
  };
  const pool = {
    getConnection: vi.fn(async () => connection),
    query: vi.fn(async () => assert.fail('both writes must use the acquired connection')),
  };
  return { pool, operations, queryError };
}

test('play count and history commit on the same connection in order', async () => {
  const { pool, operations } = transactionPool();
  const playedAt = new Date(2026, 9, 28, 12, 34, 56);
  await new SoundCatalogRepository(pool).incrementPlayCount('sound-a', playedAt);

  assert.equal(pool.getConnection.mock.calls.length, 1);
  assert.equal(pool.query.mock.calls.length, 0);
  assert.deepEqual(operations, [
    ['begin'],
    ['update', ['2026-10-28 12:34:56', '2026-10-28 12:34:56', 'sound-a']],
    ['insert', ['sound-a', '2026-10-28 12:34:56']],
    ['commit'],
    ['release'],
  ]);
});

test('the sound played to the end just before is written into the same history row', async () => {
  const { pool, operations } = transactionPool();
  const playedAt = new Date(2026, 11, 30, 9, 0, 0);
  await new SoundCatalogRepository(pool).incrementPlayCount('sound-b', playedAt, 'sound-a');

  assert.deepEqual(operations, [
    ['begin'],
    ['update', ['2026-12-30 09:00:00', '2026-12-30 09:00:00', 'sound-b']],
    ['select', ['sound-a']],
    ['insert', ['sound-b', '2026-12-30 09:00:00', 'sound-a']],
    ['commit'],
    ['release'],
  ]);
});

test('play count and history: the update also sets last_play_date to the same time as the history row', async () => {
  const sqls = [];
  const { pool } = transactionPool();
  const connection = await pool.getConnection();
  const query = connection.query.bind(connection);
  connection.query = async (sql, params) => { sqls.push(sql); return query(sql, params); };
  await new SoundCatalogRepository(pool).incrementPlayCount('sound-a', new Date(2027, 0, 1, 8, 0, 0));
  // 回数は毎回増やし、日時は NULL か今回より古い時だけ今回の日時にする（重なった再生の通知で古い方へ戻さない）。
  assert.equal(sqls[0].replace(/\s+/g, ' '), 'UPDATE sound_link SET play_count = play_count + 1, last_play_date = IF(last_play_date IS NULL OR last_play_date < ?, ?, last_play_date) WHERE sound_hash = ?');
});

test('play count and history: a database without last_play_date (column could not be added) still counts the play without the date', async () => {
  const { pool, operations } = transactionPool();
  const connection = await pool.getConnection();
  const query = connection.query.bind(connection);
  let first = true;
  connection.query = async (sql, params) => {
    if (first && sql.includes('last_play_date')) {
      first = false;
      operations.push(['update-with-date', params]);
      throw Object.assign(new Error("Unknown column 'last_play_date'"), { errno: 1054 });
    }
    return query(sql, params);
  };
  operations.length = 0;
  await new SoundCatalogRepository(pool).incrementPlayCount('sound-a', new Date(2027, 0, 1, 8, 0, 0));
  assert.deepEqual(operations, [
    ['begin'],
    ['update-with-date', ['2027-01-01 08:00:00', '2027-01-01 08:00:00', 'sound-a']],
    ['update', ['sound-a']],
    ['insert', ['sound-a', '2027-01-01 08:00:00']],
    ['commit'],
    ['release'],
  ]);
});

test('missing sound rolls back without inserting an orphaned history row', async () => {
  const { pool, operations } = transactionPool({ affectedRows: 0 });
  await assert.rejects(
    new SoundCatalogRepository(pool).incrementPlayCount('missing', new Date()),
    (error) => error.code === 'SOUND_NOT_FOUND',
  );
  assert.deepEqual(operations.map(([operation]) => operation), ['begin', 'update', 'rollback', 'release']);
});

test('history insertion failure rolls back the count update and preserves the original error', async () => {
  const { pool, operations, queryError } = transactionPool({ queryErrorAt: 'insert' });
  await assert.rejects(
    new SoundCatalogRepository(pool).incrementPlayCount('sound-a', new Date()),
    (error) => error === queryError,
  );
  assert.deepEqual(operations.map(([operation]) => operation), ['begin', 'update', 'insert', 'rollback', 'release']);
  assert.equal(pool.query.mock.calls.length, 0);
});

test('update failure rolls back without adding history', async () => {
  const { pool, operations, queryError } = transactionPool({ queryErrorAt: 'update' });
  await assert.rejects(
    new SoundCatalogRepository(pool).incrementPlayCount('sound-a', new Date()),
    (error) => error === queryError,
  );
  assert.deepEqual(operations.map(([operation]) => operation), ['begin', 'update', 'rollback', 'release']);
});

test('transaction start failure destroys a possibly active connection', async () => {
  const beginError = new Error('transaction unavailable');
  const { pool, operations } = transactionPool({ beginError });
  await assert.rejects(
    new SoundCatalogRepository(pool).incrementPlayCount('sound-a', new Date()),
    (error) => error === beginError,
  );
  assert.deepEqual(operations.map(([operation]) => operation), ['begin', 'destroy']);
});

test('commit failure attempts rollback and releases the connection', async () => {
  const commitError = new Error('commit failed');
  const { pool, operations } = transactionPool({ commitError });
  await assert.rejects(
    new SoundCatalogRepository(pool).incrementPlayCount('sound-a', new Date()),
    (error) => error === commitError,
  );
  assert.deepEqual(operations.map(([operation]) => operation), ['begin', 'update', 'insert', 'commit', 'rollback', 'release']);
});

test('rollback failure reports both the write and rollback errors', async () => {
  const rollbackError = new Error('rollback failed');
  const { pool, operations, queryError } = transactionPool({ queryErrorAt: 'insert', rollbackError });
  await assert.rejects(
    new SoundCatalogRepository(pool).incrementPlayCount('sound-a', new Date()),
    (error) => error instanceof AggregateError
      && error.errors[0] === queryError
      && error.errors[1] === rollbackError,
  );
  assert.deepEqual(operations.map(([operation]) => operation), ['begin', 'update', 'insert', 'rollback', 'destroy']);
});
