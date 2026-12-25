import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ensurePlayHistoryRetention, retentionVersion } from '../src/db/playHistoryRetention.js';

const SQL = [
  'DROP PROCEDURE IF EXISTS delete_expired_play_history;',
  'DELIMITER //',
  'CREATE PROCEDURE delete_expired_play_history()',
  'BEGIN',
  '  SELECT 1;',
  'END //',
  'DELIMITER ;',
  'DROP EVENT IF EXISTS delete_expired_play_history_event;',
  'CREATE EVENT delete_expired_play_history_event ON SCHEDULE EVERY 1 DAY DO CALL delete_expired_play_history();',
  '',
].join('\n');
const VERSION = retentionVersion(SQL);

async function writeSql(content = SQL) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'soundowl-retention-'));
  const sqlPath = path.join(dir, 'play_history_retention.sql');
  await fs.writeFile(sqlPath, content);
  return sqlPath;
}

/**
 * information_schema の答えとロック・DDL の結果を決めて、1本の接続に投げられた SQL を記録するプールの代役。
 * events は EVENTS を問い合わせるたびに順に返す（最後の値を使い回す）。
 */
function fakePool({
  tableExists = true,
  events = [[]],
  routineExists = true,
  lockAcquired = 1,
  ddlError = null,
  scheduler = 'ON',
} = {}) {
  const queries = [];
  let eventCalls = 0;
  const connection = {
    released: false,
    async query(sql, params) {
      queries.push({ sql, params });
      if (sql.includes('information_schema.TABLES')) return [[{ count: tableExists ? 1 : 0 }]];
      if (sql.includes('information_schema.EVENTS')) {
        assert.deepEqual(params, ['delete_expired_play_history_event']);
        const rows = events[Math.min(eventCalls, events.length - 1)];
        eventCalls += 1;
        return [rows];
      }
      if (sql.includes('information_schema.ROUTINES')) {
        assert.deepEqual(params, ['delete_expired_play_history']);
        return [[{ count: routineExists ? 1 : 0 }]];
      }
      if (sql.startsWith('SELECT GET_LOCK')) return [[{ acquired: lockAcquired }]];
      if (sql.startsWith('SELECT RELEASE_LOCK')) return [[{ released: 1 }]];
      if (sql.startsWith('SELECT @@global.event_scheduler')) return [[{ state: scheduler }]];
      if (/^(DROP|CREATE|ALTER) /.test(sql)) {
        if (ddlError) throw ddlError;
        return [{}];
      }
      assert.fail('Unexpected query: ' + sql);
    },
    release() {
      this.released = true;
    },
  };
  return {
    queries,
    connection,
    async getConnection() {
      return connection;
    },
  };
}

function silentLogger() {
  const warnings = [];
  return { warnings, warn: (message) => warnings.push(message) };
}

const ddl = (pool) => pool.queries.filter(({ sql }) => /^(DROP|CREATE|ALTER) /.test(sql));

test('an existing database without the event gets the shipped SQL once, marked with its version', async () => {
  const pool = fakePool({ events: [[]] });
  const logger = silentLogger();
  assert.equal(await ensurePlayHistoryRetention(pool, { sqlPath: await writeSql(), logger }), 'created');
  assert.deepEqual(ddl(pool).map(({ sql }) => sql.split('\n')[0]), [
    'DROP PROCEDURE IF EXISTS delete_expired_play_history',
    'CREATE PROCEDURE delete_expired_play_history()',
    'DROP EVENT IF EXISTS delete_expired_play_history_event',
    'CREATE EVENT delete_expired_play_history_event ON SCHEDULE EVERY 1 DAY DO CALL delete_expired_play_history()',
    'ALTER EVENT delete_expired_play_history_event ENABLE COMMENT ?',
  ]);
  assert.deepEqual(ddl(pool).at(-1).params, [VERSION]);
  assert.ok(pool.queries.some(({ sql }) => sql.startsWith('SELECT RELEASE_LOCK')));
  assert.equal(pool.connection.released, true);
  assert.deepEqual(logger.warnings, []);
});

test('an event made from the same SQL is left alone, so its start time is not reset', async () => {
  const pool = fakePool({ events: [[{ comment: VERSION, status: 'ENABLED' }]] });
  assert.equal(await ensurePlayHistoryRetention(pool, { sqlPath: await writeSql(), logger: silentLogger() }), 'current');
  assert.deepEqual(ddl(pool), []);
  assert.ok(!pool.queries.some(({ sql }) => sql.startsWith('SELECT GET_LOCK')));
  assert.equal(pool.connection.released, true);
});

