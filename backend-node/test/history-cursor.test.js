import assert from 'node:assert/strict';
import { parseHistoryCursor } from '../src/api/historyCursor.js';
import { HistoryRepository } from '../src/db/repositories/historyRepository.js';

// #587: 再生履歴の続きは、最後に受け取った履歴の play_date と id を基準に取る。

test('no position means the first page by count', () => {
  assert.deepEqual(parseHistoryCursor({ start: 0, end: 50 }), { valid: true, cursor: null });
});

test('a position with both the date and the id is read as the cursor', () => {
  assert.deepEqual(parseHistoryCursor({ before_date: '2026-12-26 10:00:05', before_id: 42 }), {
    valid: true,
    cursor: { playDate: '2026-12-26 10:00:05', id: 42 },
  });
  assert.deepEqual(parseHistoryCursor({ before_date: '2026-12-26 10:00:05', before_id: '7' }).cursor, { playDate: '2026-12-26 10:00:05', id: 7 });
});

test('a position missing one half, or in another form, is refused', () => {
  for (const body of [
    { before_date: '2026-12-26 10:00:05' },
    { before_id: 42 },
    { before_date: '2026-12-26T10:00:05Z', before_id: 42 },
    { before_date: '2026-12-26 10:00:05', before_id: -1 },
    { before_date: '2026-12-26 10:00:05', before_id: 1.5 },
    { before_date: '2026-12-26 10:00:05', before_id: '' },
    { before_date: '2026-12-26 10:00:05', before_id: '99999999999999999999' },
  ]) {
    assert.deepEqual(parseHistoryCursor(body), { valid: false, cursor: null }, JSON.stringify(body));
  }
});

test('listHistory reads after the cursor without OFFSET, and orders by date then id', async () => {
  const calls = [];
  const row = { id: 41, sound_hash: '0123456789012345678901234567890123456789', play_date: new Date(2026, 11, 26, 10, 0, 5), title: 't' };
  const db = { query: async (sql, params) => { calls.push([sql, params]); return [calls.length === 2 ? [row] : [], []]; } };
  const repository = new HistoryRepository(db);

  await repository.listHistory(0, 50);
  const next = await repository.listHistory(50, 50, { playDate: '2026-12-26 10:00:05', id: 42 });
  // 受け取った履歴は、次の位置に使える play_date（同じ形）と id を持つ。
  assert.equal(next.length, 1);
  assert.equal(next[0].id, 41);
  assert.equal(next[0].play_date, '2026-12-26 10:00:05');

  assert.match(calls[0][0], /ORDER BY play_date DESC, id DESC LIMIT \? OFFSET \?/);
  assert.deepEqual(calls[0][1], [50, 0]);
  assert.match(calls[1][0], /WHERE play_date < \? OR \(play_date = \? AND id < \?\)/);
  assert.match(calls[1][0], /ORDER BY play_date DESC, id DESC LIMIT \?$/);
  assert.doesNotMatch(calls[1][0], /OFFSET/);
  assert.deepEqual(calls[1][1], ['2026-12-26 10:00:05', '2026-12-26 10:00:05', 42, 50]);
});
