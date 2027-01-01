import assert from 'node:assert/strict';
import {
  ANALYSIS_SAMPLE_RATE,
  analyzeEnergyFeatures,
  analyzeLoudnessRange,
  countOnsets,
  estimateOnsetRateAndBrightness,
  parseLoudnessRangeSummary,
} from '../src/audio/energyFeatures.js';
import { clickTrack, lowTone, pluckedNotes, whiteNoise } from '../../test_scripts/fixtures/energy_feature_fixture_audio.mjs';

const RATE = ANALYSIS_SAMPLE_RATE;
// 合成曲の推定は網羅計測中に遅くなるため、既定の5秒より長く待つ。
const SLOW = { timeout: 60_000 };

/** ffmpeg の f32le モノラル出力と同じ並びの Buffer を作る。 */
function monoBuffer(samples) {
  const buffer = Buffer.alloc(samples.length * 4);
  samples.forEach((sample, index) => buffer.writeFloatLE(sample, index * 4));
  return buffer;
}

/** ffmpeg の ebur128 が標準エラーに書く Summary（ffmpeg 6.1 で確かめた形）。 */
function ebur128Summary(lra, integrated = '-17.5') {
  return `[Parsed_ebur128_0 @ 0x5578] Summary:\n\n  Integrated loudness:\n    I:         ${integrated} LUFS\n    Threshold: -27.5 LUFS\n\n`
    + `  Loudness range:\n    LRA:        ${lra} LU\n    Threshold: -37.5 LUFS\n    LRA low:   -19.6 LUFS\n    LRA high:  -15.4 LUFS\n`;
}

test('estimateOnsetRateAndBrightness: 1秒に2・4・8回の打撃音 → 1秒あたりの打撃音の数がそれぞれ ±10% に入る', SLOW, async () => {
  for (const perSecond of [2, 4, 8]) {
    const { onsetRate } = await estimateOnsetRateAndBrightness(clickTrack({ seconds: 12, sampleRate: RATE, perSecond }), RATE);
    assert.ok(Math.abs(onsetRate - perSecond) <= perSecond * 0.1, `${perSecond}/s: got ${onsetRate}`);
    assert.equal(Math.round(onsetRate * 100), onsetRate * 100);
  }
});

test('estimateOnsetRateAndBrightness: 同じテンポ（1秒に2拍）で、拍の間を細かく刻む曲 → 刻まない曲より打撃音が多い', SLOW, async () => {
  const plain = clickTrack({ seconds: 12, sampleRate: RATE, perSecond: 2 });
  const busy = clickTrack({ seconds: 12, sampleRate: RATE, perSecond: 2, subdivisions: 4 });
  const plainRate = (await estimateOnsetRateAndBrightness(plain, RATE)).onsetRate;
  const busyRate = (await estimateOnsetRateAndBrightness(busy, RATE)).onsetRate;
  // null * 3 は 0 になり比べても通ってしまうので、刻まない曲も測れた値であることを見る。
  assert.ok(Number.isFinite(plainRate) && plainRate > 0 && busyRate > plainRate * 3, `plain ${plainRate}, busy ${busyRate}`);
});

test('estimateOnsetRateAndBrightness: 1秒に4回弾いてすぐ消える音を、大きく（振幅 0.3）・小さく（その 1/50）録音 → どちらも 4 の ±10% で同じ値', SLOW, async () => {
  // 曲の音の大きさをそろえてから数えるので、録音の大きさで打撃音の数が変わらない（そろえないと大きい方が 4.75）。
  const loud = await estimateOnsetRateAndBrightness(pluckedNotes({ seconds: 12, sampleRate: RATE, perSecond: 4, amplitude: 0.3 }), RATE);
  const quiet = await estimateOnsetRateAndBrightness(pluckedNotes({ seconds: 12, sampleRate: RATE, perSecond: 4, amplitude: 0.006 }), RATE);
  assert.ok(Math.abs(loud.onsetRate - 4) <= 0.4, `loud ${loud.onsetRate}`);
  assert.equal(quiet.onsetRate, loud.onsetRate);
  assert.equal(quiet.brightness, loud.brightness);
});

test('estimateOnsetRateAndBrightness: 低い音だけの曲は暗く、雑音（すべての高さが同じ強さ）は明るい', SLOW, async () => {
  const dark = await estimateOnsetRateAndBrightness(lowTone({ seconds: 8, sampleRate: RATE, hz: 220 }), RATE);
  const bright = await estimateOnsetRateAndBrightness(whiteNoise({ seconds: 8, sampleRate: RATE }), RATE);
  // null も `< 0.05` を満たすので、測れた値（0 以上の数）であることも見る。
  assert.ok(Number.isFinite(dark.brightness) && dark.brightness >= 0 && dark.brightness < 0.05, `dark ${dark.brightness}`);
  // 鳴り続けるだけの音には打撃音が無い（わずかな揺れを数えない）。
  assert.equal(dark.onsetRate, 0);
  // 雑音の振幅は高さによらず同じなので、20 Hz〜11025 Hz のうち 1500 Hz 以上の割合（約 0.86）になる。
  assert.ok(Math.abs(bright.brightness - (11025 - 1500) / (11025 - 20)) <= 0.02, `bright ${bright.brightness}`);
  assert.equal(Math.round(bright.brightness * 1000), bright.brightness * 1000);
});

