import baseConfig from './vitest.config.js';

// 曲・再生履歴・プレイリストの API 応答に、公開する列だけを写す処理（#480）の単体試験で、
// 命令網羅（C0）と分岐網羅（C1）がともに 100% であることを CI で確かめる。
/** @type {import('vitest/config').UserConfig} */
export default {
  ...baseConfig,
  test: {
    ...baseConfig.test,
    coverage: {
      ...baseConfig.test.coverage,
      include: ['src/db/repositories/common.js'],
      reportsDirectory: './coverage-public-fields',
      thresholds: {
        branches: 100,
        functions: 100,
        lines: 100,
        statements: 100,
      },
    },
  },
};
