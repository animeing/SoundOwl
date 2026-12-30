import assert from 'node:assert/strict';
import {
  UNDETECTED_MUSIC_KEY,
  UNDETECTED_VOCAL_PITCH,
  measurePitchFeatures,
  needsPitchFeatureMeasurement,
  queuePitchFeatureMeasurement,
  refreshPreviousArtistVocalPitch,
  pitchFeaturesOnlyJob,
  refreshStaleArtistVocalPitches,
} from '../src/services/pitchFeatureMeasurement.js';

/** console.error の代わりに呼び出しを記録する。 */
function recordingLogger() {
  const errors = [];
  return { errors, error: (...args) => errors.push(args) };
}

/** 調と歌の高さの保存と、アーティストの集計し直しを記録する repository の代役。 */
function recordingRepository({ updatePitchFeatures, refreshArtistVocalPitch } = {}) {
  const repository = {
    saved: [],
    refreshed: [],
    updatePitchFeatures: updatePitchFeatures ?? (async (hash, musicKey, vocalPitch) => { repository.saved.push([hash, musicKey, vocalPitch]); }),
    refreshArtistVocalPitch: refreshArtistVocalPitch ?? (async (artistId) => { repository.refreshed.push(artistId); return 60; }),
  };
  return repository;
}

test('measurePitchFeatures: 解析がイ短調（21）・歌の高さ 64.3 → 曲に保存し、その曲のアーティストを集計し直す', async () => {
  const repository = recordingRepository();
  const result = await measurePitchFeatures({
    analyzePitchFeatures: async (filePath) => (filePath === '/music/a.flac' ? { key: 21, vocalPitch: 64.3 } : assert.fail(filePath)),
    repository,
    filePath: '/music/a.flac',
    soundHash: 'h',
    artistId: 'artist-1',
  });
  assert.deepEqual(result, { status: 'saved', musicKey: 21, vocalPitch: 64.3 });
  assert.deepEqual(repository.saved, [['h', 21, 64.3]]);
  assert.deepEqual(repository.refreshed, ['artist-1']);
});

test('measurePitchFeatures: 解析が null（決められない）→ 未計測と区別する -1・0 を保存し、次の登録で測り直さない', async () => {
  const repository = recordingRepository();
  const result = await measurePitchFeatures({
    analyzePitchFeatures: async () => ({ key: null, vocalPitch: null }),
    repository,
    filePath: '/music/silence.flac',
    soundHash: 'h',
    artistId: 'artist-1',
  });
  assert.equal(UNDETECTED_MUSIC_KEY, -1);
  assert.equal(UNDETECTED_VOCAL_PITCH, 0);
  assert.deepEqual(result, { status: 'saved', musicKey: -1, vocalPitch: 0 });
  assert.deepEqual(repository.saved, [['h', -1, 0]]);
});

test('measurePitchFeatures: アーティストの無い曲（artist_id が null・省略）→ 曲だけを保存し、集計し直さない', async () => {
  const repository = recordingRepository();
  for (const artistId of [null, undefined]) {
    const result = await measurePitchFeatures({
      analyzePitchFeatures: async () => ({ key: 0, vocalPitch: 60 }),
      repository,
      filePath: '/music/a.flac',
      soundHash: 'h',
      artistId,
    });
    assert.equal(result.status, 'saved');
  }
  assert.equal(repository.saved.length, 2);
  assert.deepEqual(repository.refreshed, []);
});

test('measurePitchFeatures: 解析の失敗・保存の失敗 → 例外を投げず failed を返してログに出し、アーティストは集計し直さない', async () => {
  const logger = recordingLogger();
  const repository = recordingRepository({ updatePitchFeatures: async () => { throw new Error('Unknown column music_key'); } });
  const analysisFailed = await measurePitchFeatures({
    analyzePitchFeatures: async () => { throw new Error('ffmpeg failed'); },
    repository,
    filePath: '/music/broken.mp3',
    soundHash: 'h',
    artistId: 'artist-1',
    logger,
  });
  assert.deepEqual(analysisFailed, { status: 'failed' });
  const saveFailed = await measurePitchFeatures({
    analyzePitchFeatures: async () => ({ key: 0, vocalPitch: 60 }),
    repository,
    filePath: '/music/a.mp3',
    soundHash: 'h',
    artistId: 'artist-1',
    logger,
  });
  assert.deepEqual(saveFailed, { status: 'failed' });
  assert.deepEqual(repository.refreshed, []);
  assert.deepEqual(logger.errors.map((args) => args.slice(0, 2)), [
    ['Pitch feature analysis failed:', '/music/broken.mp3'],
    ['Pitch feature analysis failed:', '/music/a.mp3'],
  ]);
});

