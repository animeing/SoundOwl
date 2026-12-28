// 実際の backend（Docker の ffmpeg 入り）・Redis・MariaDB をつないで、曲の登録から BPM の保存までを確かめる結合試験。
// 曲の状態（未登録・登録済みで未計測・登録済みで計測済み）× 音源（拍あり・拍の無い持続音・解析できない音源）の全組み合わせと、
// 実際の録音（前の方式で 0 になっていたテンポの揺れる弦楽合奏、周期の無い鯨の歌）を、1回の全体登録で確かめる。DB は CI（backend-contract.yml）で2種類用意し、それぞれで1回ずつ実行する。
//   SOUNDOWL_BPM_DB=new      : スキーマ SQL で作り直した DB（bpm 列は CREATE TABLE で作られる）
//   SOUNDOWL_BPM_DB=migrated : bpm・bpm_version 列の無い DB に、backend が起動時に列を足した DB
// 実行前に、試験用の音源を contract-fixture へ書き出し、シードを入れ直しておく。
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { createPool } from 'mysql2/promise';
import { createClient } from 'redis';
import { BPM_FIXTURE_SONGS } from '../../test_scripts/fixtures/bpm_fixture_audio.mjs';

const BASE_URL = process.env.SOUNDOWL_BASE_URL || 'http://127.0.0.1:3000';
const DB_KIND = process.env.SOUNDOWL_BPM_DB;
const MUSIC_DIRECTORY = '/music/contract-fixture';
const SEEDED_SONG_COUNT = 8;
// 登録済みとして入れておく曲の音量。音量を測り直していないことを確かめるため、解析では出ない値にする。
const REGISTERED_LOUDNESS = '-7.50';
// 今の方式で BPM を測った曲に保存される版（backend-node/src/audio/bpm.js の BPM_ANALYSIS_VERSION）。
const CURRENT_BPM_VERSION = 2;
// 解析は 1 曲ずつ順に進むため、曲数に見合った待ち時間にする。
const ANALYSIS_TIMEOUT_MS = 240_000;
const AUDIO_QUEUES = ['queue:audio-processing', 'queue:audio-processing:processing'];

/** backend と同じ方法で、ファイルパスから sound_hash を作る。 */
function soundHash(filePath) {
  return crypto.createHash('sha1').update(filePath).digest('hex');
}

/** 試験用音源の backend 上のパス。 */
function fixturePath(song) {
  return `${MUSIC_DIRECTORY}/${song.file}`;
}

