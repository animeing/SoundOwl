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

}

/**
 * 1つの検索の結果を、検索画面と再生の順番の両方に渡す（#477）。
 * 結果はこのオブジェクトが読んで items に足す。足す直前に再生の順番がこの検索の結果だったなら、再生の順番にも足す。
 * 検索画面を離れても、再生の順番がこの検索の結果である間は、残りを読んで再生の順番に足し続ける。
 */
export class SearchSession {
  /**
   * @param {{fetchPage:(offset:number, limit:number)=>Promise<unknown[]>, toItem:(response:unknown, index:number)=>unknown,
   *   queue:{isSamePlaylist:(items:unknown[])=>boolean, updatePlaylist:(items:unknown[])=>void},
   *   items?:unknown[], onAppend?:()=>void}} options
   *   fetchPage は検索 API、toItem は応答1件を表示・再生用の値にする関数（index は検索結果の中の通し番号）、
   *   queue は再生の順番、items は結果を足す配列（画面が表示に使う）、onAppend は結果を足した後に呼ぶ関数。
   */
  constructor({ fetchPage, toItem, queue, items = [], onAppend = () => {} }) {
    this.pager = new SearchResultPager(fetchPage);
    this.toItem = toItem;
    this.queue = queue;
    this.items = items;
    this.onAppend = onAppend;
    this.pending = null;
    /** 再生の順番のために残りを読んでいる間は true。 */
    this.filling = false;
  }

  /** 続きがあり得るか。 */
  get hasMore() {
    return this.pager.hasMore;
  }

  /**
   * 次のページを読んで items に足す。読んでいる途中に呼ばれたら、同じ要求を待つ（同じページを2回足さない）。
   * @param {number} [limit=SEARCH_PAGE_SIZE] 読む件数。
   * @returns {Promise<unknown[]>} 読んだページ。読めなかったときは失敗する。
   */
  load(limit = SEARCH_PAGE_SIZE) {
    if (!this.pending) {
      this.pending = this.pager.loadNext(limit)
        .then((page) => {
          this.append(page);
          return page;
        })
        .finally(() => {
          this.pending = null;
        });
    }
    return this.pending;
  }

  /**
   * ページを items に足す。足す前の再生の順番がこの検索の結果だったなら、再生の順番も同じにし、
   * 残りを読んでいなければ読み始める（読めなかった後に画面から読めたときも、再生の順番を続けて伸ばす）。
   * @param {unknown[]} page 検索 API が返したページ。
   */
  append(page) {
    if (page.length === 0) {
      return;
    }
    const queueFollows = this.items.length > 0 && this.queue.isSamePlaylist(this.items);
    const start = this.items.length;
    this.items.push(...page.map((response, index) => this.toItem(response, start + index)));
    if (queueFollows) {
      this.queue.updatePlaylist(this.items);
      if (!this.filling && this.hasMore) {
        this.fillQueue();
      }
    }
    this.onAppend();
  }

  /**
   * 検索結果から再生したときに呼ぶ。再生の順番がこの検索の結果である間、残りを最後まで読んで足す。
   * 別の再生の順番に変わったらやめる。読めなかったら、読めた分までのままにする。
   * @returns {Promise<void>} やめたときに終わる。
   */
  async fillQueue() {
    if (this.filling) {
      return;
    }
    this.filling = true;
    try {
      while (this.hasMore && this.queue.isSamePlaylist(this.items)) {
        await this.load(SEARCH_QUEUE_PAGE_SIZE);
      }
    } catch {
      // 読めなかった残りは、画面からそのページを読めたときに読み直す（append）。
    } finally {
      this.filling = false;
    }
  }
}
