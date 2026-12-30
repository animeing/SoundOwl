import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ArtistRepository } from '../src/db/repositories/artistRepository.js';
import { measurePitchFeatures, needsPitchFeatureMeasurement } from '../src/services/pitchFeatureMeasurement.js';
import { SoundRegistrar } from '../src/services/soundRegistrar.js';
import { sha1 } from '../src/utils/hash.js';

/** 曲・アーティスト・アルバムを Map に持ち、アーティストの集計し直しを記録する repository の代役。 */
function fakeRepository() {
  return {
    sounds: new Map(),
    artists: new Map(),
    refreshedArtists: [],
    staleRefreshes: 0,
    async findSoundByHash(hash) { return this.sounds.get(hash) || null; },
    async findSoundByPath(file) { return [...this.sounds.values()].find((sound) => sound.data_link === file) || null; },
    async upsertSound(sound) {
      const exists = this.sounds.has(sound.sound_hash);
      this.sounds.set(sound.sound_hash, { ...this.sounds.get(sound.sound_hash), ...sound });
      return { action: exists ? 'updated' : 'inserted', sound: this.sounds.get(sound.sound_hash) };
    },
    async findArtistByName(name) { return this.artists.get(name) || null; },
    async insertArtist(artist) { this.artists.set(artist.artist_name, artist); return artist; },
    async findAlbumByTitle() { return []; },
    async insertAlbum(album) { return album; },
    async countSounds() { return this.sounds.size; },
    async refreshArtistVocalPitch(artistId) { this.refreshedArtists.push(artistId); return null; },
    async refreshStaleArtistVocalPitches() { this.staleRefreshes += 1; return []; },
  };
}

/** アーティスト名だけを持つタグ。 */
function metadataWithArtist(artist) {
  return { title: 't', artist, album: false, genre: false, lyrics: false, track: false, year: false, picture: null };
}

