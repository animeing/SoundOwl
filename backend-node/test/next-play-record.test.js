import assert from 'node:assert/strict';
import { createApiHandlers, json } from '../src/api/handlers.js';
import { parsePreviousSoundHash } from '../src/api/previousSoundHash.js';
import { DDL_LOCK_WAIT_SECONDS } from '../src/db/queryIndexes.js';
import {
  PREVIOUS_SOUND_COLUMN,
  PREVIOUS_SOUND_COLUMN_DDL,
  PREVIOUS_SOUND_INDEX_CHANGE,
  ensurePreviousSoundColumnAndIndex,
} from '../src/db/playHistoryColumns.js';
import { NEXT_SOUNDS_LIMIT, NextSoundRepository } from '../src/db/repositories/nextSoundRepository.js';
import {
  FIND_PREVIOUS_SOUND,
  INSERT_HISTORY,
  INSERT_HISTORY_WITH_PREVIOUS,
  insertPlayHistory,
} from '../src/db/repositories/playHistoryWriter.js';
import { compressHash } from '../src/utils/hash.js';

const soundA = 'a'.repeat(40);
const soundB = '0b'.padEnd(40, 'b');

/**
 * Record the SQL and values given to a connection. The lookup of the previous sound finds it when registered is true;
 * the statements listed in errors fail in order.
 */
function recordingConnection({ registered = true, errors = [] } = {}) {
  const queries = [];
  return {
    queries,
    async query(sql, params) {
      queries.push([sql, params]);
      if (sql === FIND_PREVIOUS_SOUND) {
        return [registered ? [{ sound_hash: params[0] }] : [], []];
      }
      const error = errors.shift();
      if (error) throw error;
      return [{ affectedRows: 1 }, []];
    },
  };
}

describe('insertPlayHistory', () => {
  test('writes the old row when nothing was played to the end just before', async () => {
    const connection = recordingConnection();
    await insertPlayHistory(connection, { soundHash: soundB, playDate: '2026-12-30 10:00:00' });
    assert.deepEqual(connection.queries, [[INSERT_HISTORY, [soundB, '2026-12-30 10:00:00']]]);
  });

  test('keeps the registered sound played to the end just before, read without a locking subquery', async () => {
    const connection = recordingConnection();
    await insertPlayHistory(connection, { soundHash: soundB, playDate: '2026-12-30 10:00:00', previousSoundHash: soundA });
    assert.deepEqual(connection.queries, [
      [FIND_PREVIOUS_SOUND, [soundA]],
      [INSERT_HISTORY_WITH_PREVIOUS, [soundB, '2026-12-30 10:00:00', soundA]],
    ]);
    assert.doesNotMatch(INSERT_HISTORY_WITH_PREVIOUS, /SELECT/);
    assert.doesNotMatch(FIND_PREVIOUS_SOUND, /FOR UPDATE|LOCK IN SHARE MODE/);
  });

  test('a previous sound that is not registered is written as no previous sound', async () => {
    const connection = recordingConnection({ registered: false });
    await insertPlayHistory(connection, { soundHash: soundB, playDate: '2026-12-30 10:00:00', previousSoundHash: soundA });
    assert.deepEqual(connection.queries, [
      [FIND_PREVIOUS_SOUND, [soundA]],
      [INSERT_HISTORY, [soundB, '2026-12-30 10:00:00']],
    ]);
  });

  test('the same sound given as its own previous sound is written as no previous sound', async () => {
    const connection = recordingConnection();
    await insertPlayHistory(connection, { soundHash: soundA, playDate: '2026-12-30 10:00:00', previousSoundHash: soundA });
    assert.deepEqual(connection.queries, [[INSERT_HISTORY, [soundA, '2026-12-30 10:00:00']]]);
  });

  test('still records the play without the previous sound when the column could not be added', async () => {
    const connection = recordingConnection({ errors: [Object.assign(new Error('Unknown column'), { errno: 1054 })] });
    await insertPlayHistory(connection, { soundHash: soundB, playDate: '2026-12-30 10:00:00', previousSoundHash: soundA });
    assert.deepEqual(connection.queries, [
      [FIND_PREVIOUS_SOUND, [soundA]],
      [INSERT_HISTORY_WITH_PREVIOUS, [soundB, '2026-12-30 10:00:00', soundA]],
      [INSERT_HISTORY, [soundB, '2026-12-30 10:00:00']],
    ]);
  });

  test('passes other write failures on so the play count is rolled back', async () => {
    const failure = Object.assign(new Error('lock wait timeout'), { errno: 1205 });
    const connection = recordingConnection({ errors: [failure] });
    await assert.rejects(
      insertPlayHistory(connection, { soundHash: soundB, playDate: '2026-12-30 10:00:00', previousSoundHash: soundA }),
      (error) => error === failure,
    );
    assert.equal(connection.queries.length, 2);
  });

  test('passes on a failure that carries no error number', async () => {
    const connection = recordingConnection({ errors: [undefined] });
    connection.query = async (sql) => {
      if (sql === FIND_PREVIOUS_SOUND) return [[{ sound_hash: soundA }], []];
      throw undefined;
    };
    await assert.rejects(
      insertPlayHistory(connection, { soundHash: soundB, playDate: '2026-12-30 10:00:00', previousSoundHash: soundA }),
      (error) => error === undefined,
    );
  });
});

