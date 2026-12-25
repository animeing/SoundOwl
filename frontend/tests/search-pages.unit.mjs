import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SEARCH_PAGE_SIZE, SEARCH_QUEUE_PAGE_SIZE, SearchResultPager } from '../src/utilization/searchPages.js';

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

test('loadAll reads the rest in queue-sized pages and hands each page over', async () => {
  const search = fakeSearch(450);
  const pager = new SearchResultPager(search.fetchPage);
  await pager.loadNext();
  const pages = [];
  await pager.loadAll((page) => {
    pages.push(page.length);
  });
  assert.deepEqual(pages, [SEARCH_QUEUE_PAGE_SIZE, 150]);
  assert.deepEqual(search.calls, [[0, 100], [100, 200], [300, 200]]);
  assert.equal(new Set(pager.items).size, 450);
});

test('loadAll stops when the page handler returns false', async () => {
  const search = fakeSearch(1000);
  const pager = new SearchResultPager(search.fetchPage);
  await pager.loadAll(() => false);
  assert.deepEqual(search.calls, [[0, 200]]);
  assert.equal(pager.hasMore, true);
});

test('loadAll does nothing when every result is already loaded', async () => {
  const search = fakeSearch(5);
  const pager = new SearchResultPager(search.fetchPage);
  await pager.loadNext();
  let calls = 0;
  await pager.loadAll(() => {
    calls += 1;
  });
  assert.equal(calls, 0);
});
