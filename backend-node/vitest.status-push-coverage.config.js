import baseConfig from './vitest.config.js';

// WebSocket の状態を値が変わった時だけ送るために、状態へ載せる一覧の変化の値（失敗の記録・BPM 0 の曲数）を作る処理の
// 単体試験で、命令網羅（C0）と分岐網羅（C1）がともに 100% であることを CI で確かめる。
// 定期配信をやめた WebSocket の送信（src/realtime/statusWebSocket.js）は vitest.origin-coverage.config.js で確かめる。
/** @type {import('vitest/config').UserConfig} */
export default {
  ...baseConfig,
  test: {
    ...baseConfig.test,
    coverage: {
      ...baseConfig.test.coverage,
      include: ['src/api/statusSummary.js'],
      reportsDirectory: './coverage-status-push',
      thresholds: {
        branches: 100,
        functions: 100,
        lines: 100,
        statements: 100,
      },
    },
  },
};
