import assert from 'node:assert/strict';
import { ANALYSIS_SAMPLE_RATE, analyzePitchFeatures, estimatePitchFeatures } from '../src/audio/pitchFeatures.js';
import { MINOR_KEY_OFFSET, keyFromPitchClassProfile } from '../src/audio/musicKey.js';
import { estimateVocalPitch } from '../src/audio/vocalPitch.js';
import { stereoFromBuffer } from '../src/audio/stereoPcm.js';
import { renderNotes, synthesizeTonalSong } from '../../test_scripts/fixtures/pitch_feature_fixture_audio.mjs';

const RATE = ANALYSIS_SAMPLE_RATE;
// 合成曲の推定は1曲あたり1秒前後かかり、網羅計測中はさらに遅くなるため、既定の5秒より長く待つ。
const SLOW = { timeout: 60_000 };

/** ffmpeg の f32le ステレオ出力と同じ並び（左右が交互）の Buffer を作る。 */
function stereoBuffer(left, right) {
  const buffer = Buffer.alloc(left.length * 8);
  for (let index = 0; index < left.length; index++) {
    buffer.writeFloatLE(left[index], index * 8);
    buffer.writeFloatLE(right[index], index * 8 + 4);
  }
  return buffer;
}

test('estimatePitchFeatures: ハ長調・イ短調・ト長調・ロ短調の合成曲 → 正解の調と、旋律のよく出る音の高さ（±0.5 半音）', SLOW, async () => {
  const songs = [
    { tonic: 0, minor: false, melodyTonicMidi: 60 },
    { tonic: 9, minor: true, melodyTonicMidi: 69 },
    { tonic: 7, minor: false, melodyTonicMidi: 67 },
    { tonic: 11, minor: true, melodyTonicMidi: 59 },
  ];
  for (const options of songs) {
    const song = synthesizeTonalSong({ ...options, seconds: 12, sampleRate: RATE });
    const result = await estimatePitchFeatures(song.left, song.right, RATE);
    assert.equal(result.key, song.key, JSON.stringify(options));
    assert.ok(Math.abs(result.vocalPitch - song.vocalPitch) <= 0.5, `${JSON.stringify(options)}: expected ${song.vocalPitch}, got ${result.vocalPitch}`);
    assert.equal(Math.round(result.vocalPitch * 10), result.vocalPitch * 10);
  }
  // 調の番号は 0〜11 が長調、12〜23 が短調（イ短調は 21）。
  assert.equal(MINOR_KEY_OFFSET + 9, 21);
});

test('estimatePitchFeatures: 大きな旋律を左に振り、真ん中に小さな歌（A3）を置いた曲 → 真ん中の歌の高さを返す', SLOW, async () => {
  // 歌は真ん中に置かれるという前提で、左右に振った音を伴奏として抑えていることを確かめる。
  const song = synthesizeTonalSong({ tonic: 0, minor: false, melodyTonicMidi: 72, seconds: 12, sampleRate: RATE, melodyPan: -0.9 });
  const voice = renderNotes({
    seconds: 12,
    sampleRate: RATE,
    notes: [{ start: 0, duration: 12, midi: 57, pan: 0, amplitude: 0.04 }],
  });
  const left = song.left.map((sample, index) => sample + voice.left[index]);
  const right = song.right.map((sample, index) => sample + voice.right[index]);
  const result = await estimatePitchFeatures(left, right, RATE);
  assert.ok(Math.abs(result.vocalPitch - 57) <= 0.5, `got ${result.vocalPitch}`);
});

test('estimatePitchFeatures: 50 秒の曲（処理を途中で譲る長さ）→ 調と歌の高さを返す', SLOW, async () => {
  const song = synthesizeTonalSong({ tonic: 4, minor: false, melodyTonicMidi: 64, seconds: 50, sampleRate: RATE });
  const result = await estimatePitchFeatures(song.left, song.right, RATE);
  assert.equal(result.key, song.key);
  assert.ok(Math.abs(result.vocalPitch - song.vocalPitch) <= 0.5);
});

test('estimatePitchFeatures: 6 秒未満・無音・ほぼ無音（-60 dBFS 未満）→ どちらも null', async () => {
  const short = synthesizeTonalSong({ tonic: 0, minor: false, melodyTonicMidi: 60, seconds: 5, sampleRate: RATE });
  assert.deepEqual(await estimatePitchFeatures(short.left, short.right, RATE), { key: null, vocalPitch: null });
  const silence = new Float32Array(RATE * 10);
  assert.deepEqual(await estimatePitchFeatures(silence, silence, RATE), { key: null, vocalPitch: null });
  const quiet = Float32Array.from({ length: RATE * 10 }, (_, index) => 0.0005 * Math.sin(index));
  assert.deepEqual(await estimatePitchFeatures(quiet, quiet, RATE), { key: null, vocalPitch: null });
});

