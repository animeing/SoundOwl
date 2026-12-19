import baseConfig from './vitest.config.js';

// 外部サイトのページからの要求を送信元（Origin）で断る処理（#541）の単体試験で、
// 命令網羅（C0）と分岐網羅（C1）がともに 100% であることを CI で確かめる。
/** @type {import('vitest/config').UserConfig} */
export default {
  ...baseConfig,
  test: {
    ...baseConfig.test,
    coverage: {
      ...baseConfig.test.coverage,
      include: [
        'src/api/originPolicy.js',
        'src/api/httpServer.js',
      ],
      reportsDirectory: './coverage-origin',
      thresholds: {
        branches: 100,
        functions: 100,
        lines: 100,
        statements: 100,
      },
    },
  },
};
