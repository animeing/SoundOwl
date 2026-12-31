import baseConfig from './vitest.config.js';

// 曲の音の詰まり具合・勢いの変化・明るさを測る処理（解析・列の追加・計測ジョブ・解析ワーカー）と、最後に再生した日時の列の単体試験で、
// 命令網羅（C0）と分岐網羅（C1）がともに 100% であることを CI で確かめる。
/** @type {import('vitest/config').UserConfig} */
export default {
  ...baseConfig,
  test: {
    ...baseConfig.test,
    coverage: {
      ...baseConfig.test.coverage,
      include: [
        'src/audio/energyFeatures.js',
        'src/db/soundLinkColumns.js',
        'src/services/energyFeatureMeasurement.js',
        'src/services/audioWorker.js',
      ],
      reportsDirectory: './coverage/energy-features',
      thresholds: {
        branches: 100,
        functions: 100,
        lines: 100,
        statements: 100,
      },
    },
  },
};
