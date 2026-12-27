---
name: soundowl-implement
description: SoundOwl（animeing/SoundOwl）のコードを変える作業で使う。Issue の対応、不具合の修正、改善の実装、レビュー指摘の修正、dependabot の PR で落ちた CI を実装側で直す作業を含む。着手するとき・実装中・PR を出す前の自己レビューで、ここの手順とコマンドに従う。PR を作った後は soundowl-pr を使う。
---

# SoundOwl の実装

AI が SoundOwl を実装するときの手順。CI とは役割が違う。

- **CI**: 製品が動くか（テスト・網羅率・画面の基準画像との一致）を確かめる。結果は CI で見る。
- **このスキル**: AI が楽な解釈をして飛ばしがちな作業（Issue を全部読む、検討記録、テストを CI に組み込む、差分を読む）を、コマンドで抜けなくする。手元で CI の全テストを流し直すことは目的にしない。

コマンドはすべてリポジトリのルートで実行する。コマンドが失敗（終了コードが 0 以外）したら、次の段階へ進まない。

## 1. 着手

```bash
bash .claude/skills/soundowl-implement/scripts/start.sh <issue番号|-> <ブランチ名の英語部分>
```

最新の main から `claude/<issue>-<英語>` のブランチを作り、Issue の本文・コメントと、関係する検討記録を表示する。表示された Issue はコメントまで全部読む。

続けて次を行う。

1. `README.md` と、変える領域の README（`frontend/`、`backend-node/README.md`）を読む。
2. 達成条件を書き出す。依頼の文から「何がどうなれば終わりか」を具体的にし、作業中にユーザーから受けた訂正も足す。テストが通ることは達成条件ではない。
3. 種類を決める。
   - **不具合の修正**: 再現手順か、具体的な故障の経路を示せるまで直し始めない。関係のない最適化・設計変更を混ぜない。
   - **挙動・設計を変える改善**: `AGENTS.md` の「改善を推奨する前の確認」に沿って `docs/improvement-decisions/<識別子>.json` を書き、次が 0 で終わるまで実装しない。
     ```bash
     node tools/check-improvement.mjs implement docs/improvement-decisions/<識別子>.json
     ```

## 2. 実装の決まり

### 画面

- レイアウトは Vuetify のクラス（`d-flex`、`align-center`、`ga-2`、`ma-2`、`text-truncate` など）で書く。CSS を足すのは Vuetify で書けないときだけ。
- 余白だけは `css/style.css` の古いリセットが Vuetify のレイヤー外で `margin`/`padding` を 0 にするため、scoped CSS で書いてよい。その場合は理由をコメントに書く。
- 画面は基準画像（`frontend/tests/layout-baselines/`）に合わせるのが基本。基準画像を更新してよいのは、レイアウトが変わるのが必然な修正だけ（例外）。更新の手順は soundowl-pr の「基準画像の更新」。手元で撮った画像で基準画像を置き換えない（CI は Windows の Chromium と Ubuntu の Firefox で比べる）。

### テスト

- 足したテストは既存の CI に組み込む。CI で流れないテストは足していないのと同じ。
- 実装した箇所の C0（命令）・C1（分岐）網羅率 100% を目指す。既存の形に合わせる。
  - フロントエンドの JS: `frontend/package.json` に `node --test --experimental-test-coverage --test-coverage-include=<実装> --test-coverage-lines=100 --test-coverage-branches=100 --test-coverage-functions=100 <テスト>` の `test:<名前>` を足し、`.github/workflows/webpack.yml` に `npm run test:<名前> --prefix frontend` の手順を足す（例: `test:search-pages`）。
  - バックエンド: `backend-node/vitest.<名前>-coverage.config.js`（`vitest.origin-coverage.config.js` を写す）と `test:coverage:<名前>` を足し、`.github/workflows/backend-contract.yml` に `npm run test:coverage:<名前> --prefix backend-node` を足す。
  - 画面の動き（`.vue`）: `frontend/tests/<名前>.spec.mjs` の Playwright のテスト。画面チェック CI が全部の spec を流す。
