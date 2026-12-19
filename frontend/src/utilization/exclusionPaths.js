// 設定画面の除外パス（正規表現）を、1件ずつ編集するブロックと保存値の間で変換・検証する。

export const INVALID_EXCLUSION_PATTERN_MESSAGE = 'This is not a valid regular expression.';

let nextEntryId = 0;

/**
 * 除外パス1件を、画面のブロックとして並べ替え・削除しても取り違えない形にする。
 * @param {string} [pattern=''] 正規表現の文字列。
 * @returns {{id:number,pattern:string}} 一意な id を持つブロック。
 */
export function createExclusionEntry(pattern = '') {
  nextEntryId += 1;
  return { id: nextEntryId, pattern: String(pattern) };
}

/**
 * 設定 API の保存値を、ブロックの一覧に変換する。
 * 配列はそのまま1件ずつにし、旧設定の `|` または改行区切りの文字列も読み込めるようにする。
 * @param {string|string[]|null|undefined} value 設定 API が返した除外パス。
 * @returns {{id:number,pattern:string}[]} 空の行を除いたブロックの一覧。
 */
export function toExclusionEntries(value) {
  const patterns = Array.isArray(value) ? value : String(value ?? '').split(/[|\r\n]+/);
  return patterns
    .map((pattern) => String(pattern ?? '').trim())
    .filter(Boolean)
    .map((pattern) => createExclusionEntry(pattern));
}

/**
 * ブロックの一覧を、設定 API へ送る文字列配列にする。前後の空白と空のブロックは送らない。
 * @param {{pattern:string}[]} entries 画面のブロック一覧。
 * @returns {string[]} 保存する正規表現の一覧。
 */
export function toExclusionPatterns(entries) {
  return entries
    .map((entry) => String(entry.pattern ?? '').trim())
    .filter(Boolean);
}

/**
 * 除外パス1件が正規表現として使えるかを、走査時と同じ `new RegExp(pattern)` で確かめる。
 * @param {string} pattern 確かめる文字列。空のブロックは保存しないため可とする。
 * @returns {string} 使えるときは空文字、使えないときは画面に出す理由。
 */
export function exclusionPatternError(pattern) {
  const value = String(pattern ?? '').trim();
  if (!value) {
    return '';
  }
  try {
    new RegExp(value);
    return '';
  } catch {
    return INVALID_EXCLUSION_PATTERN_MESSAGE;
  }
}

/**
 * 保存前に、正規表現として使えないブロックがあるかを確かめる。
 * @param {{pattern:string}[]} entries 画面のブロック一覧。
 * @returns {boolean} すべて使えるときは true。
 */
export function hasOnlyValidExclusionPatterns(entries) {
  return entries.every((entry) => exclusionPatternError(entry.pattern) === '');
}

/**
 * 検索語を含むブロックだけを、元の並び順と番号（1始まり）のまま返す。大文字・小文字は区別しない。
 * 検索中に編集したブロックは、編集で検索語を含まなくなっても消えないよう keptIds で残す。
 * @param {{id:number,pattern:string}[]} entries 画面のブロック一覧。
 * @param {string} query 検索語。空白だけなら全件を返す。
 * @param {number[]} [keptIds=[]] 検索語に関係なく表示し続けるブロックの id。
 * @returns {{entry:{id:number,pattern:string},position:number}[]} 表示するブロックと番号。
 */
export function filterExclusionEntries(entries, query, keptIds = []) {
  const needle = String(query ?? '').trim().toLowerCase();
  return entries
    .map((entry, index) => ({ entry, position: index + 1 }))
    .filter(({ entry }) => !needle
      || keptIds.includes(entry.id)
      || String(entry.pattern ?? '').toLowerCase().includes(needle));
}
