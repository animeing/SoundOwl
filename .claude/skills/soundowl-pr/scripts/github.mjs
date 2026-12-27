// GitHub と git から PR の状態を集める（gh api の REST だけを使う）。判定は pr-lib.mjs。
import { execFileSync, spawnSync } from 'node:child_process';
import {
  commentsToken, lastCodeChange, latestApproval, summarizeChecks,
} from './pr-lib.mjs';

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

export function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export function repoSlug() {
  const url = git('remote', 'get-url', 'origin');
  const match = /github\.com[:/]([^/]+\/[^/]+?)(\.git)?$/.exec(url);
  if (!match) throw new Error(`origin が GitHub のリポジトリではない: ${url}`);
  return match[1];
}

export function api(path, { method = 'GET', fields = {}, input } = {}) {
  const args = ['api', '-X', method, path];
  for (const [key, value] of Object.entries(fields)) args.push('-f', `${key}=${value}`);
  if (input !== undefined) args.push('--input', '-');
  const out = execFileSync('gh', args, {
    encoding: 'utf8', input: input === undefined ? undefined : JSON.stringify(input), maxBuffer: 64 * 1024 * 1024,
  });
  return out.trim() ? JSON.parse(out) : null;
}

// --paginate は黙って1ページで止まることがあるため、ページを数えて取る。
export function apiAll(path, pick = (page) => page) {
  const items = [];
  for (let page = 1; page <= 30; page += 1) {
    const separator = path.includes('?') ? '&' : '?';
    const batch = pick(api(`${path}${separator}per_page=100&page=${page}`));
    items.push(...batch);
    if (batch.length < 100) break;
  }
  return items;
}

// main の取り込みのコミットが、競合を手で直さずに作れたものか。true / false / null（確かめられない）。
// GitHub の画面で競合を直した取り込みも「Merge branch 'main' into …」になるので、件名や作成者では決めず、
// 取り込んだ側が main にあることと、自動の取り込み（git merge-tree）と同じ中身であることを確かめる。
function cleanMergeChecker(baseRef) {
  let shallow = null;
  return (commit) => {
    if (commit.parents.length !== 2) return false;
    try {
      shallow ??= git('rev-parse', '--is-shallow-repository') === 'true';
      if (shallow) return null; // 浅いクローンでは分岐点を誤るので、確かめられないとする
      const [ours, theirs] = commit.parents;
      git('cat-file', '-e', `${commit.sha}^{commit}`);
      const onBase = spawnSync('git', ['merge-base', '--is-ancestor', theirs, `refs/remotes/origin/${baseRef}`]);
      if (onBase.status === 1) return false; // main 以外のブランチを取り込んだ
      if (onBase.status !== 0) return null;
      const tree = git('rev-parse', `${commit.sha}^{tree}`);
      const merge = spawnSync('git', ['merge-tree', '--write-tree', ours, theirs], { encoding: 'utf8' });
      if (merge.status === 1) return false; // 自動では取り込めない（競合を手で直した）
      if (merge.status !== 0) return null;
      return merge.stdout.split('\n')[0] === tree;
    } catch {
      return null;
    }
  };
}

