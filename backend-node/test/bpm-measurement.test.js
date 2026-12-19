import assert from 'node:assert/strict';
import {
  UNDETECTED_BPM,
  bpmOnlyJob,
  measureBpm,
  needsBpmMeasurement,
  queueBpmMeasurement,
} from '../src/services/bpmMeasurement.js';

/** console.error の代わりに呼び出しを記録する。 */
function recordingLogger() {
  const errors = [];
  return { errors, error: (...args) => errors.push(args) };
}

test('measureBpm saves the measured BPM for the sound', async () => {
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

test('measureBpm saves 0 when the song has no measurable beat, so it is not measured again', async () => {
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

test('measureBpm leaves the column empty and reports failure when analysis or saving fails', async () => {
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

test('measureBpm uses console.error by default', async () => {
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

test('needsBpmMeasurement is true only for a sound whose bpm column is empty', () => {
  assert.equal(needsBpmMeasurement({ bpm: null }), true);
  assert.equal(needsBpmMeasurement({ bpm: '128.0' }), false);
  assert.equal(needsBpmMeasurement({ bpm: '0.0' }), false);
  // 列がまだ無い DB の行（bpm が undefined）では測らない。保存先が無いため。
  assert.equal(needsBpmMeasurement({}), false);
  assert.equal(needsBpmMeasurement(null), false);
});

test('bpmOnlyJob asks the analysis worker for BPM only', () => {
  assert.deepEqual(bpmOnlyJob({ sound_hash: 'h', data_link: '/music/a.mp3', bpm: null }), {
    file_path: '/music/a.mp3', hash: 'h', bpm_only: true,
  });
});

test('queueBpmMeasurement queues a BPM-only job and reports a queue failure without throwing', async () => {
  const jobs = [];
  const sound = { sound_hash: 'h', data_link: '/music/a.mp3', bpm: null };
  assert.equal(await queueBpmMeasurement({ enqueueAudioProcessing: async (job) => jobs.push(job) }, sound), true);
  assert.deepEqual(jobs, [{ file_path: '/music/a.mp3', hash: 'h', bpm_only: true }]);

  const logger = recordingLogger();
  assert.equal(await queueBpmMeasurement({ enqueueAudioProcessing: async () => { throw new Error('redis down'); } }, sound, logger), false);
  assert.equal(logger.errors.length, 1);
});
