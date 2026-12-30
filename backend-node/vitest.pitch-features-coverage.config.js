import baseConfig from './vitest.config.js';

// 曲の調と歌の高さを測る処理（解析・列の追加・計測ジョブ・解析ワーカー）の単体試験で、
// 命令網羅（C0）と分岐網羅（C1）がともに 100% であることを CI で確かめる。
/** @type {import('vitest/config').UserConfig} */
export default {
  ...baseConfig,
  test: {
    ...baseConfig.test,
    coverage: {
      ...baseConfig.test.coverage,
      include: [
        'src/audio/pitchFeatures.js',
        'src/audio/musicKey.js',
        'src/audio/vocalPitch.js',
        'src/audio/spectrum.js',
        'src/audio/stereoPcm.js',
        'src/db/soundLinkColumns.js',
        'src/services/pitchFeatureMeasurement.js',
        'src/services/audioWorker.js',
      ],
      reportsDirectory: './coverage/pitch-features',
      thresholds: {
        branches: 100,
        functions: 100,
        lines: 100,
        statements: 100,
      },
    },
  },
};
