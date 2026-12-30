// 実際の backend（Docker の ffmpeg 入り）・Redis・MariaDB をつないで、曲の登録から調・歌の高さの保存と、
// アーティストの歌の高さの集計までを確かめる結合試験。調と歌の高さの列は、backend が起動時に既存の DB へ足した列を使う
// （CI の backend-contract.yml で列を消してから backend を起動し直す）。
// 実行前に、試験用の音源を contract-fixture へ書き出し、シードを入れ直しておく。
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { createPool } from 'mysql2/promise';
import { createClient } from 'redis';
import { PITCH_FEATURE_FIXTURE_SONGS, pitchFeatureFixtureFile } from '../../test_scripts/fixtures/pitch_feature_fixture_audio.mjs';

const BASE_URL = process.env.SOUNDOWL_BASE_URL || 'http://127.0.0.1:3000';
const MUSIC_DIRECTORY = '/music/contract-fixture';
const SEEDED_SONG_COUNT = 8;
// 登録済みとして入れておく曲の音量と BPM。音量と BPM を測り直していないことを確かめるため、解析では出ない値にする。
const REGISTERED_LOUDNESS = '-7.50';
const REGISTERED_BPM = '77.0';
const ARTIST_ID = 'pitch-features-fixture-artist';
const SOLO_ARTIST_ID = 'pitch-features-solo-artist';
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

