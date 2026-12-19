import assert from 'node:assert/strict';
import {
  ANALYSIS_SAMPLE_RATE,
  MAX_ANALYSIS_SECONDS,
  analyzeBpm,
  estimateBpm,
  pcmFromBuffer,
  refineLag,
} from '../src/audio/bpm.js';
import { createRandom, synthesizeDrone, synthesizeSong } from '../../test_scripts/fixtures/bpm_fixture_audio.mjs';

const RATE = ANALYSIS_SAMPLE_RATE;
// 合成曲の推定は1曲あたり約1秒かかり、網羅計測中はさらに遅くなるため、既定の5秒より長く待つ。
const SLOW = { timeout: 60_000 };

/** テンポが分かっている合成曲の推定値が、正解から 0.5 BPM 以内に入ることを確かめる。 */
async function assertTempo(bpm, options) {
  const estimated = await estimateBpm(synthesizeSong(bpm, { sampleRate: RATE, seconds: 60, ...options }), RATE);
  assert.ok(Math.abs(estimated - bpm) <= 0.5, `expected ${bpm}, got ${estimated}`);
  return estimated;
}

/** ffmpeg の f32le 出力と同じ並びの Buffer を作る。 */
function f32leBuffer(samples) {
  const buffer = Buffer.alloc(samples.length * 4);
  samples.forEach((sample, index) => buffer.writeFloatLE(sample, index * 4));
  return buffer;
}

test('estimateBpm finds the tempo of songs with different drum patterns', SLOW, async () => {
  await assertTempo(128, { pattern: 'four' });
  await assertTempo(92, { pattern: 'rock' });
  await assertTempo(120, { pattern: 'rock' });
  await assertTempo(100, { pattern: 'halftime' });
  // 2拍ごとに同じ音（キック・スネア）が来る曲でも、半分の 75 ではなく 150 を返す。
  await assertTempo(150, { pattern: 'rock' });
});

test('estimateBpm resolves a tempo between whole numbers to one decimal place', SLOW, async () => {
  const estimated = await assertTempo(123.4, { pattern: 'rock' });
  assert.equal(Math.round(estimated * 10), estimated * 10);
});

test('estimateBpm still answers for a short song that fits two-beat refinement only', SLOW, async () => {
  // 7秒・55 BPM では4拍分の周期が解析範囲の半分を超えるため、2拍分の周期で精度を上げる。
  const estimated = await estimateBpm(synthesizeSong(55, { sampleRate: RATE, seconds: 7, pattern: 'four' }), RATE);
  assert.equal(typeof estimated, 'number');
  assert.ok(estimated > 0);
});

test('estimateBpm returns null when there is no beat to measure', SLOW, async () => {
  const random = createRandom(7);
  // 6秒に満たない音源。
  assert.equal(await estimateBpm(synthesizeSong(120, { sampleRate: RATE, seconds: 5 }), RATE), null);
  // 無音。
  assert.equal(await estimateBpm(new Float32Array(RATE * 20), RATE), null);
  // 一定の値（直流）は音量があっても変化が無い。
  assert.equal(await estimateBpm(new Float32Array(RATE * 20).fill(0.5), RATE), null);
  // 白色雑音には拍の周期が無い。
  assert.equal(await estimateBpm(Float32Array.from({ length: RATE * 30 }, () => (random() * 2 - 1) * 0.3), RATE), null);
  // 不規則な間隔で鳴る雑音の塊は、音量は大きく揺れるが周期が無い。
  const burstRandom = createRandom(3);
  const bursts = new Float32Array(RATE * 30);
  for (let position = 0; position < bursts.length;) {
    const gap = Math.floor((0.05 + burstRandom() * 0.6) * RATE);
    const length = Math.floor((0.02 + burstRandom() * 0.3) * RATE);
    const level = 0.1 + burstRandom() * 0.5;
    for (let index = 0; index < length && position + gap + index < bursts.length; index += 1) {
      bursts[position + gap + index] = (burstRandom() * 2 - 1) * level;
    }
    position += gap + length;
  }
  assert.equal(await estimateBpm(bursts, RATE), null);
});

test('estimateBpm returns null for sustained tones that have no beat', SLOW, async () => {
  // 鳴り続ける音（和音・正弦波・倍音の多いのこぎり波）。解析の窓と音の周期のずれで生じるごく小さな揺れを、拍と取り違えない。
  assert.equal(await estimateBpm(synthesizeDrone({ sampleRate: RATE }), RATE), null);
  assert.equal(await estimateBpm(synthesizeDrone({ sampleRate: RATE, frequencies: [440] }), RATE), null);
  const sawtooth = Float32Array.from({ length: RATE * 20 }, (_, index) => {
    let value = 0;
    for (let harmonic = 1; harmonic * 110 < 5000; harmonic += 1) {
      value += Math.sin((2 * Math.PI * harmonic * 110 * index) / RATE) / harmonic;
    }
    return value * 0.4;
  });
  assert.equal(await estimateBpm(sawtooth, RATE), null);
});

