// #468: 同名アルバムを、年が同じというだけではまとめず、アルバムアーティスト・曲のアーティスト・画像・フォルダで判定する。
import assert from 'node:assert/strict';
import { SoundRegistrar, albumMatch, soundFolder } from '../src/services/soundRegistrar.js';
import { AlbumRepository, escapeLike } from '../src/db/repositories/albumRepository.js';
import { ALBUM_ARTIST_COLUMN, ALBUM_ARTIST_COLUMN_DDL, ensureAlbumArtistColumn } from '../src/db/albumColumns.js';
import { normalizeMetadata, normalizeMusicMetadata } from '../src/audio/metadata.js';

/** 曲とアルバムを覚え、アルバムの曲がフォルダの直下にあるかを data_link から答える repository の代役。 */
function fakeRepository() {
  return {
    sounds: new Map(),
    artists: new Map(),
    albums: new Map(),
    folderQueries: [],
    async findSoundByHash(hash) { return this.sounds.get(hash) || null; },
    async upsertSound(sound) {
      const exists = this.sounds.has(sound.sound_hash);
      this.sounds.set(sound.sound_hash, { ...(this.sounds.get(sound.sound_hash) || {}), ...sound });
      return { action: exists ? 'updated' : 'inserted', sound: this.sounds.get(sound.sound_hash) };
    },
    async findArtistByName(name) { return this.artists.get(name) || null; },
    async insertArtist(artist) { this.artists.set(artist.artist_name, artist); return artist; },
    async findAlbumByTitle(title) { return [...this.albums.values()].filter((album) => album.title === title); },
    async insertAlbum(album) {
      assert.equal(this.albums.has(album.album_key), false, 'album_key must be unique');
      this.albums.set(album.album_key, album);
      return album;
    },
    async albumHasSoundInFolder(albumKey, folder) {
      this.folderQueries.push([albumKey, folder]);
      return [...this.sounds.values()].some((sound) => sound.album_hash === albumKey && soundFolder(sound.data_link) === folder);
    },
    async countSounds() { return this.sounds.size; },
  };
}

function registrarWith(repo, tagsByFile) {
  return new SoundRegistrar({
    repository: repo,
    redis: { enqueueAudioProcessing: async () => {} },
    metadataReader: async (file) => ({
      title: file, artist: false, albumArtist: false, album: false, genre: false,
      lyrics: false, track: false, year: false, picture: null,
      ...tagsByFile[file],
    }),
  });
}

const art = (text) => ({ data: Buffer.from(text), mime: 'image/png', length: Buffer.from(text).length });

test('同名・同年でも、アーティストも画像もフォルダも違うアルバムは分けて登録する', async () => {
  const repo = fakeRepository();
  const registrar = registrarWith(repo, {
    '/music/a/1.flac': { artist: 'Artist A', album: 'Best', year: '2026', picture: art('a') },
    '/music/b/1.flac': { artist: 'Artist B', album: 'Best', year: '2026', picture: art('b') },
  });
  await registrar.registerFile('/music/a/1.flac');
  await registrar.registerFile('/music/b/1.flac');

  assert.equal(repo.albums.size, 2);
  const [a, b] = [...repo.sounds.values()];
  assert.notEqual(a.album_hash, b.album_hash);
});

test('アルバムアーティストが同じなら、曲のアーティストや画像やフォルダが違っても1つのアルバムにまとめる', async () => {
  const repo = fakeRepository();
  const registrar = registrarWith(repo, {
    '/music/hits/disc1/1.flac': { artist: 'Artist A', albumArtist: 'Various Artists', album: 'Hits' },
    '/music/hits/disc2/1.flac': { artist: 'Artist B', albumArtist: 'Various Artists', album: 'Hits', picture: art('x') },
  });
  await registrar.registerFile('/music/hits/disc1/1.flac');
  await registrar.registerFile('/music/hits/disc2/1.flac');

  assert.equal(repo.albums.size, 1);
  assert.equal([...repo.albums.values()][0].album_artist, 'Various Artists');
  assert.equal(new Set([...repo.sounds.values()].map((sound) => sound.album_hash)).size, 1);
});

test('アルバムアーティストが違えば、曲のアーティストと画像が同じでも別のアルバムにする（album_key も重ならない）', async () => {
  const repo = fakeRepository();
  const registrar = registrarWith(repo, {
    '/music/x/1.flac': { artist: 'Artist A', albumArtist: 'Label X', album: 'Hits', picture: art('same') },
    '/music/y/1.flac': { artist: 'Artist A', albumArtist: 'Label Y', album: 'Hits', picture: art('same') },
  });
  await registrar.registerFile('/music/x/1.flac');
  await registrar.registerFile('/music/y/1.flac');

  assert.equal(repo.albums.size, 2);
});

