// 実際の backend（Docker の ffmpeg 入り）・Redis・MariaDB をつないで、曲の登録から BPM の保存までを確かめる結合試験。
// CI（backend-contract.yml）で、試験用の曲を contract-fixture へ書き出し、シードを入れ直した後に実行する。
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { createPool } from 'mysql2/promise';
import { BPM_FIXTURE_SONGS } from '../../test_scripts/fixtures/bpm_fixture_audio.mjs';

const BASE_URL = process.env.SOUNDOWL_BASE_URL || 'http://127.0.0.1:3000';
const MUSIC_DIRECTORY = '/music/contract-fixture';
// 解析は 1 曲ずつ順に進むため、曲数に見合った待ち時間にする。
const ANALYSIS_TIMEOUT_MS = 180_000;

/** backend と同じ方法で、ファイルパスから sound_hash を作る。 */
function soundHash(filePath) {
  return crypto.createHash('sha1').update(filePath).digest('hex');
}

/** 条件を満たすまで DB を読み直す。 */
async function waitFor(read, isDone, timeoutMs) {
  const startedAt = Date.now();
  for (;;) {
    const value = await read();
    if (isDone(value)) return value;
    if (Date.now() - startedAt > timeoutMs) {
      assert.fail(`Timed out waiting for BPM analysis: ${JSON.stringify(value)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

test('registering songs measures their BPM and stores the correct value in MariaDB', async () => {
  assert.equal(process.env.SOUNDOWL_CONTRACT_MODE, 'fixture', 'run only against the disposable CI fixture');
  const pool = createPool({ host: '127.0.0.1', port: 3306, user: 'root', password: 'sound', database: 'sound' });
  try {
    // シードの曲は BPM 列ができる前に登録された曲と同じく、BPM が空（未計測）。
    const [seeded] = await pool.query('SELECT sound_hash, loudness_target, bpm FROM sound_link ORDER BY sound_hash');
    assert.equal(seeded.length, 8);
    const seededLoudness = new Map(seeded.map((row) => [row.sound_hash, row.loudness_target]));

    const response = await fetch(`${BASE_URL}/api/sound_regist.php`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { count: 8 + BPM_FIXTURE_SONGS.length, failedCount: 0, failures: [] });

    const newHashes = BPM_FIXTURE_SONGS.map((song) => soundHash(`${MUSIC_DIRECTORY}/${song.file}`));
    const rows = await waitFor(
      async () => (await pool.query('SELECT sound_hash, title, loudness_target, bpm FROM sound_link ORDER BY sound_hash'))[0],
      (current) => current.length === seeded.length + newHashes.length && current.every((row) => row.bpm !== null),
      ANALYSIS_TIMEOUT_MS,
    );
    const byHash = new Map(rows.map((row) => [row.sound_hash, row]));

    // 新しく登録した曲: 正解のテンポが小数第1位まで入り、音量も解析されている。
    for (const song of BPM_FIXTURE_SONGS) {
      const row = byHash.get(soundHash(`${MUSIC_DIRECTORY}/${song.file}`));
      assert.ok(row, `${song.file} is registered`);
      assert.equal(row.title, song.file);
      const bpm = Number(row.bpm);
      assert.ok(Math.abs(bpm - song.bpm) <= 0.5, `${song.file}: expected ${song.bpm} BPM, stored ${row.bpm}`);
      assert.notEqual(Number(row.loudness_target), 0, `${song.file} loudness is analysed`);
    }

    // 登録済みだった曲: 1秒の単音で拍が無いため 0（測ったがテンポ無し）が入り、音量は測り直さない。
    for (const [hash, loudness] of seededLoudness) {
      const row = byHash.get(hash);
      assert.equal(Number(row.bpm), 0, `${hash} has no measurable beat`);
      assert.equal(row.loudness_target, loudness, `${hash} loudness is kept`);
    }

  } finally {
    await pool.end();
  }
});
