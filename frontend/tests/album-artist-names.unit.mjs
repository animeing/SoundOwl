import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ARTIST_NAME_SEPARATOR,
  albumArtistNames,
  albumArtists,
} from '../src/layout/albumList/parts/albumArtistNames.js';

test('albumArtists lists every named artist once, keeping the first id of a repeated name', () => {
  assert.deepEqual(
    albumArtists({
      artist: { artist_id: 'a', artist_name: 'Artist A' },
      artists: [
        { artist_id: 'a', artist_name: 'Artist A' },
        { artist_id: 'b', artist_name: 'Artist B' },
        { artist_id: 'a2', artist_name: 'Artist A' },
        { artist_id: 'blank', artist_name: '' },
        null,
        { artist_name: 'Artist C' },
      ],
    }),
    [
      { id: 'a', name: 'Artist A' },
      { id: 'b', name: 'Artist B' },
      { id: '', name: 'Artist C' },
    ],
  );
});

test('albumArtists falls back to the representative artist when artists has no usable name', () => {
  assert.deepEqual(
    albumArtists({ artist: { artist_id: 'd', artist_name: 'Artist D' }, artists: [{ artist_id: 'x' }] }),
    [{ id: 'd', name: 'Artist D' }],
  );
  assert.deepEqual(albumArtists({ artist: { artist_name: 'Artist E' }, artists: 'not a list' }), [{ id: '', name: 'Artist E' }]);
});

test('albumArtists returns no artist when neither artists nor the representative has a name', () => {
  assert.deepEqual(albumArtists({ artist: { artist_id: 'f' } }), []);
  assert.deepEqual(albumArtists({ artist: null }), []);
  assert.deepEqual(albumArtists(null), []);
  assert.deepEqual(albumArtists(undefined), []);
});

test('albumArtistNames joins the listed names with the separator', () => {
  assert.equal(ARTIST_NAME_SEPARATOR, ' / ');
  assert.equal(
    albumArtistNames({ artists: [{ artist_id: 'a', artist_name: 'Artist A' }, { artist_id: 'b', artist_name: 'Artist B' }] }),
    'Artist A / Artist B',
  );
  assert.equal(albumArtistNames({ artist: { artist_name: 'Artist D' } }), 'Artist D');
  assert.equal(albumArtistNames({}), '');
});