export async function gather(number) {
  const repo = repoSlug();
  const base = `repos/${repo}`;
  const owner = api(base).owner.login;
  let pr = api(`${base}/pulls/${number}`);
  for (let i = 0; i < 5 && pr.state === 'open' && pr.mergeable === null; i += 1) {
    await sleep(3000);
    pr = api(`${base}/pulls/${number}`);
  }
  const head = pr.head.sha;

  try {
    execFileSync('git', ['fetch', '--quiet', '--no-tags', 'origin', `+refs/pull/${number}/head:refs/remotes/origin/pr/${number}`,
      `+refs/heads/${pr.base.ref}:refs/remotes/origin/${pr.base.ref}`], { stdio: 'ignore' });
  } catch { /* 取れなくても API だけで判定し、取り込みの確認は「確かめられない」になる */ }

  const commits = apiAll(`${base}/pulls/${number}/commits`).map((c) => ({
    sha: c.sha,
    parents: c.parents.map((p) => p.sha),
    message: c.commit.message,
    date: c.commit.committer.date,
    committerLogin: c.committer?.login ?? null,
  }));
  const checkMerge = cleanMergeChecker(pr.base.ref);
  const mergeChecks = new Map();
  const found = lastCodeChange(commits, (commit) => {
    const clean = checkMerge(commit);
    mergeChecks.set(commit.sha, clean);
    return clean;
  });
  // コミットの日時は push より前のことがある（承認の後に、承認の前に作ったコミットを push した場合）。
  // push で作られる CI の記録（check suite）の時刻を、そのコミットを含む最初の push の時刻として使い、遅い方を取る。
  let codeChange = null;
  if (found) {
    let pushedAt = null;
    for (const commit of commits.slice(commits.indexOf(found))) {
      const suites = api(`${base}/commits/${commit.sha}/check-suites?per_page=100`).check_suites ?? [];
      if (suites.length) {
        pushedAt = suites.map((s) => s.created_at).sort()[0];
        break;
      }
    }
    const date = pushedAt && pushedAt > found.date ? pushedAt : found.date;
    codeChange = { ...found, committedAt: found.date, pushedAt, date };
  }

  const checkRuns = apiAll(`${base}/commits/${head}/check-runs`, (page) => page.check_runs)
    .map((r) => ({ name: r.name, status: r.status, conclusion: r.conclusion, url: r.html_url }));
  const statuses = (api(`${base}/commits/${head}/status`).statuses ?? []).map((s) => ({
    name: s.context,
    status: s.state === 'pending' ? 'in_progress' : 'completed',
    conclusion: s.state,
    url: s.target_url,
  }));
  const rules = api(`${base}/rules/branches/${pr.base.ref}`) ?? [];
  const required = rules.filter((r) => r.type === 'required_status_checks')
    .flatMap((r) => r.parameters.required_status_checks.map((c) => c.context));
  const ci = summarizeChecks([...checkRuns, ...statuses], [...new Set(required)]);

  const threads = api(`${base}/pulls/${number}/ccr/review_threads`) ?? [];
  const issueComments = apiAll(`${base}/issues/${number}/comments`).map((c) => ({
    kind: 'comment', id: c.id, user: c.user.login, body: c.body, createdAt: c.created_at, updatedAt: c.updated_at,
    url: c.html_url,
  }));
  const reviews = apiAll(`${base}/pulls/${number}/reviews`).map((r) => ({
    kind: 'review', id: r.id, user: r.user.login, body: r.body, state: r.state, createdAt: r.submitted_at,
    updatedAt: r.submitted_at, url: r.html_url,
  }));
  const reviewComments = apiAll(`${base}/pulls/${number}/comments`).map((c) => ({
    kind: 'review-comment', id: c.id, user: c.user.login, body: c.body, createdAt: c.created_at,
    updatedAt: c.updated_at, url: c.html_url, path: c.path, line: c.line ?? c.original_line, inReplyTo: c.in_reply_to_id,
  }));
  const conversation = [...issueComments, ...reviews, ...reviewComments]
    .sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? ''));

  return {
    repo,
    owner,
    pr: {
      number,
      title: pr.title,
      body: pr.body ?? '',
      state: pr.merged_at ? 'merged' : pr.state,
      draft: pr.draft,
      mergeable: pr.mergeable,
      mergeableState: pr.mergeable_state,
      author: pr.user.login,
      head,
      headRef: pr.head.ref,
      url: pr.html_url,
    },
    commits,
    codeChange,
    // 最後のコード変更が main の取り込みなら、競合を直したもの（false）か、確かめられなかったもの（null）か
    codeChangeMerge: codeChange && codeChange.parents.length > 1 ? mergeChecks.get(codeChange.sha) : undefined,
    ci,
    threads,
    unresolvedThreads: threads.filter((t) => !t.resolved),
    conversation,
    approval: latestApproval([...issueComments, ...reviews], owner),
    token: commentsToken(conversation),
  };
}