test('estimateOnsetRateAndBrightness: 6秒より短い音源・ほぼ無音の音源 → どちらも null', async () => {
  assert.deepEqual(await estimateOnsetRateAndBrightness(clickTrack({ seconds: 5, sampleRate: RATE, perSecond: 4 }), RATE), { onsetRate: null, brightness: null });
  assert.deepEqual(await estimateOnsetRateAndBrightness(new Float32Array(RATE * 8), RATE), { onsetRate: null, brightness: null });
});

test('estimateOnsetRateAndBrightness: 50 秒の曲（処理を途中で譲る長さ）→ 値を返す', SLOW, async () => {
  const { onsetRate } = await estimateOnsetRateAndBrightness(clickTrack({ seconds: 50, sampleRate: RATE, perSecond: 4 }), RATE);
  assert.ok(Math.abs(onsetRate - 4) <= 0.4, `got ${onsetRate}`);
});

test('countOnsets: 同じ強さが続く山は1つと数え、周りの平均と大きく違わない山・0 だけの列は数えない', () => {
  // 3 と 3 が並ぶ山は前の方だけを数える。
  assert.equal(countOnsets(Float64Array.from([0, 0, 3, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])), 1);
  // 上位 5% の値（ここではすべて 1）の 0.3 倍より平均との差が小さい、平らな列の山は数えない。
  assert.equal(countOnsets(new Float64Array(40).fill(1)), 0);
  assert.equal(countOnsets(new Float64Array(40)), 0);
  // 前後 5 フレーム以内に、後ろからより強い山が来る時は、強い方だけを数える。
  assert.equal(countOnsets(Float64Array.from([0, 0, 0, 2, 0, 0, 5, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])), 1);
});

test('analyzeEnergyFeatures: ffmpeg で先頭2分を 22050 Hz モノラルにして打撃音と明るさを求め、曲全体の音量の幅を ebur128 で測る', SLOW, async () => {
  const samples = clickTrack({ seconds: 12, sampleRate: RATE, perSecond: 4 });
  const calls = [];
  const result = await analyzeEnergyFeatures('/music/song.flac', {
    execFileImpl(command, args, options, callback) {
      calls.push({ command, args, options });
      if (args.includes('ebur128=framelog=quiet')) {
        callback(null, '', ebur128Summary('7.84'));
      } else {
        callback(null, monoBuffer(samples), Buffer.alloc(0));
      }
    },
  });
  assert.equal(calls[0].command, 'ffmpeg');
  assert.deepEqual(calls[0].args, [
    '-v', 'error', '-nostdin', '-i', '/music/song.flac', '-vn', '-t', '120',
    '-ac', '1', '-ar', String(RATE), '-f', 'f32le', '-',
  ]);
  assert.equal(calls[0].options.encoding, 'buffer');
  assert.ok(calls[0].options.maxBuffer >= 120 * RATE * 4);
  assert.equal(calls[1].command, 'ffmpeg');
  assert.deepEqual(calls[1].args, ['-nostdin', '-hide_banner', '-nostats', '-i', '/music/song.flac', '-vn', '-af', 'ebur128=framelog=quiet', '-f', 'null', '-']);
  // 入力のタグ（長い歌詞など）も標準エラーに出るため、既定の 1 MiB より大きく受け取る。
  assert.ok(calls[1].options.maxBuffer > 1024 * 1024);
  assert.ok(Math.abs(result.onsetRate - 4) <= 0.4);
  // LRA は小数第1位に丸める。
  assert.equal(result.loudnessRange, 7.8);
  assert.ok(result.brightness > 0 && result.brightness < 1);
});

test('analyzeEnergyFeatures: 短すぎる音源 → 音量の幅を測らずにすべて null', async () => {
  let calls = 0;
  const result = await analyzeEnergyFeatures('/music/jingle.mp3', {
    execFileImpl(command, args, options, callback) {
      calls += 1;
      callback(null, monoBuffer(new Float32Array(RATE)), Buffer.alloc(0));
    },
  });
  assert.deepEqual(result, { onsetRate: null, loudnessRange: null, brightness: null });
  assert.equal(calls, 1);
});

test('analyzeEnergyFeatures: 先頭2分が無音で、後半に音がある曲 → 打撃音の数と明るさは null、音量の幅は曲全体で測る', async () => {
  const calls = [];
  const result = await analyzeEnergyFeatures('/music/late-start.flac', {
    execFileImpl(command, args, options, callback) {
      calls.push(args);
      if (args.includes('ebur128=framelog=quiet')) {
        callback(null, '', ebur128Summary('8.2', '-29.7'));
      } else {
        callback(null, monoBuffer(new Float32Array(RATE * 120)), Buffer.alloc(0));
      }
    },
  });
  assert.deepEqual(result, { onsetRate: null, loudnessRange: 8.2, brightness: null });
  assert.equal(calls.length, 2);
});