test('measurePitchFeatures: 曲を保存した後にアーティストの集計が失敗 → 曲の値は saved のまま、失敗をログに出す', async () => {
  const logger = recordingLogger();
  const repository = recordingRepository({ refreshArtistVocalPitch: async () => { throw new Error('Unknown column vocal_pitch'); } });
  const result = await measurePitchFeatures({
    analyzePitchFeatures: async () => ({ key: 7, vocalPitch: 55 }),
    repository,
    filePath: '/music/a.mp3',
    soundHash: 'h',
    artistId: 'artist-1',
    logger,
  });
  assert.deepEqual(result, { status: 'saved', musicKey: 7, vocalPitch: 55 });
  assert.deepEqual(logger.errors.map((args) => args.slice(0, 2)), [['Artist vocal pitch update failed:', 'artist-1']]);
});

test('measurePitchFeatures: logger を省略すると console.error に出す', async () => {
  const original = console.error;
  const errors = [];
  console.error = (...args) => errors.push(args);
  try {
    await measurePitchFeatures({
      analyzePitchFeatures: async () => { throw new Error('ffmpeg failed'); },
      repository: recordingRepository(),
      filePath: '/music/broken.mp3',
      soundHash: 'h',
    });
  } finally {
    console.error = original;
  }
  assert.equal(errors[0][0], 'Pitch feature analysis failed:');
});

test('needsPitchFeatureMeasurement: music_key が NULL の曲だけ測る（列の無い DB の行・計測済み・-1・行なしは測らない）', () => {
  assert.equal(needsPitchFeatureMeasurement({ music_key: null }), true);
  assert.equal(needsPitchFeatureMeasurement({}), false);
  assert.equal(needsPitchFeatureMeasurement({ music_key: 21 }), false);
  assert.equal(needsPitchFeatureMeasurement({ music_key: -1 }), false);
  assert.equal(needsPitchFeatureMeasurement(null), false);
  assert.equal(needsPitchFeatureMeasurement(undefined), false);
});

test('queuePitchFeatureMeasurement: 調と歌の高さだけを測るジョブを積む。積めない時は false を返してログに出す', async () => {
  const sound = { sound_hash: 'h', data_link: '/music/a.flac' };
  assert.deepEqual(pitchFeaturesOnlyJob(sound), { file_path: '/music/a.flac', hash: 'h', pitch_features_only: true });
  const queued = [];
  assert.equal(await queuePitchFeatureMeasurement({ enqueueAudioProcessing: async (job) => { queued.push(job); return 1; } }, sound), true);
  assert.deepEqual(queued, [{ file_path: '/music/a.flac', hash: 'h', pitch_features_only: true }]);
  const logger = recordingLogger();
  assert.equal(await queuePitchFeatureMeasurement({ enqueueAudioProcessing: async () => { throw new Error('redis down'); } }, sound, logger), false);
  assert.deepEqual(logger.errors[0].slice(0, 2), ['Could not queue pitch feature analysis:', '/music/a.flac']);
  const original = console.error;
  console.error = () => {};
  try {
    assert.equal(await queuePitchFeatureMeasurement({ enqueueAudioProcessing: async () => { throw new Error('redis down'); } }, sound), false);
  } finally {
    console.error = original;
  }
});

test('refreshPreviousArtistVocalPitch: アーティストが変わった時だけ前のアーティストを集計し直す。失敗はログに出して false', async () => {
  const repository = recordingRepository();
  assert.equal(await refreshPreviousArtistVocalPitch(repository, 'old', 'new'), true);
  assert.equal(await refreshPreviousArtistVocalPitch(repository, 'old', null), true);
  assert.equal(await refreshPreviousArtistVocalPitch(repository, 'same', 'same'), false);
  assert.equal(await refreshPreviousArtistVocalPitch(repository, null, 'new'), false);
  assert.equal(await refreshPreviousArtistVocalPitch(repository, undefined, 'new'), false);
  assert.deepEqual(repository.refreshed, ['old', 'old']);

  const logger = recordingLogger();
  const failing = recordingRepository({ refreshArtistVocalPitch: async () => { throw new Error('db down'); } });
  assert.equal(await refreshPreviousArtistVocalPitch(failing, 'old', 'new', logger), false);
  assert.deepEqual(logger.errors[0].slice(0, 2), ['Artist vocal pitch update failed:', 'old']);
  const original = console.error;
  console.error = () => {};
  try {
    assert.equal(await refreshPreviousArtistVocalPitch(failing, 'old', 'new'), false);
  } finally {
    console.error = original;
  }
});

test('refreshStaleArtistVocalPitches: 直したアーティストを返す。失敗はログに出して空を返す', async () => {
  assert.deepEqual(await refreshStaleArtistVocalPitches({ refreshStaleArtistVocalPitches: async () => ['a'] }), ['a']);

  const logger = recordingLogger();
  const failing = { refreshStaleArtistVocalPitches: async () => { throw new Error('db down'); } };
  assert.deepEqual(await refreshStaleArtistVocalPitches(failing, logger), []);
  assert.equal(logger.errors[0][0], 'Could not refresh stale artist vocal pitch:');
  const original = console.error;
  console.error = () => {};
  try {
    assert.deepEqual(await refreshStaleArtistVocalPitches(failing), []);
  } finally {
    console.error = original;
  }
});
