import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApiHandlers, hasRange, json, normalizeExclusionPaths, text, binary, statusPayload } from '../src/api/handlers.js';
import { MAX_IMPULSE_RESPONSE_FILE_BYTES } from '../src/api/bodyLimits.js';
import { SoundRegistrar } from '../src/services/soundRegistrar.js';
import { compressHash } from '../src/utils/hash.js';

test('response helpers and range predicate return explicit response DTOs', () => {
  assert.equal(hasRange({ start: '0', end: '2' }), true);
  assert.equal(hasRange({ start: 'x', end: '2' }), false);
  assert.deepEqual(json({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' }, body: { ok: true } });
  assert.deepEqual(text(''), { status: 200, headers: { 'content-type': 'text/plain' }, body: '' });
  assert.deepEqual(binary(Buffer.from('a'), 'image/png', 201, { x: 'y' }), {
    status: 201,
    headers: { 'content-type': 'image/png', x: 'y', 'content-length': 1 },
    body: Buffer.from('a'),
  });
});

test('normalizeExclusionPaths accepts JSON array, legacy separators, and Japanese paths', () => {
  assert.deepEqual(normalizeExclusionPaths(['髯､螟悶ヱ繧ｹA', ' 髯､螟悶ヱ繧ｹB ', '', null]), ['髯､螟悶ヱ繧ｹA', '髯､螟悶ヱ繧ｹB']);
  assert.deepEqual(normalizeExclusionPaths('髯､螟悶ヱ繧ｹA|髯､螟悶ヱ繧ｹB\r\nignored-dir-a'), ['髯､螟悶ヱ繧ｹA', '髯､螟悶ヱ繧ｹB', 'ignored-dir-a']);
  assert.deepEqual(normalizeExclusionPaths(null), []);
});

test('statusPayload includes counts only when requested', async () => {
  const repository = {
    countSounds: vi.fn(async () => 8),
    countArtists: vi.fn(async () => 4),
    countAlbums: vi.fn(async () => 3),
    countAnalysisSounds: vi.fn(async () => 6),
  };
  const lockService = { status: vi.fn(async () => ({ regist_status: true, regist_status_step1: true, regist_status_step2: false })) };
  const settingsStore = { read: vi.fn(async () => ({ websocket_retry_count: '7', websocket_retry_interval: '1234' })) };

  assert.deepEqual(await statusPayload(repository, lockService, true, settingsStore), {
    regist_status: true,
    regist_status_step1: true,
    regist_status_step2: false,
    regist_data_count: { sound: 8, artist: 4, album: 3, analysis_sound: 6 },
    websocket: { retry_count: '7', retry_interval: '1234' },
  });
  assert.deepEqual(await statusPayload(repository, lockService, false, { read: vi.fn(async () => ({})) }), {
    regist_status: true,
    regist_status_step1: true,
    regist_status_step2: false,
    websocket: { retry_count: 0, retry_interval: 10000 },
  });
  assert.deepEqual(await statusPayload(repository, lockService, false), {
    regist_status: true,
    regist_status_step1: true,
    regist_status_step2: false,
  });
});

test('handlers cover status settings setup sound list detail search play and registration paths', async () => {
  const h01 = '8e002bf5f50db0553d82bc67e9225ef2b7ab1611';
  const repository = fullRepositoryMock();
  const settingsStore = {
    read: vi.fn(async () => ({ sound_directory: '/fixture/library', exclusionPaths: ['skip', '髯､螟悶ヱ繧ｹC', 'ignored-dir-a'] })),
    write: vi.fn(async () => {}),
  };
  const schemaService = { create: vi.fn(async () => {}), hasData: vi.fn(async () => false) };
  const registrar = {
    refreshByHash: vi.fn(async (hash) => ({ count: hash === h01 ? 8 : 0 })),
    registerDirectory: vi.fn(async () => ({ count: 8 })),
  };
  const handlers = createApiHandlers({
    repository,
    settingsStore,
    schemaService,
    registrar,
    mediaService: mediaMock(),
    pulseStore: pulseMock(),
    lockService: {
      status: vi.fn(async () => ({ regist_status: false, regist_status_step1: false, regist_status_step2: false })),
      beginStep1: vi.fn(() => vi.fn()),
    },
    fontPath: await tempFile('font'),
    placeholderImagePath: await tempFile('webp'),
    equalizerPresetPath: await tempJson({ Flat: [{ hz: 1000, gain: 0 }] }),
  });

  assert.equal((await handlers.siteStatus()).body.regist_data_count.sound, 8);
  assert.equal((await handlers.lockStatus()).body.regist_status, false);
  assert.deepEqual((await handlers.getSetting()).body, { sound_directory: '/fixture/library', exclusionPaths: ['skip', '髯､螟悶ヱ繧ｹC', 'ignored-dir-a'], effective_sound_directory: '/fixture/library', sound_directory_source: 'settings' });
  assert.equal((await handlers.updateSetting({ form: { a: 'b' } })).body, '');
  assert.equal(settingsStore.write.mock.calls[0][0].a, 'b');
  assert.deepEqual((await handlers.setupDatabaseTable({ method: 'POST', form: {} })).body, { status: 'success' });
  assert.deepEqual((await handlers.soundAddtimeList()).body, ['add']);
  assert.deepEqual((await handlers.playCountList()).body, ['play']);
  assert.deepEqual((await handlers.soundData({ query: {} })).body, []);
  assert.deepEqual((await handlers.soundData({ query: { SoundHash: compressHash(h01) } })).body, { sound_hash: h01 });
  repository.findSoundDetail.mockResolvedValueOnce(null);
  assert.deepEqual((await handlers.soundData({ query: { SoundHash: compressHash(h01) } })).body, []);
  assert.deepEqual((await handlers.soundSearch({ form: {} })).body, []);
  assert.deepEqual((await handlers.soundSearch({ form: { SearchWord: '' } })).body, ['search']);
  assert.deepEqual((await handlers.soundPlayed({ query: {} })).body, []);
  assert.equal((await handlers.soundPlayed({ query: { SoundHash: compressHash(h01) } })).body, '');
  assert.deepEqual((await handlers.soundRegist({ query: { soundhash: compressHash(h01) } })).body, { count: 8 });
  assert.deepEqual((await handlers.soundRegist({ query: {} })).body, { count: 8 });
  assert.equal(registrar.registerDirectory.mock.calls[0][0], '/fixture/library');
  assert.deepEqual(registrar.registerDirectory.mock.calls[0][1], ['skip', '髯､螟悶ヱ繧ｹC', 'ignored-dir-a']);
});

test('soundRegist still works when no runtime lock state service is injected', async () => {
  const handlers = createApiHandlers({
    repository: fullRepositoryMock(),
    settingsStore: { read: vi.fn(async () => ({ sound_directory: '/fixture/library', exclusionPaths: '' })), write: vi.fn() },
    schemaService: { create: vi.fn() },
    registrar: { refreshByHash: vi.fn(), registerDirectory: vi.fn(async () => ({ count: 1 })) },
    mediaService: mediaMock(),
    pulseStore: pulseMock(),
    lockService: { status: vi.fn() },
    fontPath: await tempFile('font'),
    placeholderImagePath: await tempFile('webp'),
    equalizerPresetPath: await tempJson({}),
  });

  assert.deepEqual((await handlers.soundRegist({ query: {} })).body, { count: 1 });
});

test('soundRegist returns partial scan details and non-success status for individual failures', async () => {
  const hash = '8e002bf5f50db0553d82bc67e9225ef2b7ab1611';
  const registrar = {
    registerDirectory: vi.fn(async () => ({
      count: 2,
      failedCount: 1,
      failures: [{ target: '/music/bad.wav', reason: 'Could not read audio metadata.' }],
    })),
    refreshByHash: vi.fn(async () => ({
      count: 2,
      error: { target: '/music/bad.wav', reason: 'Could not read audio metadata.' },
    })),
  };
  const handlers = createApiHandlers({
    repository: fullRepositoryMock(),
    settingsStore: { read: vi.fn(async () => ({ sound_directory: '/music', exclusionPaths: [] })) },
    registrar,
    mediaService: mediaMock(),
    pulseStore: pulseMock(),
    lockService: { beginStep1: vi.fn(() => vi.fn()) },
    fontPath: await tempFile('font'),
    placeholderImagePath: await tempFile('webp'),
    equalizerPresetPath: await tempJson({}),
  });

  const scanResponse = await handlers.soundRegist({ query: {} });
  assert.equal(scanResponse.status, 200);
  assert.deepEqual(scanResponse.body, {
    count: 2,
    failedCount: 1,
    failures: [{ target: '/music/bad.wav', reason: 'Could not read audio metadata.' }],
  });
  const updateResponse = await handlers.soundRegist({ query: { soundhash: compressHash(hash) } });
  assert.equal(updateResponse.status, 500);
  assert.equal(updateResponse.body.detail, 'Could not update /music/bad.wav: Could not read audio metadata.');
  assert.equal(updateResponse.body.count, 2);
  registrar.refreshByHash.mockResolvedValueOnce({
    count: 2,
    error: { target: hash, reason: 'Sound not found.', code: 'SOUND_NOT_FOUND' },
  });
  const missingResponse = await handlers.soundRegist({ query: { soundhash: compressHash(hash) } });
  assert.equal(missingResponse.status, 404);
  assert.equal(missingResponse.body.detail, `Could not update ${hash}: Sound not found.`);
});

test('soundRegist integrates file scan and API response while repository and queue are mocked', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soundowl-api-register-'));
  const goodFile = path.join(root, 'good.wav').replaceAll('\\', '/');
  const badFile = path.join(root, 'bad.wav').replaceAll('\\', '/');
  await Promise.all([fs.writeFile(goodFile, ''), fs.writeFile(badFile, '')]);
  const savedSounds = new Map();
  const registrar = new SoundRegistrar({
    repository: {
      findSoundByPath: async (file) => [...savedSounds.values()].find((sound) => sound.data_link === file),
      findSoundByHash: async (hash) => savedSounds.get(hash),
      upsertSound: async (sound) => savedSounds.set(sound.sound_hash, sound),
      countSounds: async () => savedSounds.size,
    },
    redis: { enqueueAudioProcessing: vi.fn(async () => {}) },
    metadataReader: async (file) => {
      if (file === badFile) throw new Error('private parser detail');
      return {
        title: 'Good', artist: false, album: false, genre: false,
        lyrics: false, track: false, year: false, picture: null,
      };
    },
  });
  const handlers = createApiHandlers({
    repository: fullRepositoryMock(),
    settingsStore: { read: vi.fn(async () => ({ sound_directory: root, exclusionPaths: [] })) },
    registrar,
    mediaService: mediaMock(),
    pulseStore: pulseMock(),
    lockService: { beginStep1: vi.fn(() => vi.fn()) },
    fontPath: await tempFile('font'),
    placeholderImagePath: await tempFile('webp'),
    equalizerPresetPath: await tempJson({}),
  });
  const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const response = await handlers.soundRegist({ query: {} });
    assert.equal(response.status, 200);
    assert.equal(response.body.count, 1);
    assert.deepEqual(response.body.failures, [
      { target: badFile, reason: 'Could not read audio metadata.' },
    ]);
    assert.equal(response.body.failedCount, 1);
    assert.equal([...savedSounds.values()][0].data_link, goodFile);
  } finally {
    errorLog.mockRestore();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('handlers cover artist album history playlist pulse media and binary paths', async () => {
  const h01 = '8e002bf5f50db0553d82bc67e9225ef2b7ab1611';
  const repository = fullRepositoryMock();
  const handlers = createApiHandlers({
    repository,
    settingsStore: { read: vi.fn(), write: vi.fn() },
    schemaService: { create: vi.fn() },
    registrar: { refreshByHash: vi.fn(), registerDirectory: vi.fn() },
    mediaService: mediaMock(),
    pulseStore: pulseMock(),
    lockService: { status: vi.fn() },
    fontPath: await tempFile('fontdata'),
    placeholderImagePath: await tempFile('webpdata'),
    equalizerPresetPath: await tempJson({ Flat: [{ hz: 1000, gain: 0 }] }),
  });

  assert.deepEqual((await handlers.artistList({ form: {} })).body, []);
  assert.deepEqual((await handlers.artistList({ form: { start: '0', end: '1' } })).body, ['artist']);
  assert.deepEqual((await handlers.artistSounds({ form: {} })).body, []);
  assert.deepEqual((await handlers.artistSounds({ form: { ArtistHash: compressHash(h01) } })).body, ['artistSound']);
  assert.deepEqual((await handlers.albumList({ form: {} })).body, []);
  assert.deepEqual((await handlers.albumList({ form: { start: '0', end: '1' } })).body, ['album']);
  assert.deepEqual((await handlers.albumSounds({ query: {} })).body, []);
  assert.deepEqual((await handlers.albumSounds({ query: { AlbumHash: compressHash(h01) } })).body, ['albumSound']);
  assert.deepEqual((await handlers.albumCountList()).body, ['albumCount']);
  assert.deepEqual((await handlers.historyRangeList({ body: {} })).body, []);
  assert.deepEqual((await handlers.historyRangeList({ body: { start: 0, end: 50 } })).body, ['history']);
  assert.deepEqual(repository.listHistory.mock.calls[0], [0, 50, null]);
  assert.deepEqual((await handlers.historyRangeList({ body: { start: 50, end: 50, before_date: '2026-12-26 10:00:05', before_id: 42 } })).body, ['history']);
  assert.deepEqual(repository.listHistory.mock.calls[1], [50, 50, { playDate: '2026-12-26 10:00:05', id: 42 }]);
  const badCursor = await handlers.historyRangeList({ body: { start: 50, end: 50, before_id: 42 } });
  assert.equal(badCursor.status, 400);
  assert.equal(repository.listHistory.mock.calls.length, 2);

  assert.equal((await handlers.playlistAction({ form: {} })).status, 400);
  assert.deepEqual((await handlers.playlistAction({ form: { method: 'names' } })).body, ['names']);
  assert.equal((await handlers.playlistAction({ form: { method: 'sounds' } })).status, 400);
  assert.deepEqual((await handlers.playlistAction({ form: { method: 'sounds', name: '繝励Ξ繧､繝ｪ繧ｹ繝・' } })).body, ['playlistSound']);
  assert.equal((await handlers.playlistAction({ form: { method: 'create', playlist_name: 'p' } })).status, 400);
  assert.deepEqual((await handlers.playlistAction({ form: { method: 'create', playlist_name: '繝励Ξ繧､繝ｪ繧ｹ繝・', sounds: [compressHash(h01)] } })).body, { status: 'success', detail: 'playlist created.' });
  assert.deepEqual(repository.createPlaylist.mock.calls[0], ['繝励Ξ繧､繝ｪ繧ｹ繝・', [h01]]);
  assert.equal((await handlers.playlistAction({ form: { method: 'delete' } })).status, 400);
  assert.equal((await handlers.playlistAction({ form: { method: 'delete', name: '繝励Ξ繧､繝ｪ繧ｹ繝・' } })).body, '');

  assert.deepEqual((await handlers.audioPulseDataList()).body, ['pulse.wav']);
  assert.equal((await handlers.audioPulseDataUpload({})).body.status, 'error');
  assert.equal((await handlers.audioPulseDataUpload({ file: null })).body.status, 'error');
  assert.equal((await handlers.audioPulseDataUpload({ file: { filename: 'a.wav', mime: 'audio/wav', buffer: Buffer.from('a') } })).body.status, 'success');
  // #544: IR ファイルは 20MiB まで。ちょうど上限は保存し、1バイトでも超えれば 413 で断る。
  const atLimit = await handlers.audioPulseDataUpload({ file: { filename: 'a.wav', mime: 'audio/wav', buffer: Buffer.alloc(MAX_IMPULSE_RESPONSE_FILE_BYTES) } });
  assert.equal(atLimit.status, 200);
  assert.equal(atLimit.body.status, 'success');
  const overLimit = await handlers.audioPulseDataUpload({ file: { filename: 'a.wav', mime: 'audio/wav', buffer: Buffer.alloc(MAX_IMPULSE_RESPONSE_FILE_BYTES + 1) } });
  assert.equal(overLimit.status, 413);
  assert.deepEqual(overLimit.body, { status: 'error', message: 'pulse file is too large. The limit is 20 MiB.' });
  assert.equal((await handlers.audioPulseDataUpload({ file: { filename: 'a.wav', mime: 'audio/wav' } })).status, 200, 'a file without content is left to the store');
  assert.equal((await handlers.audioPulseDataDelete({ form: {} })).body.status, 'error');
  assert.equal((await handlers.audioPulseDataDelete({ form: { preset: 'a.wav' } })).body.status, 'success');

  assert.deepEqual((await handlers.soundEqualizerPreset()).body, { Flat: [{ hz: 1000, gain: 0 }] });
  const blankAlbumArt = await handlers.albumArt({ query: {} });
  assert.equal(blankAlbumArt.headers['content-type'], 'image/png');
  assert.equal(blankAlbumArt.headers['content-length'], blankAlbumArt.body.length);
  assert.equal(blankAlbumArt.body.length, 3);
  const cachedAlbumArt = await handlers.albumArt({ query: { media_hash: compressHash(h01) } });
  assert.equal(cachedAlbumArt.headers['X-Cache-Load'], 'True');
  assert.equal(cachedAlbumArt.headers['content-length'], cachedAlbumArt.body.length);
  assert.equal(cachedAlbumArt.body.length, 3);
  const playlistArt = await handlers.playlistArt({ query: { playlist: 'p' } });
  assert.equal(playlistArt.headers['content-type'], 'image/png');
  assert.equal(playlistArt.headers['content-length'], playlistArt.body.length);
  assert.equal(playlistArt.body.length, 3);
  assert.equal((await handlers.fontisto()).body.toString(), 'fontdata');
  const placeholderImage = await handlers.placeholderImage();
  assert.equal(placeholderImage.headers['content-type'], 'image/webp');
  assert.equal(placeholderImage.headers['content-length'], placeholderImage.body.length);
  assert.equal(placeholderImage.body.length, 8);
  assert.equal(placeholderImage.body.toString(), 'webpdata');
  assert.equal((await handlers.soundStream({ query: {}, headers: {} })).status, 404);
  await assert.rejects(handlers.soundStream({ query: { media_hash: 'not-a-real-sound' }, headers: {} }), /Invalid media_hash/);
  assert.equal((await handlers.soundStream({ query: { media_hash: compressHash(h01) }, headers: { range: 'bytes=1-1' } })).status, 206);
  const notFoundMedia = mediaMock();
  notFoundMedia.prepareSoundStream.mockResolvedValueOnce({ status: 404 });
  const notFoundHandlers = createApiHandlers({
    repository: fullRepositoryMock(),
    settingsStore: { read: vi.fn(), write: vi.fn() },
    schemaService: { create: vi.fn() },
    registrar: { refreshByHash: vi.fn(), registerDirectory: vi.fn() },
    mediaService: notFoundMedia,
    pulseStore: pulseMock(),
    lockService: { status: vi.fn() },
    fontPath: await tempFile('fontdata'),
    placeholderImagePath: await tempFile('webpdata'),
    equalizerPresetPath: await tempJson({}),
  });
  assert.equal((await notFoundHandlers.soundStream({ query: { media_hash: compressHash(h01) }, headers: {} })).status, 404);
});

test('playlist create returns actionable constraint errors and propagates unexpected failures', async () => {
  const repository = { createPlaylist: vi.fn() };
  const { playlistAction } = createApiHandlers({ repository });
  const form = {
    method: 'create',
    playlist_name: 'Review queue',
    sounds: [compressHash('a'.repeat(40))],
  };

  repository.createPlaylist.mockRejectedValueOnce(Object.assign(new Error('private duplicate SQL'), { code: 'ER_DUP_ENTRY' }));
  assert.deepEqual(await playlistAction({ form }), json({
    status: 'error',
    detail: 'This playlist name is already in use. Choose another name.',
  }, 409));

  repository.createPlaylist.mockRejectedValueOnce(Object.assign(new Error('private foreign key SQL'), { code: 'ER_NO_REFERENCED_ROW_2' }));
  assert.deepEqual(await playlistAction({ form }), json({
    status: 'error',
    detail: 'A song is no longer available. Refresh the playlist and try again.',
  }, 422));

  const unexpected = new Error('database unavailable');
  repository.createPlaylist.mockRejectedValueOnce(unexpected);
  await assert.rejects(playlistAction({ form }), (error) => error === unexpected);
});

test('playlist create generates playlist art and still succeeds when generation fails', async () => {
  const repository = { createPlaylist: vi.fn(async () => {}) };
  const playlistArtService = { refresh: vi.fn(async () => Buffer.from('png')) };
  const { playlistAction } = createApiHandlers({ repository, playlistArtService });
  const form = { method: 'create', playlist_name: 'Evening', sounds: [compressHash('a'.repeat(40))] };

  assert.deepEqual(await playlistAction({ form }), json({ status: 'success', detail: 'playlist created.' }));
  assert.deepEqual(playlistArtService.refresh.mock.calls, [['Evening']]);

  playlistArtService.refresh.mockRejectedValueOnce(new Error('ffmpeg failed'));
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  assert.deepEqual(await playlistAction({ form }), json({ status: 'success', detail: 'playlist created.' }));
  assert.equal(errorSpy.mock.calls.length, 1);
  errorSpy.mockRestore();
});

test('sound played reports an unknown sound without exposing other DB failures', async () => {
  const repository = { incrementPlayCount: vi.fn() };
  const { soundPlayed } = createApiHandlers({ repository });
  const query = { SoundHash: compressHash('f'.repeat(40)) };

  repository.incrementPlayCount.mockRejectedValueOnce(
    Object.assign(new Error('Sound not found.'), { code: 'SOUND_NOT_FOUND' }),
  );
  assert.deepEqual(await soundPlayed({ query }), json({
    status: 'error',
    detail: 'Sound not found.',
  }, 404));

  const databaseError = new Error('history write failed');
  repository.incrementPlayCount.mockRejectedValueOnce(databaseError);
  await assert.rejects(soundPlayed({ query }), (error) => error === databaseError);
});

function fullRepositoryMock() {
  return {
    countSounds: vi.fn(async () => 8),
    countArtists: vi.fn(async () => 4),
    countAlbums: vi.fn(async () => 3),
    listSoundsByAddTime: vi.fn(async () => ['add']),
    listSoundsByPlayCount: vi.fn(async () => ['play']),
    findSoundDetail: vi.fn(async (hash) => ({ sound_hash: hash })),
    searchSounds: vi.fn(async () => ['search']),
    incrementPlayCount: vi.fn(async () => {}),
    listArtists: vi.fn(async () => ['artist']),
    listArtistSounds: vi.fn(async () => ['artistSound']),
    listAlbums: vi.fn(async () => ['album']),
    listAlbumSounds: vi.fn(async () => ['albumSound']),
    listAlbumsByPlayCount: vi.fn(async () => ['albumCount']),
    listHistory: vi.fn(async () => ['history']),
    listPlaylistSummaries: vi.fn(async () => ['names']),
    listPlaylistSounds: vi.fn(async () => ['playlistSound']),
    createPlaylist: vi.fn(async () => {}),
    deletePlaylist: vi.fn(async () => {}),
  };
}

function mediaMock() {
  return {
    getAlbumArt: vi.fn(async (hash) => ({ status: 200, mime: 'image/png', body: Buffer.from('png'), cacheLoad: Boolean(hash) })),
    getPlaylistArt: vi.fn(async () => ({ status: 200, mime: 'image/png', body: Buffer.from('png') })),
    prepareSoundStream: vi.fn(async () => ({ status: 206, headers: { 'content-type': 'audio/wav' }, path: '/fixture/library/a.wav', range: { start: 1, end: 1 } })),
  };
}

function pulseMock() {
  return {
    list: vi.fn(async () => ['pulse.wav']),
    upload: vi.fn(async () => ({ status: 'success', message: 'ok' })),
    delete: vi.fn(async () => ({ status: 'success', message: 'ok' })),
  };
}

async function tempFile(content) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'soundowl-api-'));
  const file = path.join(dir, 'file');
  await fs.writeFile(file, content);
  return file;
}

async function tempJson(value) {
  const file = await tempFile(JSON.stringify(value));
  return file;
}


test('setupDatabaseTable asks for confirmation before rebuilding a database that has data', async () => {
  const schemaService = { create: vi.fn(async () => {}), hasData: vi.fn(async () => true) };
  const handlers = createApiHandlers({
    repository: fullRepositoryMock(),
    settingsStore: { read: vi.fn(async () => ({})), write: vi.fn() },
    schemaService,
    registrar: { refreshByHash: vi.fn(), registerDirectory: vi.fn() },
    mediaService: mediaMock(),
    pulseStore: pulseMock(),
    lockService: { status: vi.fn() },
  });

  const getResponse = await handlers.setupDatabaseTable({ method: 'GET', form: {} });
  assert.equal(getResponse.status, 405);
  assert.equal(getResponse.headers.allow, 'POST');

  const unconfirmed = await handlers.setupDatabaseTable({ method: 'POST', form: {} });
  assert.equal(unconfirmed.status, 200);
  assert.equal(unconfirmed.body.status, 'confirm_required');
  assert.equal(schemaService.create.mock.calls.length, 0);

  const confirmed = await handlers.setupDatabaseTable({ method: 'POST', form: { confirm_rebuild: '1' } });
  assert.deepEqual(confirmed.body, { status: 'success' });
  assert.equal(schemaService.create.mock.calls.length, 1);
});
