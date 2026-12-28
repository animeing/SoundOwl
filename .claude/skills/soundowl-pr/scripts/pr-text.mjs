#!/usr/bin/env node
// PR のタイトルと本文を確かめ、PR を作る・本文を直す。リポジトリのルートで実行する。
//   node .claude/skills/soundowl-pr/scripts/pr-text.mjs check  --title <T> --body-file <F> [--final]
//   node .claude/skills/soundowl-pr/scripts/pr-text.mjs create --title <T> --body-file <F>
//   node .claude/skills/soundowl-pr/scripts/pr-text.mjs update <PR番号> --body-file <F> [--title <T>]
// create は今のブランチを push してから PR を作る。本文の確かめに通らないと何もしない。
import fs from 'node:fs';
import { api, git, repoSlug } from './github.mjs';
import { checkBody, checkTitle } from './pr-lib.mjs';

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function usage(message) {
  if (message) console.error(message);
  console.error('使い方: pr-text.mjs check|create --title <T> --body-file <F> [--final] / update <PR番号> --body-file <F> [--title <T>]');
  process.exit(2);
}

const [command, ...rest] = process.argv.slice(2);
if (!['check', 'create', 'update'].includes(command)) usage();
const number = command === 'update' ? Number(rest.shift()) : null;
if (command === 'update' && !(Number.isInteger(number) && number > 0)) usage('PR番号が必要です');
const bodyFile = option(rest, '--body-file');
if (!bodyFile || !fs.existsSync(bodyFile)) usage('--body-file のファイルがありません');
const body = fs.readFileSync(bodyFile, 'utf8');
const repo = repoSlug();
const title = option(rest, '--title') ?? (command === 'update' ? api(`repos/${repo}/pulls/${number}`).title : undefined);
if (!title) usage('--title が必要です');

const errors = [...checkTitle(title), ...checkBody(body, { final: rest.includes('--final') })];
const finalErrors = checkBody(body, { final: true }).filter((e) => !errors.includes(e));
for (const e of errors) console.error(`NG: ${e}`);
for (const e of finalErrors) console.log(`承認依頼までに直す: ${e}`);
if (errors.length) process.exit(1);
if (command === 'check') {
  console.log('OK');
  process.exit(0);
}

if (command === 'create') {
  const branch = git('rev-parse', '--abbrev-ref', 'HEAD');
  if (branch === 'main' || branch === 'HEAD') usage('main 以外のブランチで実行してください');
  if (git('status', '--porcelain', '--untracked-files=all')) usage('コミットしていない変更があります');
  git('push', '--quiet', '-u', 'origin', branch);
  const pr = api(`repos/${repo}/pulls`, { method: 'POST', input: { title, body, head: branch, base: 'main' } });
  console.log(`PR を作りました: #${pr.number} ${pr.html_url}`);
} else {
  const pr = api(`repos/${repo}/pulls/${number}`, { method: 'PATCH', input: { title, body } });
  console.log(`PR の説明を更新しました: #${pr.number} ${pr.html_url}`);
}