test('estimateBpm still finds the tempo of a quiet song and a heavily limited song', SLOW, async () => {
  // 音量の小さい曲（-40 dB）と、音圧を上げるために強く潰した曲でも、拍は持続音と区別できる。
  const quiet = synthesizeSong(128, { sampleRate: RATE, seconds: 60, pattern: 'four' }).map((sample) => sample * 0.01);
  assert.ok(Math.abs((await estimateBpm(quiet, RATE)) - 128) <= 0.5);
  const limited = synthesizeSong(120, { sampleRate: RATE, seconds: 60, pattern: 'rock' }).map((sample) => Math.tanh(sample * 16) / Math.tanh(16));
  assert.ok(Math.abs((await estimateBpm(limited, RATE)) - 120) <= 0.5);
});

test('estimateBpm still finds the tempo of drums under a louder sustained tone', SLOW, async () => {
  // 全体の音量は持続音がほとんどを占めてほぼ揺れないが、キックやハイハットの帯域は揺れる。
  const drone = synthesizeDrone({ sampleRate: RATE, seconds: 30, frequencies: [220] });
  const song = synthesizeSong(128, { sampleRate: RATE, seconds: 30, pattern: 'four' });
  const mixed = song.map((sample, index) => sample * 0.5 + drone[index]);
  assert.ok(Math.abs((await estimateBpm(mixed, RATE)) - 128) <= 0.5);
});

test('refineLag keeps the whole-frame lag when the autocorrelation is flat around it', () => {
  // 包絡が一定なら頂点の左右に傾きが無く、補正しない。長い列では4拍分、短い列では2拍分の周期で測る。
  assert.equal(refineLag(new Float32Array(2000).fill(1), 40), 40);
  assert.equal(refineLag(new Float32Array(300).fill(1), 40), 40);
});

test('pcmFromBuffer reads little-endian floats and ignores a trailing partial sample', () => {
  const buffer = Buffer.concat([f32leBuffer([0.5, -0.25]), Buffer.from([1, 2])]);
  assert.deepEqual(Array.from(pcmFromBuffer(buffer)), [0.5, -0.25]);
});

test('analyzeBpm decodes the first minutes as 11025 Hz mono float PCM with ffmpeg', SLOW, async () => {
  const song = synthesizeSong(128, { sampleRate: RATE, seconds: 30, pattern: 'four' });
  let call;
  const result = await analyzeBpm('/music/song.flac', {
    execFileImpl(command, args, options, callback) {
      call = { command, args, options };
      callback(null, f32leBuffer(song), Buffer.alloc(0));
    },
  });
  assert.equal(call.command, 'ffmpeg');
  assert.deepEqual(call.args, [
    '-v', 'error', '-nostdin', '-i', '/music/song.flac', '-vn', '-t', String(MAX_ANALYSIS_SECONDS),
    '-ac', '1', '-ar', String(RATE), '-f', 'f32le', '-',
  ]);
  assert.equal(call.options.encoding, 'buffer');
  assert.ok(call.options.maxBuffer >= MAX_ANALYSIS_SECONDS * RATE * 4);
  assert.ok(Math.abs(result.bpm - 128) <= 0.5);
});

test('analyzeBpm returns null BPM for audio without a beat', async () => {
  const result = await analyzeBpm('/music/silence.wav', {
    execFileImpl: (command, args, options, callback) => callback(null, f32leBuffer(new Float32Array(RATE * 10)), Buffer.alloc(0)),
  });
  assert.deepEqual(result, { bpm: null });
});

test('analyzeBpm rejects with the ffmpeg message, or the process error when ffmpeg printed nothing', async () => {
  await assert.rejects(
    analyzeBpm('/music/broken.mp3', {
      execFileImpl: (command, args, options, callback) => callback(new Error('exit 1'), Buffer.alloc(0), Buffer.from('Invalid data found\n')),
    }),
    /^Error: Invalid data found$/,
  );
  await assert.rejects(
    analyzeBpm('/music/missing.mp3', {
      execFileImpl: (command, args, options, callback) => callback(new Error('spawn ffmpeg ENOENT'), Buffer.alloc(0), undefined),
    }),
    /spawn ffmpeg ENOENT/,
  );
});

test('analyzeBpm rejects when the decoded output cannot be read as PCM', async () => {
  await assert.rejects(
    analyzeBpm('/music/song.mp3', {
      execFileImpl: (command, args, options, callback) => callback(null, 'not a buffer', ''),
    }),
    TypeError,
  );
});
