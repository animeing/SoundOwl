import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SoundRegistrar } from '../src/services/soundRegistrar.js';

/** 曲を Map に持つ repository の代役。 */
function fakeRepository() {
  return {
    sounds: new Map(),
    async findSoundByPath(file) { return [...this.sounds.values()].find((sound) => sound.data_link === file) || null; },
    async countSounds() { return this.sounds.size; },
    async refreshStaleArtistVocalPitches() { return 0; },
  };
}

test('SoundRegistrar 全体登録: 登録済み4曲（3つの値が未計測・計測済み・-1・列なし）→ 未計測の1曲だけ3つの値だけのジョブを積む', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'soundowl-register-energy-features-'));
  const files = ['unmeasured', 'measured', 'undetected', 'no-column'].map((name) => path.join(root, `${name}.wav`).replaceAll('\\', '/'));
  await Promise.all(files.map((file) => fs.writeFile(file, '')));
  const repo = fakeRepository();
  // BPM・調はどれも計測済みにして、3つの値のジョブだけを見る。
  const measured = { bpm: '120.0', music_key: 0 };
  repo.sounds.set('u', { sound_hash: 'u', data_link: files[0], ...measured, onset_rate: null });
  repo.sounds.set('m', { sound_hash: 'm', data_link: files[1], ...measured, onset_rate: '4.25' });
  repo.sounds.set('d', { sound_hash: 'd', data_link: files[2], ...measured, onset_rate: '-1.00' });
  // 列を足す前の DB の行には onset_rate が無い。
  repo.sounds.set('n', { sound_hash: 'n', data_link: files[3], ...measured });
  const jobs = [];
  const registrar = new SoundRegistrar({
    repository: repo,
    redis: { enqueueAudioProcessing: async (job) => jobs.push(job) },
    metadataReader: async () => assert.fail('registered sounds are not read again'),
  });
  try {
    assert.deepEqual(await registrar.registerDirectory(root), { count: 4, failedCount: 0, failures: [] });
    assert.deepEqual(jobs, [{ file_path: files[0], hash: 'u', energy_features_only: true }]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