test('SoundRegistrar 全体登録: 登録済み4曲（調が未計測・計測済み・-1・列なし）→ 未計測の1曲だけ調と歌の高さだけのジョブを積む', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soundowl-register-pitch-features-'));
  const files = ['unmeasured', 'measured', 'undetected', 'no-column'].map((name) => path.join(root, `${name}.wav`).replaceAll('\\', '/'));
  await Promise.all(files.map((file) => fs.writeFile(file, '')));
  const repo = fakeRepository();
  // BPM はどれも計測済みにして、調と歌の高さのジョブだけを見る。
  repo.sounds.set('u', { sound_hash: 'u', data_link: files[0], bpm: '120.0', music_key: null });
  repo.sounds.set('m', { sound_hash: 'm', data_link: files[1], bpm: '120.0', music_key: 21 });
  repo.sounds.set('d', { sound_hash: 'd', data_link: files[2], bpm: '120.0', music_key: -1 });
  // 列を足す前の DB の行には music_key が無い。
  repo.sounds.set('n', { sound_hash: 'n', data_link: files[3], bpm: '120.0' });
  const jobs = [];
  const registrar = new SoundRegistrar({
    repository: repo,
    redis: { enqueueAudioProcessing: async (job) => jobs.push(job) },
    metadataReader: async () => assert.fail('registered sounds are not read again'),
  });
  try {
    assert.deepEqual(await registrar.registerDirectory(root), { count: 4, failedCount: 0, failures: [] });
    assert.deepEqual(jobs, [{ file_path: files[0], hash: 'u', pitch_features_only: true }]);
    // 計測済みの曲しか無くても、古い値のまま残ったアーティストの歌の高さを直す集計を1回だけ流す。
    assert.equal(repo.staleRefreshes, 1);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('SoundRegistrar 全体登録: BPM も調も未計測の登録済みの曲 → BPM だけのジョブと、調と歌の高さだけのジョブを積む', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soundowl-register-both-'));
  const file = path.join(root, 'old.wav').replaceAll('\\', '/');
  await fs.writeFile(file, '');
  const repo = fakeRepository();
  repo.sounds.set('o', { sound_hash: 'o', data_link: file, bpm: null, music_key: null });
  const jobs = [];
  const registrar = new SoundRegistrar({
    repository: repo,
    redis: { enqueueAudioProcessing: async (job) => jobs.push(job) },
    metadataReader: async () => assert.fail('registered sounds are not read again'),
  });
  try {
    await registrar.registerDirectory(root);
    assert.deepEqual(jobs, [
      { file_path: file, hash: 'o', bpm_only: true },
      { file_path: file, hash: 'o', pitch_features_only: true },
    ]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('SoundRegistrar 再登録: タグのアーティストが変わった曲 → 前のアーティストの歌の高さを集計し直す。同じ・新規の曲は集計し直さない', async () => {
  const repo = fakeRepository();
  let artist = 'Alpha';
  const registrar = new SoundRegistrar({
    repository: repo,
    redis: { enqueueAudioProcessing: async () => 1 },
    metadataReader: async () => metadataWithArtist(artist),
  });
  const file = '/music/song.flac';
  await registrar.registerFile(file);
  await registrar.registerFile(file, sha1(file));
  assert.deepEqual(repo.refreshedArtists, []);
  artist = 'Beta';
  await registrar.registerFile(file, sha1(file));
  assert.deepEqual(repo.refreshedArtists, [sha1('Alpha')]);
  assert.equal(repo.sounds.get(sha1(file)).artist_id, sha1('Beta'));
});

test('1曲だけのアーティスト: 曲を保存した後の集計が失敗しても、次の全体登録で音源を解析し直さずに artist.vocal_pitch が 64 になる', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soundowl-register-stale-artist-'));
  const file = path.join(root, 'only.wav').replaceAll('\\', '/');
  await fs.writeFile(file, '');
  const sounds = new Map([['h', { sound_hash: 'h', data_link: file, bpm: '120.0', artist_id: 'solo', music_key: null, vocal_pitch: null }]]);
  const artists = new Map([['solo', { artist_id: 'solo', vocal_pitch: null }]]);
  // 実際のアーティストの集計（ArtistRepository）に、Map の中身を SQL の結果として返す。
  const artistRepository = new ArtistRepository({
    query: async (sql, params) => {
      if (sql.startsWith('SELECT artist_id, vocal_pitch FROM sound_link')) {
        return [[...sounds.values()].filter((sound) => sound.vocal_pitch > 0).sort((x, y) => x.vocal_pitch - y.vocal_pitch)];
      }
      if (sql.startsWith('SELECT artist_id, vocal_pitch FROM artist')) return [[...artists.values()]];
      if (sql.startsWith('UPDATE artist')) artists.set(params[1], { artist_id: params[1], vocal_pitch: params[0] });
      return [[]];
    },
  });
  const repository = {
    async findSoundByPath(path_) { return [...sounds.values()].find((sound) => sound.data_link === path_) || null; },
    async countSounds() { return sounds.size; },
    async updatePitchFeatures(hash, musicKey, vocalPitch) { Object.assign(sounds.get(hash), { music_key: musicKey, vocal_pitch: vocalPitch }); },
    async refreshArtistVocalPitch() { throw new Error('temporary db error'); },
    refreshStaleArtistVocalPitches: () => artistRepository.refreshStaleVocalPitches(),
  };
  const logger = { error: () => {} };
  const result = await measurePitchFeatures({
    analyzePitchFeatures: async () => ({ key: 3, vocalPitch: 64 }),
    repository, filePath: file, soundHash: 'h', artistId: 'solo', logger,
  });
  assert.equal(result.status, 'saved');
  assert.equal(needsPitchFeatureMeasurement(sounds.get('h')), false);
  assert.equal(artists.get('solo').vocal_pitch, null);

  const jobs = [];
  const registrar = new SoundRegistrar({
    repository,
    redis: { enqueueAudioProcessing: async (job) => jobs.push(job) },
    metadataReader: async () => assert.fail('registered sounds are not read again'),
  });
  try {
    await registrar.registerDirectory(root);
    assert.deepEqual(jobs, []);
    assert.equal(artists.get('solo').vocal_pitch, 64);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
