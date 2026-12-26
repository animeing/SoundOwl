import baseConfig from './vitest.config.js';

// 検索 API を決まった件数ずつのページで返す処理（#477）の単体試験で、
// 命令網羅（C0）と分岐網羅（C1）がともに 100% であることを CI で確かめる。
/** @type {import('vitest/config').UserConfig} */
export default {
  ...baseConfig,
  test: {
    ...baseConfig.test,
    coverage: {
      ...baseConfig.test.coverage,
      include: ['src/api/searchPaging.js'],
      reportsDirectory: './coverage-search-paging',
      thresholds: {
        branches: 100,
        functions: 100,
        lines: 100,
        statements: 100,
      },
    },
  },
};
