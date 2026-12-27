#!/usr/bin/env node
// 自己レビューの材料を集め、見落としやすい作業の抜けを出す。リポジトリのルートで実行する。
//   node .claude/skills/soundowl-implement/scripts/self-review.mjs [--base origin/main]
// 終了コード 0: 要修正なし（要確認は全部読んで片付ける） / 1: 要修正あり / 2: 実行できない
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  addedDeclarations, checkCommitSubjects, ciScripts, classify, coverageTargets, isSpacing, reviewChanges,
  scanAddedLines,
} from './self-review-lib.mjs';

// 日本語のファイル名を引用符と8進数にしないように core.quotepath を切る
const git = (...args) => execFileSync('git', ['-c', 'core.quotepath=off', ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

function fail(message) {
  console.error(message);
  process.exit(2);
}

const args = process.argv.slice(2);
const baseIndex = args.indexOf('--base');
const baseRef = baseIndex >= 0 ? args[baseIndex + 1] : 'origin/main';
if (!fs.existsSync('AGENTS.md') || !fs.existsSync('.github/pull_request_template.md')) {
  fail('SoundOwl のリポジトリのルートで実行してください');
}

const dirty = git('status', '--porcelain', '--untracked-files=all').trim();
const errors = [];
const todos = [];
if (dirty) errors.push(`コミットしていない変更がある（レビューはコミットした内容で行う）:\n${dirty}`);

let base;
try {
  base = git('merge-base', baseRef, 'HEAD').trim();
} catch {
  fail(`${baseRef} との分岐点が分からない。git fetch origin main を実行してから再実行してください（浅いクローンなら git fetch --unshallow origin main）`);
}
const branch = git('rev-parse', '--abbrev-ref', 'HEAD').trim();
if (branch === 'main') errors.push('main の上で作業している。ブランチを作る（start.sh）');

const changes = git('diff', '--name-status', '--no-renames', `${base}...HEAD`).trim().split('\n').filter(Boolean)
  .map((line) => {
    const [status, file] = line.split('\t');
    return { status, file, kind: classify(file) };
  });
if (!changes.length) fail(`${baseRef} からの変更がありません`);

// CI で流れる C0/C1 100% のゲート
const workflowDir = '.github/workflows';
const workflows = fs.readdirSync(workflowDir).filter((f) => f.endsWith('.yml'))
  .map((f) => fs.readFileSync(path.join(workflowDir, f), 'utf8'));
const readPackageScript = (dir, name) => JSON.parse(fs.readFileSync(`${dir}/package.json`, 'utf8')).scripts?.[name];
const readFile = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);
const coverage = coverageTargets(ciScripts(workflows), readPackageScript, readFile);
const { isLayoutPath } = await import(pathToFileURL(path.resolve('frontend/tests/scripts/layout-ci-jobs.mjs')).href);

todos.push(...reviewChanges(changes, { coverage, isLayoutPath }));

// 追加した行とスタイル
for (const change of changes.filter((c) => c.status !== 'D' && c.kind !== 'baseline')) {
  const diff = git('diff', '-U0', `${base}...HEAD`, '--', change.file);
  const added = diff.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++')).map((l) => l.slice(1));
  const scanned = scanAddedLines(change.file, added);
  errors.push(...scanned.errors);
  todos.push(...scanned.todos);
  if (/\.(vue|css)$/.test(change.file)) {
    const before = change.status === 'A' ? '' : git('show', `${base}:${change.file}`);
    const after = git('show', `HEAD:${change.file}`);
    for (const declaration of addedDeclarations(before, after, change.file)) {
      todos.push(isSpacing(declaration)
        ? `${change.file}: 余白「${declaration}」を CSS で足した。Vuetify の余白クラス（ma-*, pa-*, ga-*）で書けないか。CSS にするなら理由をコメントに書く`
        : `${change.file}: 「${declaration}」を CSS で足した。Vuetify のクラス（d-flex, align-center, text-truncate など）で書けないか`);
    }
  }
}

// 検討記録
for (const change of changes.filter((c) => c.kind === 'decision' && c.status !== 'D')) {
  const record = JSON.parse(fs.readFileSync(change.file, 'utf8'));
  const actions = ['investigate', ...(record.decision === 'adopt' ? ['implement'] : [])];
  for (const action of actions) {
    const run = spawnSync(process.execPath, ['tools/check-improvement.mjs', action, change.file], { encoding: 'utf8' });
    if (run.status !== 0) errors.push(`check-improvement ${action} ${change.file} が失敗:\n${run.stdout}${run.stderr}`);
  }
  if (record.decision === 'adopt') {
    const run = spawnSync(process.execPath, ['tools/check-improvement.mjs', 'complete', change.file], { encoding: 'utf8' });
    if (run.status !== 0) todos.push(`${change.file}: 完了の照合（check-improvement complete）がまだ通らない。完了を報告する前に completion を書いて通す`);
  }
}

// コミット
const subjects = git('log', '--format=%s', `${base}..HEAD`).trim().split('\n').filter(Boolean);
todos.push(...checkCommitSubjects(subjects));

console.log(`# 自己レビュー（${branch}、分岐点 ${base.slice(0, 7)}）\n`);
console.log(git('diff', '--stat', `${base}...HEAD`));
console.log(`## 要修正（${errors.length}件）`);
for (const e of errors) console.log(`- ${e}`);
console.log(`\n## 要確認（${new Set(todos).size}件）— 1件ずつ、直すか、直さない理由を PR 本文かコメントに書く`);
for (const t of [...new Set(todos)]) console.log(`- ${t}`);
console.log(`\n## 次にすること\n- 変更全体を読む: git diff ${base.slice(0, 7)}...HEAD`);
console.log('- 読みながら SKILL.md の「自己レビューで読む観点」を1つずつ確かめる');
process.exit(errors.length ? 1 : 0);
