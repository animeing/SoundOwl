import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  checkBody, checkTitle, commentsToken, decide, FOOTER, isApproval, lastCodeChange,
  latestApproval, ownerNotes, PENDING_MARK, summarizeChecks, toJst, withFooter,
} from './pr-lib.mjs';

const RUN = 'https://github.com/animeing/SoundOwl/actions/runs/123';
const goodBody = (resultLine = `結合テストの実行結果: ${RUN}`) => [
  'はじめの行（見出しの前）',
  '## 経緯', '依頼があった。',
  '## 変更内容', '変えた。',
  '## 単体テスト', '| テスト対象 | 期待値 |', '| --- | --- |', '| a | b |',
  '## 結合テスト', '| 要素1 | テスト実施要否 | 不要とした理由 |', '| --- | --- | --- |',
  '| x | ◯ |  |', '| y | × | 単体テストで担保 |',
  resultLine,
].join('\n');

test('withFooter adds the signature once', () => {
  assert.equal(withFooter('本文\n\n'), `本文${FOOTER}`);
  assert.equal(withFooter(`本文${FOOTER}`), `本文${FOOTER.trimEnd()}\n`);
});

test('checkTitle accepts the template forms and rejects the rest', () => {
  assert.deepEqual(checkTitle('#468 アルバムを分ける'), []);
  assert.deepEqual(checkTitle('実装用のスキルを足す'), []);
  assert.deepEqual(checkTitle('  '), ['タイトルが空です']);
  assert.deepEqual(checkTitle(undefined), ['タイトルが空です']);
  assert.equal(checkTitle('#abc 直す').length, 1);
  assert.equal(checkTitle('[WIP] 直す').length, 1);
  assert.equal(checkTitle('fix(player): 直す').length, 1);
});

test('checkBody passes a filled body', () => {
  assert.deepEqual(checkBody(goodBody()), []);
  assert.deepEqual(checkBody(goodBody(), { final: true }), []);
});

test('checkBody finds each template leftover', () => {
  const errors = checkBody([
    '## 経緯', '<!-- 説明 -->',
    '## 単体テスト', '|  |  |  |',
    '## 結合テスト', '|  | x | ◯ |', '| y | × |  | 不要なため未実施 |',
  ].join('\n'));
  assert.deepEqual(errors, [
    '「## 経緯」の中身がない',
    '「## 変更内容」の見出しがない',
    '「## 単体テスト」の中身がない',
    'テンプレートの説明コメント（<!-- -->）を消していない',
    '表に空の行（テンプレートのままの行）が残っている',
    '表の先頭の列が空の行がある: |  | x | ◯ |',
    '× の行に不要とした理由がない: | y | × |  | 不要なため未実施 |',
    '「結合テストの実行結果:」の行がない',
  ]);
  assert.equal(checkBody(undefined).length, 5);
});

test('checkBody requires the CI link and no pending mark only in the final check', () => {
  const pending = goodBody(`結合テストの実行結果: ${PENDING_MARK}`);
  assert.deepEqual(checkBody(pending), []);
  assert.deepEqual(checkBody(pending, { final: true }), [
    '「結合テストの実行結果:」に Actions の実行へのリンクがない',
    `${PENDING_MARK} が残っている（CI の結果で書き換える）`,
  ]);
});

test('isApproval accepts only the owner plain approval without the Claude signature', () => {
  const owner = 'animeing';
  assert.equal(isApproval({ user: owner, body: '承認します。' }, owner), true);
  assert.equal(isApproval({ user: owner, body: ' 承認 ' }, owner), true);
  assert.equal(isApproval({ user: owner, body: `承認します${FOOTER}` }, owner), false);
  assert.equal(isApproval({ user: owner, body: '承認しますが、1点だけ直してください' }, owner), false);
  assert.equal(isApproval({ user: 'someone', body: '承認します' }, owner), false);
  assert.equal(isApproval({ user: owner }, owner), false);
  assert.equal(isApproval(null, owner), false);
});

test('ownerNotes lists owner comments that are neither Claude, an approval nor a bot command', () => {
  const owner = 'animeing';
  const notes = ownerNotes([
    { user: owner, body: '承認します' },
    { user: owner, body: `返信${FOOTER}` },
    { user: owner, body: 'ここを直して' },
    { user: owner, body: '  ' },
    { user: owner },
    { user: owner, body: ' /update-layout-baselines ' },
    { user: owner, body: '@dependabot rebase' },
    { user: owner, body: '', state: 'CHANGES_REQUESTED' },
    { user: 'bot', body: 'hello' },
  ], owner);
  assert.deepEqual(notes.map((n) => n.body), ['ここを直して', '']);
});

