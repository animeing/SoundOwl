import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SoundRegistrar } from '../src/services/soundRegistrar.js';
import { sha1 } from '../src/utils/hash.js';

/** 曲・アーティスト・アルバムを Map に持ち、アーティストの集計し直しを記録する repository の代役。 */
function fakeRepository() {
  return {
    sounds: new Map(),
    artists: new Map(),
    refreshedArtists: [],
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