test('analyzeEnergyFeatures: ffmpeg の失敗 → stderr の内容、stderr が空ならプロセスのエラー、Buffer でない出力は TypeError で reject する', async () => {
  await assert.rejects(
    analyzeEnergyFeatures('/music/broken.mp3', {
      execFileImpl: (command, args, options, callback) => callback(new Error('exit 1'), Buffer.alloc(0), Buffer.from('Invalid data found\n')),
    }),
    /^Error: Invalid data found$/,
  );
  await assert.rejects(
    analyzeEnergyFeatures('/music/missing.mp3', {
      execFileImpl: (command, args, options, callback) => callback(new Error('spawn ffmpeg ENOENT'), Buffer.alloc(0), undefined),
    }),
    /spawn ffmpeg ENOENT/,
  );
  await assert.rejects(
    analyzeEnergyFeatures('/music/song.mp3', {
      execFileImpl: (command, args, options, callback) => callback(null, 'not a buffer', ''),
    }),
    TypeError,
  );
});

test('parseLoudnessRangeSummary: 最後の Summary の I と LRA だけを読む。Summary が無い・空の出力は null', () => {
  assert.equal(parseLoudnessRangeSummary(ebur128Summary('6.25')), 6.3);
  assert.equal(parseLoudnessRangeSummary(`  comment : LRA: 1.0 LU\n${ebur128Summary('8.2')}`), 8.2);
  assert.equal(parseLoudnessRangeSummary('    I:         -20.0 LUFS\n    LRA:         4.2 LU\n'), null);
  assert.equal(parseLoudnessRangeSummary(Buffer.from(ebur128Summary('3.0'))), 3);
  assert.equal(parseLoudnessRangeSummary(undefined), null);
});

test('analyzeLoudnessRange: Summary の LRA を返す。LRA が無い出力は null、ffmpeg の失敗は stderr かプロセスのエラーで reject する', async () => {
  assert.equal(await analyzeLoudnessRange('/music/a.flac', { execFileImpl: (command, args, options, callback) => callback(null, '', ebur128Summary('12.3')) }), 12.3);
  assert.equal(await analyzeLoudnessRange('/music/a.flac', { execFileImpl: (command, args, options, callback) => callback(null, '', 'no summary') }), null);
  // 曲全体がほぼ無音（ffmpeg は -70.0 LUFS と LRA 0.0 を出す）→ 幅 0 ではなく決めない。-60 LUFS ちょうども無音とみなす。
  assert.equal(await analyzeLoudnessRange('/music/a.flac', { execFileImpl: (command, args, options, callback) => callback(null, '', ebur128Summary('0.0', '-70.0')) }), null);
  assert.equal(await analyzeLoudnessRange('/music/a.flac', { execFileImpl: (command, args, options, callback) => callback(null, '', ebur128Summary('1.0', '-60.0')) }), null);
  assert.equal(await analyzeLoudnessRange('/music/a.flac', { execFileImpl: (command, args, options, callback) => callback(null, '', ebur128Summary('1.0', '-59.9')) }), 1);
  // Summary より前に出る入力のタグ（コメントなど）の文字列は読まない。
  for (const tag of ['LRA: 1.0 LU', 'I: -65.0 LUFS', 'Summary:\n  I: -65.0 LUFS\n  LRA: 1.0 LU']) {
    const withTag = `Input #0, wav, from '/music/a.flac':\n  Metadata:\n    comment         : ${tag}\n${ebur128Summary('8.2', '-29.7')}`;
    assert.equal(await analyzeLoudnessRange('/music/a.flac', { execFileImpl: (command, args, options, callback) => callback(null, '', withTag) }), 8.2, tag);
  }
  // LRA だけ出て I が無い出力は決めない。
  assert.equal(await analyzeLoudnessRange('/music/a.flac', { execFileImpl: (command, args, options, callback) => callback(null, '', '    LRA:         4.2 LU\n') }), null);
  assert.equal(await analyzeLoudnessRange('/music/a.flac', { execFileImpl: (command, args, options, callback) => callback(null, '', undefined) }), null);
  await assert.rejects(
    analyzeLoudnessRange('/music/a.flac', { execFileImpl: (command, args, options, callback) => callback(new Error('exit 1'), '', 'Invalid data found\n') }),
    /^Error: Invalid data found$/,
  );
  await assert.rejects(
    analyzeLoudnessRange('/music/a.flac', { execFileImpl: (command, args, options, callback) => callback(new Error('spawn ffmpeg ENOENT'), '', undefined) }),
    /spawn ffmpeg ENOENT/,
  );
});