test('estimatePitchFeatures: 片方のチャンネルだけに録音した曲 → 調は決め、歌の高さは決めない（null）', SLOW, async () => {
  const song = synthesizeTonalSong({ tonic: 7, minor: false, melodyTonicMidi: 67, seconds: 12, sampleRate: RATE });
  const oneSide = song.left.map((sample, index) => sample + song.right[index]);
  const result = await estimatePitchFeatures(oneSide, new Float32Array(oneSide.length), RATE);
  assert.equal(result.vocalPitch, null);
  assert.equal(typeof result.key, 'number');
});

test('estimateVocalPitch: 音のあるフレームが1つも無い → null', async () => {
  const silence = new Float32Array(RATE * 10);
  assert.equal(await estimateVocalPitch(silence, silence, RATE), null);
});

test('keyFromPitchClassProfile: どの音名も同じ強さ（相関を求められない）→ null、C の長調の音だけ → 0', () => {
  assert.equal(keyFromPitchClassProfile(new Float64Array(12)), null);
  assert.equal(keyFromPitchClassProfile(new Float64Array(12).fill(3)), null);
  // C・D・E・F・G・A・B（ハ長調の音階）に、主音と属音（C・G）を強めた強さ → ハ長調。
  assert.equal(keyFromPitchClassProfile([10, 0, 5, 0, 6, 5, 0, 8, 0, 4, 0, 3]), 0);
});

test('stereoFromBuffer: 左右が交互の f32le → 左右の列に分け、端数のバイトは捨てる', () => {
  const buffer = Buffer.concat([stereoBuffer(Float32Array.of(0.25, -0.5), Float32Array.of(0.75, 1)), Buffer.from([1, 2, 3])]);
  const { left, right } = stereoFromBuffer(buffer);
  assert.deepEqual([...left], [0.25, -0.5]);
  assert.deepEqual([...right], [0.75, 1]);
});

test('analyzePitchFeatures: ffmpeg で先頭2分を 11025 Hz ステレオにして推定する', SLOW, async () => {
  const song = synthesizeTonalSong({ tonic: 9, minor: true, melodyTonicMidi: 69, seconds: 12, sampleRate: RATE });
  let call;
  const result = await analyzePitchFeatures('/music/song.flac', {
    execFileImpl(command, args, options, callback) {
      call = { command, args, options };
      callback(null, stereoBuffer(song.left, song.right), Buffer.alloc(0));
    },
  });
  assert.equal(call.command, 'ffmpeg');
  assert.deepEqual(call.args, [
    '-v', 'error', '-nostdin', '-i', '/music/song.flac', '-vn', '-t', '120',
    '-ac', '2', '-ar', String(RATE), '-f', 'f32le', '-',
  ]);
  assert.equal(call.options.encoding, 'buffer');
  assert.ok(call.options.maxBuffer >= 120 * RATE * 2 * 4);
  assert.equal(result.key, song.key);
  assert.ok(Math.abs(result.vocalPitch - song.vocalPitch) <= 0.5);
});

test('analyzePitchFeatures: ffmpeg の失敗 → stderr の内容、stderr が空ならプロセスのエラーで reject する', async () => {
  await assert.rejects(
    analyzePitchFeatures('/music/broken.mp3', {
      execFileImpl: (command, args, options, callback) => callback(new Error('exit 1'), Buffer.alloc(0), Buffer.from('Invalid data found\n')),
    }),
    /^Error: Invalid data found$/,
  );
  await assert.rejects(
    analyzePitchFeatures('/music/missing.mp3', {
      execFileImpl: (command, args, options, callback) => callback(new Error('spawn ffmpeg ENOENT'), Buffer.alloc(0), undefined),
    }),
    /spawn ffmpeg ENOENT/,
  );
});

test('analyzePitchFeatures: Buffer でない出力 → TypeError で reject する', async () => {
  await assert.rejects(
    analyzePitchFeatures('/music/song.mp3', {
      execFileImpl: (command, args, options, callback) => callback(null, 'not a buffer', ''),
    }),
    TypeError,
  );
});
