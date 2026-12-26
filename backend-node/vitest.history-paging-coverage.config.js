import baseConfig from './vitest.config.js';

// 再生履歴の続きを、最後に受け取った履歴を基準に取る処理（#587）の単体試験で、
// 命令網羅（C0）と分岐網羅（C1）がともに 100% であることを CI で確かめる。
/** @type {import('vitest/config').UserConfig} */
export default {
  ...baseConfig,
  test: {
    ...baseConfig.test,
    coverage: {
      ...baseConfig.test.coverage,
      include: [
        'src/api/historyCursor.js',
        'src/db/repositories/historyRepository.js',
      ],
      reportsDirectory: './coverage-history-paging',
      thresholds: {
        branches: 100,
        functions: 100,
        lines: 100,
        statements: 100,
      },
    },
  },
};