test('lastCodeChange skips clean merges of main only', () => {
  const a = { sha: 'a', parents: ['p'] };
  const clean = { sha: 'b', parents: ['a', 'm'] };
  const unknown = { sha: 'c', parents: ['b', 'm2'] };
  assert.equal(lastCodeChange([], () => true), null);
  assert.equal(lastCodeChange([a, clean], (c) => c.sha === 'b'), a);
  assert.equal(lastCodeChange([a, clean, unknown], (c) => (c.sha === 'b' ? true : null)), unknown);
  assert.equal(lastCodeChange([clean], () => true), null);
  assert.equal(lastCodeChange([a], () => { throw new Error('not called for a normal commit'); }), a);
});

test('commentsToken changes when a comment is added or edited', () => {
  const items = [{ kind: 'comment', id: 1, updatedAt: 't1', body: 'a' }, { kind: 'review', id: 2, updatedAt: 't2' }];
  const token = commentsToken(items);
  assert.match(token, /^[0-9a-f]{12}$/);
  assert.equal(commentsToken([...items].reverse()), token);
  assert.notEqual(commentsToken([{ ...items[0], updatedAt: 't3' }, items[1]]), token);
  // レビューの本文の編集は updatedAt が変わらないので、本文で気づく
  assert.notEqual(commentsToken([items[0], { ...items[1], body: '直した' }]), token);
  assert.notEqual(commentsToken([...items, { kind: 'comment', id: 3, updatedAt: 't4' }]), token);
});

test('summarizeChecks separates pending, failed and missing required checks', () => {
  const checks = [
    { name: 'build-and-test', status: 'completed', conclusion: 'success' },
    { name: 'layout', status: 'in_progress', conclusion: null },
    { name: 'lint', status: 'completed', conclusion: 'failure' },
    { name: 'skip', status: 'completed', conclusion: 'skipped' },
  ];
  const summary = summarizeChecks(checks, ['build-and-test', 'frontend-layout-regression']);
  assert.deepEqual(summary.pending.map((c) => c.name), ['layout']);
  assert.deepEqual(summary.failed.map((c) => c.name), ['lint']);
  assert.deepEqual(summary.missingRequired, ['frontend-layout-regression']);
  assert.equal(summary.total, 4);
});

const readyState = (overrides = {}) => ({
  pr: { state: 'open', draft: false, mergeable: true, mergeableState: 'clean', author: 'animeing', ...overrides.pr },
  ci: { pending: [], failed: [], missingRequired: [], total: 3, ...overrides.ci },
  unresolvedThreads: [],
  titleErrors: [],
  bodyErrors: [],
  token: 'tok',
  seen: 'tok',
  codeChange: { sha: 'abcdef1234', date: '2026-12-27T10:00:00Z' },
  approval: { createdAt: '2026-12-27T11:00:00Z' },
  ...overrides.rest,
});

test('decide lists every blocker', () => {
  const result = decide({
    ...readyState({
      pr: { state: 'closed', draft: true, mergeable: false, mergeableState: 'behind' },
      ci: { pending: [{ name: 'p' }], failed: [{ name: 'f', conclusion: 'failure' }], missingRequired: ['r'], total: 0 },
    }),
    unresolvedThreads: [{ path: 'a.js', line: 3 }, { path: 'b.js', line: null }],
    titleErrors: ['t'],
    bodyErrors: ['b'],
    seen: undefined,
  });
  assert.equal(result.verdict, 'NOT_READY');
  assert.deepEqual(result.reasons, [
    'PR が open ではない（closed）',
    '下書き（draft）のまま',
    'CI の結果がまだ1件もない',
    'CI 実行中: p',
    'CI 失敗: f（failure）',
    '必須チェックが成功していない: r',
    'main と競合している',
    'main より古い（必須チェックは最新の main が前提。main を取り込む）',
    '未解決のレビュー: a.js:3',
    '未解決のレビュー: b.js',
    'PR の説明: t',
    'PR の説明: b',
    'コメントを読んだ印がない（一覧を読み、--seen tok を付けて再実行）',
  ]);
});

