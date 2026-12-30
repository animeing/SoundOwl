import baseConfig from './vitest.config.js';

// 曲の再生を終えた後に続けて再生した曲の記録（前の曲を付けた再生履歴の書き込み、列の追加、
// 続けて再生した曲の一覧、再生通知の前の曲の読み取り）の単体試験で、
// 命令網羅（C0）と分岐網羅（C1）がともに 100% であることを CI で確かめる。
/** @type {import('vitest/config').UserConfig} */
export default {
  ...baseConfig,
  test: {
    ...baseConfig.test,
    coverage: {
      ...baseConfig.test.coverage,
      include: [
        'src/api/previousSoundHash.js',
        'src/db/playHistoryColumns.js',
        'src/db/repositories/nextSoundRepository.js',
        'src/db/repositories/playHistoryWriter.js',
      ],
      reportsDirectory: './coverage-next-play',
      thresholds: {
        branches: 100,
        functions: 100,
        lines: 100,
        statements: 100,
      },
    },
  },
};
