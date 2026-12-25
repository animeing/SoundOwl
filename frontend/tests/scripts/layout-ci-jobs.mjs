// 画面チェックCI（.github/workflows/frontend-layout.yml）の並列化と集約で使う判定。
// 比較の判定そのものは layout-regression.spec.mjs が行い、ここではジョブの分け方と結果のまとめ方だけを扱う。
import fs from 'node:fs';
import path from 'node:path';

const LAYOUT_PATH_PREFIXES = ['frontend/', 'css/', 'img/'];
const LAYOUT_PATH_FILES = ['index.html', 'manifest.json', '.github/workflows/frontend-layout.yml'];
const SUMMARY_ARTIFACT_PREFIX = 'frontend-layout-summary-';
const REGRESSION_ARTIFACT_PREFIX = 'frontend-layout-regression-';

// 以前のワークフローの paths（frontend/** など）と同じ対象かを返す。
function isLayoutPath(file) {
  return LAYOUT_PATH_PREFIXES.some((prefix) => file.startsWith(prefix)) || LAYOUT_PATH_FILES.includes(file);
}

// git diff --name-only -z の出力から、画面チェックが必要かを返す。
function hasLayoutChanges(nulSeparatedFiles) {
  return nulSeparatedFiles.split('\0').filter(Boolean).some(isLayoutPath);
}

// 各ジョブの絞り込みがちょうど1サイズを選び、全サイズを漏れなく覆うことを確かめてサイズ一覧を返す。
function planViewports(viewports, selectViewports) {
  const sizes = viewports.map((viewport) => `${viewport.width}x${viewport.height}`);
  const covered = new Set();
  for (const size of sizes) {
    const selected = selectViewports(size);
    if (selected.length !== 1) {
      throw new Error(`Viewport filter ${size} selects ${selected.length} viewports`);
    }
    covered.add(selected[0].name);
  }
  if (covered.size !== viewports.length) {
    throw new Error('Viewport filters do not cover every configured viewport');
  }
  return sizes;
}

function summaryArtifactName(label, viewport) {
  return `${SUMMARY_ARTIFACT_PREFIX}${label}-${viewport}`;
}

// 計画した「ブラウザ × 表示サイズ」のうち、summary.json が届かなかった組を返す。
function findMissingSummaries(rootDir, labels, viewports) {
  const missing = [];
  for (const label of labels) {
    for (const viewport of viewports) {
      if (!containsFile(path.join(rootDir, summaryArtifactName(label, viewport)), 'summary.json')) {
        missing.push({ label, viewport });
      }
    }
  }
  return missing;
}

function containsFile(directory, fileName) {
  if (!fs.existsSync(directory)) return false;
  return fs.readdirSync(directory, { withFileTypes: true }).some((entry) => (entry.isDirectory()
    ? containsFile(path.join(directory, entry.name), fileName)
    : entry.name === fileName));
}

function missingSummaryMarkdown(missing) {
  if (missing.length === 0) return '';
  return [
    '# Layout results not received',
    '',
    'These jobs stopped before writing their comparison results, so they are not counted in the layout difference tables.',
    '',
    '| Browser | Viewport | Result |',
    '| --- | --- | --- |',
    ...missing.map(({ label, viewport }) => `| ${label} | ${viewport} | No result |`),
    '',
  ].join('\n');
}

// publish-layout-summary.mjs の案内は分割前の成果物名なので、表示サイズ付きの名前に直す。
function fixArtifactHint(markdown, label) {
  return markdown.replaceAll(
    `\`${REGRESSION_ARTIFACT_PREFIX}${label}\``,
    `\`${REGRESSION_ARTIFACT_PREFIX}${label}-<width>x<height>\` (one artifact per viewport)`,
  );
}

// 集約ジョブの合否。必須チェックとして、比較が全て成功したか、対象外で全て飛ばした場合だけ成功にする。
function decideVerdict({ plan, run, unit, regression, missing }) {
  if (plan !== 'success') {
    return { ok: false, message: 'The plan job did not succeed.' };
  }
  if (run === 'true') {
    if (unit !== 'success' || regression !== 'success') {
      return { ok: false, message: 'At least one layout job did not succeed.' };
    }
    if (missing < 0) {
      return { ok: false, message: 'The received layout results were not counted.' };
    }
    if (missing !== 0) {
      return { ok: false, message: `${missing} layout results were not received.` };
    }
    return { ok: true, message: 'Every layout job passed.' };
  }
  if (run === 'false') {
    if (unit !== 'skipped' || regression !== 'skipped') {
      return { ok: false, message: 'Layout jobs ran although no layout-related files changed.' };
    }
    return { ok: true, message: 'No layout-related files changed, so the layout comparison was not needed.' };
  }
  return { ok: false, message: 'The plan job did not decide whether to run the layout comparison.' };
}

function readNeeds(needsJson, missingText) {
  const needs = JSON.parse(needsJson);
  // 集約ステップが数えなかった場合（空・未設定）は、届いた件数が分からないので -1 にする。
  const missing = /^\d+$/.test(String(missingText ?? '')) ? Number(missingText) : -1;
  return {
    plan: needs.plan?.result,
    run: needs.plan?.outputs?.run,
    unit: needs['layout-unit']?.result,
    regression: needs['layout-regression']?.result,
    missing,
  };
}

// ワークフローから呼ぶ入口。入出力を引数で受け取り、終了コードを返す。
async function main(args, io) {
  const [command, ...rest] = args;
  if (command === 'changes') {
    io.output(`run=${hasLayoutChanges(io.stdin)}`);
    return 0;
  }
  if (command === 'viewports') {
    const { VIEWPORTS, selectViewports } = await import('../layout-regression-config.mjs');
    const sizes = planViewports(VIEWPORTS, selectViewports);
    io.output(`viewports=${JSON.stringify(sizes)}`);
    io.log(`Viewports: ${sizes.join(', ')}`);
    return 0;
  }
  if (command === 'missing') {
    const labels = JSON.parse(io.env.LAYOUT_TARGETS).map((target) => target.label);
    const viewports = JSON.parse(io.env.LAYOUT_VIEWPORTS);
    const missing = findMissingSummaries(rest[0], labels, viewports);
    io.output(`missing=${missing.length}`);
    io.summary(missingSummaryMarkdown(missing));
    for (const { label, viewport } of missing) {
      io.log(`::error::No layout result was received from ${label} ${viewport}.`);
    }
    return 0;
  }
  if (command === 'fix-artifact-hint') {
    const [label, file] = rest;
    fs.writeFileSync(file, fixArtifactHint(fs.readFileSync(file, 'utf8'), label));
    return 0;
  }
  if (command === 'verdict') {
    const verdict = decideVerdict(readNeeds(io.env.NEEDS, io.env.MISSING));
    io.log(verdict.ok ? verdict.message : `::error::${verdict.message}`);
    return verdict.ok ? 0 : 1;
  }
  io.log(`Unknown command: ${command}`);
  return 2;
}

export {
  decideVerdict,
  findMissingSummaries,
  fixArtifactHint,
  hasLayoutChanges,
  isLayoutPath,
  main,
  missingSummaryMarkdown,
  planViewports,
  readNeeds,
};
