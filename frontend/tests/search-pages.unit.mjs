import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SEARCH_PAGE_SIZE, SEARCH_QUEUE_PAGE_SIZE, SearchResultPager, SearchSession } from '../src/utilization/searchPages.js';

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

/** 再生の順番の代わり。isSamePlaylist は今の順番と同じ並びかを比べる。 */
function fakeQueue() {
  return {
    items: [],
    isSamePlaylist(list) {
      return list.length === this.items.length && list.every((item, index) => item === this.items[index]);
    },
    updatePlaylist(list) {
      this.items = [...list];
    },
  };
}

function session(count, { fail = () => false, delay = () => 0 } = {}) {
  const calls = [];
  const queue = fakeQueue();
  let appended = 0;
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
  });
  return { calls, queue, searchSession, appended: () => appended };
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
  queue.items = ['another', 'list'];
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
  queue.updatePlaylist(searchSession.items);
  await Promise.all([searchSession.fillQueue(), searchSession.fillQueue()]);
  assert.equal(queue.items.length, 450);
  assert.deepEqual(calls, [[0, 100], [100, 200], [300, 200]]);
  assert.equal(searchSession.filling, false);
});

test('fillQueue stops when the play order changes to something else', async () => {
  const { searchSession, queue, calls } = session(1000);
  await searchSession.load();
  queue.updatePlaylist(searchSession.items);
  const filling = searchSession.fillQueue();
  queue.items = ['changed'];
  await filling;
  assert.deepEqual(queue.items, ['changed']);
  assert.deepEqual(calls, [[0, 100], [100, 200]]);
});

test('a page loaded for the list while playing goes into the play order too', async () => {
  const { searchSession, queue } = session(450, { delay: (offset) => (offset === 100 ? 20 : 0) });
  await searchSession.load();
  const listPage = searchSession.load();
  queue.updatePlaylist(searchSession.items);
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
  queue.updatePlaylist(searchSession.items);
  await searchSession.fillQueue();
  assert.equal(queue.items.length, 100);
  await searchSession.load();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(queue.items.length, 450);
  assert.deepEqual(calls, [[0, 100], [100, 200], [100, 100], [200, 200], [400, 200]]);
});

test('SearchSession works without an onAppend handler or an items array', async () => {
  const searchSession = new SearchSession({
    fetchPage: async () => ['a'],
    toItem: (response) => response,
    queue: fakeQueue(),
  });
  await searchSession.load();
  assert.deepEqual(searchSession.items, ['a']);
});