test('an event from older SQL, a disabled event, or a missing procedure is made again', async () => {
  for (const options of [
    { events: [[{ comment: 'soundowl-retention:old', status: 'ENABLED' }]] },
    { events: [[{ comment: null, status: 'ENABLED' }]] },
    { events: [[{ comment: VERSION, status: 'DISABLED' }]] },
    { events: [[{ comment: VERSION, status: 'ENABLED' }]], routineExists: false },
  ]) {
    const pool = fakePool(options);
    assert.equal(await ensurePlayHistoryRetention(pool, { sqlPath: await writeSql(), logger: silentLogger() }), 'created');
    assert.equal(ddl(pool).length, 5);
  }
});

test('another backend that finished while this one waited for the lock is not repeated', async () => {
  const pool = fakePool({ events: [[], [{ comment: VERSION, status: 'ENABLED' }]] });
  assert.equal(await ensurePlayHistoryRetention(pool, { sqlPath: await writeSql(), logger: silentLogger() }), 'current');
  assert.deepEqual(ddl(pool), []);
  assert.ok(pool.queries.some(({ sql }) => sql.startsWith('SELECT RELEASE_LOCK')));
});

test('a database before setup is not touched', async () => {
  const pool = fakePool({ tableExists: false });
  assert.equal(await ensurePlayHistoryRetention(pool, { sqlPath: await writeSql(), logger: silentLogger() }), 'missing-table');
  assert.equal(pool.queries.length, 1);
  assert.equal(pool.connection.released, true);
});

test('a lock that cannot be taken is reported and nothing is run', async () => {
  const pool = fakePool({ lockAcquired: 0 });
  await assert.rejects(
    ensurePlayHistoryRetention(pool, { sqlPath: await writeSql(), logger: silentLogger() }),
    /Could not lock play history retention setup/,
  );
  assert.deepEqual(ddl(pool), []);
  assert.ok(!pool.queries.some(({ sql }) => sql.startsWith('SELECT RELEASE_LOCK')));
  assert.equal(pool.connection.released, true);
});

test('missing privileges are explained, keep the DB error, and release the lock', async () => {
  for (const errno of [1044, 1142, 1227, 1370]) {
    const denied = Object.assign(new Error('denied'), { errno });
    const pool = fakePool({ ddlError: denied });
    const error = await ensurePlayHistoryRetention(pool, { sqlPath: await writeSql(), logger: silentLogger() }).catch((e) => e);
    assert.match(error.message, /Grant EVENT, CREATE ROUTINE and ALTER ROUTINE/);
    assert.equal(error.cause, denied);
    assert.ok(pool.queries.some(({ sql }) => sql.startsWith('SELECT RELEASE_LOCK')));
    assert.equal(pool.connection.released, true);
  }
});

test('binary logging that blocks routine creation is explained', async () => {
  const blocked = Object.assign(new Error('binlog'), { errno: 1419 });
  const error = await ensurePlayHistoryRetention(fakePool({ ddlError: blocked }), { sqlPath: await writeSql(), logger: silentLogger() }).catch((e) => e);
  assert.match(error.message, /log_bin_trust_function_creators=ON/);
  assert.equal(error.cause, blocked);
});

test('other DB errors are passed on unchanged', async () => {
  const other = Object.assign(new Error('syntax'), { errno: 1064 });
  const error = await ensurePlayHistoryRetention(fakePool({ ddlError: other }), { sqlPath: await writeSql(), logger: silentLogger() }).catch((e) => e);
  assert.equal(error, other);
});

test('an event scheduler that is not ON is logged, without changing the server setting', async () => {
  for (const scheduler of ['OFF', 'DISABLED']) {
    const pool = fakePool({ events: [[{ comment: VERSION, status: 'ENABLED' }]], scheduler });
    const logger = silentLogger();
    assert.equal(await ensurePlayHistoryRetention(pool, { sqlPath: await writeSql(), logger }), 'current');
    assert.equal(logger.warnings.length, 1);
    assert.match(logger.warnings[0], new RegExp(`event_scheduler is ${scheduler}`));
    assert.ok(!pool.queries.some(({ sql }) => /SET\s+GLOBAL/i.test(sql)));
  }
});

test('the warning goes to the console when no logger is given', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const pool = fakePool({ events: [[{ comment: VERSION, status: 'ENABLED' }]], scheduler: 'OFF' });
    await ensurePlayHistoryRetention(pool, { sqlPath: await writeSql() });
    expect(warn).toHaveBeenCalledTimes(1);
  } finally {
    warn.mockRestore();
  }
});

test('the version follows the SQL content and ignores line endings', () => {
  assert.match(VERSION, /^soundowl-retention:[0-9a-f]{16}$/);
  assert.equal(retentionVersion(SQL.replaceAll('\n', '\r\n')), VERSION);
  assert.notEqual(retentionVersion(SQL + '-- changed\n'), VERSION);
});

