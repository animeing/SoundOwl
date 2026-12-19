import assert from 'node:assert/strict';
import { AudioWorker } from '../src/services/audioWorker.js';

/** 1件のジョブを返し、確認・戻しの回数を記録する Redis の代役。 */
function oneJobRedis(job) {
  const redis = {
    acknowledged: [],
    requeued: 0,
    popAudioProcessing: async () => job,
    acknowledgeAudioProcessing: async (claimed) => { redis.acknowledged.push(claimed); },
    requeueAudioProcessing: async () => { redis.requeued += 1; },
  };
  return redis;
}

/** 曲1件を持ち、音量と BPM の保存を記録する repository の代役。 */
function soundRepository(sound) {
  const repository = {
    loudness: [],
    bpm: [],
    findSoundByHash: async (hash) => (hash === sound.sound_hash ? sound : null),
    updateLoudness: async (hash, value) => { repository.loudness.push([hash, value]); },
    updateBpm: async (hash, value) => { repository.bpm.push([hash, value]); },
  };
  return repository;
}

const sound = { sound_hash: 'h', data_link: '/music/a.flac', bpm: null };
const job = { hash: 'h', file_path: '/music/a.flac' };

test('AudioWorker measures BPM after loudness for a newly registered sound', async () => {
  const repository = soundRepository(sound);
  const redis = oneJobRedis(job);
  const analyzed = [];
  const worker = new AudioWorker({
    redis,
    repository,
    analyzeLoudness: async () => ({ mean_volume: -14.2 }),
    analyzeBpm: async (filePath) => { analyzed.push(filePath); return { bpm: 128 }; },
  });
  assert.deepEqual(await worker.processOne(), { status: 'updated', mean_volume: -14.2 });
  assert.deepEqual(repository.loudness, [['h', -14.2]]);
  assert.deepEqual(repository.bpm, [['h', 128]]);
  assert.deepEqual(analyzed, ['/music/a.flac']);
  assert.deepEqual(redis.acknowledged, [job]);
});

test('AudioWorker still measures BPM when loudness cannot be extracted', async () => {
  const repository = soundRepository(sound);
  const failures = [];
  const worker = new AudioWorker({
    redis: oneJobRedis(job),
    repository,
    analyzeLoudness: async () => ({ mean_volume: null }),
    analyzeBpm: async () => ({ bpm: null }),
    failureStore: { record: async (step, target, reason) => failures.push([step, target, reason]), resolve: async () => {} },
  });
  assert.deepEqual(await worker.processOne(), { status: 'failed' });
  assert.deepEqual(repository.bpm, [['h', 0]]);
  assert.equal(failures.length, 1);
});

test('AudioWorker keeps the loudness result when BPM analysis fails', async () => {
  const repository = soundRepository(sound);
  const original = console.error;
  console.error = () => {};
  try {
    const worker = new AudioWorker({
      redis: oneJobRedis(job),
      repository,
      analyzeLoudness: async () => ({ mean_volume: -9 }),
      analyzeBpm: async () => { throw new Error('ffmpeg failed'); },
      failureStore: { record: async () => assert.fail('BPM failure is not a loudness failure'), resolve: async () => {} },
    });
    assert.deepEqual(await worker.processOne(), { status: 'updated', mean_volume: -9 });
  } finally {
    console.error = original;
  }
  assert.deepEqual(repository.loudness, [['h', -9]]);
  assert.deepEqual(repository.bpm, []);
});

test('AudioWorker without a BPM analyzer behaves as before', async () => {
  const repository = soundRepository(sound);
  const worker = new AudioWorker({
    redis: oneJobRedis(job),
    repository,
    analyzeLoudness: async () => ({ mean_volume: -9 }),
  });
  assert.deepEqual(await worker.processOne(), { status: 'updated', mean_volume: -9 });
  assert.deepEqual(repository.bpm, []);
});

test('a BPM-only job measures BPM without analysing loudness again', async () => {
  const repository = soundRepository({ ...sound, loudness_target: '-12.00' });
  const bpmJob = { ...job, bpm_only: true };
  const redis = oneJobRedis(bpmJob);
  let notified = 0;
  const worker = new AudioWorker({
    redis,
    repository,
    analyzeLoudness: async () => assert.fail('loudness is already measured'),
    analyzeBpm: async () => ({ bpm: 92 }),
    failureStore: { record: async () => assert.fail('no failure'), resolve: async () => assert.fail('step 2 history is not touched') },
    onDataChanged: () => { notified += 1; },
  });
  assert.deepEqual(await worker.processOne(), { status: 'bpm_updated', bpm: 92 });
  assert.deepEqual(repository.bpm, [['h', 92]]);
  assert.deepEqual(repository.loudness, []);
  assert.deepEqual(redis.acknowledged, [bpmJob]);
  // 解析済み曲数（音量の解析数）は変わらないため、画面へ件数の変化を送らない。
  assert.equal(notified, 0);
});

test('a BPM-only job that cannot be measured is acknowledged and left for the next registration', async () => {
  const repository = soundRepository(sound);
  const bpmJob = { ...job, bpm_only: true };
  const redis = oneJobRedis(bpmJob);
  const original = console.error;
  console.error = () => {};
  try {
    const worker = new AudioWorker({
      redis,
      repository,
      analyzeLoudness: async () => assert.fail('loudness is already measured'),
      analyzeBpm: async () => { throw new Error('ffmpeg failed'); },
    });
    assert.deepEqual(await worker.processOne(), { status: 'bpm_failed' });
  } finally {
    console.error = original;
  }
  assert.deepEqual(redis.acknowledged, [bpmJob]);
  assert.equal(redis.requeued, 0);
});

test('a BPM-only job is acknowledged as done when no BPM analyzer is configured', async () => {
  const redis = oneJobRedis({ ...job, bpm_only: true });
  const worker = new AudioWorker({
    redis,
    repository: soundRepository(sound),
    analyzeLoudness: async () => assert.fail('loudness is already measured'),
  });
  assert.deepEqual(await worker.processOne(), { status: 'bpm_failed' });
  assert.equal(redis.acknowledged.length, 1);
});
