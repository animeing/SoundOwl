import baseConfig from './vitest.config.js';

// DB の初期化（schema SQL の分割と実行、データの有無の確認）の単体試験で、
// 命令網羅（C0）と分岐網羅（C1）がともに 100% であることを CI で確かめる（#582, #583）。
/** @type {import('vitest/config').UserConfig} */
export default {
  ...baseConfig,
  test: {
    ...baseConfig.test,
    coverage: {
      ...baseConfig.test.coverage,
      include: [
        'src/db/schema.js',
      ],
      reportsDirectory: './coverage-schema',
      thresholds: {
        branches: 100,
        functions: 100,
        lines: 100,
        statements: 100,
      },
    },
  },
};
