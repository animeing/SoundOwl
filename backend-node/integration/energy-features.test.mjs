// 実際の backend（Docker の ffmpeg 入り）・Redis・MariaDB をつないで、曲の登録から音の詰まり具合・勢いの変化・明るさの保存と、
// 再生した時の最後に再生した日時（last_play_date）の保存までを確かめる結合試験。列は、backend が起動時に既存の DB へ足した列を使う
// （CI の backend-contract.yml で列を消してから backend を起動し直す）。
// 実行前に、試験用の音源を contract-fixture へ書き出し、シードを入れ直しておく。
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { createPool } from 'mysql2/promise';
import { createClient } from 'redis';
import { ENERGY_FEATURE_FIXTURE_SONGS } from '../../test_scripts/fixtures/energy_feature_fixture_audio.mjs';
import { SoundCatalogRepository } from '../src/db/repositories/soundCatalogRepository.js';

const DB_OPTIONS = { host: process.env.SOUNDOWL_DB_HOST || '127.0.0.1', port: 3306, user: process.env.SOUNDOWL_DB_USER || 'root', password: process.env.SOUNDOWL_DB_PASSWORD || 'sound', database: process.env.SOUNDOWL_DB_NAME || 'sound' };
const BASE_URL = process.env.SOUNDOWL_BASE_URL || 'http://127.0.0.1:3000';
const MUSIC_DIRECTORY = '/music/contract-fixture';
const SEEDED_SONG_COUNT = 8;
// 登録済みとして入れておく曲の音量・BPM・調・歌の高さ。測り直していないことを確かめるため、解析では出ない値にする。
const REGISTERED_LOUDNESS = '-7.50';
const REGISTERED_BPM = '77.0';
const REGISTERED_MUSIC_KEY = 5;
const REGISTERED_VOCAL_PITCH = '61.5';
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

