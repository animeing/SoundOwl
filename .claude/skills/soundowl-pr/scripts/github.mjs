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

async function fetchPull(base, number) {
  let pr = api(`${base}/pulls/${number}`);
  // mergeable は GitHub が後から計算するので、出るまで少し待つ
  for (let i = 0; i < 5 && pr.state === 'open' && pr.mergeable === null; i += 1) {
    await sleep(3000);
    pr = api(`${base}/pulls/${number}`);
  }
  try {
    execFileSync('git', ['fetch', '--quiet', '--no-tags', 'origin', `+refs/pull/${number}/head:refs/remotes/origin/pr/${number}`,
      `+refs/heads/${pr.base.ref}:refs/remotes/origin/${pr.base.ref}`], { stdio: 'ignore' });
  } catch { /* 取れなくても API だけで判定し、取り込みの確認は「確かめられない」になる */ }
  return pr;
}

// 最後のコード変更と、それを数えた時刻。
// コミットの日時は push より前のことがある（承認の後に、承認の前に作ったコミットを push した場合）。
// そこで、そのコミットを含む最初の push で作られた CI の記録（check suite）の時刻と、
// force push の時刻（前のコミットに戻すと、承認したものと違う head になる）のうち、一番遅いものを使う。
function findCodeChange(base, number, pr) {
  const commits = apiAll(`${base}/pulls/${number}/commits`).map((c) => ({
    sha: c.sha,
    parents: c.parents.map((p) => p.sha),
    message: c.commit.message,
    date: c.commit.committer.date,
  }));
  const checkMerge = cleanMergeChecker(pr.base.ref);
  const mergeChecks = new Map();
  const lastCommit = lastCodeChange(commits, (commit) => {
    const clean = checkMerge(commit);
    mergeChecks.set(commit.sha, clean);
    return clean;
  });
  if (!lastCommit) return { codeChange: null, codeChangeMerge: undefined };

  let pushedAt = null;
  for (const commit of commits.slice(commits.indexOf(lastCommit))) {
    const suites = api(`${base}/commits/${commit.sha}/check-suites?per_page=100`).check_suites ?? [];
    if (suites.length) {
      pushedAt = suites.map((suite) => suite.created_at).sort()[0];
      break;
    }
  }
  const forcePushedAt = apiAll(`${base}/issues/${number}/timeline`)
    .filter((event) => event.event === 'head_ref_force_pushed').map((event) => event.created_at).sort().at(-1) ?? null;
  const date = [lastCommit.date, pushedAt, forcePushedAt].filter(Boolean).sort().at(-1);
  return {
    codeChange: { ...lastCommit, committedAt: lastCommit.date, pushedAt, forcePushedAt, date },
    // 最後のコード変更が取り込みなら、競合を直したもの等（false）か、確かめられなかったもの（null）か
    codeChangeMerge: lastCommit.parents.length > 1 ? mergeChecks.get(lastCommit.sha) : undefined,
  };
}

function fetchChecks(base, pr) {
  const checkRuns = apiAll(`${base}/commits/${pr.head.sha}/check-runs`, (page) => page.check_runs)
    .map((r) => ({ name: r.name, status: r.status, conclusion: r.conclusion, url: r.html_url }));
  const statuses = (api(`${base}/commits/${pr.head.sha}/status`).statuses ?? []).map((s) => ({
    name: s.context,
    status: s.state === 'pending' ? 'in_progress' : 'completed',
    conclusion: s.state,
    url: s.target_url,
  }));
  const rules = api(`${base}/rules/branches/${pr.base.ref}`) ?? [];
  const required = rules.filter((r) => r.type === 'required_status_checks')
    .flatMap((r) => r.parameters.required_status_checks.map((c) => c.context));
  return summarizeChecks([...checkRuns, ...statuses], [...new Set(required)]);
}

// レビューのスレッド（解決済みか）は REST に無い。Claude Code のクラウド環境は GraphQL を通さない代わりに
// ccr/review_threads を中継するので、まずそれを使い、無い環境（手元の gh など）では GraphQL で取る。
export function reviewThreads(base, number) {
  try {
    return api(`${base}/pulls/${number}/ccr/review_threads`) ?? [];
  } catch (ccrError) {
    const [owner, name] = base.replace(/^repos\//, '').split('/');
    try {
      const out = execFileSync('gh', ['api', 'graphql', '-F', `owner=${owner}`, '-F', `name=${name}`, '-F', `number=${number}`,
        '-f', 'query=query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100){nodes{id isResolved isOutdated path line comments(first:100){nodes{databaseId}}}}}}}'],
      { encoding: 'utf8' });
      return JSON.parse(out).data.repository.pullRequest.reviewThreads.nodes.map((t) => ({
        id: t.id, resolved: t.isResolved, outdated: t.isOutdated, path: t.path, line: t.line,
        comment_ids: t.comments.nodes.map((c) => c.databaseId),
      }));
    } catch {
      throw new Error(`レビューのスレッドを取れない（ccr/review_threads も GraphQL も使えない）: ${ccrError.message}`);
    }
  }
}

// 返信したスレッドを解決済みにする。取り方は reviewThreads と同じく ccr、無ければ GraphQL。
export function resolveThread(base, number, commentId) {
  try {
    api(`${base}/pulls/${number}/ccr/comments/${commentId}/resolve`, { method: 'POST' });
  } catch (ccrError) {
    const thread = reviewThreads(base, number).find((t) => t.comment_ids.includes(Number(commentId)));
    if (!thread?.id) throw new Error(`スレッドを解決済みにできない: ${ccrError.message}`);
    execFileSync('gh', ['api', 'graphql', '-F', `id=${thread.id}`,
      '-f', 'query=mutation($id:ID!){resolveReviewThread(input:{threadId:$id}){thread{isResolved}}}'], { encoding: 'utf8' });
  }
}

function fetchConversation(base, number) {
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
  return [...issueComments, ...reviews, ...reviewComments]
    .sort((a, b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? ''));
}

// pr-lib.mjs の decide() に渡す状態を集める。
export async function gather(number) {
  const repo = repoSlug();
  const base = `repos/${repo}`;
  const owner = api(base).owner.login;
  const pr = await fetchPull(base, number);
  const { codeChange, codeChangeMerge } = findCodeChange(base, number, pr);
  const threads = reviewThreads(base, number);
  const conversation = fetchConversation(base, number);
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
      head: pr.head.sha,
      headRef: pr.head.ref,
      url: pr.html_url,
    },
    codeChange,
    codeChangeMerge,
    ci: fetchChecks(base, pr),
    threads,
    unresolvedThreads: threads.filter((t) => !t.resolved),
    conversation,
    approval: latestApproval(conversation.filter((c) => c.kind !== 'review-comment'), owner),
    token: commentsToken(conversation),
  };
}
