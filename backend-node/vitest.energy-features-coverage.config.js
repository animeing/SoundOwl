import baseConfig from './vitest.config.js';

// 曲の音の詰まり具合・勢いの変化・明るさを測る処理（解析・列の追加・計測ジョブ・解析ワーカー）と、最後に再生した日時の列の単体試験で、
// 命令網羅（C0）と分岐網羅（C1）がともに 100% であることを CI で確かめる。
// 対象のファイルを使う単体試験だけを流す（全部の単体試験は、この前の npm test で流している）。
// 網羅率のゲートごとに全部を流すと、このゲートだけで Backend Contract のジョブが1〜2分延び、30分の上限に近づくため。
/** @type {import('vitest/config').UserConfig} */
export default {
  ...baseConfig,
  test: {
    ...baseConfig.test,
    include: [
      'test/energy-*.test.js',
      'test/worker-*.test.js',
      'test/*-columns.test.js',
      // audioWorker.js の、解析中の状態の知らせと DB の切り替え・登録失敗の記録・件数の通知の分岐を通す。
      'test/database-settings.test.js',
      'test/failure-history.test.js',
      'test/status-change-push.test.js',
    ],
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
