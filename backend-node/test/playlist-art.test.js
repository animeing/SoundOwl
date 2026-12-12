import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PlaylistArtService, composePlaylistArt, planPlaylistArtLayers } from '../src/media/playlistArt.js';
import { MediaService } from '../src/media/mediaService.js';

const jpeg = (name) => ({ album_art: Buffer.from(name), art_mime: 'image/jpeg' });
const png = (name) => ({ album_art: Buffer.from(name), art_mime: 'image/png' });

test('playlist art layers follow the PHP layout: first five albums drawn back to front, 21px apart', () => {
  const layers = planPlaylistArtLayers([
    jpeg('first'),
    png('second'),
    { album_art: Buffer.from('gif'), art_mime: 'image/gif' },
    null,
    png('fifth'),
    png('sixth is ignored'),
  ]);
  // 描画できないアルバムも位置は進める。最初の曲のアルバムが最前面の(0,0)に来る。
  assert.deepEqual(layers.map((layer) => [layer.image.toString(), layer.extension, layer.offset]), [
    ['fifth', '.png', 84],
    ['second', '.png', 21],
    ['first', '.jpg', 0],
  ]);
  assert.deepEqual(planPlaylistArtLayers([{ album_art: null, art_mime: 'image/png' }, { album_art: Buffer.from('x'), art_mime: null }]), []);
});

test('composePlaylistArt overlays scaled tiles on a 200x200 canvas and removes temporary files', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'playlist-art-test-'));
  let captured;
  const execFileImpl = (command, args, options, callback) => {
    captured = { command, args, options };
    callback(null, Buffer.from('png-bytes'), Buffer.alloc(0));
  };
  const result = await composePlaylistArt([
    { image: Buffer.from('a'), extension: '.png', offset: 84 },
    { image: Buffer.from('b'), extension: '.jpg', offset: 0 },
  ], { execFileImpl, tmpRoot });

  assert.equal(result.toString(), 'png-bytes');
  assert.equal(captured.command, 'ffmpeg');
  assert.equal(captured.options.encoding, 'buffer');
  assert.ok(captured.args.includes('color=c=black:s=200x200:d=1'));
  const graph = captured.args[captured.args.indexOf('-filter_complex') + 1];
  assert.match(graph, /\[1:v\]scale=150:150,setsar=1\[tile0\]/);
  assert.match(graph, /\[0:v\]\[tile0\]overlay=84:84/);
  assert.match(graph, /\[canvas0\]\[tile1\]overlay=0:0/);
  assert.deepEqual(await fs.readdir(tmpRoot), []);
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

test('composePlaylistArt reports ffmpeg failures and empty output', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'playlist-art-test-'));
  await assert.rejects(
    composePlaylistArt([], { tmpRoot, execFileImpl: (_c, _a, _o, callback) => callback(new Error('exit 1'), Buffer.alloc(0), Buffer.from('bad input')) }),
    /bad input/,
  );
  await assert.rejects(
    composePlaylistArt([], { tmpRoot, execFileImpl: (_c, _a, _o, callback) => callback(null, Buffer.alloc(0), Buffer.alloc(0)) }),
    /empty playlist art/,
  );
  assert.deepEqual(await fs.readdir(tmpRoot), []);
  await fs.rm(tmpRoot, { recursive: true, force: true });
});

test('PlaylistArtService builds art from the playlist albums and saves it', async () => {
  const saved = [];
  const repository = {
    listPlaylistArtAlbumHashes: vi.fn(async () => ['album-a', 'album-b']),
    findAlbumByHash: vi.fn(async (hash) => (hash === 'album-a' ? jpeg('a') : null)),
    updatePlaylistArt: vi.fn(async (name, art) => { saved.push([name, art.toString()]); }),
  };
  const compose = vi.fn(async (layers) => Buffer.from(`layers:${layers.length}`));
  const service = new PlaylistArtService({ repository, compose });

  assert.equal((await service.refresh('Morning')).toString(), 'layers:1');
  assert.deepEqual(repository.listPlaylistArtAlbumHashes.mock.calls[0], ['Morning', 5]);
  // 2曲分のアルバムなので、先頭アルバムはPHP版と同じく(63,63)に描く。
  assert.deepEqual(compose.mock.calls[0][0].map((layer) => layer.offset), [63]);
  assert.deepEqual(saved, [['Morning', 'layers:1']]);
});

test('existing playlists without art get art on first view and fall back to the blank image on failure', async () => {
  const blankImagePath = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'playlist-art-blank-')), 'blank.png');
  await fs.writeFile(blankImagePath, 'blank');
  const repository = { findPlaylistData: async (name) => (name === 'missing' ? null : { play_list: name, art: null }) };
  const playlistArtService = { refresh: vi.fn(async () => Buffer.from('generated')) };
  const media = new MediaService({ repository, redis: {}, blankImagePath, playlistArtService });

  assert.equal((await media.getPlaylistArt('old')).body.toString(), 'generated');
  assert.equal((await media.getPlaylistArt('missing')).body.toString(), 'blank');
  assert.equal(playlistArtService.refresh.mock.calls.length, 1);

  playlistArtService.refresh.mockRejectedValueOnce(new Error('ffmpeg missing'));
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  assert.equal((await media.getPlaylistArt('old')).body.toString(), 'blank');
  errorSpy.mockRestore();

  const withoutService = new MediaService({ repository, redis: {}, blankImagePath });
  assert.equal((await withoutService.getPlaylistArt('old')).body.toString(), 'blank');
});
