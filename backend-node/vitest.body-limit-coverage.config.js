import baseConfig from './vitest.config.js';

// 要求本文の上限を IR のアップロードとそれ以外で分ける処理（#544）の単体試験で、
// 命令網羅（C0）と分岐網羅（C1）がともに 100% であることを CI で確かめる。
// handlers.js は他の API も多く含むため対象にせず、IR のファイルの大きさの確認は api-handlers.test.js で確かめる。
/** @type {import('vitest/config').UserConfig} */
export default {
  ...baseConfig,
  test: {
    ...baseConfig.test,
    coverage: {
      ...baseConfig.test.coverage,
      include: [
        'src/api/bodyLimits.js',
        'src/api/httpServer.js',
      ],
      reportsDirectory: './coverage-body-limit',
      thresholds: {
        branches: 100,
        functions: 100,
        lines: 100,
        statements: 100,
      },
    },
  },
};
