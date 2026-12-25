/**
 * 除外パス（正規表現）を、保存・曲登録の前に確かめる。
 *
 * 曲登録の走査は各除外パスを `new RegExp(pattern)` で使うため、同じ方法で作れない値は
 * 保存させず、すでに保存されている場合は走査を始める前に分かる文言で止める。
 */

/**
 * 正規表現として使えない除外パスを探す。
 * @param {string[]} patterns 正規化済み（前後の空白・空行を除いた）除外パス。
 * @returns {{position:number,pattern:string}[]} 使えない値と、画面での番号（1始まり）。
 */
function findInvalidExclusionPatterns(patterns) {
  const invalid = [];
  patterns.forEach((pattern, index) => {
    try {
      new RegExp(pattern);
    } catch {
      invalid.push({ position: index + 1, pattern });
    }
  });
  return invalid;
}

/**
 * 使えない除外パスを、画面の番号で伝える文言にする。
 * @param {{position:number}[]} invalid findInvalidExclusionPatterns の結果（1件以上）。
 * @returns {string} 利用者に返す説明。
 */
function describeInvalidExclusionPatterns(invalid) {
  const positions = invalid.map((item) => item.position).join(', ');
  if (invalid.length === 1) {
    return `Exclusion path ${positions} is not a valid regular expression. Fix it in Settings.`;
  }
  return `Exclusion paths ${positions} are not valid regular expressions. Fix them in Settings.`;
}

export { describeInvalidExclusionPatterns, findInvalidExclusionPatterns };
