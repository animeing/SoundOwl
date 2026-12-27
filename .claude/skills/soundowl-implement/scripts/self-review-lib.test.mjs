import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addedDeclarations, checkCommitSubjects, ciScripts, classify, coverageTargets, globToRegExp, isCovered, isSpacing,
  reviewChanges, scanAddedLines, styleDeclarations,
} from './self-review-lib.mjs';

test('classify sorts the changed files', () => {
  const cases = {
    'frontend/tests/layout-baselines/chromium-dark-320x667/home.png': 'baseline',
    'docs/improvement-decisions/464.json': 'decision',
    '.github/workflows/webpack.yml': 'workflow',
    'frontend/tests/search-pages.unit.mjs': 'test',
    'backend-node/test/hash.test.js': 'test',
    'backend-node/integration/bpm.test.mjs': 'test',
    'test_scripts/fixtures/create_fixture_audio.js': 'test',
    'frontend/tests/layout-page-actions.mjs': 'test',
    '.claude/skills/soundowl-pr/scripts/pr-lib.test.mjs': 'test',
    'frontend/src/layout/home/Home.vue': 'component',
    'frontend/src/utilization/searchPages.js': 'source',
    'frontend/server.js': 'source',
    'frontend/tests/scripts/layout-ci-jobs.mjs': 'source',
    'backend-node/src/api/httpServer.js': 'source',
    'tools/check-improvement.mjs': 'source',
    '.claude/skills/soundowl-pr/scripts/pr-lib.mjs': 'source',
    'css/style.css': 'asset',
    'parts/setup/db/soundowl_table_mysql.sql': 'asset',
    'README.md': 'other',
  };
  for (const [file, kind] of Object.entries(cases)) assert.equal(classify(file), kind, file);
});

test('ciScripts finds npm scripts and direct coverage commands in workflow run lines', () => {
  const found = ciScripts([
    'run: npm run test:search-pages --prefix frontend\nrun: npm test --prefix backend-node',
    '      - run: node --test --experimental-test-coverage --test-coverage-include=a.mjs x.test.mjs\n'
      + '        run: node --test plain.test.mjs',
    '        run: npm run test:coverage:origin --prefix backend-node',
  ]);
  assert.deepEqual(found, [
    { dir: 'frontend', script: 'test:search-pages' },
    { dir: '', command: 'node --test --experimental-test-coverage --test-coverage-include=a.mjs x.test.mjs' },
    { dir: 'backend-node', script: 'test:coverage:origin' },
  ]);
});

test('coverageTargets keeps only gates that require 100% statements and branches', () => {
  const full = '--test-coverage-lines=100 --test-coverage-branches=100';
  const scripts = {
    'frontend/full': `node --test --experimental-test-coverage --test-coverage-include=src/a.js ${full} t.mjs`,
    'frontend/partial': 'node --test --experimental-test-coverage --test-coverage-include=src/b.js --test-coverage-lines=80 t.mjs',
    'backend-node/origin': 'vitest run --coverage --config vitest.origin.js',
    'backend-node/weak': 'vitest run --coverage --config vitest.weak.js',
    'backend-node/plain': 'vitest run',
  };
  const files = {
    'backend-node/vitest.origin.js': "coverage: { include: ['src/api/origin.js', \"src/realtime/*.js\"], thresholds: { branches: 100, lines: 100 } }",
    'backend-node/vitest.weak.js': "coverage: { include: ['src/weak.js'], thresholds: { branches: 80, lines: 100 } }",
  };
  const entries = [
    { dir: 'frontend', script: 'full' },
    { dir: 'frontend', script: 'partial' },
    { dir: 'frontend', script: 'missing' },
    { dir: 'backend-node', script: 'origin' },
    { dir: 'backend-node', script: 'weak' },
    { dir: 'backend-node', script: 'plain' },
    { dir: '', command: `node --test --experimental-test-coverage --test-coverage-include=tools/x.mjs ${full} y.mjs` },
  ];
  const targets = coverageTargets(entries, (dir, name) => scripts[`${dir}/${name}`], (file) => files[file]);
  assert.deepEqual(targets, ['frontend/src/a.js', 'backend-node/src/api/origin.js', 'backend-node/src/realtime/*.js',
    'tools/x.mjs']);
});

test('coverageTargets tolerates a missing config and a config without an include list', () => {
  const read = { 'backend-node/c.js': 'coverage: { thresholds: { branches: 100, lines: 100 } }' };
  const targets = coverageTargets(
    [{ dir: 'backend-node', script: 'a' }, { dir: 'backend-node', script: 'b' }],
    (dir, name) => ({ a: 'vitest run --coverage --config gone.js', b: 'vitest run --coverage --config c.js' })[name],
    (file) => read[file] ?? null,
  );
  assert.deepEqual(targets, []);
});

test('globToRegExp and isCovered match paths and globs', () => {
  assert.equal(globToRegExp('src/**/*.js').test('src/api/a/b.js'), true);
  assert.equal(globToRegExp('src/**/*.js').test('src/a.js'), true);
  assert.equal(globToRegExp('src/*.js').test('src/api/a.js'), false);
  assert.equal(isCovered('frontend/hostPolicy.js', ['frontend/hostPolicy.js']), true);
  assert.equal(isCovered('frontend/hostPolicyXjs', ['frontend/hostPolicy.js']), false);
});

