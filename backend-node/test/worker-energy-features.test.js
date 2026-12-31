import assert from 'node:assert/strict';
import { AudioWorker } from '../src/services/audioWorker.js';

/** 1件のジョブを返し、確認の回数を記録する Redis の代役。 */
function oneJobRedis(job) {
  const redis = {
    acknowledged: [],
    popAudioProcessing: async () => job,
    acknowledgeAudioProcessing: async (claimed) => { redis.acknowledged.push(claimed); },
    requeueAudioProcessing: async () => assert.fail('the job is not requeued'),
  };
  return redis;
}

/** 曲1件を持ち、音量・BPM・調と歌の高さ・音の詰まり具合などの保存を記録する repository の代役。 */
function soundRepository(sound) {
  const repository = {
    loudness: [],
    bpm: [],
    pitchFeatures: [],
    energyFeatures: [],
    findSoundByHash: async (hash) => (hash === sound.sound_hash ? sound : null),
    updateLoudness: async (hash, value) => { repository.loudness.push([hash, value]); },
    updateBpm: async (hash, value) => { repository.bpm.push([hash, value]); },
    updatePitchFeatures: async (hash, musicKey, vocalPitch) => { repository.pitchFeatures.push([hash, musicKey, vocalPitch]); },
    refreshArtistVocalPitch: async () => {},
    updateEnergyFeatures: async (...values) => { repository.energyFeatures.push(values); },
  };
  return repository;
}

const sound = { sound_hash: 'h', data_link: '/music/a.flac', artist_id: null, bpm: null, music_key: null, onset_rate: null };
const job = { hash: 'h', file_path: '/music/a.flac' };

test('AudioWorker 通常ジョブ: 音量・BPM・調と歌の高さに続けて、音の詰まり具合・勢いの変化・明るさを保存する', async () => {
  const repository = soundRepository(sound);
  const order = [];
  const worker = new AudioWorker({
    redis: oneJobRedis(job),
    repository,
    analyzeLoudness: async () => { order.push('loudness'); return { mean_volume: -11 }; },
    analyzeBpm: async () => { order.push('bpm'); return { bpm: 120 }; },
    analyzePitchFeatures: async () => { order.push('pitch'); return { key: 0, vocalPitch: 60 }; },
    analyzeEnergyFeatures: async (filePath) => {
      order.push('energy');
      return filePath === '/music/a.flac' ? { onsetRate: 6.5, loudnessRange: 9.1, brightness: 0.37 } : assert.fail(filePath);
    },
  });
  assert.deepEqual(await worker.processOne(), { status: 'updated', mean_volume: -11 });
  assert.deepEqual(order, ['loudness', 'bpm', 'pitch', 'energy']);
  assert.deepEqual(repository.energyFeatures, [['h', 6.5, 9.1, 0.37]]);
});

test('AudioWorker 通常ジョブ: 3つの値の解析だけ失敗 → 音量の結果は updated のまま、登録失敗は記録しない。解析関数なし → 保存しない', async () => {
  const repository = soundRepository(sound);
  const original = console.error;
  console.error = () => {};
  try {
    const worker = new AudioWorker({
      redis: oneJobRedis(job),
      repository,
      analyzeLoudness: async () => ({ mean_volume: -9 }),
      analyzeEnergyFeatures: async () => { throw new Error('ffmpeg failed'); },
      failureStore: { record: async () => assert.fail('energy feature failure is not a loudness failure'), resolve: async () => {} },
    });
    assert.deepEqual(await worker.processOne(), { status: 'updated', mean_volume: -9 });
  } finally {
    console.error = original;
  }
  assert.deepEqual(repository.energyFeatures, []);
  const withoutAnalyzer = soundRepository(sound);
  await new AudioWorker({ redis: oneJobRedis(job), repository: withoutAnalyzer, analyzeLoudness: async () => ({ mean_volume: -9 }) }).processOne();
  assert.deepEqual(withoutAnalyzer.energyFeatures, []);
});

test('AudioWorker 3つの値だけのジョブ: 保存し、音量・BPM・調と歌の高さは測り直さず、件数も通知しない', async () => {
  const repository = soundRepository(sound);
  const energyJob = { ...job, energy_features_only: true };
  const redis = oneJobRedis(energyJob);
  let notified = 0;
  const worker = new AudioWorker({
    redis,
    repository,
    analyzeLoudness: async () => assert.fail('loudness is already measured'),
    analyzeBpm: async () => assert.fail('BPM is already measured'),
    analyzePitchFeatures: async () => assert.fail('key and vocal pitch are already measured'),
    analyzeEnergyFeatures: async () => ({ onsetRate: 3.2, loudnessRange: 5, brightness: 0.25 }),
    failureStore: { record: async () => assert.fail('no failure'), resolve: async () => assert.fail('step 2 history is not touched') },
    onDataChanged: () => { notified += 1; },
  });
  assert.deepEqual(await worker.processOne(), { status: 'energy_features_updated', onsetRate: 3.2, loudnessRange: 5, brightness: 0.25 });
  assert.deepEqual(repository.energyFeatures, [['h', 3.2, 5, 0.25]]);
  assert.deepEqual(repository.loudness, []);
  assert.deepEqual(redis.acknowledged, [energyJob]);
  assert.equal(notified, 0);
});

test('AudioWorker 3つの値だけのジョブ: 解析失敗・解析関数なし → energy_features_failed を返してジョブを確認し、次の登録に任せる', async () => {
  const energyJob = { ...job, energy_features_only: true };
  const original = console.error;
  console.error = () => {};
  try {
    const failedRedis = oneJobRedis(energyJob);
    const failed = new AudioWorker({
      redis: failedRedis,
      repository: soundRepository(sound),
      analyzeLoudness: async () => assert.fail('not measured'),
      analyzeEnergyFeatures: async () => { throw new Error('ffmpeg failed'); },
    });
    assert.deepEqual(await failed.processOne(), { status: 'energy_features_failed' });
    assert.deepEqual(failedRedis.acknowledged, [energyJob]);
    const withoutAnalyzer = new AudioWorker({
      redis: oneJobRedis(energyJob),
      repository: soundRepository(sound),
      analyzeLoudness: async () => assert.fail('not measured'),
    });
    assert.deepEqual(await withoutAnalyzer.processOne(), { status: 'energy_features_failed' });
  } finally {
    console.error = original;
  }
});
