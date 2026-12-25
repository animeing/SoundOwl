import baseConfig from './vitest.config.js';

// 除外パス（正規表現）を保存・曲登録の前に確かめる処理（#542）の単体試験で、
// 命令網羅（C0）と分岐網羅（C1）がともに 100% であることを CI で確かめる。
/** @type {import('vitest/config').UserConfig} */
export default {
  ...baseConfig,
  test: {
    ...baseConfig.test,
    coverage: {
      ...baseConfig.test.coverage,
      include: [
        'src/services/exclusionPatterns.js',
      ],
      reportsDirectory: './coverage-exclusion',
      thresholds: {
        branches: 100,
        functions: 100,
        lines: 100,
        statements: 100,
      },
    },
  },
};
