// 画面チェックCIの並列化・集約の判定（tests/scripts/layout-ci-jobs.mjs）を検証する。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { VIEWPORTS, selectViewports } from './layout-regression-config.mjs';
import {
  decideVerdict,
  findMissingSummaries,
  fixArtifactHint,
  hasLayoutChanges,
  isLayoutPath,
  main,
  missingSummaryMarkdown,
  planViewports,
  readNeeds,
} from './scripts/layout-ci-jobs.mjs';

function captureIo(env = {}, stdin = '') {
  const io = { env, stdin, logs: [], outputs: [], summaries: [] };
  io.log = (text) => io.logs.push(text);
  io.output = (text) => io.outputs.push(text);
  io.summary = (text) => io.summaries.push(text);
  return io;
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'layout-ci-jobs-'));
}

function writeSummary(rootDir, artifactName, nested) {
  const dir = nested ? path.join(rootDir, artifactName, 'chromium-dark-1920x1080') : path.join(rootDir, artifactName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'summary.json'), '{}\n');
}

test('layout paths match the former workflow paths filter', () => {
  for (const file of ['frontend/src/a.vue', 'frontend/tests/deep/x.mjs', 'css/style.css', 'img/a.png', 'index.html', 'manifest.json', '.github/workflows/frontend-layout.yml']) {
    assert.equal(isLayoutPath(file), true, file);
  }
  for (const file of ['backend-node/src/a.js', 'README.md', 'docs/index.html', 'frontend', '.github/workflows/webpack.yml', 'cssx/a.css']) {
    assert.equal(isLayoutPath(file), false, file);
  }
});

test('changed files decide whether the comparison runs', () => {
  assert.equal(hasLayoutChanges('backend-node/a.js\0README.md\0'), false);
  assert.equal(hasLayoutChanges('README.md\0frontend/src/a.vue\0'), true);
  assert.equal(hasLayoutChanges(''), false);
});

test('the configured viewports split into one filter each', () => {
  assert.deepEqual(planViewports(VIEWPORTS, selectViewports), ['1920x1080', '768x1024', '390x844', '320x667']);
});

test('a filter that selects several viewports stops the plan', () => {
  const viewports = [{ name: 'a', width: 1, height: 2 }, { name: 'b', width: 11, height: 2 }];
  const select = (size) => viewports.filter((viewport) => `${viewport.width}x${viewport.height}`.includes(size));
  assert.throws(() => planViewports(viewports, select), /1x2 selects 2 viewports/);
});

test('filters that do not cover every viewport stop the plan', () => {
  const viewports = [{ name: 'a', width: 1, height: 2 }, { name: 'b', width: 3, height: 4 }];
  assert.throws(() => planViewports(viewports, () => [viewports[0]]), /do not cover every configured viewport/);
});

test('missing summaries are listed per browser and viewport', () => {
  const root = makeTempDir();
  writeSummary(root, 'frontend-layout-summary-windows-chromium-1920x1080', true);
  writeSummary(root, 'frontend-layout-summary-ubuntu-firefox-1920x1080', false);
  fs.mkdirSync(path.join(root, 'frontend-layout-summary-ubuntu-firefox-390x844', 'empty'), { recursive: true });
  assert.deepEqual(
    findMissingSummaries(root, ['windows-chromium', 'ubuntu-firefox'], ['1920x1080', '390x844']),
    [
      { label: 'windows-chromium', viewport: '390x844' },
      { label: 'ubuntu-firefox', viewport: '390x844' },
    ],
  );
  assert.deepEqual(findMissingSummaries(path.join(root, 'none'), ['a'], ['1x1']), [{ label: 'a', viewport: '1x1' }]);
});

test('missing results are shown as No result rows', () => {
  assert.equal(missingSummaryMarkdown([]), '');
  const markdown = missingSummaryMarkdown([{ label: 'ubuntu-firefox', viewport: '390x844' }]);
  assert.match(markdown, /\| ubuntu-firefox \| 390x844 \| No result \|/);
});

test('the artifact hint names the per-viewport artifacts', () => {
  const markdown = 'Detailed screenshots and comparison JSON are in `frontend-layout-regression-ubuntu-firefox`.\n';
  assert.equal(
    fixArtifactHint(markdown, 'ubuntu-firefox'),
    'Detailed screenshots and comparison JSON are in `frontend-layout-regression-ubuntu-firefox-<width>x<height>` (one artifact per viewport).\n',
  );
});

