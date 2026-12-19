import assert from 'node:assert/strict';
import { deleteExpiredPlayHistory, ensurePlayHistoryPartitions } from '../src/db/playHistoryPartitions.js';

/** MariaDB の TO_DAYS と同じ日数（0年起点）を返す。 */
function toDays(date) {
  return Math.round(Date.parse(date + 'T00:00:00Z') / 86400000) + 719528;
}

const TODAY = '2026-11-15';
const CUTOFF = '2025-11-15';

/**
 * パーティション保守が使う接続の fake。
 * @param {{coverageEnd?:string,partitions?:Array<{name:string,boundary:string}>,failRetention?:boolean}} [options]
 */
function stalePartitionPool({ coverageEnd = '2026-07-04', partitions = [], failRetention = false } = {}) {
  const added = [];
  const dropped = [];
  const deletes = [];
  let released = 0;
  let currentEnd = coverageEnd;
  const connection = {
    async query(sql, params) {
      if (sql.includes('DATE_SUB(CURRENT_DATE()')) {
        if (failRetention) throw new Error('retention query failed');
        return [[{ date: CUTOFF, days: toDays(CUTOFF) }]];
      }
      if (sql.includes('CURRENT_DATE()')) return [[{ today: TODAY }]];
      if (sql.includes('GET_LOCK')) return [[{ acquired: 1 }]];
      if (sql.includes('RELEASE_LOCK')) return [[{ released: 1 }]];
      if (sql === 'DROP EVENT IF EXISTS manage_partitions_event') return [[]];
      if (sql.includes('information_schema.PARTITIONS') && sql.includes('DESC LIMIT 1')) {
        return [[{ name: 'latest', boundary: 'numeric', coverageEnd: currentEnd }]];
      }
      if (sql.includes('information_schema.PARTITIONS')) {
        return [partitions.map((partition) => ({ ...partition }))];
      }
      if (sql.startsWith('ALTER TABLE sound_play_history ADD PARTITION')) {
        const [, name, nextDate] = /PARTITION (p\d+) VALUES LESS THAN \(TO_DAYS\('([^']+)'\)\)/.exec(sql) || [];
        assert.ok(name && nextDate, 'partition DDL must use bounded date and name');
        assert.ok(nextDate > currentEnd);
        added.push(name);
        currentEnd = nextDate;
        return [[]];
      }
      if (sql.startsWith('ALTER TABLE sound_play_history DROP PARTITION ')) {
        const names = sql.slice('ALTER TABLE sound_play_history DROP PARTITION '.length).split(', ');
        dropped.push(...names);
        partitions = partitions.filter((partition) => !names.includes(partition.name));
        return [[]];
      }
      if (sql === 'DELETE FROM sound_play_history WHERE play_date < ?') {
        deletes.push(params[0]);
        return [{ affectedRows: 3 }];
      }
      assert.fail('Unexpected query: ' + sql + ' ' + JSON.stringify(params));
    },
    release() { released += 1; },
  };
  return {
    connection,
    pool: { getConnection: async () => connection },
    added,
    dropped,
    deletes,
    get released() { return released; },
  };
}

test('startup fills stale history partitions and a second startup does not rewrite history', async () => {
  const fixture = stalePartitionPool();
  await ensurePlayHistoryPartitions(fixture.pool);
  assert.deepEqual(fixture.added, [
    'p20261115', 'p20261116', 'p20261117', 'p20261118',
    'p20261119', 'p20261120', 'p20261121', 'p20261122',
  ]);
  await ensurePlayHistoryPartitions(fixture.pool);
  assert.equal(fixture.added.length, 8);
  assert.equal(fixture.released, 2);
});

test('maintenance drops partitions that end on or before the one-year cutoff and deletes older rows', async () => {
  const fixture = stalePartitionPool({
    partitions: [
      { name: 'p_initial', boundary: String(toDays('2023-01-01')) },
      { name: 'p20251114', boundary: String(toDays('2025-11-15')) },
      { name: 'p20251115', boundary: String(toDays('2025-11-16')) },
      { name: 'p20261122', boundary: String(toDays('2026-11-23')) },
    ],
  });
  await ensurePlayHistoryPartitions(fixture.pool);
  // p20251114 holds rows before 2025-11-15 only, so it is wholly past the cutoff.
  assert.deepEqual(fixture.dropped, ['p_initial', 'p20251114']);
  assert.deepEqual(fixture.deletes, [CUTOFF]);
  assert.equal(fixture.released, 1);
});

test('retention keeps the last partition and MAXVALUE partitions so history can still be written', async () => {
  const lastOnly = stalePartitionPool({ partitions: [{ name: 'p_initial', boundary: String(toDays('2023-01-01')) }] });
  assert.deepEqual(await deleteExpiredPlayHistory(lastOnly.connection), { droppedPartitions: [], deletedRows: 3 });

  const withMax = stalePartitionPool({
    partitions: [
      { name: 'p_initial', boundary: String(toDays('2023-01-01')) },
      { name: 'p_max', boundary: 'MAXVALUE' },
      { name: 'p_last', boundary: String(toDays('2026-11-23')) },
    ],
  });
  assert.deepEqual(await deleteExpiredPlayHistory(withMax.connection), { droppedPartitions: ['p_initial'], deletedRows: 3 });
});

test('a retention failure is logged without stopping partition repair', async () => {
  const fixture = stalePartitionPool({ failRetention: true });
  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args);
  try {
    await ensurePlayHistoryPartitions(fixture.pool);
  } finally {
    console.error = original;
  }
  assert.equal(fixture.added.length, 8);
  assert.equal(fixture.released, 1);
  assert.equal(errors.length, 1);
  assert.match(String(errors[0][0]), /retention failed/);
});
