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
 * 結果はこのオブジェクトが読んで items に足す。再生の順番の持ち主がこの検索なら、再生の順番にも足す。
 * 検索画面を離れても、持ち主である間は、残りを読んで再生の順番に足し続ける。
 */
export class SearchSession {
  /**
   * @param {{fetchPage:(offset:number, limit:number)=>Promise<unknown[]>, toItem:(response:unknown, index:number)=>unknown,
   *   queue:{owner:unknown, length:number, appendAudioClips:(items:unknown[])=>void},
   *   items?:unknown[], onAppend?:()=>void, onQueueExtended?:(previousLength:number)=>void}} options
   *   fetchPage は検索 API、toItem は応答1件を表示・再生用の値にする関数（index は検索結果の中の通し番号）、
   *   queue は再生の順番、items は結果を足す配列（画面が表示に使う）、onAppend は結果を足した後に呼ぶ関数、
   *   onQueueExtended は再生の順番を伸ばした後に伸ばす前の曲数を渡して呼ぶ関数（結果の終わりが分かったときも、今の曲数を渡して呼ぶ）。
   */
  constructor({ fetchPage, toItem, queue, items = [], onAppend = () => {}, onQueueExtended = () => {} }) {
    this.pager = new SearchResultPager(fetchPage);
    this.toItem = toItem;
    this.queue = queue;
    this.items = items;
    this.onAppend = onAppend;
    this.onQueueExtended = onQueueExtended;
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
   * 再生の順番の持ち主がこの検索か。検索の結果から再生したときに、画面がこの検索を持ち主にする
   * （中身が同じというだけでは持ち主と見なさない。別の検索から再生したり、別の一覧に置き換えたりすると外れる）。
   * @returns {boolean} 持ち主なら true。
   */
  ownsQueue() {
    return this.queue.owner === this;
  }

  /**
   * 再生の順番の最後の曲を聞き終えたときに、再生の順番（Playlist.next）が呼ぶ。続きがあれば読み始めて true を返す
   * （読めなかった後でも、ここで読み直す）。true のとき、再生の順番は繰り返しでも先頭に戻らずに止まる。
   * @returns {boolean} 検索結果の続きがあれば true。
   */
  continuesAfterEnd() {
    if (!this.hasMore) {
      return false;
    }
    this.fillQueue();
    return true;
  }

  /**
   * ページを items に足す。再生の順番の持ち主がこの検索なら、再生の順番の末尾にも足し
   * （利用者が足したり消したりした曲はそのまま）、残りを読んでいなければ読み始める
   * （読めなかった後に画面から読めたときも、再生の順番を続けて伸ばす）。
   * @param {unknown[]} page 検索 API が返したページ。
   */
  append(page) {
    if (page.length === 0) {
      // 結果の終わりが分かった。区切りで止めていた再生に、もう続きが無いことを知らせる（繰り返しなら先頭へ戻れる）。
      if (this.ownsQueue()) {
        this.onQueueExtended(this.queue.length);
      }
      return;
    }
    const start = this.items.length;
    const added = page.map((response, index) => this.toItem(response, start + index));
    this.items.push(...added);
    if (this.ownsQueue()) {
      const previousLength = this.queue.length;
      this.queue.appendAudioClips(added);
      this.onQueueExtended(previousLength);
      if (!this.filling && this.hasMore) {
        this.fillQueue();
      }
    }
    this.onAppend();
  }

  /**
   * 検索結果から再生したとき（この検索を再生の順番の持ち主にした後）に呼ぶ。持ち主である間、残りを最後まで読んで足す。
   * 持ち主が変わったらやめる。読めなかったら、読めた分までのままにする。
   * @returns {Promise<void>} やめたときに終わる。
   */
  async fillQueue() {
    if (this.filling) {
      return;
    }
    this.filling = true;
    try {
      while (this.hasMore && this.ownsQueue()) {
        await this.load(SEARCH_QUEUE_PAGE_SIZE);
      }
    } catch {
      // 読めなかった残りは、画面からそのページを読めたときに読み直す（append）。
    } finally {
      this.filling = false;
    }
  }
}

/**
 * 再生の順番を伸ばしたときに、検索結果の区切りで止まっていた「次へ」をどう続けるか（#477）。
 * 区切りの曲（伸ばす前の最後の曲）で次へ進もうとして止まっていたときだけ続ける。そこは読み込みの区切りで、検索結果の最後ではないため。
 * @param {{pendingAdvance:'play'|'move'|null, playing:boolean, currentPosition:number, previousLength:number}} state
 *   pendingAdvance は Playlist.pendingAdvance（自動で進もうとしたなら 'play'、利用者が「次へ」を押したなら 'move'、
 *   その後に再生・停止・曲の選び直しをしたなら null）、playing は今再生中か、currentPosition は今の曲の位置、
 *   previousLength は伸ばす前の曲数。
 * @returns {'play'|'move'|'none'} 次の曲を再生するなら 'play'、次の曲を選ぶだけなら 'move'、何もしないなら 'none'。
 */
export function queueBoundaryAction({ pendingAdvance, playing, currentPosition, previousLength }) {
  if (!pendingAdvance || previousLength <= 0 || currentPosition !== previousLength - 1) {
    return 'none';
  }
  return pendingAdvance === 'play' || playing ? 'play' : 'move';
}
