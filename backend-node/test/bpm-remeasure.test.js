import assert from 'node:assert/strict';
import { createApiHandlers } from '../src/api/handlers.js';
import { ROUTES } from '../src/api/httpServer.js';
import { MetricsRepository } from '../src/db/repositories/metricsRepository.js';
import { SoundCatalogRepository } from '../src/db/repositories/soundCatalogRepository.js';
import { SoundOwlRepository } from '../src/db/soundOwlRepository.js';
import { SoundRegistrar } from '../src/services/soundRegistrar.js';

// BPM が 0（テンポを決められなかった）の曲を設定画面で一覧し、測り直すための API。

const HASH = 'a'.repeat(40);

/** 投げられた SQL と値を記録し、決めた行を返す DB の代役。 */
function recordingDb(rows = []) {
  const queries = [];
  return { queries, query: async (sql, params) => { queries.push([sql, params]); return [rows, []]; } };
}

test('listSoundsWithUndetectedBpm: bpm が 0 の曲を新しい順に1ページ返し、検索語はタイトルとパスに文字列として当てる', async () => {
  const queries = [];
  const db = {
    query: async (sql, parameters) => {
      queries.push({ sql, parameters });
      if (sql.includes('COUNT(*)')) return [[{ count: 1 }], []];
      return [[{ sound_hash: HASH, title: 'Ballad', data_link: '/music/ballad.flac' }], []];
    },
  };
  const metrics = new MetricsRepository(db);
  assert.deepEqual(await metrics.listSoundsWithUndetectedBpm({ limit: 10, offset: 0 }), {
    total: 1, sounds: [{ hash: HASH, title: 'Ballad', path: '/music/ballad.flac' }], limit: 10, offset: 0,
  });
  assert.equal(queries[0].sql, 'SELECT COUNT(*) AS count FROM sound_link WHERE bpm = 0');
  assert.equal(queries[1].sql, 'SELECT sound_hash, title, data_link FROM sound_link WHERE bpm = 0 ORDER BY add_time DESC, sound_hash ASC LIMIT ? OFFSET ?');
  assert.deepEqual(queries[1].parameters, [10, 0]);
  queries.length = 0;
  await metrics.listSoundsWithUndetectedBpm({ limit: 10, offset: 20, searchTerm: '100%_x' });
  assert.match(queries[0].sql, /WHERE bpm = 0 AND \(LOCATE\(\?, title\) > 0 OR LOCATE\(\?, data_link\) > 0\)/);
  assert.deepEqual(queries[1].parameters, ['100%_x', '100%_x', 10, 20]);
});

test('findSoundsWithUndetectedBpm・clearUndetectedBpm: 0 の曲だけを選び、0 の曲だけを NULL に戻す SQL を実行する（SoundOwlRepository も同じ）', async () => {
  const rows = [{ sound_hash: HASH, data_link: '/music/a.flac' }];
  for (const repository of [(db) => new SoundCatalogRepository(db), (db) => new SoundOwlRepository(db)]) {
    const db = recordingDb(rows);
    assert.deepEqual(await repository(db).findSoundsWithUndetectedBpm(), rows);
    assert.deepEqual(await repository(db).findSoundsWithUndetectedBpm(HASH), rows);
    await repository(db).clearUndetectedBpm(HASH);
    assert.deepEqual(db.queries, [
      ['SELECT sound_hash, data_link FROM sound_link WHERE bpm = 0', []],
      ['SELECT sound_hash, data_link FROM sound_link WHERE bpm = 0 AND sound_hash = ?', [HASH]],
      ['UPDATE sound_link SET bpm = NULL WHERE sound_hash = ? AND bpm = 0', [HASH]],
    ]);
  }
  const db = recordingDb([{ count: 3 }]);
  await new SoundOwlRepository(db).listSoundsWithUndetectedBpm({ limit: 0, offset: 0 });
  assert.deepEqual(db.queries, [['SELECT COUNT(*) AS count FROM sound_link WHERE bpm = 0', []]]);
});

test('SoundRegistrar.remeasureUndetectedBpm: 0 の曲を未計測に戻し、自分の解析キューへ BPM だけのジョブを積む', async () => {
  const jobs = [];
  const cleared = [];
  const registrar = new SoundRegistrar({
    repository: {
      findSoundsWithUndetectedBpm: async (soundHash) => (soundHash === HASH ? [{ sound_hash: HASH, data_link: '/music/a.flac' }] : []),
      clearUndetectedBpm: async (soundHash) => cleared.push(soundHash),
    },
    redis: { enqueueAudioProcessing: async (job) => jobs.push(job) },
    metadataReader: async () => assert.fail('metadata is not read'),
  });
  assert.deepEqual(await registrar.remeasureUndetectedBpm(HASH), { count: 1, queued: 1 });
  assert.deepEqual(await registrar.remeasureUndetectedBpm(), { count: 0, queued: 0 });
  assert.deepEqual(cleared, [HASH]);
  assert.deepEqual(jobs, [{ file_path: '/music/a.flac', hash: HASH, bpm_only: true }]);
});

