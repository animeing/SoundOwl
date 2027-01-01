import assert from 'node:assert/strict';
import {
  UNDETECTED_ENERGY_FEATURE,
  energyFeaturesOnlyJob,
  measureEnergyFeatures,
  needsEnergyFeatureMeasurement,
  queueEnergyFeatureMeasurement,
} from '../src/services/energyFeatureMeasurement.js';

/** 保存した値を記録する repository の代役。 */
function recordingRepository() {
  const repository = {
    saved: [],
    updateEnergyFeatures: async (...values) => { repository.saved.push(values); },
  };
  return repository;
}

/** console.error の代わりに失敗を記録するロガー。 */
function recordingLogger() {
  const logger = { errors: [], error: (...messages) => { logger.errors.push(messages); } };
  return logger;
}

test('measureEnergyFeatures: 解析した3つの値をその曲に保存して返す', async () => {
  const repository = recordingRepository();
  const result = await measureEnergyFeatures({
    analyzeEnergyFeatures: async (filePath) => (filePath === '/music/a.flac' ? { onsetRate: 5.25, loudnessRange: 8.4, brightness: 0.412 } : assert.fail(filePath)),
    repository,
    filePath: '/music/a.flac',
    soundHash: 'h',
  });
  assert.deepEqual(result, { status: 'saved', onsetRate: 5.25, loudnessRange: 8.4, brightness: 0.412 });
  assert.deepEqual(repository.saved, [['h', 5.25, 8.4, 0.412]]);
});

test('measureEnergyFeatures: 決められなかった値（null）→ NULL（未計測）と区別して -1 を保存する。打撃音の無い曲の 0 は 0 のまま', async () => {
  const repository = recordingRepository();
  const result = await measureEnergyFeatures({
    analyzeEnergyFeatures: async () => ({ onsetRate: null, loudnessRange: null, brightness: null }),
    repository,
    filePath: '/music/jingle.mp3',
    soundHash: 'j',
  });
  assert.deepEqual(result, { status: 'saved', onsetRate: -1, loudnessRange: -1, brightness: -1 });
  assert.equal(UNDETECTED_ENERGY_FEATURE, -1);
  await measureEnergyFeatures({
    analyzeEnergyFeatures: async () => ({ onsetRate: 0, loudnessRange: 0, brightness: 0 }),
    repository,
    filePath: '/music/drone.flac',
    soundHash: 'd',
  });
  assert.deepEqual(repository.saved[1], ['d', 0, 0, 0]);
});

test('measureEnergyFeatures: 解析・保存の失敗 → ログに出して failed を返し、例外は投げない。ロガーの既定は console', async () => {
  const logger = recordingLogger();
  const failedAnalysis = await measureEnergyFeatures({
    analyzeEnergyFeatures: async () => { throw new Error('ffmpeg failed'); },
    repository: recordingRepository(),
    filePath: '/music/broken.mp3',
    soundHash: 'b',
    logger,
  });
  assert.deepEqual(failedAnalysis, { status: 'failed' });
  assert.equal(logger.errors[0][0], 'Energy feature analysis failed:');
  assert.equal(logger.errors[0][1], '/music/broken.mp3');

  const original = console.error;
  const messages = [];
  console.error = (...values) => { messages.push(values); };
  try {
    const failedSave = await measureEnergyFeatures({
      analyzeEnergyFeatures: async () => ({ onsetRate: 1, loudnessRange: 2, brightness: 0.3 }),
      repository: { updateEnergyFeatures: async () => { throw new Error("Unknown column 'onset_rate'"); } },
      filePath: '/music/a.flac',
      soundHash: 'h',
    });
    assert.deepEqual(failedSave, { status: 'failed' });
  } finally {
    console.error = original;
  }
  assert.equal(messages.length, 1);
});

test('needsEnergyFeatureMeasurement: onset_rate が NULL の行だけ測る。計測済み・-1・列を足す前の行（undefined）・行なしは測らない', () => {
  assert.equal(needsEnergyFeatureMeasurement({ onset_rate: null }), true);
  assert.equal(needsEnergyFeatureMeasurement({ onset_rate: '4.50' }), false);
  assert.equal(needsEnergyFeatureMeasurement({ onset_rate: '-1.00' }), false);
  assert.equal(needsEnergyFeatureMeasurement({}), false);
  assert.equal(needsEnergyFeatureMeasurement(null), false);
  assert.equal(needsEnergyFeatureMeasurement(undefined), false);
});

test('energyFeaturesOnlyJob・queueEnergyFeatureMeasurement: 3つの値だけを測るジョブを積む。積めない時はログに出して false（ロガーの既定は console）', async () => {
  const sound = { sound_hash: 'h', data_link: '/music/a.flac', title: 'not in the job' };
  assert.deepEqual(energyFeaturesOnlyJob(sound), { file_path: '/music/a.flac', hash: 'h', energy_features_only: true });
  const jobs = [];
  assert.equal(await queueEnergyFeatureMeasurement({ enqueueAudioProcessing: async (job) => { jobs.push(job); return 1; } }, sound), true);
  assert.deepEqual(jobs, [{ file_path: '/music/a.flac', hash: 'h', energy_features_only: true }]);

  const logger = recordingLogger();
  const failingRedis = { enqueueAudioProcessing: async () => { throw new Error('redis down'); } };
  assert.equal(await queueEnergyFeatureMeasurement(failingRedis, sound, logger), false);
  assert.equal(logger.errors[0][0], 'Could not queue energy feature analysis:');
  const original = console.error;
  console.error = () => {};
  try {
    assert.equal(await queueEnergyFeatureMeasurement(failingRedis, sound), false);
  } finally {
    console.error = original;
  }
});
