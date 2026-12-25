import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SEARCH_PAGE_SIZE, SEARCH_QUEUE_PAGE_SIZE, SearchResultPager, SearchSession, queueBoundaryAction } from '../src/utilization/searchPages.js';

/** 0 から count-1 までの数を結果とする検索。呼ばれた offset と limit を記録する。 */
function fakeSearch(count) {
  const calls = [];
  const fetchPage = async (offset, limit) => {
    calls.push([offset, limit]);
    return Array.from({ length: Math.max(0, Math.min(limit, count - offset)) }, (_, index) => offset + index);
  };
  return { calls, fetchPage };
}

test('loadNext reads one page at a time from where the last page ended', async () => {
  const search = fakeSearch(250);
  const pager = new SearchResultPager(search.fetchPage);
  assert.equal((await pager.loadNext()).length, SEARCH_PAGE_SIZE);
  assert.equal(pager.hasMore, true);
  assert.equal((await pager.loadNext()).length, 100);
  assert.deepEqual(await pager.loadNext(), Array.from({ length: 50 }, (_, index) => 200 + index));
  assert.equal(pager.hasMore, false);
  assert.deepEqual(pager.items, Array.from({ length: 250 }, (_, index) => index));
  assert.deepEqual(search.calls, [[0, 100], [100, 100], [200, 100]]);
});

test('loadNext stops asking once a page comes back short, without an extra request', async () => {
  const search = fakeSearch(30);
  const pager = new SearchResultPager(search.fetchPage);
  await pager.loadNext();
  assert.deepEqual(await pager.loadNext(), []);
  assert.deepEqual(search.calls, [[0, 100]]);
});

test('a result count that fills the last page exactly needs one more request that comes back empty', async () => {
  const search = fakeSearch(100);
  const pager = new SearchResultPager(search.fetchPage);
  await pager.loadNext();
  assert.equal(pager.hasMore, true);
  assert.deepEqual(await pager.loadNext(), []);
  assert.equal(pager.hasMore, false);
  assert.equal(pager.items.length, 100);
});

test('calls made while a page is loading share that request', async () => {
  const search = fakeSearch(250);
  const pager = new SearchResultPager(search.fetchPage);
  const [first, second] = await Promise.all([pager.loadNext(), pager.loadNext()]);
  assert.equal(first, second);
  assert.deepEqual(search.calls, [[0, 100]]);
  assert.equal(pager.items.length, 100);
});

test('a failed page leaves the results as they were and is read again next time', async () => {
  let fail = true;
  const pager = new SearchResultPager(async (offset, limit) => {
    if (fail) {
      throw new Error('network');
    }
    return Array.from({ length: limit }, (_, index) => offset + index);
  });
  await assert.rejects(pager.loadNext(), /network/);
  assert.deepEqual(pager.items, []);
  assert.equal(pager.hasMore, true);
  fail = false;
  assert.equal((await pager.loadNext(10)).length, 10);
  assert.deepEqual(pager.items, Array.from({ length: 10 }, (_, index) => index));
});

/** 再生の順番の代わり。updatePlaylist で置き換えると持ち主が変わり、appendAudioClips は末尾に足す。 */
function fakeQueue() {
  return {
    items: [],
    owner: null,
    get length() {
      return this.items.length;
    },
    updatePlaylist(list, owner = null) {
      this.items = [...list];
      this.owner = owner;
    },
    appendAudioClips(list) {
      this.items.push(...list);
    },
  };
}

function session(count, { fail = () => false, delay = () => 0 } = {}) {
  const calls = [];
  const queue = fakeQueue();
  let appended = 0;
  const extended = [];
  const searchSession = new SearchSession({
    fetchPage: async (offset, limit) => {
      calls.push([offset, limit]);
      await new Promise((resolve) => setTimeout(resolve, delay(offset)));
      if (fail(offset, limit)) {
        throw new Error('network');
      }
      return Array.from({ length: Math.max(0, Math.min(limit, count - offset)) }, (_, index) => offset + index);
    },
    toItem: (response, index) => ({ response, index }),
    queue,
    onAppend: () => {
      appended += 1;
    },
    onQueueExtended: (previousLength) => {
      extended.push(previousLength);
    },
  });
  return { calls, queue, searchSession, appended: () => appended, extended };
}