- 新しいテストが、変更前のコードで失敗することを確かめる（失敗しないテストは変更を確かめていない）。
  ```bash
  git checkout origin/main -- <実装のファイル>   # コミットした後で、実装だけ main の内容に戻す（main に無い新しいファイルは対象外）
  <そのテストのコマンド>                         # 失敗することを見る
  git checkout HEAD -- <実装のファイル>          # 元に戻す
  git status --short                             # 何も残っていないことを見る
  ```
  失敗した件数を PR 本文の「単体テスト」に書く（例: 「変更前のコードでは、このうち10件が失敗します」）。
- 手元で流すのは、変えた所のテストだけ（直して確かめるを速く回すため）。全部は CI に任せる。
  - フロントエンドの単体: `npm run test:<名前> --prefix frontend`
  - バックエンド: `npm test --prefix backend-node -- <テストファイル>`、網羅率は `npm run test:coverage:<名前> --prefix backend-node`
  - Playwright の1ファイル: `npm run test:layout:local --prefix frontend -- --skip-build -- tests/<名前>.spec.mjs`（先に `npm run build --prefix frontend`。ブラウザが無ければ `--install-browser` を付ける。ブラウザのダウンロードが止められている環境では手元で流さず、CI の結果で確かめる）

### コミット

- 件名は英語で `種類(範囲): 内容 (#issue)`（例: `fix(player): return to pause when play() is refused (#464)`）。種類は feat / fix / docs / refactor / test / ci / chore / build / perf / style。
- CI を通すために CI 側（ワークフロー・しきい値・テスト）を緩めない。失敗は実装側で直す。

## 3. 自己レビュー（PR を出す前と、修正を push する前に毎回）

```bash
node .claude/skills/soundowl-implement/scripts/self-review.mjs
```

- 「要修正」が1件でもあれば終了コードは 1。直して、コミットして、もう一度流す。
- 「要確認」は1件ずつ片付ける。直すか、直さない理由を PR 本文（または PR へのコメント）に書く。黙って飛ばさない。
- 最後に表示される `git diff <分岐点>...HEAD` を実行し、差分を全部読む。読みながら次を1つずつ確かめる。

### 自己レビューで読む観点

1. 達成条件を1つずつ差分と照らし、満たしたことをコードかテストで示せるか。
2. 使うとき・使わないとき・失敗するときに、今より悪くならないか。
3. 同じ失敗が起きる別の経路（別の呼出元、再試行、並行した要求、中断）が残っていないか。
4. 変えた関数の呼出元をすべて見たか（`git grep -n <関数名>`）。
5. 依頼に関係のない変更（整形、名前の変更、ついでの最適化）を混ぜていないか。
6. コメントと README が、変えた後の挙動と合っているか。
7. 改善なら、完了を報告する前に `node tools/check-improvement.mjs complete docs/improvement-decisions/<識別子>.json` が 0 で終わるか（`AGENTS.md` の「依頼の完了判定」）。

見つけた問題は直し、`self-review.mjs` からやり直す。終わったら soundowl-pr で PR を作る。

## ユーザーに聞くこと・聞かないこと

決めてある方針で済むことは聞かずに進める。次は聞かない。

- ブランチ名、コミットの分け方、テストの置き場所、網羅率のゲートの足し方
- dependabot の PR のマージ（全 CI 成功なら soundowl-pr の手順でマージする）
- 承認依頼を出してよいか（soundowl-pr の判定に従う）

次は聞く（推奨を添えて、選べる形で）。

- 達成条件が依頼の文から1つに決まらないとき
- 利用者から見える挙動を変える選択肢が複数あり、どれにするかで結果が変わるとき
- 基準画像を更新する必要があるが、変わるのが必然か自分で言い切れないとき