describe('ensurePreviousSoundColumnAndIndex', () => {
  const LOCK_PREFIX = `SET STATEMENT lock_wait_timeout=${DDL_LOCK_WAIT_SECONDS} FOR `;

  /** Answer the lookups of ensureColumn and ensureQueryIndexes for sound_play_history, then record the DDL. */
  function schemaDb({ table = 1, column = 0, index = 0, failDdl = null } = {}) {
    const ddl = [];
    return {
      ddl,
      async query(sql, params) {
        if (sql.includes('information_schema.TABLES')) {
          assert.ok(sql.includes("'sound_play_history'") || params?.[0] === 'sound_play_history');
          return [[{ count: table }], []];
        }
        if (sql.includes('information_schema.COLUMNS')) {
          assert.deepEqual(params, [PREVIOUS_SOUND_COLUMN]);
          return [[{ count: column }], []];
        }
        if (sql.includes('information_schema.STATISTICS')) {
          assert.deepEqual(params, ['sound_play_history', 'previous_sound_hash']);
          return [[{ count: index }], []];
        }
        assert.ok(sql.startsWith(LOCK_PREFIX), `DDL without lock wait limit: ${sql}`);
        ddl.push(sql.slice(LOCK_PREFIX.length));
        if (failDdl && sql.includes(failDdl)) throw Object.assign(new Error('denied'), { errno: 1142 });
        return [{}, []];
      },
    };
  }

  test('adds the column and then its index to an existing play history, without waiting long for locks', async () => {
    const db = schemaDb();
    assert.equal(await ensurePreviousSoundColumnAndIndex(db, { log: () => assert.fail('no failure expected') }), true);
    assert.deepEqual(db.ddl, [
      'ALTER TABLE sound_play_history ADD COLUMN `previous_sound_hash` varchar(255) DEFAULT NULL AFTER `play_date`',
      PREVIOUS_SOUND_INDEX_CHANGE.ddl,
    ]);
    assert.equal(PREVIOUS_SOUND_COLUMN_DDL, LOCK_PREFIX + db.ddl[0]);
    assert.equal(PREVIOUS_SOUND_INDEX_CHANGE.ddl, 'ALTER TABLE sound_play_history ADD INDEX previous_sound_hash (previous_sound_hash, sound_hash)');
  });

  test('leaves a database that already has the column and index, or has no play history yet', async () => {
    const withBoth = schemaDb({ column: 1, index: 1 });
    assert.equal(await ensurePreviousSoundColumnAndIndex(withBoth), false);
    const beforeSetup = schemaDb({ table: 0 });
    assert.equal(await ensurePreviousSoundColumnAndIndex(beforeSetup), false);
    assert.deepEqual([...withBoth.ddl, ...beforeSetup.ddl], []);
  });

  test('a column that cannot be added stops before the index, and a failed index is only logged', async () => {
    const columnDenied = schemaDb({ failDdl: 'ADD COLUMN' });
    await assert.rejects(ensurePreviousSoundColumnAndIndex(columnDenied), (error) => error.errno === 1142);
    assert.equal(columnDenied.ddl.length, 1);

    const logged = [];
    const indexDenied = schemaDb({ column: 1, failDdl: 'ADD INDEX' });
    assert.equal(await ensurePreviousSoundColumnAndIndex(indexDenied, { log: (...args) => logged.push(args) }), false);
    assert.equal(logged.length, 1);
    assert.equal(logged[0][0], 'Query index maintenance failed (add sound_play_history.previous_sound_hash):');
  });

  test('uses console.error for a failed index when no log is given', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await ensurePreviousSoundColumnAndIndex(schemaDb({ column: 1, failDdl: 'ADD INDEX' }));
      assert.equal(spy.mock.calls.length, 1);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('NextSoundRepository', () => {
  test('lists the sounds played next, most often first, with public fields only', async () => {
    const calls = [];
    const db = {
      async query(sql, params) {
        calls.push([sql, params]);
        return [[{
          sound_hash: soundB,
          title: 'Next',
          album_hash: null,
          album_title: null,
          data_link: '/music/next.flac',
          play_count: 3,
          next_play_count: '2',
        }], []];
      },
    };
    const sounds = await new NextSoundRepository(db).listNextSounds(soundA);

    assert.equal(calls.length, 1);
    const [sql, params] = calls[0];
    assert.deepEqual(params, [soundA, NEXT_SOUNDS_LIMIT]);
    assert.match(sql, /WHERE previous_sound_hash = \? GROUP BY sound_hash/);
    assert.match(sql, /JOIN sound_link s ON s.sound_hash = t.sound_hash/);
    assert.match(sql, /ORDER BY t.next_play_count DESC, t.last_play_date DESC, s.sound_hash/);
    assert.equal(sounds.length, 1);
    assert.equal(sounds[0].sound_hash, compressHash(soundB));
    assert.equal(sounds[0].next_play_count, 2);
    assert.equal(sounds[0].title, 'Next');
    assert.equal(Object.hasOwn(sounds[0], 'data_link'), false);
  });
});

describe('parsePreviousSoundHash', () => {
  test('reads a compressed hash, and treats a missing or unreadable one as no previous sound', () => {
    assert.equal(parsePreviousSoundHash(compressHash(soundA)), soundA);
    assert.equal(parsePreviousSoundHash(undefined), null);
    assert.equal(parsePreviousSoundHash(''), null);
    assert.equal(parsePreviousSoundHash('%E0%A4%A'), null);
  });
});

describe('API handlers', () => {
  test('sound_played passes the sound played just before, or null when none is given', async () => {
    const repository = { incrementPlayCount: vi.fn(async () => {}) };
    const { soundPlayed } = createApiHandlers({ repository });

    await soundPlayed({ query: { SoundHash: compressHash(soundB), PreviousSoundHash: compressHash(soundA) } });
    await soundPlayed({ query: { SoundHash: compressHash(soundB) } });
    await soundPlayed({ query: { SoundHash: compressHash(soundB), PreviousSoundHash: '%' } });

    const calls = repository.incrementPlayCount.mock.calls;
    assert.deepEqual(calls.map(([hash, , previous]) => [hash, previous]), [
      [soundB, soundA],
      [soundB, null],
      [soundB, null],
    ]);
    assert.ok(calls.every(([, playedAt]) => playedAt instanceof Date));
  });

  test('next_sounds lists the sounds played after the given sound', async () => {
    const repository = { listNextSounds: vi.fn(async () => [{ title: 'Next', next_play_count: 2 }]) };
    const { nextSounds } = createApiHandlers({ repository });

    assert.deepEqual(await nextSounds({ query: {} }), json([]));
    assert.deepEqual(await nextSounds({ query: { SoundHash: compressHash(soundA) } }), json([{ title: 'Next', next_play_count: 2 }]));
    assert.deepEqual(repository.listNextSounds.mock.calls, [[soundA]]);
  });
});