test('画像の無いコンピレーションは、同じフォルダの曲でまとめる', async () => {
  const repo = fakeRepository();
  const registrar = registrarWith(repo, {
    '/music/omnibus/1.flac': { artist: 'Artist A', album: 'Omnibus' },
    '/music/omnibus/2.flac': { artist: 'Artist B', album: 'Omnibus' },
    '/music/other/1.flac': { artist: 'Artist C', album: 'Omnibus' },
  });
  await registrar.registerFile('/music/omnibus/1.flac');
  await registrar.registerFile('/music/omnibus/2.flac');
  await registrar.registerFile('/music/other/1.flac');

  assert.equal(repo.albums.size, 2);
  const byFile = (file) => [...repo.sounds.values()].find((sound) => sound.data_link === file).album_hash;
  assert.equal(byFile('/music/omnibus/1.flac'), byFile('/music/omnibus/2.flac'));
  assert.notEqual(byFile('/music/omnibus/1.flac'), byFile('/music/other/1.flac'));
});

test('同じアーティストのアルバムは、ディスクごとにフォルダが分かれていて画像が無くてもまとめる', async () => {
  const repo = fakeRepository();
  const registrar = registrarWith(repo, {
    '/music/live/cd1/1.flac': { artist: 'Artist A', album: 'Live' },
    '/music/live/cd2/1.flac': { artist: 'Artist A', album: 'Live' },
  });
  await registrar.registerFile('/music/live/cd1/1.flac');
  await registrar.registerFile('/music/live/cd2/1.flac');

  assert.equal(repo.albums.size, 1);
  assert.deepEqual(repo.folderQueries, []);
});

test('アーティスト未設定・画像なし同士は、フォルダが違えば分け、同じならまとめる', async () => {
  const repo = fakeRepository();
  const registrar = registrarWith(repo, {
    '/music/u1/1.flac': { album: 'Untitled' },
    '/music/u1/2.flac': { album: 'Untitled' },
    '/music/u2/1.flac': { album: 'Untitled' },
  });
  await registrar.registerFile('/music/u1/1.flac');
  await registrar.registerFile('/music/u1/2.flac');
  await registrar.registerFile('/music/u2/1.flac');

  assert.equal(repo.albums.size, 2);
});

test('列を足す前のアルバム（album_artist が NULL）にも、曲のアーティストか画像が同じならまとめる', async () => {
  const repo = fakeRepository();
  repo.albums.set('legacy', { album_key: 'legacy', title: 'Old', artist_id: null, album_artist: undefined, album_art: Buffer.from('cover'), art_mime: 'image/png', art_length: 5 });
  const registrar = registrarWith(repo, {
    '/music/new/1.flac': { artist: 'Artist A', albumArtist: 'Various Artists', album: 'Old', picture: art('cover') },
  });
  await registrar.registerFile('/music/new/1.flac');

  assert.equal(repo.albums.size, 1);
  assert.equal([...repo.sounds.values()][0].album_hash, 'legacy');
});

test('albumMatch: アルバムアーティスト、曲のアーティスト、画像の順に判定し、決まらなければ null', () => {
  const metadata = (extra = {}) => ({ albumArtist: false, picture: null, year: '2026', ...extra });
  assert.equal(albumMatch({ album_artist: 'VA' }, { artistId: 'a', metadata: metadata({ albumArtist: 'VA' }) }), true);
  assert.equal(albumMatch({ album_artist: 'VA', artist_id: 'a' }, { artistId: 'a', metadata: metadata({ albumArtist: 'Other' }) }), false);
  assert.equal(albumMatch({ album_artist: null, artist_id: 'a' }, { artistId: 'a', metadata: metadata({ albumArtist: 'VA' }) }), true);
  assert.equal(albumMatch({ artist_id: null }, { artistId: null, metadata: metadata() }), null);
  assert.equal(albumMatch({ artist_id: 'b', year: '2026' }, { artistId: 'a', metadata: metadata() }), null);
});

test('soundFolder: data_link と同じ / 区切りで、ファイルの入ったフォルダを返す', () => {
  assert.equal(soundFolder('/music/a/1.flac'), '/music/a');
  assert.equal(soundFolder('C:\\music\\a\\1.flac'), 'C:/music/a');
});

