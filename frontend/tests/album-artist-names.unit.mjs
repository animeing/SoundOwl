import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ARTIST_NAME_SEPARATOR,
  albumArtistNameList,
  albumArtistNames,
} from '../src/layout/albumList/parts/albumArtistNames.js';

test('albumArtistNameList lists every named artist once in the order given', () => {
  assert.deepEqual(
    albumArtistNameList({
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
    ['Artist A', 'Artist B', 'Artist C'],
  );
});

test('albumArtistNameList falls back to the representative artist when artists has no usable name', () => {
  assert.deepEqual(
    albumArtistNameList({ artist: { artist_id: 'd', artist_name: 'Artist D' }, artists: [{ artist_id: 'x' }] }),
    ['Artist D'],
  );
  assert.deepEqual(albumArtistNameList({ artist: { artist_name: 'Artist E' }, artists: 'not a list' }), ['Artist E']);
});

test('albumArtistNameList returns no name when neither artists nor the representative has one', () => {
  assert.deepEqual(albumArtistNameList({ artist: { artist_id: 'f' } }), []);
  assert.deepEqual(albumArtistNameList({ artist: null }), []);
  assert.deepEqual(albumArtistNameList(null), []);
  assert.deepEqual(albumArtistNameList(undefined), []);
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
