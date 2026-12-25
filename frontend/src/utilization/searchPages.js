// 検索結果をページごとに読む（#477）。検索 API は1回に決まった件数までしか返さないので、
// 画面は最初のページだけを表示し、下まで見たときと、検索結果から曲を再生したときに続きを読む。

/** 画面に1回で足す件数（検索 API の limit を省いたときと同じ）。 */
export const SEARCH_PAGE_SIZE = 100;
/** 再生の順番に残りの検索結果を足すときの1回の件数（検索 API の上限）。 */
export const SEARCH_QUEUE_PAGE_SIZE = 200;

/**
 * 1つの検索語について、読み込んだ結果と続きの有無を持つ。
 * 新しい検索語では新しい SearchResultPager を作り、古いものの結果は使わない。
 */
export class SearchResultPager {
  /**
   * @param {(offset:number, limit:number) => Promise<unknown[]>} fetchPage 先頭から offset 件を飛ばして limit 件を返す関数。
   */
  constructor(fetchPage) {
    this.fetchPage = fetchPage;
    /** 読み込んだ結果。検索 API が返した順。 */
    this.items = [];
    /** 続きがあり得るか。返った件数が limit より少なければ、それが最後のページ。 */
    this.hasMore = true;
    this.pending = null;
  }

  /**
   * 次のページを読む。読んでいる途中に呼ばれたら、同じ要求の結果を返す（同じページを2回読まない）。
   * 失敗したら items は変えず、次に呼ばれたときに同じページを読み直す。
   * @param {number} [limit=SEARCH_PAGE_SIZE] 読む件数。
   * @returns {Promise<unknown[]>} 今回読んだページ。続きが無ければ空配列。
   */
  loadNext(limit = SEARCH_PAGE_SIZE) {
    if (!this.hasMore) {
      return Promise.resolve([]);
    }
    if (!this.pending) {
      this.pending = this.fetchPage(this.items.length, limit)
        .then((page) => {
          this.items.push(...page);
          this.hasMore = page.length === limit;
          return page;
        })
        .finally(() => {
          this.pending = null;
        });
    }
    return this.pending;
  }

  /**
   * 最後のページまで順に読む。ページを読むたびに onPage を呼び、false が返ったらそこでやめる。
   * @param {(page:unknown[]) => boolean|void} onPage 読んだページを受け取る関数。
   * @returns {Promise<void>} 最後まで読んだか、onPage がやめたときに終わる。読めなかったときは失敗する。
   */
  async loadAll(onPage) {
    while (this.hasMore) {
      const page = await this.loadNext(SEARCH_QUEUE_PAGE_SIZE);
      if (onPage(page) === false) {
        return;
      }
    }
  }
}