test('AlbumRepository.albumHasSoundInFolder: フォルダ直下だけを、LIKE の記号を逃がして探す', async () => {
  const calls = [];
  const repo = new AlbumRepository({
    async query(sql, params) {
      calls.push([sql, params]);
      return [[{ found: 1 }]];
    },
  });
  assert.equal(await repo.albumHasSoundInFolder('key', '/music/100%_mix!'), true);
  const [sql, params] = calls[0];
  assert.match(sql, /album_hash = \? AND data_link LIKE \? ESCAPE '!' AND data_link NOT LIKE \? ESCAPE '!'/);
  assert.deepEqual(params, ['key', '/music/100!%!_mix!!/%', '/music/100!%!_mix!!/%/%']);
  assert.equal(escapeLike('a_b%c!d'), 'a!_b!%c!!d');

  const empty = new AlbumRepository({ async query() { return [[]]; } });
  assert.equal(await empty.albumHasSoundInFolder('key', '/music'), false);
});

test('AlbumRepository.insertAlbum: album_artist を保存し、列が無い DB では列を除いて保存する', async () => {
  const calls = [];
  const repo = new AlbumRepository({
    async query(sql, params) {
      calls.push([sql, params]);
      if (sql.includes('album_artist')) throw Object.assign(new Error('Unknown column'), { errno: 1054 });
      return [[]];
    },
  });
  const album = { album_key: 'k', album_id: 'i', title: 'T', artist_id: 'a', album_artist: 'VA', album_art: null, art_mime: null, art_length: null, year: '2026' };
  assert.equal(await repo.insertAlbum(album), album);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0][1], ['k', 'i', 'T', 'a', 'VA', null, null, null, '2026']);
  assert.doesNotMatch(calls[1][0], /album_artist/);
  assert.deepEqual(calls[1][1], ['k', 'i', 'T', 'a', null, null, null, '2026']);

  const failing = new AlbumRepository({ async query() { throw Object.assign(new Error('down'), { errno: 2013 }); } });
  await assert.rejects(failing.insertAlbum(album), /down/);
});

/** information_schema の答えと ALTER の結果を決めて、投げられた SQL を記録する DB の代役。 */
function columnDb({ tableExists = true, columnExists = false, alterError = null } = {}) {
  const queries = [];
  return {
    queries,
    async query(sql, params) {
      queries.push(sql);
      if (sql.includes('information_schema.TABLES')) return [[{ count: tableExists ? 1 : 0 }]];
      if (sql.includes('information_schema.COLUMNS')) {
        assert.deepEqual(params, [ALBUM_ARTIST_COLUMN]);
        return [[{ count: columnExists ? 1 : 0 }]];
      }
      if (sql === ALBUM_ARTIST_COLUMN_DDL) {
        if (alterError) throw alterError;
        return [[]];
      }
      assert.fail('Unexpected query: ' + sql);
    },
  };
}

test('ensureAlbumArtistColumn: 列の無い既存 DB には足し、ある DB・album の無い DB では何もしない', async () => {
  const missing = columnDb();
  assert.equal(await ensureAlbumArtistColumn(missing), true);
  assert.equal(missing.queries.at(-1), ALBUM_ARTIST_COLUMN_DDL);
  assert.equal(await ensureAlbumArtistColumn(columnDb({ columnExists: true })), false);
  const beforeSetup = columnDb({ tableExists: false });
  assert.equal(await ensureAlbumArtistColumn(beforeSetup), false);
  assert.equal(beforeSetup.queries.length, 1);
  assert.equal(await ensureAlbumArtistColumn(columnDb({ alterError: Object.assign(new Error('dup'), { errno: 1060 }) })), false);
  await assert.rejects(ensureAlbumArtistColumn(columnDb({ alterError: Object.assign(new Error('denied'), { errno: 1142 }) })), /denied/);
});

test('メタデータ: アルバムアーティストのタグを、曲のアーティストとは別に読む', () => {
  const probe = normalizeMetadata({ format: { tags: { artist: 'Artist A', album_artist: 'Various Artists', album: 'Hits' } } }, '/music/a.flac');
  assert.equal(probe.artist, 'Artist A');
  assert.equal(probe.albumArtist, 'Various Artists');
  assert.equal(normalizeMetadata({ format: { tags: { artist: 'Artist A' } } }, '/music/a.flac').albumArtist, false);

  const parsed = normalizeMusicMetadata({ common: { artist: 'Artist A', albumartist: 'Various Artists', album: 'Hits' } }, '/music/a.flac');
  assert.equal(parsed.albumArtist, 'Various Artists');
  const nativeOnly = normalizeMusicMetadata({ common: {}, native: { vorbis: [{ id: 'ALBUMARTIST', value: 'Label X' }] } }, '/music/a.flac');
  assert.equal(nativeOnly.albumArtist, 'Label X');
});
