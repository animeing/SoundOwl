/** 検索 API で limit を省いたときの1ページの件数（#477）。画面はこの件数ずつ読む。 */
const SEARCH_PAGE_SIZE_DEFAULT = 100;
/** 検索 API が1回に返す件数の上限（#477）。一致が多くても、1回の応答がこの件数を超えない。 */
const SEARCH_PAGE_SIZE_MAX = 200;

/**
 * 検索 API の form から、読むページ（limit 件・先頭から offset 件を飛ばす）を決めます。
 * limit を省くと SEARCH_PAGE_SIZE_DEFAULT 件、offset を省くと 0 件目からです。
 * @param {Record<string, unknown>} form 検索 API の form。
 * @returns {{limit:number, offset:number}|null} ページ。limit が 1〜SEARCH_PAGE_SIZE_MAX の整数でない、
 *   offset が 0 以上の整数でない、または SearchWord が文字列でない（同じ名前を2回送った）場合は null。
 */
function parseSearchPage(form) {
  const limit = form.limit === undefined ? SEARCH_PAGE_SIZE_DEFAULT : toPageNumber(form.limit);
  const offset = form.offset === undefined ? 0 : toPageNumber(form.offset);
  if (typeof form.SearchWord !== 'string' || limit < 1 || limit > SEARCH_PAGE_SIZE_MAX || offset < 0) {
    return null;
  }
  return { limit, offset };
}

/**
 * form の値を 0 以上の整数にします。
 * @param {unknown} value form の値。
 * @returns {number} 9桁までの数字だけの文字列ならその数。それ以外（小数・負数・数字以外・配列）は -1。
 */
function toPageNumber(value) {
  return typeof value === 'string' && /^\d{1,9}$/.test(value) ? Number(value) : -1;
}

export { SEARCH_PAGE_SIZE_DEFAULT, SEARCH_PAGE_SIZE_MAX, parseSearchPage };