test('the verdict passes only when every planned job passed or every job was skipped', () => {
  const cases = [
    [{ plan: 'success', run: 'true', unit: 'success', regression: 'success', missing: 0 }, true, /Every layout job passed/],
    [{ plan: 'failure', run: 'true', unit: 'success', regression: 'success', missing: 0 }, false, /plan job did not succeed/],
    [{ plan: 'cancelled', run: undefined, unit: 'skipped', regression: 'skipped', missing: 0 }, false, /plan job did not succeed/],
    [{ plan: 'success', run: 'true', unit: 'failure', regression: 'success', missing: 0 }, false, /did not succeed/],
    [{ plan: 'success', run: 'true', unit: 'success', regression: 'failure', missing: 0 }, false, /did not succeed/],
    [{ plan: 'success', run: 'true', unit: 'success', regression: 'cancelled', missing: 0 }, false, /did not succeed/],
    [{ plan: 'success', run: 'true', unit: 'success', regression: 'skipped', missing: 0 }, false, /did not succeed/],
    [{ plan: 'success', run: 'true', unit: 'success', regression: 'success', missing: 1 }, false, /1 layout results were not received/],
    [{ plan: 'success', run: 'true', unit: 'success', regression: 'success', missing: -1 }, false, /were not counted/],
    [{ plan: 'success', run: 'false', unit: 'skipped', regression: 'skipped', missing: 0 }, true, /not needed/],
    [{ plan: 'success', run: 'false', unit: 'success', regression: 'skipped', missing: 0 }, false, /ran although/],
    [{ plan: 'success', run: 'false', unit: 'skipped', regression: 'success', missing: 0 }, false, /ran although/],
    [{ plan: 'success', run: '', unit: 'skipped', regression: 'skipped', missing: 0 }, false, /did not decide/],
  ];
  for (const [input, ok, message] of cases) {
    const verdict = decideVerdict(input);
    assert.equal(verdict.ok, ok, JSON.stringify(input));
    assert.match(verdict.message, message, JSON.stringify(input));
  }
});

test('job results are read from the needs context', () => {
  const needs = {
    plan: { result: 'success', outputs: { run: 'true' } },
    'layout-unit': { result: 'success' },
    'layout-regression': { result: 'failure' },
  };
  assert.deepEqual(readNeeds(JSON.stringify(needs), '2'), {
    plan: 'success', run: 'true', unit: 'success', regression: 'failure', missing: 2,
  });
  assert.deepEqual(readNeeds('{"plan":{"result":"failure"}}', ''), {
    plan: 'failure', run: undefined, unit: undefined, regression: undefined, missing: -1,
  });
  assert.equal(readNeeds('{}', '0').missing, 0);
  assert.equal(readNeeds('{}', 'x').missing, -1);
  assert.deepEqual(readNeeds('{}', undefined), {
    plan: undefined, run: undefined, unit: undefined, regression: undefined, missing: -1,
  });
});

test('the changes command writes the run output', async () => {
  const io = captureIo({}, 'frontend/a.vue\0');
  assert.equal(await main(['changes'], io), 0);
  assert.deepEqual(io.outputs, ['run=true']);
});

test('the viewports command writes the planned sizes', async () => {
  const io = captureIo();
  assert.equal(await main(['viewports'], io), 0);
  assert.deepEqual(io.outputs, ['viewports=["1920x1080","768x1024","390x844","320x667"]']);
  assert.match(io.logs[0], /1920x1080/);
});

test('the missing command reports results that did not arrive', async () => {
  const root = makeTempDir();
  writeSummary(root, 'frontend-layout-summary-ubuntu-firefox-1920x1080', false);
  const env = {
    LAYOUT_TARGETS: JSON.stringify([{ label: 'ubuntu-firefox' }]),
    LAYOUT_VIEWPORTS: JSON.stringify(['1920x1080', '390x844']),
  };
  const io = captureIo(env);
  assert.equal(await main(['missing', root], io), 0);
  assert.deepEqual(io.outputs, ['missing=1']);
  assert.match(io.summaries[0], /390x844 \| No result/);
  assert.deepEqual(io.logs, ['::error::No layout result was received from ubuntu-firefox 390x844.']);
});

test('the fix-artifact-hint command rewrites the combined table', async () => {
  const file = path.join(makeTempDir(), 'summary.md');
  fs.writeFileSync(file, 'in `frontend-layout-regression-windows-chromium`.\n');
  assert.equal(await main(['fix-artifact-hint', 'windows-chromium', file], captureIo()), 0);
  assert.equal(fs.readFileSync(file, 'utf8'), 'in `frontend-layout-regression-windows-chromium-<width>x<height>` (one artifact per viewport).\n');
});

test('the verdict command sets the exit code', async () => {
  const passed = captureIo({
    NEEDS: JSON.stringify({
      plan: { result: 'success', outputs: { run: 'false' } },
      'layout-unit': { result: 'skipped' },
      'layout-regression': { result: 'skipped' },
    }),
    MISSING: '',
  });
  assert.equal(await main(['verdict'], passed), 0);
  assert.match(passed.logs[0], /not needed/);

  const failed = captureIo({ NEEDS: JSON.stringify({ plan: { result: 'failure' } }), MISSING: '0' });
  assert.equal(await main(['verdict'], failed), 1);
  assert.equal(failed.logs[0], '::error::The plan job did not succeed.');
});

test('an unknown command fails', async () => {
  const io = captureIo();
  assert.equal(await main(['other'], io), 2);
  assert.deepEqual(io.logs, ['Unknown command: other']);
});
