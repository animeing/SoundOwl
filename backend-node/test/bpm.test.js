import assert from 'node:assert/strict';
import {
  ANALYSIS_SAMPLE_RATE,
  MAX_ANALYSIS_SECONDS,
  analyzeBpm,
  averagedAutocorrelation,
  estimateBpm,
  pcmFromBuffer,
  refineLag,
  strongestPeriodicity,
} from '../src/audio/bpm.js';
import {
  synthesizeAcceleratingSnare,
  synthesizeDrone,
  synthesizeRubatoPiano,
  synthesizeSong,
} from '../../test_scripts/fixtures/bpm_fixture_audio.mjs';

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

test('estimateBpm: 合成曲 128（毎拍キック）・92/120/150（ロック）・100（ハーフタイム）→ 正解の ±0.5 以内', SLOW, async () => {
  await assertTempo(128, { pattern: 'four' });
  await assertTempo(92, { pattern: 'rock' });
  await assertTempo(120, { pattern: 'rock' });
  await assertTempo(100, { pattern: 'halftime' });
  // 2拍ごとに同じ音（キック・スネア）が来る曲でも、半分の 75 ではなく 150 を返す。
  await assertTempo(150, { pattern: 'rock' });
});

test('estimateBpm: 合成曲 123.4 BPM → ±0.5 以内で、小数第1位までの値', SLOW, async () => {
  const estimated = await assertTempo(123.4, { pattern: 'rock' });
  assert.equal(Math.round(estimated * 10), estimated * 10);
});

test('estimateBpm: 7 秒・55 BPM（4拍分の補正が入らない短い曲）→ 2拍分で補正した数値を返す', SLOW, async () => {
  // 7秒・55 BPM では4拍分の周期が解析範囲の半分を超えるため、2拍分の周期で精度を上げる。
  const estimated = await estimateBpm(synthesizeSong(55, { sampleRate: RATE, seconds: 7, pattern: 'four' }), RATE);
  assert.equal(typeof estimated, 'number');
  assert.ok(estimated > 0);
});

test('estimateBpm: 5 秒の曲・無音・直流・加速し続けるスネア → null（テンポが無い）', SLOW, async () => {
  // 6秒に満たない音源。
  assert.equal(await estimateBpm(synthesizeSong(120, { sampleRate: RATE, seconds: 5 }), RATE), null);
  // 無音。
  assert.equal(await estimateBpm(new Float32Array(RATE * 20), RATE), null);
  // 一定の値（直流）は音量があっても変化が無い。
  assert.equal(await estimateBpm(new Float32Array(RATE * 20).fill(0.5), RATE), null);
  // 拍の間隔が毎拍変わり（60 から 240 BPM へ加速し続ける）、1つのテンポに決まらない。
  // テンポのある曲を取りこぼさない側に寄せたため、白色雑音や不規則な雑音の塊には BPM が付くことがある（bpm.js の MIN_PERIODICITY を参照）。
  assert.equal(await estimateBpm(synthesizeAcceleratingSnare({ sampleRate: RATE }), RATE), null);
});

test('estimateBpm: 拍を刻む打楽器の無い、テンポの揺れるピアノ曲（96 BPM、ずれ 45 ms、揺れ ±12%）→ null ではなく 96 の ±10% 以内', SLOW, async () => {
  // 前の方式（2分全体で1回の自己相関、ぼかし無し）は、この曲でテンポを決められず 0 を保存していた。
  for (const seed of [1, 2]) {
    const estimated = await estimateBpm(synthesizeRubatoPiano(96, { sampleRate: RATE, jitterMs: 45, driftPercent: 12, seed }), RATE);
    assert.ok(estimated !== null && Math.abs(estimated - 96) <= 9.6, `seed ${seed}: expected about 96, got ${estimated}`);
  }
});

test('estimateBpm: 打楽器の無いピアノ曲を、テンポ 70/100/140 × 音のずれ 0/20/40 ms × テンポの揺れ 0/8/15% の全組み合わせ → どれも null ではなく、正解か倍・半分の許容範囲内', { timeout: 180_000 }, async () => {
  // テンポのある曲を 0（テンポを決められない）にする不具合の再発を、演奏のずれとテンポの揺れの組み合わせで確かめる。
  // 前の方式は、このうちテンポ 140・ずれ 40 ms・揺れ 8% を null にしていた。
  // テンポは倍・半分のどちらで読んでもよい（PRIOR_CENTER_BPM の重みで選ぶため）。許容範囲は、テンポの揺れ幅（最小 3%）。
  const failures = [];
  for (const bpm of [70, 100, 140]) {
    for (const jitterMs of [0, 20, 40]) {
      for (const driftPercent of [0, 8, 15]) {
        const song = synthesizeRubatoPiano(bpm, { sampleRate: RATE, seconds: 40, jitterMs, driftPercent, seed: bpm + jitterMs + driftPercent });
        const estimated = await estimateBpm(song, RATE);
        const tolerance = Math.max(3, driftPercent) / 100;
        const withinTolerance = estimated !== null
          && [0.5, 1, 2].some((multiple) => Math.abs(estimated - bpm * multiple) <= bpm * multiple * tolerance);
        if (!withinTolerance) failures.push(`${bpm} BPM, ${jitterMs} ms, ${driftPercent}% → ${estimated}`);
      }
    }
  }
  assert.deepEqual(failures, []);
});

