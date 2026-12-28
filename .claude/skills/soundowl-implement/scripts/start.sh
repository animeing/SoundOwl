#!/usr/bin/env bash
# 最新の main からブランチを作り、Issue の本文・コメントと既存の検討記録を表示する。リポジトリのルートで実行する。
#   bash .claude/skills/soundowl-implement/scripts/start.sh <issue番号|-> <ブランチ名の英語部分>
#   例: bash .claude/skills/soundowl-implement/scripts/start.sh 468 album-identity
#       → ブランチ claude/468-album-identity
set -euo pipefail

if [ $# -ne 2 ]; then
  echo "使い方: start.sh <issue番号|-> <ブランチ名の英語部分（小文字・数字・ハイフン）>" >&2
  exit 2
fi
issue=$1
slug=$2
if ! [[ $issue =~ ^([0-9]+|-)$ ]]; then
  echo "issue番号は数字か -（Issue が無い依頼）にしてください: $issue" >&2
  exit 2
fi
if ! [[ $slug =~ ^[a-z0-9][a-z0-9-]*$ ]]; then
  echo "ブランチ名の英語部分は小文字・数字・ハイフンだけにしてください: $slug" >&2
  exit 2
fi
if [ ! -f AGENTS.md ] || [ ! -f .github/pull_request_template.md ]; then
  echo "SoundOwl のリポジトリのルートで実行してください" >&2
  exit 2
fi
if [ -n "$(git status --porcelain --untracked-files=all)" ]; then
  echo "コミットしていない変更があります。片付けてから始めてください:" >&2
  git status --short >&2
  exit 1
fi

if [ "$issue" = "-" ]; then branch="claude/${slug}"; else branch="claude/${issue}-${slug}"; fi
if git rev-parse --verify --quiet "refs/heads/${branch}" > /dev/null; then
  echo "ブランチ ${branch} は既にあります。続きの作業なら git switch ${branch} で戻ってください" >&2
  exit 1
fi

repo=$(git remote get-url origin | sed -E 's#(\.git)?$##; s#.*github\.com[:/]##')
# Issue はブランチを作る前に取る。取れなかったときに何も残さず、そのままやり直せるようにする。
issue_text=""
if [ "$issue" != "-" ]; then
  if ! issue_text=$(gh api "repos/${repo}/issues/${issue}" --jq '"状態: \(.state)\nタイトル: \(.title)\nラベル: \([.labels[].name] | join(", "))\n\n\(.body // "")"' \
      && gh api "repos/${repo}/issues/${issue}/comments?per_page=100" --jq '.[] | "\n--- \(.user.login) \(.created_at)\n\(.body)"'); then
    echo "Issue #${issue} を取れませんでした。ブランチは作っていません。少し待ってやり直してください" >&2
    exit 1
  fi
fi

git fetch --quiet origin main
git switch --quiet -c "$branch" origin/main
echo "ブランチ: ${branch}"
echo "分岐点: $(git rev-parse --short HEAD) $(git log -1 --format=%s)"

if [ "$issue" != "-" ]; then
  echo
  echo "## Issue #${issue}（本文とコメントを全部読む）"
  printf '%s\n' "$issue_text"
  echo
  echo "## この Issue の検討記録"
  found=$(grep -l "\"#${issue}\"\|#${issue}\b" docs/improvement-decisions/*.json 2>/dev/null || true)
  if [ -f "docs/improvement-decisions/${issue}.json" ]; then found=$(printf '%s\n%s' "docs/improvement-decisions/${issue}.json" "$found"); fi
  found=$(printf '%s\n' "$found" | sed '/^$/d' | sort -u)
  if [ -n "$found" ]; then
    printf '%s\n' "$found"
  else
    echo "（なし）挙動・設計を変える改善なら、実装の前に AGENTS.md に従って記録を作り check-improvement implement を通す"
  fi
fi
echo
echo "## 次にすること"
echo "- README.md と、変える領域の README（frontend / backend-node など）を読む"
echo "- 達成条件を書き出す（SKILL.md の「着手」）"