test('registration saves the onset rate, loudness range and brightness of each song, and a play saves its time as last_play_date', async () => {
  assert.equal(process.env.SOUNDOWL_CONTRACT_MODE, 'fixture', 'run only against the disposable CI fixture');
  const pool = createPool(DB_OPTIONS);
  const redis = createClient({ url: 'redis://127.0.0.1:6379' });
  await redis.connect();
  try {
    // backend が足した列は、どれも NULL 既定（未計測・まだ再生していない）。
    const [columns] = await pool.query(
      "SELECT CONCAT(COLUMN_NAME, ':', COLUMN_TYPE, ':', IS_NULLABLE, ':', IFNULL(COLUMN_DEFAULT, 'NULL')) AS definition FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sound_link' AND COLUMN_NAME IN ('onset_rate', 'loudness_range', 'brightness', 'last_play_date') ORDER BY definition",
    );
    assert.deepEqual(columns.map((row) => row.definition), [
      'brightness:decimal(4,3):YES:NULL',
      'last_play_date:datetime:YES:NULL',
      'loudness_range:decimal(4,1):YES:NULL',
      'onset_rate:decimal(4,2):YES:NULL',
    ]);

    // 登録済みの曲は、音量・BPM・調・歌の高さは計測済み、3つの値は未計測（NULL）のまま入れておく。
    for (const song of ENERGY_FEATURE_FIXTURE_SONGS.filter((fixture) => fixture.state === 'registered')) {
      await pool.query(
        `INSERT INTO sound_link (sound_hash, add_time, title, play_count, data_link, loudness_target, bpm, music_key, vocal_pitch)
         VALUES (?, '2026-05-10 10:00:00', ?, 0, ?, ?, ?, ?, ?)`,
        [soundHash(fixturePath(song)), song.file, fixturePath(song), REGISTERED_LOUDNESS, REGISTERED_BPM, REGISTERED_MUSIC_KEY, REGISTERED_VOCAL_PITCH],
      );
    }
    await pool.query("DELETE FROM registration_failures WHERE target LIKE '/music/contract-fixture/energy-features-%'");

    const response = await fetch(`${BASE_URL}/api/sound_regist`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { count: SEEDED_SONG_COUNT + ENERGY_FEATURE_FIXTURE_SONGS.length, failedCount: 0, failures: [] });
    await waitForAnalysisQueue(redis);

    const [rows] = await pool.query('SELECT data_link, loudness_target, bpm, music_key, vocal_pitch, onset_rate, loudness_range, brightness FROM sound_link');
    const byPath = new Map(rows.map((row) => [row.data_link, row]));
    const values = {};
    for (const song of ENERGY_FEATURE_FIXTURE_SONGS) {
      const row = byPath.get(fixturePath(song));
      assert.ok(row, `${song.file} is registered`);
      for (const column of ['onset_rate', 'loudness_range', 'brightness']) {
        assert.notEqual(row[column], null, `${song.file}: ${column} is measured`);
        // 決められなかった印の -1 は、先頭2分が無音の曲の打撃音の数と明るさだけ（下で確かめる）。
        if (!(song.kind === 'lateStart' && column !== 'loudness_range')) {
          assert.ok(Number(row[column]) >= 0, `${song.file}: ${column} is a measured value, not -1 (${row[column]})`);
        }
      }
      values[song.file] = { onsetRate: Number(row.onset_rate), loudnessRange: Number(row.loudness_range), brightness: Number(row.brightness) };
      if (song.state === 'registered') {
        // 登録済みの曲は3つの値だけを測り、音量・BPM・調・歌の高さは測り直さない。
        assert.equal(row.loudness_target, REGISTERED_LOUDNESS, `${song.file} keeps its loudness`);
        assert.equal(row.bpm, REGISTERED_BPM, `${song.file} keeps its BPM`);
        assert.equal(row.music_key, REGISTERED_MUSIC_KEY, `${song.file} keeps its key`);
        assert.equal(row.vocal_pitch, REGISTERED_VOCAL_PITCH, `${song.file} keeps its vocal pitch`);
      } else {
        assert.notEqual(Number(row.loudness_target), 0, `${song.file} loudness is analysed`);
      }
    }
    const sparse = values['energy-features-sparse.wav'];
    const busy = values['energy-features-busy.wav'];
    const dynamic = values['energy-features-dynamic.wav'];
    const dark = values['energy-features-dark.wav'];
    const lateStart = values['energy-features-late-start.wav'];
    // 1秒に2回の打撃音は約2、同じテンポで拍の間を4つに刻む曲は約8。
    assert.ok(Math.abs(sparse.onsetRate - 2) <= 0.2, JSON.stringify(sparse));
    assert.ok(Math.abs(busy.onsetRate - 8) <= 0.8, JSON.stringify(busy));
    // 前半を 12 dB 小さくした曲は、音量が一定の曲より音量の幅が大きい。
    // 「小さいと測れた」と「測れなかった（-1）」を分けるため、下限も見る。
    assert.ok(dynamic.loudnessRange >= 8 && sparse.loudnessRange >= 0 && sparse.loudnessRange <= 2, JSON.stringify({ dynamic, sparse }));
    // 低い音だけの曲は、雑音の打撃音の曲より暗い。鳴り続けるだけなので打撃音も無い。
    assert.ok(dark.brightness >= 0 && dark.brightness < 0.05 && sparse.brightness > 0.5, JSON.stringify({ dark, sparse }));
    assert.equal(dark.onsetRate, 0);
    // 先頭2分が無音の曲は、打撃音の数と明るさは決めない（-1）が、後半に音があるので音量の幅は曲全体で測る。
    assert.deepEqual([lateStart.onsetRate, lateStart.brightness], [-1, -1], JSON.stringify(lateStart));
    assert.ok(lateStart.loudnessRange >= 0, JSON.stringify(lateStart));

    // シードの曲（登録済み・未計測の1秒の単音）は、短すぎて決められないため -1 が入る。
    const [seeded] = await pool.query(
      "SELECT onset_rate, loudness_range, brightness FROM sound_link WHERE data_link LIKE '/music/contract-fixture/track-%'",
    );
    assert.equal(seeded.length, SEEDED_SONG_COUNT);
    for (const seed of seeded) {
      assert.deepEqual([seed.onset_rate, seed.loudness_range, seed.brightness], ['-1.00', '-1.0', '-1.000']);
    }

    // 再生すると、再生回数と同じトランザクションで、再生履歴と同じ日時が last_play_date に入る。
    const playedHash = soundHash(fixturePath(ENERGY_FEATURE_FIXTURE_SONGS[0]));
    const repository = new SoundCatalogRepository(pool);
    await repository.incrementPlayCount(playedHash, new Date(2026, 11, 31, 21, 30, 15));
    // 同じ曲の再生の通知が重なり、先に日時を決めた古い方が後から届いても、日時は新しい方のまま（回数と履歴は両方残る）。
    await repository.incrementPlayCount(playedHash, new Date(2026, 11, 31, 21, 30, 14));
    const [[played]] = await pool.query(
      `SELECT DATE_FORMAT(s.last_play_date, '%Y-%m-%d %H:%i:%s') AS last_play_date, s.play_count,
        (SELECT DATE_FORMAT(MAX(h.play_date), '%Y-%m-%d %H:%i:%s') FROM sound_play_history h WHERE h.sound_hash = s.sound_hash) AS history_date,
        (SELECT COUNT(*) FROM sound_play_history h WHERE h.sound_hash = s.sound_hash) AS history_count
       FROM sound_link s WHERE s.sound_hash = ?`,
      [playedHash],
    );
    assert.deepEqual(played, { last_play_date: '2026-12-31 21:30:15', play_count: 2, history_date: '2026-12-31 21:30:15', history_count: 2 });
  } finally {
    await redis.quit();
    await pool.end();
  }
});