test('SearchSession adds each page once, numbering items through the whole result', async () => {
  const { searchSession, appended } = session(150);
  const [first, second] = await Promise.all([searchSession.load(), searchSession.load()]);
  assert.equal(first, second);
  await searchSession.load();
  assert.equal(searchSession.items.length, 150);
  assert.deepEqual(searchSession.items[120], { response: 120, index: 120 });
  assert.equal(searchSession.hasMore, false);
  assert.equal(appended(), 2);
  assert.deepEqual(await searchSession.load(), []);
  assert.equal(appended(), 2);
});

test('SearchSession leaves a play order that is not its result alone', async () => {
  const { searchSession, queue, calls } = session(450);
  queue.updatePlaylist(['another', 'list']);
  await searchSession.load();
  await searchSession.load();
  assert.deepEqual(queue.items, ['another', 'list']);
  // 初めのページの前は結果が空なので、空の再生の順番もこの検索の結果とは見なさない。
  const empty = session(10);
  await empty.searchSession.load();
  assert.deepEqual(empty.queue.items, []);
  assert.deepEqual(calls, [[0, 100], [100, 100]]);
});

test('fillQueue reads the rest into the play order while it is this result, and never twice at once', async () => {
  const { searchSession, queue, calls } = session(450);
  await searchSession.load();
  queue.updatePlaylist(searchSession.items, searchSession);
  await Promise.all([searchSession.fillQueue(), searchSession.fillQueue()]);
  assert.equal(queue.items.length, 450);
  assert.deepEqual(calls, [[0, 100], [100, 200], [300, 200]]);
  assert.equal(searchSession.filling, false);
});

test('fillQueue stops when the play order changes to something else', async () => {
  const { searchSession, queue, calls } = session(1000);
  await searchSession.load();
  queue.updatePlaylist(searchSession.items, searchSession);
  const filling = searchSession.fillQueue();
  queue.updatePlaylist(['changed']);
  await filling;
  assert.deepEqual(queue.items, ['changed']);
  assert.deepEqual(calls, [[0, 100], [100, 200]]);
});

test('a page loaded for the list while playing goes into the play order too', async () => {
  const { searchSession, queue } = session(450, { delay: (offset) => (offset === 100 ? 20 : 0) });
  await searchSession.load();
  const listPage = searchSession.load();
  queue.updatePlaylist(searchSession.items, searchSession);
  await Promise.all([listPage, searchSession.fillQueue()]);
  assert.equal(queue.items.length, 450);
});

test('after a failed fill, a page loaded for the list puts the result back on track and reads the rest', async () => {
  let failed = false;
  const { searchSession, queue, calls } = session(450, {
    fail: (offset, limit) => {
      if (!failed && limit === SEARCH_QUEUE_PAGE_SIZE) {
        failed = true;
        return true;
      }
      return false;
    },
  });
  await searchSession.load();
  queue.updatePlaylist(searchSession.items, searchSession);
  await searchSession.fillQueue();
  assert.equal(queue.items.length, 100);
  await searchSession.load();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(queue.items.length, 450);
  assert.deepEqual(calls, [[0, 100], [100, 200], [100, 100], [200, 200], [400, 200]]);
});

test('SearchSession works without onAppend or onQueueExtended handlers or an items array', async () => {
  const queue = fakeQueue();
  const searchSession = new SearchSession({
    fetchPage: async (offset, limit) => Array.from({ length: offset === 0 ? limit : 1 }, (_, index) => `${offset + index}`),
    toItem: (response) => response,
    queue,
  });
  await searchSession.load();
  assert.equal(searchSession.items.length, SEARCH_PAGE_SIZE);
  queue.updatePlaylist(searchSession.items, searchSession);
  await searchSession.fillQueue();
  assert.equal(queue.items.length, SEARCH_PAGE_SIZE + 1);
});

test('a search that was not played from does not take over a play order that only looks the same', async () => {
  // 前の検索の結果（100曲）を再生中に、同じ100曲で始まる別の検索の一覧を下まで見る。
  const { searchSession, queue, calls } = session(450);
  await searchSession.load();
  queue.updatePlaylist(searchSession.items, { previous: 'search' });
  await searchSession.load();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(queue.items.length, 100);
  assert.deepEqual(calls, [[0, 100], [100, 100]]);
});

