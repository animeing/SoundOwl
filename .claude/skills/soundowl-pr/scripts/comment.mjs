#!/usr/bin/env node
// PR にコメントする。末尾に Claude Code の署名を付ける（承認コメントと見分けるため、必ずこれで書く）。
//   node .claude/skills/soundowl-pr/scripts/comment.mjs <PR番号> --body-file <F>
//   node .claude/skills/soundowl-pr/scripts/comment.mjs <PR番号> --body-file <F> --reply-to <行コメントのid> [--resolve]
// --resolve は返信したスレッドを解決済みにする（直したか、直さない理由を返信したときだけ）。
import fs from 'node:fs';
import { api, repoSlug } from './github.mjs';
import { withFooter } from './pr-lib.mjs';

const args = process.argv.slice(2);
const number = Number(args[0]);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const bodyFile = option('--body-file');
const replyTo = option('--reply-to');
if (!(Number.isInteger(number) && number > 0) || !bodyFile || !fs.existsSync(bodyFile)
  || (args.includes('--reply-to') && !/^\d+$/.test(replyTo ?? '')) || (args.includes('--resolve') && !replyTo)) {
  console.error('使い方: comment.mjs <PR番号> --body-file <F> [--reply-to <行コメントのid> [--resolve]]');
  process.exit(2);
}
const body = withFooter(fs.readFileSync(bodyFile, 'utf8'));
if (/@codex\b/.test(body)) {
  console.error('Codex のレビューは依頼しない方針です（@codex を消す）');
  process.exit(1);
}
const repo = repoSlug();
const posted = replyTo
  ? api(`repos/${repo}/pulls/${number}/comments/${replyTo}/replies`, { method: 'POST', input: { body } })
  : api(`repos/${repo}/issues/${number}/comments`, { method: 'POST', input: { body } });
console.log(`コメントしました: ${posted.html_url}`);
if (args.includes('--resolve')) {
  api(`repos/${repo}/pulls/${number}/ccr/comments/${replyTo}/resolve`, { method: 'POST' });
  console.log('スレッドを解決済みにしました');
}
