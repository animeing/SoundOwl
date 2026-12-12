import assert from 'node:assert/strict';
import { AlbumRepository, orderAlbumArtists } from '../src/db/repositories/albumRepository.js';

const ALBUM_KEY_OMNIBUS = 'a'.repeat(40);
const ALBUM_KEY_SINGLE = 'b'.repeat(40);
const ALBUM_KEY_NO_ARTIST = 'c'.repeat(40);

/** listAlbums が投げる 2 本の SQL を記録し、決めた行を返す DB の代役。 */
function fakeDb({ albums, soundArtists }) {
  const queries = [];
  return {
    queries,
    async query(sql, params) {
      queries.push({ sql, params });
      if (sql.includes('FROM album a')) {
        return [albums];
      }
      if (sql.includes('FROM sound_link')) {
        return [soundArtists.filter((row) => params.includes(row.album_hash))];
      }
      throw new Error(`unexpected SQL: ${sql}`);
    },
  };
}

test('listAlbums lists every artist of an album whose songs are by different artists', async () => {
  const db = fakeDb({
    albums: [
      { album_key: ALBUM_KEY_OMNIBUS, title: 'Omnibus', artist_id: 'artist-a', artist_name: 'Artist A' },
      { album_key: ALBUM_KEY_SINGLE, title: 'Single', artist_id: 'artist-d', artist_name: 'Artist D' },
      { album_key: ALBUM_KEY_NO_ARTIST, title: 'Untagged', artist_id: null, artist_name: null },
    ],
    soundArtists: [
      { album_hash: ALBUM_KEY_OMNIBUS, artist_id: 'artist-c', artist_name: 'Artist C', sound_count: 1 },
      { album_hash: ALBUM_KEY_OMNIBUS, artist_id: 'artist-a', artist_name: 'Artist A', sound_count: 1 },
      { album_hash: ALBUM_KEY_OMNIBUS, artist_id: 'artist-b', artist_name: 'Artist B', sound_count: 3 },
      { album_hash: ALBUM_KEY_SINGLE, artist_id: 'artist-d', artist_name: 'Artist D', sound_count: 5 },
    ],
  });
  const albums = await new AlbumRepository(db).listAlbums(0, 50);

  assert.equal(db.queries.length, 2, 'artists for the whole page come from one extra query');
  assert.deepEqual(db.queries[1].params, [ALBUM_KEY_OMNIBUS, ALBUM_KEY_SINGLE, ALBUM_KEY_NO_ARTIST]);
  assert.deepEqual(albums[0].artist, { artist_id: 'artist-a', artist_name: 'Artist A' }, 'the representative artist stays for older screens');
  assert.deepEqual(albums[0].artists.map((artist) => artist.artist_name), ['Artist A', 'Artist B', 'Artist C'],
    'the representative comes first, then artists with more songs, then by name');
  assert.deepEqual(albums[1].artists, [{ artist_id: 'artist-d', artist_name: 'Artist D' }]);
  assert.deepEqual(albums[2].artist, { artist_id: null, artist_name: '' });
  assert.deepEqual(albums[2].artists, []);
});

test('listAlbums skips the artist query when the page is empty', async () => {
  const db = fakeDb({ albums: [], soundArtists: [] });
  assert.deepEqual(await new AlbumRepository(db).listAlbums(100, 50), []);
  assert.equal(db.queries.length, 1);
});

test('orderAlbumArtists uses song artists alone when the album has no representative artist', () => {
  assert.deepEqual(
    orderAlbumArtists({ artist_id: null, artist_name: '' }, [
      { artist_id: 'x', artist_name: 'Xeno', sound_count: 2 },
      { artist_id: 'y', artist_name: 'Yuri', sound_count: 2 },
      { artist_id: 'z', artist_name: 'Zed', sound_count: 4 },
    ]).map((artist) => artist.artist_name),
    ['Zed', 'Xeno', 'Yuri'],
  );
  assert.deepEqual(
    orderAlbumArtists({ artist_id: 'r', artist_name: 'Rep' }, []),
    [{ artist_id: 'r', artist_name: 'Rep' }],
    'a representative with no matching songs is still shown',
  );
});

test('listAlbums still returns the page with representative artists when the artist query fails', async () => {
  const db = fakeDb({
    albums: [
      { album_key: ALBUM_KEY_OMNIBUS, title: 'Omnibus', artist_id: 'artist-a', artist_name: 'Artist A' },
    ],
    soundArtists: [],
  });
  const originalQuery = db.query;
  db.query = async (sql, params) => {
    if (sql.includes('FROM sound_link')) {
      db.queries.push({ sql, params });
      throw new Error('aggregation failed');
    }
    return originalQuery(sql, params);
  };
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const albums = await new AlbumRepository(db).listAlbums(0, 50);
    assert.equal(db.queries.length, 2);
    assert.deepEqual(albums[0].artist, { artist_id: 'artist-a', artist_name: 'Artist A' });
    assert.deepEqual(albums[0].artists, [{ artist_id: 'artist-a', artist_name: 'Artist A' }]);
    assert.equal(warn.mock.calls.length, 1, 'the failure is logged');
  } finally {
    warn.mockRestore();
  }
});