test('playing from another search takes the play order away, even while a page is still loading', async () => {
  const a = session(150, { delay: () => 20 });
  const b = session(250);
  await Promise.all([a.searchSession.load(), b.searchSession.load()]);
  const queue = fakeQueue();
  a.searchSession.queue = queue;
  b.searchSession.queue = queue;
  queue.updatePlaylist(a.searchSession.items, a.searchSession);
  const aFilling = a.searchSession.fillQueue();
  // A の次のページを待つ間に、B から再生する。
  queue.updatePlaylist(b.searchSession.items, b.searchSession);
  await Promise.all([aFilling, b.searchSession.fillQueue()]);
  assert.equal(queue.items.length, 250);
  assert.deepEqual(queue.items.map((item) => item.response), Array.from({ length: 250 }, (_, index) => index));
});

test('songs the user adds or removes while the rest loads stay, and the rest still goes to the end', async () => {
  const { searchSession, queue } = session(450, { delay: () => 10 });
  await searchSession.load();
  queue.updatePlaylist(searchSession.items, searchSession);
  const filling = searchSession.fillQueue();
  queue.items.splice(1, 0, 'added by the user');
  queue.items.splice(5, 1);
  await filling;
  assert.equal(queue.items.length, 450);
  assert.equal(queue.items[1], 'added by the user');
  assert.equal(queue.items.at(-1).response, 449);
});

test('each time the play order grows, onQueueExtended gets the length before it grew', async () => {
  const { searchSession, queue, extended } = session(450);
  await searchSession.load();
  queue.updatePlaylist(searchSession.items, searchSession);
  await searchSession.fillQueue();
  assert.deepEqual(extended, [100, 300]);
});

test('after the play order grows, the next song plays or is selected only when moving on stopped at the end of the loaded songs', () => {
  const atBoundary = { currentPosition: 99, previousLength: 100 };
  // 聞き終えた・読めなかったときは、止まっていても次の曲を再生する。
  assert.equal(queueBoundaryAction({ ...atBoundary, pendingAdvance: 'play', playing: false }), 'play');
  // 「次へ」を押したときは、再生中なら再生し、止めていれば選ぶだけ。
  assert.equal(queueBoundaryAction({ ...atBoundary, pendingAdvance: 'move', playing: true }), 'play');
  assert.equal(queueBoundaryAction({ ...atBoundary, pendingAdvance: 'move', playing: false }), 'move');
  // その後に再生・停止・曲の選び直しをした、途中の曲を再生している、まだ何も再生していない。
  assert.equal(queueBoundaryAction({ ...atBoundary, pendingAdvance: null, playing: true }), 'none');
  assert.equal(queueBoundaryAction({ currentPosition: 40, previousLength: 100, pendingAdvance: 'play', playing: false }), 'none');
  assert.equal(queueBoundaryAction({ currentPosition: -1, previousLength: 0, pendingAdvance: 'play', playing: false }), 'none');
});

test('at the end of the loaded songs, continuesAfterEnd reads the rest when there is more, even after a failed read', async () => {
  let failed = false;
  const { searchSession, queue } = session(250, {
    fail: (offset, limit) => {
      if (!failed && limit === SEARCH_QUEUE_PAGE_SIZE) {
        failed = true;
        return true;
      }
      return false;
    },
  });
  await searchSession.load();
  queue.updatePlaylist(searchSession.items, searchSession);
  await searchSession.fillQueue();
  assert.equal(queue.items.length, 100);
  assert.equal(searchSession.continuesAfterEnd(), true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(queue.items.length, 250);
  assert.equal(searchSession.continuesAfterEnd(), false);
});

test('when the last read finds no more songs, onQueueExtended is still called so a stopped repeat can go back to the start', async () => {
  const { searchSession, queue, extended } = session(100);
  await searchSession.load();
  queue.updatePlaylist(searchSession.items, searchSession);
  await searchSession.fillQueue();
  assert.equal(searchSession.hasMore, false);
  assert.deepEqual(extended, [100]);
  // 持ち主でない検索の終わりは知らせない。
  const other = session(100);
  await other.searchSession.load();
  await other.searchSession.load();
  assert.deepEqual(other.extended, []);
});