test('styleDeclarations reads .vue style blocks and .css files without comments', () => {
  const vue = '<template><div style="color: red;"></div></template>\n'
    + '<style scoped>\n/* reset: 0; */\n.a { display: flex; margin-top: 4px; }\n</style>';
  assert.deepEqual(styleDeclarations(vue, 'A.vue'), ['display: flex', 'margin-top: 4px']);
  assert.deepEqual(styleDeclarations('.b { color: red; }', 'style.css'), ['color: red']);
  assert.deepEqual(styleDeclarations('.c{display:flex}.d:hover{gap:4px;color:red}', 'x.css'), ['display: flex', 'gap: 4px', 'color: red']);
  assert.deepEqual(styleDeclarations(null, 'A.vue'), []);
  assert.deepEqual(styleDeclarations(undefined, 'style.css'), []);
});

test('addedDeclarations returns only what the change adds', () => {
  const before = '<style>.a { display: flex; display: flex; }</style>';
  const after = '<style>.a { display: flex; display: flex; display: flex; gap: 4px; }</style>';
  assert.deepEqual(addedDeclarations(before, after, 'A.vue'), ['display: flex', 'gap: 4px']);
  assert.deepEqual(addedDeclarations('', '.a { padding: 0; }', 'x.css'), ['padding: 0']);
});

test('isSpacing tells margin and padding apart', () => {
  assert.equal(isSpacing('margin: 0'), true);
  assert.equal(isSpacing('padding-inline: 4px'), true);
  assert.equal(isSpacing('display: flex'), false);
});

test('scanAddedLines finds leftovers that must not be merged', () => {
  // 検査の対象の語をそのまま書くと、このファイル自体が自己レビューで引っかかるため組み立てる。
  const debug = ['debug', 'ger;'].join('');
  const only = `${['it', 'only'].join('.')}('x', () => {});`;
  const todo = ['// TO', 'DO later'].join('');
  const { errors, todos } = scanAddedLines('frontend/src/a.js', [
    '<<<<<<< HEAD', '=======', '>>>>>>> main', debug, only, 'console.log(a);', 'console.log(b);', todo, 'const ok = 1;',
  ]);
  assert.equal(errors.length, 4); // ======= は Markdown の見出しにも使うので数えない
  assert.deepEqual(todos, [
    `frontend/src/a.js: ${todo} — 今回の依頼で片付けるべきものではないか`,
    'frontend/src/a.js: console.log を 2 か所足した。調査用なら消す。残すなら理由を説明できるか',
  ]);
  const readme = scanAddedLines('README.md', [`${debug} をこう使う`, 'console.log(x)', 'TODO という語の説明']);
  assert.deepEqual(readme, { errors: [], todos: [] });
  assert.deepEqual(scanAddedLines('tools/x.mjs', ['console.log(result);']), { errors: [], todos: [] });
});

test('checkCommitSubjects accepts the repository style and merges', () => {
  assert.deepEqual(checkCommitSubjects([
    'fix(player): return to pause (#464)', 'docs: add skills', "Merge branch 'main' into x", 'WIP',
  ]), ['コミットの件名が「種類(範囲): 内容」の形ではない: WIP']);
});

const isLayoutPath = (file) => file.startsWith('frontend/') || file.startsWith('css/');

test('reviewChanges asks for tests, records and layout checks', () => {
  const todos = reviewChanges([
    { file: 'frontend/src/a.js', status: 'M', kind: 'source' },
    { file: 'frontend/src/b.js', status: 'M', kind: 'source' },
    { file: 'frontend/src/C.vue', status: 'A', kind: 'component' },
    { file: 'frontend/src/gone.js', status: 'D', kind: 'source' },
    { file: '.github/workflows/webpack.yml', status: 'M', kind: 'workflow' },
  ], { coverage: ['frontend/src/b.js'], isLayoutPath });
  assert.equal(todos.length, 6);
  assert.match(todos[0], /^frontend\/src\/a\.js: CI で流れる/);
  assert.match(todos[1], /^frontend\/src\/C\.vue: 画面の部品/);
  assert.match(todos[2], /テストを1件も変えていない/);
  assert.match(todos[3], /基準画像は変えずに/);
  assert.match(todos[4], /検討記録/);
  assert.match(todos[5], /ワークフロー/);
});

test('reviewChanges accepts covered changes with tests and a record, and flags baseline updates', () => {
  const todos = reviewChanges([
    { file: 'frontend/src/b.js', status: 'M', kind: 'source' },
    { file: 'frontend/tests/b.unit.mjs', status: 'M', kind: 'test' },
    { file: 'docs/improvement-decisions/b.json', status: 'A', kind: 'decision' },
    { file: 'frontend/tests/layout-baselines/x.png', status: 'M', kind: 'baseline' },
  ], { coverage: ['frontend/src/b.js'], isLayoutPath });
  assert.equal(todos.length, 1);
  assert.match(todos[0], /基準画像を変えた/);
  assert.deepEqual(reviewChanges([{ file: 'README.md', status: 'M', kind: 'other' }],
    { coverage: [], isLayoutPath }), []);
  assert.deepEqual(reviewChanges([{ file: 'frontend/tests/a.unit.mjs', status: 'M', kind: 'test' }],
    { coverage: [], isLayoutPath }), []);
});