/** 解析キュー（待ち・処理中）が空のまま続くまで待つ。全体登録の応答時点で、解析ジョブはすべて積まれている。 */
async function waitForAnalysisQueue(redis) {
  const startedAt = Date.now();
  let emptyChecks = 0;
  while (emptyChecks < 3) {
    const lengths = await Promise.all(AUDIO_QUEUES.map((key) => redis.lLen(key)));
    emptyChecks = lengths.every((length) => length === 0) ? emptyChecks + 1 : 0;
    if (Date.now() - startedAt > ANALYSIS_TIMEOUT_MS) {
      assert.fail(`Timed out waiting for audio analysis: ${JSON.stringify(lengths)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

test(`registration measures BPM for every song state and audio kind (${DB_KIND} database)`, async () => {
  assert.equal(process.env.SOUNDOWL_CONTRACT_MODE, 'fixture', 'run only against the disposable CI fixture');
  assert.ok(['new', 'migrated'].includes(DB_KIND), 'SOUNDOWL_BPM_DB must be new or migrated');
  const pool = createPool({ host: '127.0.0.1', port: 3306, user: 'root', password: 'sound', database: 'sound' });
  const redis = createClient({ url: 'redis://127.0.0.1:6379' });
  await redis.connect();
  try {
    // どちらの DB でも、bpm 列は NULL 既定の decimal(5,1)。
    const [[column]] = await pool.query(
      "SELECT CONCAT(COLUMN_TYPE, ':', IS_NULLABLE, ':', IFNULL(COLUMN_DEFAULT, 'NULL')) AS definition FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sound_link' AND COLUMN_NAME = 'bpm'",
    );
    assert.equal(column?.definition, 'decimal(5,1):YES:NULL');
    // BPM を測った方式の版の列も、NULL 既定の符号なし tinyint。
    const [[versionColumn]] = await pool.query(
      "SELECT CONCAT(COLUMN_TYPE, ':', IS_NULLABLE, ':', IFNULL(COLUMN_DEFAULT, 'NULL')) AS definition FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sound_link' AND COLUMN_NAME = 'bpm_version'",
    );
    assert.match(versionColumn?.definition ?? '', /^tinyint(\(3\))? unsigned:YES:NULL$/);

    // シードの8曲は BPM 列ができる前に登録された曲と同じく、BPM が空（未計測）の1秒の単音。
    const [seeded] = await pool.query('SELECT sound_hash, loudness_target, bpm FROM sound_link ORDER BY sound_hash');
    assert.equal(seeded.length, SEEDED_SONG_COUNT);
    assert.ok(seeded.every((row) => row.bpm === null));

    // 登録済みの曲を入れておく。未計測は bpm を NULL、計測済みは解析では出ない値にして、測り直されないことを確かめる。
    // 前の方式で 0 にした曲（undetected）は bpm を 0、bpm_version を NULL にする（列を足す前に測った曲と同じ）。
    // 今の方式で 0 にした曲（current）は bpm を 0、bpm_version を今の版にする。
    const storedBpm = { unmeasured: null, undetected: 0, current: 0 };
    for (const song of BPM_FIXTURE_SONGS.filter((fixture) => fixture.state !== 'new')) {
      await pool.query(
        `INSERT INTO sound_link (sound_hash, add_time, title, play_count, data_link, loudness_target, bpm, bpm_version)
         VALUES (?, '2026-05-10 10:00:00', ?, 0, ?, ?, ?, ?)`,
        [
          soundHash(fixturePath(song)), song.file, fixturePath(song), REGISTERED_LOUDNESS,
          song.state === 'measured' ? song.storedBpm : storedBpm[song.state],
          song.state === 'current' ? CURRENT_BPM_VERSION : null,
        ],
      );
    }
    await pool.query("DELETE FROM registration_failures WHERE target LIKE '/music/contract-fixture/bpm-%'");

    const response = await fetch(`${BASE_URL}/api/sound_regist`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { count: SEEDED_SONG_COUNT + BPM_FIXTURE_SONGS.length, failedCount: 0, failures: [] });
    await waitForAnalysisQueue(redis);

    const [rows] = await pool.query('SELECT sound_hash, title, loudness_target, bpm, bpm_version FROM sound_link');
    const byHash = new Map(rows.map((row) => [row.sound_hash, row]));
    const [failureRows] = await pool.query('SELECT step, target FROM registration_failures');
    const failures = failureRows.map((row) => `${row.step}:${row.target}`);

    for (const song of BPM_FIXTURE_SONGS) {
      const label = `${song.file} (${song.state}, ${song.audio})`;
      const row = byHash.get(soundHash(fixturePath(song)));
      assert.ok(row, `${label} is registered`);
      assert.equal(row.title, song.file, `${label} title`);
      assert.ok(!failures.includes(`1:${fixturePath(song)}`), `${label} has no registration failure`);

      if (song.state === 'measured') {
        // 計測済みの曲は測り直さない。音量もそのまま。前の方式で 0 にした曲（storedBpm が 0）だけは測り直し、
        // 拍の無い持続音なので今の方式でも 0 が入り、版が記録される。
        assert.equal(Number(row.bpm), song.storedBpm, `${label} keeps its stored BPM`);
        assert.equal(row.bpm_version, song.storedBpm === 0 ? CURRENT_BPM_VERSION : null, `${label} BPM version`);
        assert.equal(row.loudness_target, REGISTERED_LOUDNESS, `${label} keeps its loudness`);
        continue;
      }
      if (song.state === 'current') {
        // 今の方式で 0 にした曲は測り直さない（測り直すと拍のある曲なので 120 が入る）。版も音量もそのまま。
        assert.equal(Number(row.bpm), 0, `${label} keeps BPM 0 without re-measuring`);
        assert.equal(row.bpm_version, CURRENT_BPM_VERSION, `${label} keeps its BPM version`);
        assert.equal(row.loudness_target, REGISTERED_LOUDNESS, `${label} keeps its loudness`);
        continue;
      }
      if (song.audio === 'recording') {
        // 実際の録音。テンポのある録音は 0 ではなく推定値の ±4% 以内、テンポの無い録音は 0 が入る。
        if (song.expectedBpm) {
          assert.ok(Math.abs(Number(row.bpm) - song.expectedBpm) <= song.expectedBpm * 0.04, `${label}: expected about ${song.expectedBpm} BPM, stored ${row.bpm}`);
        } else {
          assert.equal(row.bpm === null ? null : Number(row.bpm), 0, `${label}: expected 0 (no tempo), stored ${row.bpm}`);
        }
      } else if (song.audio === 'beat') {
        // 拍のある曲は、正解のテンポが小数第1位まで入る。
        assert.ok(Math.abs(Number(row.bpm) - song.bpm) <= 0.5, `${label}: expected ${song.bpm} BPM, stored ${row.bpm}`);
      } else if (song.audio === 'no_beat') {
        // 拍の無い持続音は、測ったがテンポを決められなかった印の 0。
        assert.equal(row.bpm === null ? null : Number(row.bpm), 0, `${label}: expected 0 (no beat), stored ${row.bpm}`);
      } else {
        // 解析できない音源は未計測（NULL）のまま残り、次の全体登録で測り直す。
        assert.equal(row.bpm, null, `${label}: expected NULL (not measured), stored ${row.bpm}`);
      }
      // 測れた曲には今の方式の版が入り、解析できない音源は NULL のまま。
      assert.equal(row.bpm_version, song.audio === 'broken' ? null : CURRENT_BPM_VERSION, `${label} BPM version`);
      if (song.state === 'new') {
        if (song.audio === 'broken') {
          // 新しい曲で音声を取り出せない場合は、音量解析の失敗として記録される（BPM の失敗は記録しない）。
          assert.equal(Number(row.loudness_target), 0, `${label} loudness is not analysed`);
          assert.ok(failures.includes(`2:${fixturePath(song)}`), `${label} records the analysis failure`);
        } else {
          assert.notEqual(Number(row.loudness_target), 0, `${label} loudness is analysed`);
          assert.ok(!failures.includes(`2:${fixturePath(song)}`), `${label} has no analysis failure`);
        }
      } else {
        // 未計測の曲は BPM だけを測り、音量は測り直さない。BPM の失敗は解析失敗として記録しない。
        assert.equal(row.loudness_target, REGISTERED_LOUDNESS, `${label} keeps its loudness`);
        assert.ok(!failures.includes(`2:${fixturePath(song)}`), `${label} records no analysis failure`);
      }
    }

    // シードの曲（登録済み・未計測の1秒の単音）は、短すぎてテンポを決められないため 0 が入り、音量は測り直さない。
    for (const seed of seeded) {
      const row = byHash.get(seed.sound_hash);
      assert.equal(Number(row.bpm), 0, `${seed.sound_hash} is too short for a tempo`);
      assert.equal(row.bpm_version, CURRENT_BPM_VERSION, `${seed.sound_hash} BPM version`);
      assert.equal(row.loudness_target, seed.loudness_target, `${seed.sound_hash} loudness is kept`);
    }
  } finally {
    await redis.quit();
    await pool.end();
  }
});