test('undetected_bpm_sounds・bpm_remeasure: URL が API に結び付いている', () => {
  assert.equal(ROUTES['/api/undetected_bpm_sounds'], 'undetectedBpmSounds');
  assert.equal(ROUTES['/api/bpm_remeasure'], 'bpmRemeasure');
});

test('undetectedBpmSounds: ページと検索語を渡し、範囲外の値は 400、DB の失敗は詳細を隠して 503', async () => {
  const repository = {
    listSoundsWithUndetectedBpm: vi.fn(async ({ limit, offset }) => ({ total: 1, sounds: [{ hash: HASH, title: 'Song', path: '/music/song.mp3' }], limit, offset })),
  };
  const handlers = createApiHandlers({ repository });
  assert.deepEqual((await handlers.undetectedBpmSounds({ query: { limit: '1', offset: '0' } })).body, {
    total: 1, sounds: [{ hash: HASH, title: 'Song', path: '/music/song.mp3' }], limit: 1, offset: 0,
  });
  await handlers.undetectedBpmSounds({ query: { search: '  Song  ' } });
  assert.deepEqual(repository.listSoundsWithUndetectedBpm.mock.calls[1][0], { limit: 25, offset: 0, searchTerm: 'Song' });
  for (const query of [{ limit: '51' }, { limit: '-1' }, { offset: '-1' }, { offset: '1.5' }, { search: 'x'.repeat(201) }, { search: 123 }]) {
    assert.equal((await handlers.undetectedBpmSounds({ query })).status, 400);
  }
  repository.listSoundsWithUndetectedBpm.mockRejectedValueOnce(new Error('private database detail'));
  const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const response = await handlers.undetectedBpmSounds({ query: {} });
    assert.equal(response.status, 503);
    assert.deepEqual(response.body, { status: 'error', detail: 'Could not load sounds without a BPM.' });
  } finally {
    errorLog.mockRestore();
  }
});

test('bpmRemeasure: POST で hash か all=1 のどちらか1つ → 測り直しを積んで件数を返す。それ以外は 405・400', async () => {
  const registrar = { remeasureUndetectedBpm: vi.fn(async (soundHash) => (soundHash === null ? { count: 3, queued: 2 } : { count: 1, queued: 1 })) };
  const leaves = [];
  const lockService = { enterDatabaseWork: () => () => leaves.push('left') };
  const handlers = createApiHandlers({ registrar, lockService });
  assert.deepEqual((await handlers.bpmRemeasure({ method: 'POST', form: { hash: HASH } })).body, { count: 1, queued: 1 });
  assert.deepEqual((await handlers.bpmRemeasure({ method: 'POST', form: { all: '1' } })).body, { count: 3, queued: 2 });
  assert.deepEqual(registrar.remeasureUndetectedBpm.mock.calls, [[HASH], [null]]);
  assert.deepEqual(leaves, ['left', 'left']);
  const get = await handlers.bpmRemeasure({ method: 'GET', form: { all: '1' } });
  assert.equal(get.status, 405);
  assert.equal(get.headers.allow, 'POST');
  assert.equal((await handlers.bpmRemeasure()).status, 405);
  for (const form of [{}, { hash: HASH, all: '1' }, { hash: 'not-a-hash' }, { hash: HASH.toUpperCase() }, { all: 'true' }, { hash: ['x'] }]) {
    assert.equal((await handlers.bpmRemeasure({ method: 'POST', form })).status, 400, JSON.stringify(form));
  }
  assert.equal(registrar.remeasureUndetectedBpm.mock.calls.length, 2);
});

test('bpmRemeasure: 指定した曲が 0 でない → 404、DB 設定の変更中 → 409、測り直しの失敗 → 詳細を隠して 503（どれも作業の印を戻す）', async () => {
  const registrar = { remeasureUndetectedBpm: vi.fn(async () => ({ count: 0, queued: 0 })) };
  const leaves = [];
  const handlers = createApiHandlers({ registrar, lockService: { enterDatabaseWork: () => () => leaves.push('left') } });
  const missing = await handlers.bpmRemeasure({ method: 'POST', form: { hash: HASH } });
  assert.equal(missing.status, 404);
  assert.deepEqual(missing.body, { status: 'error', detail: 'This sound does not have a BPM of 0.' });
  assert.deepEqual((await handlers.bpmRemeasure({ method: 'POST', form: { all: '1' } })).body, { count: 0, queued: 0 });
  registrar.remeasureUndetectedBpm.mockRejectedValueOnce(new Error('private database detail'));
  const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const failed = await handlers.bpmRemeasure({ method: 'POST', form: { all: '1' } });
    assert.equal(failed.status, 503);
    assert.deepEqual(failed.body, { status: 'error', detail: 'Could not re-measure BPM.' });
  } finally {
    errorLog.mockRestore();
  }
  assert.deepEqual(leaves, ['left', 'left', 'left']);
  const busy = createApiHandlers({ registrar, lockService: { enterDatabaseWork: () => null } });
  assert.equal((await busy.bpmRemeasure({ method: 'POST', form: { all: '1' } })).status, 409);
  const noLock = createApiHandlers({ registrar });
  assert.equal((await noLock.bpmRemeasure({ method: 'POST', form: { all: '1' } })).status, 200);
});
