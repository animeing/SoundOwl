import assert from 'node:assert/strict';
import { vi } from 'vitest';
import { createApiHandlers } from '../src/api/handlers.js';
import { SEARCH_PAGE_SIZE_DEFAULT, SEARCH_PAGE_SIZE_MAX, parseSearchPage } from '../src/api/searchPaging.js';
import { SoundCatalogRepository } from '../src/db/repositories/soundCatalogRepository.js';
import { SoundOwlRepository } from '../src/db/soundOwlRepository.js';

// #477: 検索 API は1回に決まった件数までしか返さず、limit・offset で続きを読む。

test('parseSearchPage uses 100 from the start when limit and offset are left out', () => {
  assert.deepEqual(parseSearchPage({ SearchWord: '' }), { limit: SEARCH_PAGE_SIZE_DEFAULT, offset: 0 });
  assert.equal(SEARCH_PAGE_SIZE_DEFAULT, 100);
  assert.equal(SEARCH_PAGE_SIZE_MAX, 200);
});

test('parseSearchPage accepts limit from 1 to 200 and any offset from 0', () => {
  assert.deepEqual(parseSearchPage({ SearchWord: 'a', limit: '1', offset: '0' }), { limit: 1, offset: 0 });
  assert.deepEqual(parseSearchPage({ SearchWord: 'a', limit: '200', offset: '19800' }), { limit: 200, offset: 19800 });
});

test('parseSearchPage refuses a limit over the cap and values that are not whole numbers', () => {
  for (const form of [
    { SearchWord: 'a', limit: '201' },
    { SearchWord: 'a', limit: '0' },
    { SearchWord: 'a', limit: '-1' },
    { SearchWord: 'a', limit: '1.5' },
    { SearchWord: 'a', limit: 'ten' },
    { SearchWord: 'a', limit: '' },
    { SearchWord: 'a', limit: ['100', '100'] },
    { SearchWord: 'a', offset: '-1' },
    { SearchWord: 'a', offset: '1e3' },
    { SearchWord: 'a', offset: '1234567890' },
    { SearchWord: ['a', 'b'] },
  ]) {
    assert.equal(parseSearchPage(form), null, JSON.stringify(form));
  }
});

test('soundSearch passes the page to the repository and refuses a bad page with 400', async () => {
  const searchSounds = vi.fn(async () => ['page']);
  const handlers = createApiHandlers({ repository: { searchSounds } });
  assert.deepEqual((await handlers.soundSearch({ form: { SearchWord: 'a' } })).body, ['page']);
  assert.deepEqual(searchSounds.mock.calls[0], ['a', { limit: 100, offset: 0 }]);
  await handlers.soundSearch({ form: { SearchWord: '', limit: '200', offset: '400' } });
  assert.deepEqual(searchSounds.mock.calls[1], ['', { limit: 200, offset: 400 }]);
  const refused = await handlers.soundSearch({ form: { SearchWord: 'a', limit: '500' } });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.status, 'error');
  assert.equal(searchSounds.mock.calls.length, 2);
  assert.deepEqual((await handlers.soundSearch({ form: {} })).body, []);
});

test('searchSounds asks the DB for one page in an order that does not change between pages', async () => {
  const query = vi.fn(async () => [[]]);
  await new SoundCatalogRepository({ query }).searchSounds('word', { limit: 100, offset: 200 });
  const [sql, params] = query.mock.calls[0];
  assert.match(sql, /CHAR_LENGTH\(album_title\), sound_hash\s+LIMIT \? OFFSET \?/);
  assert.deepEqual(params, ['%word%', '%word%', '%word%', 'word', 'word', 'word', 100, 200]);
});

test('SoundOwlRepository passes the page through to the sound catalog', async () => {
  const query = vi.fn(async () => [[]]);
  await new SoundOwlRepository({ query }).searchSounds('word', { limit: 5, offset: 10 });
  assert.deepEqual(query.mock.calls[0][1].slice(-2), [5, 10]);
});