test('registration saves the key and vocal pitch of each song and the median vocal pitch of the artist, and a later full registration fixes a stale artist', async () => {
  assert.equal(process.env.SOUNDOWL_CONTRACT_MODE, 'fixture', 'run only against the disposable CI fixture');
  const pool = createPool({ host: '127.0.0.1', port: 3306, user: 'root', password: 'sound', database: 'sound' });
  const redis = createClient({ url: 'redis://127.0.0.1:6379' });
  await redis.connect();
  try {
    // backend が足した列は、どれも NULL 既定（未計測）。
    const [columns] = await pool.query(
      "SELECT CONCAT(TABLE_NAME, '.', COLUMN_NAME, ':', COLUMN_TYPE, ':', IS_NULLABLE, ':', IFNULL(COLUMN_DEFAULT, 'NULL')) AS definition FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND ((TABLE_NAME = 'sound_link' AND COLUMN_NAME IN ('music_key', 'vocal_pitch')) OR (TABLE_NAME = 'artist' AND COLUMN_NAME = 'vocal_pitch')) ORDER BY definition",
    );
    assert.deepEqual(columns.map((row) => row.definition), [
      'artist.vocal_pitch:decimal(4,1):YES:NULL',
      'sound_link.music_key:tinyint(4):YES:NULL',
      'sound_link.vocal_pitch:decimal(4,1):YES:NULL',
    ]);

    // 登録済みの曲は、同じアーティストの曲として、調と歌の高さが未計測（NULL）のまま入れておく。
    await pool.query('INSERT INTO artist (artist_id, artist_name) VALUES (?, ?)', [ARTIST_ID, 'Pitch Features Fixture Artist']);
    for (const song of PITCH_FEATURE_FIXTURE_SONGS.filter((fixture) => fixture.state === 'registered')) {
      await pool.query(
        `INSERT INTO sound_link (sound_hash, add_time, title, artist_id, artist_name, play_count, data_link, loudness_target, bpm)
         VALUES (?, '2026-05-10 10:00:00', ?, ?, 'Pitch Features Fixture Artist', 0, ?, ?, ?)`,
        [soundHash(fixturePath(song)), song.file, ARTIST_ID, fixturePath(song), REGISTERED_LOUDNESS, REGISTERED_BPM],
      );
    }
    await pool.query("DELETE FROM registration_failures WHERE target LIKE '/music/contract-fixture/pitch-features-%'");

    const response = await fetch(`${BASE_URL}/api/sound_regist`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { count: SEEDED_SONG_COUNT + PITCH_FEATURE_FIXTURE_SONGS.length, failedCount: 0, failures: [] });
    await waitForAnalysisQueue(redis);

    const [rows] = await pool.query('SELECT sound_hash, loudness_target, bpm, music_key, vocal_pitch FROM sound_link');
    const byHash = new Map(rows.map((row) => [row.sound_hash, row]));
    const [failureRows] = await pool.query('SELECT step, target FROM registration_failures');
    const failures = failureRows.map((row) => `${row.step}:${row.target}`);
    const registeredPitches = [];
    for (const song of PITCH_FEATURE_FIXTURE_SONGS) {
      const label = `${song.file} (${song.state})`;
      const expected = pitchFeatureFixtureFile(song);
      const row = byHash.get(soundHash(fixturePath(song)));
      assert.ok(row, `${label} is registered`);
      assert.ok(!failures.includes(`2:${fixturePath(song)}`), `${label} records no analysis failure`);
      if (song.broken) {
        // 解析できない音源は未計測（NULL）のまま残り、次の全体登録で測り直す。
        assert.equal(row.music_key, null, `${label} key stays NULL`);
        assert.equal(row.vocal_pitch, null, `${label} vocal pitch stays NULL`);
        continue;
      }
      assert.equal(row.music_key, expected.key, `${label}: expected key ${expected.key}, stored ${row.music_key}`);
      assert.ok(Math.abs(Number(row.vocal_pitch) - expected.vocalPitch) <= 0.5, `${label}: expected vocal pitch ${expected.vocalPitch}, stored ${row.vocal_pitch}`);
      if (song.state === 'registered') {
        // 登録済みの曲は調と歌の高さだけを測り、音量と BPM は測り直さない。
        assert.equal(row.loudness_target, REGISTERED_LOUDNESS, `${label} keeps its loudness`);
        assert.equal(row.bpm, REGISTERED_BPM, `${label} keeps its BPM`);
        registeredPitches.push(Number(row.vocal_pitch));
      } else {
        assert.notEqual(Number(row.loudness_target), 0, `${label} loudness is analysed`);
      }
    }

    // アーティストの歌の高さは、そのアーティストの曲（測れた2曲）の歌の高さの中央値（2曲なので平均）。
    const [[artist]] = await pool.query('SELECT vocal_pitch FROM artist WHERE artist_id = ?', [ARTIST_ID]);
    const median = Math.round(((registeredPitches[0] + registeredPitches[1]) / 2) * 10) / 10;
    assert.equal(Number(artist.vocal_pitch), median);

    // シードの曲（登録済み・未計測の1秒の単音）は、短すぎて決められないため -1・0 が入り、そのアーティストは NULL のまま。
    const [seeded] = await pool.query(
      "SELECT sound_hash, music_key, vocal_pitch FROM sound_link WHERE data_link LIKE '/music/contract-fixture/track-%'",
    );
    assert.equal(seeded.length, SEEDED_SONG_COUNT);
    for (const seed of seeded) {
      assert.equal(seed.music_key, -1, `${seed.sound_hash} is too short for a key`);
      assert.equal(Number(seed.vocal_pitch), 0, `${seed.sound_hash} is too short for a vocal pitch`);
    }
    const [seededArtists] = await pool.query('SELECT vocal_pitch FROM artist WHERE artist_id <> ?', [ARTIST_ID]);
    assert.ok(seededArtists.every((row) => row.vocal_pitch === null));

    // 1曲だけのアーティストで、曲を保存した後の集計だけが失敗した状態（曲は計測済み、アーティストは NULL）を作る。
    // 次の全体登録で、その曲を解析し直さずにアーティストの値が曲の歌の高さになる。
    const soloSong = PITCH_FEATURE_FIXTURE_SONGS.find((song) => song.state === 'new' && !song.broken);
    const soloHash = soundHash(fixturePath(soloSong));
    await pool.query('INSERT INTO artist (artist_id, artist_name, vocal_pitch) VALUES (?, ?, NULL)', [SOLO_ARTIST_ID, 'Pitch Features Solo Artist']);
    await pool.query('UPDATE sound_link SET artist_id = ?, artist_name = ? WHERE sound_hash = ?', [SOLO_ARTIST_ID, 'Pitch Features Solo Artist', soloHash]);
    const [[soloBefore]] = await pool.query('SELECT loudness_target, bpm, music_key, vocal_pitch FROM sound_link WHERE sound_hash = ?', [soloHash]);
    const rescan = await fetch(`${BASE_URL}/api/sound_regist`);
    assert.equal(rescan.status, 200);
    await waitForAnalysisQueue(redis);
    const [[soloArtist]] = await pool.query('SELECT vocal_pitch FROM artist WHERE artist_id = ?', [SOLO_ARTIST_ID]);
    assert.equal(soloArtist.vocal_pitch, soloBefore.vocal_pitch, 'the stale artist gets the vocal pitch of its only song');
    const [[soloAfter]] = await pool.query('SELECT loudness_target, bpm, music_key, vocal_pitch FROM sound_link WHERE sound_hash = ?', [soloHash]);
    assert.deepEqual(soloAfter, soloBefore, 'the song is not analysed again');
    const [[artistAfterRescan]] = await pool.query('SELECT vocal_pitch FROM artist WHERE artist_id = ?', [ARTIST_ID]);
    assert.equal(Number(artistAfterRescan.vocal_pitch), median, 'an up-to-date artist keeps its value');
  } finally {
    await redis.quit();
    await pool.end();
  }
});