test('decide waits for GitHub to compute mergeability and catches a dirty state', () => {
  assert.deepEqual(decide(readyState({ pr: { mergeable: null } })).reasons,
    ['main との競合の判定がまだ出ていない（少し待って再実行）']);
  assert.deepEqual(decide(readyState({ pr: { mergeableState: 'dirty' } })).reasons, ['main と競合している']);
});

test('decide merges dependabot pull requests on green CI without an approval', () => {
  const result = decide(readyState({ pr: { author: 'dependabot[bot]' }, rest: { approval: null } }));
  assert.equal(result.verdict, 'READY_TO_MERGE');
});

test('decide asks for an approval when none is newer than the last code change', () => {
  assert.deepEqual(decide(readyState({ rest: { approval: null } })),
    { verdict: 'READY_FOR_APPROVAL_REQUEST', reasons: ['承認コメントがない'] });
  const stale = decide(readyState({ rest: { approval: { createdAt: '2026-12-27T09:00:00Z' } } }));
  assert.equal(stale.verdict, 'READY_FOR_APPROVAL_REQUEST');
  assert.match(stale.reasons[0], /abcdef1/);
});

test('decide allows the merge after a fresh approval', () => {
  assert.equal(decide(readyState()).verdict, 'READY_TO_MERGE');
  assert.match(decide(readyState({ rest: { codeChange: null } })).reasons[0], /（なし）/);
});

test('decide stops a merge when the owner wrote after the approval', () => {
  const owner = 'animeing';
  const approval = { user: owner, body: '承認します', createdAt: '2026-12-27T11:00:00Z' };
  const rest = (conversation) => ({ owner, conversation, approval });
  const hold = { user: owner, body: 'やっぱりマージは待ってください', createdAt: '2026-12-27T12:00:00Z', url: 'u1' };
  const changes = { user: owner, body: '', state: 'CHANGES_REQUESTED', createdAt: '2026-12-27T12:00:00Z', id: 9 };
  const earlier = { user: owner, body: 'ここを直して', createdAt: '2026-12-27T10:30:00Z' };
  const command = { user: owner, body: '/update-layout-baselines', createdAt: '2026-12-27T12:00:00Z' };
  assert.deepEqual(decide(readyState({ rest: rest([approval, hold]) })), {
    verdict: 'READY_FOR_APPROVAL_REQUEST',
    reasons: ['承認の後に所有者のコメントがある（対応してから、もう一度承認を依頼する）: u1'],
  });
  assert.match(decide(readyState({ rest: rest([approval, changes]) })).reasons[0], /: 9$/);
  assert.equal(decide(readyState({ rest: rest([earlier, approval, command]) })).verdict, 'READY_TO_MERGE');
  assert.equal(decide(readyState({ rest: rest([approval, { ...hold, createdAt: undefined }]) })).verdict, 'READY_TO_MERGE');
});

test('decide stops a dependabot merge while an owner comment is not followed by an approval', () => {
  const owner = 'animeing';
  const note = { user: owner, body: 'これは待って', createdAt: '2026-12-27T10:00:00Z', url: 'u2' };
  const dependabot = (conversation, approval = null) => readyState({ pr: { author: 'dependabot[bot]' }, rest: { owner, conversation, approval } });
  assert.deepEqual(decide(dependabot([note])), {
    verdict: 'NOT_READY', reasons: ['所有者のコメントがある（対応してから、承認を依頼する）: u2'],
  });
  assert.match(decide(dependabot([{ ...note, url: undefined, id: 7 }])).reasons[0], /: 7$/);
  const approval = { user: owner, body: '承認', createdAt: '2026-12-27T11:00:00Z' };
  assert.equal(decide(dependabot([note, approval], approval)).verdict, 'READY_TO_MERGE');
});

test('latestApproval picks the newest approval', () => {
  const owner = 'animeing';
  assert.equal(latestApproval([{ user: owner, body: 'ここを直して', createdAt: 'x' }], owner), null);
  const newest = { user: owner, body: '承認します', createdAt: '2026-12-27T12:00:00Z' };
  assert.equal(latestApproval([newest, { user: owner, body: '承認', createdAt: '2026-12-27T11:00:00Z' }], owner), newest);
});

test('toJst shows Japan time', () => {
  assert.equal(toJst('2026-12-27T15:05:00Z'), '12-28 00:05 JST');
});
