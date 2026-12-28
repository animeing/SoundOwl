// 自己レビューの判定（git や ファイルの読み込みは self-review.mjs、ここは渡された内容だけを見る）。
// CI は製品が動くかを確かめる。ここは AI が見落としやすい「作業の抜け」を、変更の中身から拾う。

// 変更ファイルの種類。
export function classify(file) {
  if (/^frontend\/tests\/layout-baselines\/.+\.png$/.test(file)) return 'baseline';
  if (/^docs\/improvement-decisions\/.+\.json$/.test(file)) return 'decision';
  if (/^\.github\/workflows\//.test(file)) return 'workflow';
  if (/\.(test|unit|spec|e2e)\.(m?js|cjs)$/.test(file)
    || /^(backend-node\/(test|integration)|test_scripts)\//.test(file)
    || (/^frontend\/tests\//.test(file) && !/^frontend\/tests\/scripts\//.test(file))) return 'test';
  if (/^frontend\/src\/.+\.vue$/.test(file)) return 'component';
  if (/^frontend\/src\/.+\.(m?js|cjs)$/.test(file)
    || /^frontend\/(server|hostPolicy)\.js$/.test(file)
    || /^frontend\/tests\/scripts\/.+\.mjs$/.test(file)
    || /^backend-node\/src\/.+\.js$/.test(file)
    || /^tools\/[^/]+\.mjs$/.test(file)
    || /^\.claude\/skills\/.+\/scripts\/.+\.mjs$/.test(file)) return 'source';
  if (/^(css\/.+\.css|parts\/.+\.sql)$/.test(file)) return 'asset';
  return 'other';
}

// ワークフローの run 行から、CI で実際に流れる網羅率のコマンドを拾う。
//  - 「npm run <script> --prefix <dir>」: package.json の scripts を見る
//  - 「node --test --experimental-test-coverage ...」をリポジトリのルートで直接流すもの
export function ciScripts(workflowTexts) {
  const found = [];
  for (const text of workflowTexts) {
    for (const match of text.matchAll(/npm run ([\w:-]+) --prefix (frontend|backend-node)\b/g)) {
      found.push({ dir: match[2], script: match[1] });
    }
    for (const match of text.matchAll(/^\s*(?:-\s*)?run:\s*(node --test --experimental-test-coverage .+)$/gm)) {
      found.push({ dir: '', command: match[1] });
    }
  }
  return found;
}

// CI で流れる C0/C1 100% のゲートが対象にしているファイル（リポジトリからのパスかグロブ）。
// readPackageScript(dir, name) は package.json の scripts の文字列、readFile(path) はファイルの中身を返す。
export function coverageTargets(entries, readPackageScript, readFile) {
  const targets = [];
  for (const entry of entries) {
    const command = entry.command ?? readPackageScript(entry.dir, entry.script);
    if (!command) continue;
    const prefix = entry.dir ? `${entry.dir}/` : '';
    if (/--experimental-test-coverage/.test(command)
      && /--test-coverage-lines=100/.test(command) && /--test-coverage-branches=100/.test(command)) {
      for (const m of command.matchAll(/--test-coverage-include=(\S+)/g)) targets.push(`${prefix}${m[1]}`);
    }
    const config = /--config (\S+)/.exec(command);
    if (/vitest/.test(command) && /--coverage/.test(command) && config) {
      const text = readFile(`${prefix}${config[1]}`) ?? '';
      const coverage = text.slice(text.indexOf('coverage'));
      if (/branches:\s*100/.test(coverage) && /lines:\s*100/.test(coverage)) {
        const include = /include:\s*\[([\s\S]*?)\]/.exec(coverage);
        for (const m of (include?.[1] ?? '').matchAll(/['"]([^'"]+)['"]/g)) targets.push(`${prefix}${m[1]}`);
      }
    }
  }
  return targets;
}

// 簡単なグロブ（** と *）だけを扱う。
export function globToRegExp(glob) {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\//g, '\u0000').replace(/\*/g, '[^/]*').replace(/\u0000/g, '(?:.*/)?');
  return new RegExp(`^${escaped}$`);
}

export function isCovered(file, targets) {
  return targets.some((target) => globToRegExp(target).test(file));
}

// .vue の <style> と .css の中の宣言（「プロパティ: 値」）を取り出す。
export function styleDeclarations(text, file) {
  const blocks = file.endsWith('.vue')
    ? [...(text ?? '').matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1])
    : [text ?? ''];
  const declarations = [];
  for (const block of blocks) {
    const withoutComments = block.replace(/\/\*[\s\S]*?\*\//g, '');
    // 最後の宣言の ; は省けるので、} の手前で終わる宣言も数える。
    for (const m of withoutComments.matchAll(/([a-z-]+)\s*:\s*([^;{}]+)(?:;|(?=\}))/g)) {
      declarations.push(`${m[1]}: ${m[2].trim()}`);
    }
  }
  return declarations;
}

// 変更で増えた宣言。同じ宣言が既にあった数より増えた分だけを返す。
export function addedDeclarations(oldText, newText, file) {
  const before = countBy(styleDeclarations(oldText, file));
  const added = [];
  for (const declaration of styleDeclarations(newText, file)) {
    const left = before.get(declaration) ?? 0;
    if (left > 0) before.set(declaration, left - 1);
    else added.push(declaration);
  }
  return added;
}

function countBy(values) {
  const counts = new Map();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return counts;
}

export function isSpacing(declaration) {
  return /^(margin|padding)(-[a-z]+)?:/.test(declaration);
}

// 追加した行の確認。file は変更ファイル、lines は追加した行（先頭の + を除いたもの）。
export function scanAddedLines(file, lines) {
  const errors = [];
  const todos = [];
  const kind = classify(file);
  // 画面とサーバーのコードだけ。スクリプトやツールは console.log で結果を出すのが普通なので数えない。
  const appCode = /^(frontend\/src|backend-node\/src)\//.test(file);
  let logs = 0;
  lines.forEach((line) => {
    // ======= は Markdown の見出しの下線にも使うので、前後の印だけを見る。
    if (/^(<{7}|>{7})( |$)/.test(line)) errors.push(`${file}: 競合の印が残っている: ${line.trim()}`);
    if (/^\s*debugger\s*;?\s*(\/\/.*)?$/.test(line) && ['source', 'component', 'test'].includes(kind)) {
      errors.push(`${file}: debugger が残っている`);
    }
    if (/\b(it|test|describe)\.only\(/.test(line)) errors.push(`${file}: .only( が残っている（他のテストが流れない）`);
    if (appCode && /console\.log\(/.test(line)) logs += 1;
    if (/(\/\/|\/\*|#|<!--)\s*(TODO|FIXME|XXX)\b/.test(line)) {
      todos.push(`${file}: ${line.trim()} — 今回の依頼で片付けるべきものではないか`);
    }
  });
  if (logs) todos.push(`${file}: console.log を ${logs} か所足した。調査用なら消す。残すなら理由を説明できるか`);
  return { errors, todos };
}

// コミットの件名。リポジトリでは「種類(範囲): 内容 (#issue)」の英語の件名を使っている。
export function checkCommitSubjects(subjects) {
  return subjects.filter((s) => !/^(feat|fix|docs|refactor|test|ci|chore|build|perf|style)(\([^)]+\))?: \S/.test(s)
    && !/^Merge /.test(s)).map((s) => `コミットの件名が「種類(範囲): 内容」の形ではない: ${s}`);
}

// 変更全体からの確認事項。changes は { file, status, kind } の配列（status は A/M/D/R）。
export function reviewChanges(changes, { coverage, isLayoutPath }) {
  const todos = [];
  const live = changes.filter((c) => c.status !== 'D');
  const has = (kind) => live.some((c) => c.kind === kind);
  for (const c of live.filter((x) => x.kind === 'source' && !isCovered(x.file, coverage))) {
    todos.push(`${c.file}: CI で流れる C0/C1 100% のゲートに入っていない。単体テストを足してゲートに加えるか、加えない理由を PR 本文の「単体テスト」に書く`);
  }
  for (const c of live.filter((x) => x.kind === 'component')) {
    todos.push(`${c.file}: 画面の部品を変えた。変えた動きを Playwright のテスト（frontend/tests/*.spec.mjs）で確かめたか`);
  }
  if ((has('source') || has('component')) && !has('test')) {
    todos.push('実装を変えたがテストを1件も変えていない。変えない理由を PR 本文の「単体テスト」に書く');
  }
  if (has('baseline')) {
    todos.push('基準画像を変えた。レイアウトが変わるのが必然な修正だけ例外的に許される。PR 本文の「変更内容」に、なぜ変わるのが必然かを書く');
  } else if (live.some((c) => c.kind !== 'test' && isLayoutPath(c.file))) {
    todos.push('画面に関わるファイルを変えた。基準画像は変えずに、画面チェック CI（frontend-layout-regression）が通ることで合わせる');
  }
  if ((has('source') || has('component') || has('asset')) && !has('decision')) {
    todos.push('検討記録（docs/improvement-decisions）を変えていない。挙動・設計を変える改善なら AGENTS.md に従い記録を作り check-improvement の implement を通す。不具合の修正だけなら PR 本文の「経緯」でそう分かるように書く');
  }
  if (has('workflow')) {
    todos.push('ワークフローを変えた。テストを落とさないために CI 側を緩めていないか（失敗は実装側で直す方針）');
  }
  return todos;
}
