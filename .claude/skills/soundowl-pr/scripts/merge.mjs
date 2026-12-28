#!/usr/bin/env node
// pr-gate の判定が READY_TO_MERGE のときだけ、判定した head のまま squash でマージする。
//   node .claude/skills/soundowl-pr/scripts/merge.mjs <PR番号> --seen <印>
// マージの後、承認と最後のコード変更をコメントに残す（dependabot の PR は CI 全件成功を残す）。
import { api } from './github.mjs';
import { evaluate, parseArgs } from './pr-gate.mjs';
import { DEPENDABOT_LOGIN, toJst, withFooter } from './pr-lib.mjs';

const options = parseArgs(process.argv.slice(2));
if (!options || !options.seen) {
  console.error('使い方: merge.mjs <PR番号> --seen <印>（印は pr-gate.mjs が最後に出すもの）');
  process.exit(2);
}

const { state, result } = await evaluate(options.number, options.seen);
if (result.verdict !== 'READY_TO_MERGE') {
  console.error(`マージしない。判定: ${result.verdict}`);
  for (const r of result.reasons) console.error(`- ${r}`);
  process.exit(1);
}

const { repo, pr, codeChange, approval } = state;
const merged = api(`repos/${repo}/pulls/${pr.number}/merge`, {
  method: 'PUT',
  // 判定した head から動いていたら GitHub が断る
  fields: { merge_method: 'squash', sha: pr.head },
});
if (!merged?.merged) {
  console.error(`マージできなかった: ${JSON.stringify(merged)}`);
  process.exit(1);
}
const after = api(`repos/${repo}/pulls/${pr.number}`);
if (!after.merged_at) {
  console.error('マージの結果を確かめられない。PR を開いて確かめる');
  process.exit(1);
}

const note = pr.author === DEPENDABOT_LOGIN
  ? `CI が全件成功していることを確かめてマージしました（head ${pr.head.slice(0, 7)}）。`
  : `承認コメント（${toJst(approval.createdAt)}、最後のコード変更 ${codeChange ? codeChange.sha.slice(0, 7) : 'なし'} より後）を確かめてマージしました。CI は全件成功していました。`;
api(`repos/${repo}/issues/${pr.number}/comments`, { method: 'POST', input: { body: withFooter(note) } });
console.log(`マージしました: ${after.html_url}（${merged.sha.slice(0, 7)}）`);
