// 実際の backend（Docker の ffmpeg 入り）・Redis・MariaDB をつないで、曲の登録から BPM の保存までを確かめる結合試験。
// 曲の状態（未登録・登録済みで未計測・登録済みで計測済み）× 音源（拍あり・拍の無い持続音・解析できない音源）の全組み合わせと、
// 実際の録音（前の方式で 0 になっていたテンポの揺れる弦楽合奏、周期の無い鯨の歌）を、1回の全体登録で確かめる。DB は CI（backend-contract.yml）で2種類用意し、それぞれで1回ずつ実行する。
//   SOUNDOWL_BPM_DB=new      : スキーマ SQL で作り直した DB（bpm 列は CREATE TABLE で作られる）
//   SOUNDOWL_BPM_DB=migrated : bpm 列の無い DB に、backend が起動時に列を足した DB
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

    // シードの8曲は BPM 列ができる前に登録された曲と同じく、BPM が空（未計測）の1秒の単音。
    const [seeded] = await pool.query('SELECT sound_hash, loudness_target, bpm FROM sound_link ORDER BY sound_hash');
    assert.equal(seeded.length, SEEDED_SONG_COUNT);
    assert.ok(seeded.every((row) => row.bpm === null));

    // 登録済みの曲を入れておく。未計測は bpm を NULL、計測済みは解析では出ない値にして、測り直されないことを確かめる。
    for (const song of BPM_FIXTURE_SONGS.filter((fixture) => fixture.state !== 'new')) {
      await pool.query(
        `INSERT INTO sound_link (sound_hash, add_time, title, play_count, data_link, loudness_target, bpm)
         VALUES (?, '2026-05-10 10:00:00', ?, 0, ?, ?, ?)`,
        [soundHash(fixturePath(song)), song.file, fixturePath(song), REGISTERED_LOUDNESS, song.state === 'measured' ? song.storedBpm : null],
      );
    }
    await pool.query("DELETE FROM registration_failures WHERE target LIKE '/music/contract-fixture/bpm-%'");

    const response = await fetch(`${BASE_URL}/api/sound_regist`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { count: SEEDED_SONG_COUNT + BPM_FIXTURE_SONGS.length, failedCount: 0, failures: [] });
    await waitForAnalysisQueue(redis);

    const [rows] = await pool.query('SELECT sound_hash, title, loudness_target, bpm FROM sound_link');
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
        // 計測済みの曲は、0（テンポを決められない）を含めて測り直さない。音量もそのまま。
        assert.equal(Number(row.bpm), song.storedBpm, `${label} keeps its stored BPM`);
        assert.equal(row.loudness_target, REGISTERED_LOUDNESS, `${label} keeps its loudness`);
        continue;
      }
      if (song.audio === 'recording') {
        // 実際の録音。確かめ方は bpm_fixture_audio.mjs の expect の注を参照。
        const stored = row.bpm === null ? null : Number(row.bpm);
        if (song.expect === 'tempo') {
          assert.ok(Math.abs(stored - song.referenceBpm) <= song.referenceBpm * 0.04, `${label}: expected about ${song.referenceBpm} BPM (independent reference), stored ${row.bpm}`);
        } else if (song.expect === 'none') {
          assert.equal(stored, 0, `${label}: expected 0 (no tempo), stored ${row.bpm}`);
        } else {
          assert.ok(stored > 0, `${label}: expected a BPM (${song.expect}), stored ${row.bpm}`);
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
      assert.equal(row.loudness_target, seed.loudness_target, `${seed.sound_hash} loudness is kept`);
    }

    // 設定画面の BPM 0 の一覧と測り直し。0 で計測済みの拍のある曲（測り直すと 120 が入る）を1曲だけ測り直し、
    // 続けて残りの 0 の曲をまとめて測り直す。測り直しは BPM だけで、音量は変えない。
    const zeroHashes = async () => (await pool.query('SELECT sound_hash FROM sound_link WHERE bpm = 0 ORDER BY sound_hash'))[0].map((row) => row.sound_hash);
    const beforeRemeasure = await zeroHashes();
    const zeroBeat = BPM_FIXTURE_SONGS.find((song) => song.file === 'bpm-measured-zero-beat-120.wav');
    const zeroBeatHash = soundHash(fixturePath(zeroBeat));
    assert.ok(beforeRemeasure.includes(zeroBeatHash), 'the song stored as 0 is still 0 after registration');
    const listResponse = await fetch(`${BASE_URL}/api/undetected_bpm_sounds?limit=50&offset=0`);
    assert.equal(listResponse.status, 200);
    const list = await listResponse.json();
    assert.equal(list.total, beforeRemeasure.length, 'the list counts every song with BPM 0');
    assert.deepEqual(list.sounds.map((sound) => sound.hash).sort(), beforeRemeasure, 'the list shows every song with BPM 0');
    assert.deepEqual(list.sounds.find((sound) => sound.hash === zeroBeatHash), { hash: zeroBeatHash, title: zeroBeat.file, path: fixturePath(zeroBeat) });
    const searchResponse = await fetch(`${BASE_URL}/api/undetected_bpm_sounds?limit=10&offset=0&search=zero-beat`);
    assert.deepEqual((await searchResponse.json()).sounds.map((sound) => sound.hash), [zeroBeatHash]);

    const remeasure = (form) => fetch(`${BASE_URL}/api/bpm_remeasure`, { method: 'POST', body: new URLSearchParams(form) });
    const one = await remeasure({ hash: zeroBeatHash });
    assert.equal(one.status, 200);
    assert.deepEqual(await one.json(), { count: 1, queued: 1 });
    await waitForAnalysisQueue(redis);
    const [[remeasured]] = await pool.query('SELECT bpm, loudness_target FROM sound_link WHERE sound_hash = ?', [zeroBeatHash]);
    assert.ok(Math.abs(Number(remeasured.bpm) - zeroBeat.bpm) <= 0.5, `re-measured BPM: expected ${zeroBeat.bpm}, stored ${remeasured.bpm}`);
    assert.equal(remeasured.loudness_target, REGISTERED_LOUDNESS, 're-measuring keeps the loudness');
    // 0 でない曲は測り直さない。
    assert.equal((await remeasure({ hash: zeroBeatHash })).status, 404);

    const rest = beforeRemeasure.filter((hash) => hash !== zeroBeatHash);
    const [loudnessBefore] = await pool.query('SELECT sound_hash, loudness_target FROM sound_link ORDER BY sound_hash');
    const all = await remeasure({ all: '1' });
    assert.equal(all.status, 200);
    assert.deepEqual(await all.json(), { count: rest.length, queued: rest.length });
    await waitForAnalysisQueue(redis);
    // 残りはテンポの無い音（持続音・短い単音・鯨の歌・加速するスネア）なので、測り直しても 0 に戻る。
    assert.deepEqual(await zeroHashes(), rest, 'sounds without a tempo come back as 0');
    const [loudnessAfter] = await pool.query('SELECT sound_hash, loudness_target FROM sound_link ORDER BY sound_hash');
    assert.deepEqual(loudnessAfter, loudnessBefore, 're-measuring all keeps every loudness');
  } finally {
    await redis.quit();
    await pool.end();
  }
});