test('averagedAutocorrelation・strongestPeriodicity: 音の無い列 → 区間を数えず周期性 0、区間より長い倍数の間隔は使わない', async () => {
  // 全区間に音が無い（平均を引くと0）列は、どの区間も数えず、周期性はすべて0のまま。
  const silent = await averagedAutocorrelation(new Float32Array(1000), 86, 20, 400);
  assert.equal(silent.longestComputedLag, 400);
  assert.equal(strongestPeriodicity(silent, 20, 100), 0);
  // 区間（列全体の 60 フレーム）より長いずらし幅は求めず、倍数の間隔は求めた分だけで平均する。
  const pulses = Float32Array.from({ length: 60 }, (_, index) => (index % 20 === 0 ? 1 : 0));
  const short = await averagedAutocorrelation(pulses, 86, 10, 80);
  assert.equal(short.longestComputedLag, 59);
  // 20 フレームおきの山: 20・40 の間隔で強く、60・80 は区間を超えるため使わない。
  assert.ok(strongestPeriodicity(short, 10, 30) > 0.5);
});

test('estimateBpm: 鳴り続ける和音・正弦波・のこぎり波 → null（持続音を拍と取り違えない）', SLOW, async () => {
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

test('estimateBpm: -40 dB に下げた曲・強く潰した曲 → 正解の ±0.5 以内', SLOW, async () => {
  // 音量の小さい曲（-40 dB）と、音圧を上げるために強く潰した曲でも、拍は持続音と区別できる。
  const quiet = synthesizeSong(128, { sampleRate: RATE, seconds: 60, pattern: 'four' }).map((sample) => sample * 0.01);
  assert.ok(Math.abs((await estimateBpm(quiet, RATE)) - 128) <= 0.5);
  const limited = synthesizeSong(120, { sampleRate: RATE, seconds: 60, pattern: 'rock' }).map((sample) => Math.tanh(sample * 16) / Math.tanh(16));
  assert.ok(Math.abs((await estimateBpm(limited, RATE)) - 120) <= 0.5);
});

test('estimateBpm: 大きな持続音に半分の音量のドラムを重ねた曲 → 128 ±0.5', SLOW, async () => {
  // 全体の音量は持続音がほとんどを占めてほぼ揺れないが、キックやハイハットの帯域は揺れる。
  const drone = synthesizeDrone({ sampleRate: RATE, seconds: 30, frequencies: [220] });
  const song = synthesizeSong(128, { sampleRate: RATE, seconds: 30, pattern: 'four' });
  const mixed = song.map((sample, index) => sample * 0.5 + drone[index]);
  assert.ok(Math.abs((await estimateBpm(mixed, RATE)) - 128) <= 0.5);
});

test('refineLag: 一定の包絡（長い列・短い列）、拍間隔 40 → 40 のまま', () => {
  // 包絡が一定なら頂点の左右に傾きが無く、補正しない。長い列では4拍分、短い列では2拍分の周期で測る。
  assert.equal(refineLag(new Float32Array(2000).fill(1), 40), 40);
  assert.equal(refineLag(new Float32Array(300).fill(1), 40), 40);
});

test('pcmFromBuffer: f32le の 0.5, -0.25 と端数2バイト → [0.5, -0.25]', () => {
  const buffer = Buffer.concat([f32leBuffer([0.5, -0.25]), Buffer.from([1, 2])]);
  assert.deepEqual(Array.from(pcmFromBuffer(buffer)), [0.5, -0.25]);
});

test('analyzeBpm: 128 BPM の曲 → ffmpeg に 11025 Hz モノラル f32le・先頭 120 秒を頼み、128 ±0.5 を返す', SLOW, async () => {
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

test('analyzeBpm: 無音 → { bpm: null }', async () => {
  const result = await analyzeBpm('/music/silence.wav', {
    execFileImpl: (command, args, options, callback) => callback(null, f32leBuffer(new Float32Array(RATE * 10)), Buffer.alloc(0)),
  });
  assert.deepEqual(result, { bpm: null });
});

test('analyzeBpm: ffmpeg の失敗 → stderr の内容、stderr が空ならプロセスのエラーで reject する', async () => {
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

test('analyzeBpm: Buffer でない出力 → TypeError で reject する', async () => {
  await assert.rejects(
    analyzeBpm('/music/song.mp3', {
      execFileImpl: (command, args, options, callback) => callback(null, 'not a buffer', ''),
    }),
    TypeError,
  );
});
