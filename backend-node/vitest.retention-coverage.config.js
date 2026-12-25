import baseConfig from './vitest.config.js';

// 1年より古い再生履歴を消す DB のイベントを、既存の DB にも起動時・セットアップで作る処理の単体試験で、
// 命令網羅（C0）と分岐網羅（C1）がともに 100% であることを CI で確かめる。
/** @type {import('vitest/config').UserConfig} */
export default {
  ...baseConfig,
  test: {
    ...baseConfig.test,
    coverage: {
      ...baseConfig.test.coverage,
      include: [
        'src/db/playHistoryRetention.js',
      ],
      reportsDirectory: './coverage-retention',
      thresholds: {
        branches: 100,
        functions: 100,
        lines: 100,
        statements: 100,
      },
    },
  },
};
