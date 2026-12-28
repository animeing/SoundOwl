import assert from 'node:assert/strict';
import {
  UNDETECTED_BPM,
  bpmOnlyJob,
  measureBpm,
  needsBpmMeasurement,
  queueBpmMeasurement,
  remeasureUndetectedBpm,
} from '../src/services/bpmMeasurement.js';

/** console.error の代わりに呼び出しを記録する。 */
function recordingLogger() {
  const errors = [];
  return { errors, error: (...args) => errors.push(args) };
}

test('measureBpm: 解析が 128 BPM を返す → その曲の bpm に 128 を保存し saved を返す', async () => {
  const saved = [];
  const result = await measureBpm({
    analyzeBpm: async (filePath) => (filePath === '/music/a.flac' ? { bpm: 128 } : assert.fail(filePath)),
    repository: { updateBpm: async (hash, bpm) => saved.push([hash, bpm]) },
    filePath: '/music/a.flac',
    soundHash: 'h',
  });
  assert.deepEqual(result, { status: 'saved', bpm: 128 });
  assert.deepEqual(saved, [['h', 128]]);
});

test('measureBpm: 解析が null（拍が無い）を返す → 未計測と区別する 0 を保存し、次の登録で測り直さない', async () => {
  const saved = [];
  const result = await measureBpm({
    analyzeBpm: async () => ({ bpm: null }),
    repository: { updateBpm: async (hash, bpm) => saved.push([hash, bpm]) },
    filePath: '/music/ambient.flac',
    soundHash: 'h',
  });
  assert.equal(UNDETECTED_BPM, 0);
  assert.deepEqual(result, { status: 'saved', bpm: 0 });
  assert.deepEqual(saved, [['h', 0]]);
});

test('measureBpm: 解析の失敗・保存の失敗 → 例外を投げず failed を返し、ログに出す（bpm は空のまま）', async () => {
  const logger = recordingLogger();
  const analysisFailed = await measureBpm({
    analyzeBpm: async () => { throw new Error('ffmpeg failed'); },
    repository: { updateBpm: async () => assert.fail('nothing to save') },
    filePath: '/music/broken.mp3',
    soundHash: 'h',
    logger,
  });
  assert.deepEqual(analysisFailed, { status: 'failed' });

  const saveFailed = await measureBpm({
    analyzeBpm: async () => ({ bpm: 90 }),
    repository: { updateBpm: async () => { throw new Error('Unknown column bpm'); } },
    filePath: '/music/a.mp3',
    soundHash: 'h',
    logger,
  });
  assert.deepEqual(saveFailed, { status: 'failed' });
  assert.equal(logger.errors.length, 2);
  assert.equal(logger.errors[0][1], '/music/broken.mp3');
});

test('measureBpm: ロガーを渡さずに失敗 → console.error にログを出す', async () => {
  const original = console.error;
  const errors = [];
  console.error = (...args) => errors.push(args);
  try {
    await measureBpm({
      analyzeBpm: async () => { throw new Error('ffmpeg failed'); },
      repository: {},
      filePath: '/music/x.mp3',
      soundHash: 'h',
    });
  } finally {
    console.error = original;
  }
  assert.equal(errors.length, 1);
});

test('needsBpmMeasurement: bpm が null の曲だけ true（計測済み・列の無い DB の行・行なしは false）', () => {
  assert.equal(needsBpmMeasurement({ bpm: null }), true);
  assert.equal(needsBpmMeasurement({ bpm: '128.0' }), false);
  assert.equal(needsBpmMeasurement({ bpm: '0.0' }), false);
  // 列がまだ無い DB の行（bpm が undefined）では測らない。保存先が無いため。
  assert.equal(needsBpmMeasurement({}), false);
  assert.equal(needsBpmMeasurement(null), false);
});

test('bpmOnlyJob: 登録済みの曲 → BPM だけを測る（bpm_only）解析ジョブを作る', () => {
  assert.deepEqual(bpmOnlyJob({ sound_hash: 'h', data_link: '/music/a.mp3', bpm: null }), {
    file_path: '/music/a.mp3', hash: 'h', bpm_only: true,
  });
});

test('queueBpmMeasurement: キューに積めれば true、積めなければ例外を投げず false を返す', async () => {
  const jobs = [];
  const sound = { sound_hash: 'h', data_link: '/music/a.mp3', bpm: null };
  assert.equal(await queueBpmMeasurement({ enqueueAudioProcessing: async (job) => jobs.push(job) }, sound), true);
  assert.deepEqual(jobs, [{ file_path: '/music/a.mp3', hash: 'h', bpm_only: true }]);

  const logger = recordingLogger();
  assert.equal(await queueBpmMeasurement({ enqueueAudioProcessing: async () => { throw new Error('redis down'); } }, sound, logger), false);
  assert.equal(logger.errors.length, 1);
});

test('remeasureUndetectedBpm: BPM 0 の曲すべて → 1曲ずつ未計測に戻してから BPM だけのジョブを積み、曲数と積めた数を返す', async () => {
  const steps = [];
  const sounds = [{ sound_hash: 'a', data_link: '/music/a.flac' }, { sound_hash: 'b', data_link: '/music/b.flac' }];
  const result = await remeasureUndetectedBpm({
    repository: {
      findSoundsWithUndetectedBpm: async (soundHash) => { steps.push(['find', soundHash]); return sounds; },
      clearUndetectedBpm: async (soundHash) => steps.push(['clear', soundHash]),
    },
    redis: { enqueueAudioProcessing: async (job) => steps.push(['queue', job]) },
  });
  assert.deepEqual(result, { count: 2, queued: 2 });
  assert.deepEqual(steps, [
    ['find', null],
    ['clear', 'a'], ['queue', { file_path: '/music/a.flac', hash: 'a', bpm_only: true }],
    ['clear', 'b'], ['queue', { file_path: '/music/b.flac', hash: 'b', bpm_only: true }],
  ]);
});

test('remeasureUndetectedBpm: 1曲を指定・ジョブを積めない → 未計測に戻したまま積めなかった数を除き、ログに出す', async () => {
  const cleared = [];
  const logger = recordingLogger();
  const result = await remeasureUndetectedBpm({
    repository: {
      findSoundsWithUndetectedBpm: async (soundHash) => (soundHash === 'a' ? [{ sound_hash: 'a', data_link: '/music/a.flac' }] : assert.fail(soundHash)),
      clearUndetectedBpm: async (soundHash) => cleared.push(soundHash),
    },
    redis: { enqueueAudioProcessing: async () => { throw new Error('redis down'); } },
    soundHash: 'a',
    logger,
  });
  assert.deepEqual(result, { count: 1, queued: 0 });
  assert.deepEqual(cleared, ['a']);
  assert.equal(logger.errors.length, 1);
});

test('remeasureUndetectedBpm: BPM 0 の曲が無い → 何も戻さず積まず、0件を返す', async () => {
  const result = await remeasureUndetectedBpm({
    repository: { findSoundsWithUndetectedBpm: async () => [], clearUndetectedBpm: async () => assert.fail('nothing to clear') },
    redis: { enqueueAudioProcessing: async () => assert.fail('nothing to queue') },
  });
  assert.deepEqual(result, { count: 0, queued: 0 });
});
