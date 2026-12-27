import assert from 'node:assert/strict';
import { PlaylistRepository } from '../src/db/repositories/playlistRepository.js';

test('listPlaylistSummaries returns each playlist with the number of its sounds, newest first (#586)', async () => {
  const calls = [];
  const db = {
    query: async (sql, params) => {
      calls.push([sql, params]);
      // COUNT は設定によって BIGINT の文字列で返ることがあるので、数値に直すことも確かめる。
      return [[
        { play_list: 'newest', sound_count: '2', update_datetime: '2026-12-26 10:00:00' },
        { play_list: 'empty', sound_count: 0 },
      ], []];
    },
  };

  const names = await new PlaylistRepository(db).listPlaylistSummaries();

  assert.deepEqual(names, [
    { play_list: 'newest', sound_count: 2 },
    { play_list: 'empty', sound_count: 0 },
  ]);
  assert.equal(calls.length, 1);
  const [sql] = calls[0];
  assert.match(sql, /COUNT\(p\.sound_hash\) AS sound_count/);
  assert.match(sql, /LEFT JOIN playlist p ON p\.play_list = d\.play_list/);
  assert.match(sql, /ORDER BY d\.update_datetime DESC/);
});
