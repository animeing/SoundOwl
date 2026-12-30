import assert from 'node:assert/strict';
import { AudioWorker } from '../src/services/audioWorker.js';

/** 1件のジョブを返し、確認・戻しの回数を記録する Redis の代役。 */
function oneJobRedis(job) {
  const redis = {
    acknowledged: [],
    popAudioProcessing: async () => job,
    acknowledgeAudioProcessing: async (claimed) => { redis.acknowledged.push(claimed); },
    requeueAudioProcessing: async () => assert.fail('the job is not requeued'),
  };
  return redis;
}

/** 曲1件を持ち、音量・BPM・調と歌の高さの保存と、アーティストの集計し直しを記録する repository の代役。 */
function soundRepository(sound) {
  const repository = {
    loudness: [],
    bpm: [],
    pitchFeatures: [],
    artists: [],
    findSoundByHash: async (hash) => (hash === sound.sound_hash ? sound : null),
    updateLoudness: async (hash, value) => { repository.loudness.push([hash, value]); },
    updateBpm: async (hash, value) => { repository.bpm.push([hash, value]); },
    updatePitchFeatures: async (hash, musicKey, vocalPitch) => { repository.pitchFeatures.push([hash, musicKey, vocalPitch]); },
    refreshArtistVocalPitch: async (artistId) => { repository.artists.push(artistId); return 60; },
  };
  return repository;
}

const sound = { sound_hash: 'h', data_link: '/music/a.flac', artist_id: 'artist-1', bpm: null, music_key: null };
const job = { hash: 'h', file_path: '/music/a.flac' };

test('AudioWorker 通常ジョブ: 音量・BPM に続けて調（ト長調 7）と歌の高さ 62 を保存し、曲のアーティストを集計し直す', async () => {
  const repository = soundRepository(sound);
  const redis = oneJobRedis(job);
  const worker = new AudioWorker({
    redis,
    repository,
    analyzeLoudness: async () => ({ mean_volume: -14.2 }),
    analyzeBpm: async () => ({ bpm: 128 }),
    analyzePitchFeatures: async (filePath) => (filePath === '/music/a.flac' ? { key: 7, vocalPitch: 62 } : assert.fail(filePath)),
  });
  assert.deepEqual(await worker.processOne(), { status: 'updated', mean_volume: -14.2 });
  assert.deepEqual(repository.loudness, [['h', -14.2]]);
  assert.deepEqual(repository.bpm, [['h', 128]]);
  assert.deepEqual(repository.pitchFeatures, [['h', 7, 62]]);
  assert.deepEqual(repository.artists, ['artist-1']);
  assert.deepEqual(redis.acknowledged, [job]);
});

test('AudioWorker 通常ジョブ: 調と歌の高さの解析だけ失敗 → 音量の結果は updated のまま、登録失敗は記録しない', async () => {
  const repository = soundRepository(sound);
  const original = console.error;
  console.error = () => {};
  try {
    const worker = new AudioWorker({
      redis: oneJobRedis(job),
      repository,
      analyzeLoudness: async () => ({ mean_volume: -9 }),
      analyzeBpm: async () => ({ bpm: 100 }),
      analyzePitchFeatures: async () => { throw new Error('ffmpeg failed'); },
      failureStore: { record: async () => assert.fail('pitch feature failure is not a loudness failure'), resolve: async () => {} },
    });
    assert.deepEqual(await worker.processOne(), { status: 'updated', mean_volume: -9 });
  } finally {
    console.error = original;
  }
  assert.deepEqual(repository.bpm, [['h', 100]]);
  assert.deepEqual(repository.pitchFeatures, []);
});

test('AudioWorker 通常ジョブ: 調の解析関数なし → 調と歌の高さを保存しない', async () => {
  const repository = soundRepository(sound);
  const worker = new AudioWorker({ redis: oneJobRedis(job), repository, analyzeLoudness: async () => ({ mean_volume: -9 }) });
  assert.deepEqual(await worker.processOne(), { status: 'updated', mean_volume: -9 });
  assert.deepEqual(repository.pitchFeatures, []);
});

test('AudioWorker 調と歌の高さだけのジョブ: イ短調・67.5 → 保存し、音量・BPM は測り直さず件数も通知しない', async () => {
  const repository = soundRepository({ ...sound, artist_id: null });
  const pitchFeaturesJob = { ...job, pitch_features_only: true };
  const redis = oneJobRedis(pitchFeaturesJob);
  let notified = 0;
  const worker = new AudioWorker({
    redis,
    repository,
    analyzeLoudness: async () => assert.fail('loudness is already measured'),
    analyzeBpm: async () => assert.fail('BPM is already measured'),
    analyzePitchFeatures: async () => ({ key: 21, vocalPitch: 67.5 }),
    failureStore: { record: async () => assert.fail('no failure'), resolve: async () => assert.fail('step 2 history is not touched') },
    onDataChanged: () => { notified += 1; },
  });
  assert.deepEqual(await worker.processOne(), { status: 'pitch_features_updated', musicKey: 21, vocalPitch: 67.5 });
  assert.deepEqual(repository.pitchFeatures, [['h', 21, 67.5]]);
  // アーティストの無い曲は集計し直さない。
  assert.deepEqual(repository.artists, []);
  assert.deepEqual(redis.acknowledged, [pitchFeaturesJob]);
  assert.equal(notified, 0);
});

test('AudioWorker 調と歌の高さだけのジョブ: 解析失敗・解析関数なし → pitch_features_failed を返してジョブを確認し、次の登録に任せる', async () => {
  const pitchFeaturesJob = { ...job, pitch_features_only: true };
  const original = console.error;
  console.error = () => {};
  try {
    const failedRedis = oneJobRedis(pitchFeaturesJob);
    const failed = new AudioWorker({
      redis: failedRedis,
      repository: soundRepository(sound),
      analyzeLoudness: async () => assert.fail('not measured'),
      analyzePitchFeatures: async () => { throw new Error('ffmpeg failed'); },
    });
    assert.deepEqual(await failed.processOne(), { status: 'pitch_features_failed' });
    assert.deepEqual(failedRedis.acknowledged, [pitchFeaturesJob]);

    const withoutAnalyzer = new AudioWorker({
      redis: oneJobRedis(pitchFeaturesJob),
      repository: soundRepository(sound),
      analyzeLoudness: async () => assert.fail('not measured'),
    });
    assert.deepEqual(await withoutAnalyzer.processOne(), { status: 'pitch_features_failed' });
  } finally {
    console.error = original;
  }
});
