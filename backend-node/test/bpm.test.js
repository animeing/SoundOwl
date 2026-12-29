import assert from 'node:assert/strict';
import {
  ANALYSIS_SAMPLE_RATE,
  MAX_ANALYSIS_SECONDS,
  analyzeBpm,
  averagedAutocorrelation,
  estimateBpm,
  octaveOfAlternation,
  octaveOfSteadyBeat,
  pcmFromBuffer,
  refineLag,
  requiredPeriodicity,
  strongestPeriodicity,
  supportedBeatLag,
  threeToTwoAlternative,
  wholeAutocorrelation,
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

/** 種から決まった 0〜1 の列を返す乱数。 */
function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

/** 2つの音を続けた1つの音を作る。 */
function concatenate(first, second) {
  const joined = new Float32Array(first.length + second.length);
  joined.set(first);
  joined.set(second, first.length);
  return joined;
}

/** 拍の間隔ごとの自己相関を、指定した間隔だけ値を入れて作る（他は 0）。 */
function tempogramWith(values, longestComputedLag = 400) {
  const correlations = new Float64Array(longestComputedLag + 1);
  for (const [lag, value] of Object.entries(values)) correlations[Number(lag)] = value;
  return { correlations, longestComputedLag };
}

test('supportedBeatLag: 周期性の判定を通した間隔と無関係な、1か所だけ相関の高い間隔は選ばない', () => {
  const framesPerSecond = ANALYSIS_SAMPLE_RATE / 128;
  // 75 BPM（69 フレーム）とその2〜4倍の間隔がそろって 0.06（周期性 0.06 で判定を通す）。
  // 120 BPM（43 フレーム）だけが 0.1 と高いが、倍数の間隔は 0 で周期性は 0.025。倍速・半速（86・21〜22 フレーム）にも周期は無い。
  // 判定と選択を別々にしていた前の方式は、120 BPM 寄りの重みで 43 フレーム（120 BPM）を選んでいた。
  const tempogram = tempogramWith({ 69: 0.06, 138: 0.06, 207: 0.06, 276: 0.06, 43: 0.1 });
  assert.ok(strongestPeriodicity(tempogram, 23, 104) >= 0.04);
  assert.equal(supportedBeatLag(tempogram, 23, 104, framesPerSecond), 69);
});

test('supportedBeatLag: 間隔そのものの周期性が弱くても、倍速・半速の近く（±6%）に判定を通す周期があれば選べる', () => {
  const framesPerSecond = ANALYSIS_SAMPLE_RATE / 128;
  // 150 BPM（34 フレーム）は相関が高いが倍数がそろわない。その半速に当たる 68 フレームから 4 フレームずれた 64 フレームに周期がある
  // （テンポが揺れる曲では、倍数の間隔の山も揺れの分だけずれる）。64 フレームの近くに無い 43 フレームの山は選ばない。
  const tempogram = tempogramWith({ 34: 0.12, 64: 0.1, 128: 0.1, 192: 0.1, 256: 0.1, 43: 0.11 });
  assert.equal(supportedBeatLag(tempogram, 23, 104, framesPerSecond), 34);
});

test('octaveOfSteadyBeat: ぼかす前の列で拍がそろう演奏は、倍・半分のうちその列で強い方を選び直す。拍がずれる演奏は選び直さない', () => {
  const framesPerSecond = ANALYSIS_SAMPLE_RATE / 128;
  // 82 BPM（63 フレーム）の拍がそろい、倍の 32 フレーム（約 161 BPM）は弱い。
  const beats = { 32: 0.6, 63: 0.98, 126: 0.98, 189: 0.98, 252: 0.98 };
  assert.equal(octaveOfSteadyBeat(tempogramWith(beats), 32, 23, 104, framesPerSecond), 63);
  // 倍の間隔（2倍・半分の候補の片方は探す範囲の外）を選んでいても、強い方のままなら変わらない。
  assert.equal(octaveOfSteadyBeat(tempogramWith(beats), 63, 23, 104, framesPerSecond), 63);
  // 同じ形で周期性が 0.3 に届かない（拍がずれる）列では、渡された間隔のまま。
  const weakBeats = Object.fromEntries(Object.entries(beats).map(([lag, value]) => [lag, value * 0.25]));
  assert.equal(octaveOfSteadyBeat(tempogramWith(weakBeats), 32, 23, 104, framesPerSecond), 32);
});

test('estimateBpm: 倍・半分の境目に近い速さの、拍がそろった曲 → 倍・半分に読まない（前の方式で合っていた速さ）', SLOW, async () => {
  // ぼかした列だけで選ぶと、四つ打ちの 81〜84 を 162〜168、ロックの 156・158 を 78・79 と読んでいた。
  for (const [pattern, bpm] of [['four', 81], ['four', 82], ['four', 83], ['four', 84], ['rock', 156], ['rock', 158]]) {
    const estimated = await estimateBpm(synthesizeSong(bpm, { sampleRate: RATE, seconds: 30, pattern }), RATE);
    assert.ok(estimated !== null && Math.abs(estimated - bpm) <= 0.5, `${pattern}: expected ${bpm}, got ${estimated}`);
  }
});

test('synthesizeSong: 無い拍の型は、ロックとして合成せずに失敗する', () => {
  assert.throws(() => synthesizeSong(120, { pattern: 'half' }), /Unknown pattern: half/);
});

test('estimateBpm: 拍が明瞭なのが短い区間だけの曲 → 拍の区間のテンポ（新旧で比べる）', SLOW, async () => {
  // 持続音 40 秒の後に 12 秒だけ 100 BPM のロック。区間ごとに割ってから平均すると持続音の区間の揺れで拍が薄まり、
  // 200 BPM と読んでいた（前の方式の2分全体の自己相関は 100）。打撃音の強さで重み付けして 100 に戻した。
  const droneThenBeat = concatenate(synthesizeDrone({ sampleRate: RATE, seconds: 40 }), synthesizeSong(100, { sampleRate: RATE, seconds: 12 }));
  const late = await estimateBpm(droneThenBeat, RATE);
  assert.ok(late !== null && Math.abs(late - 100) <= 0.5, `expected 100, got ${late}`);
  // 先頭 20 秒だけ 120 BPM、後の 40 秒は持続音（前の方式も 120）。
  const beatThenDrone = concatenate(synthesizeSong(120, { sampleRate: RATE, seconds: 20 }), synthesizeDrone({ sampleRate: RATE, seconds: 40 }));
  const early = await estimateBpm(beatThenDrone, RATE);
  assert.ok(early !== null && Math.abs(early - 120) <= 0.5, `expected 120, got ${early}`);
});

test('supportedBeatLag: 最も強い周期性の6割に届かない裏付けしか無い間隔は、重みで有利でも選ばない', () => {
  const framesPerSecond = ANALYSIS_SAMPLE_RATE / 128;
  // 75 BPM（69 フレーム）とその倍数がそろって 0.3。その 2/3 の 46 フレーム（112 BPM）は相関 0.4 と高いが、
  // 倍数の間隔（92・138・184）の平均は 0.175 で、最も強い周期性 0.3 の 0.58 倍。120 BPM 寄りの重みでは 46 フレームが勝つ。
  const tempogram = tempogramWith({ 69: 0.3, 138: 0.3, 207: 0.3, 276: 0.3, 46: 0.4 });
  assert.equal(supportedBeatLag(tempogram, 23, 104, framesPerSecond), 69);
});

test('threeToTwoAlternative: 2:3・3:2 の関係の間隔は、ぼかす前の2分全体の相関で選び直す', () => {
  const framesPerSecond = ANALYSIS_SAMPLE_RATE / 128;
  // 34 フレーム（152 BPM）と、その 1.5 倍の 51 フレーム（101 BPM）がどちらも裏付けを持つ。区間ごとの相関では 51 を選んだが、
  // 2分全体の相関は 34 が 0.30、51 が 0.21 で、重みを掛けても 34 が大きい（拍の注釈付きのギターの録音 154 BPM と同じ形）。
  const tempogram = tempogramWith({ 34: 0.3, 68: 0.3, 102: 0.3, 136: 0.3, 51: 0.3, 153: 0.3, 204: 0.3 });
  const whole = new Float64Array(401);
  whole[34] = 0.3;
  whole[51] = 0.21;
  assert.equal(threeToTwoAlternative(tempogram, whole, 51, 23, 104, framesPerSecond), 34);
  // 2分全体の相関でも 51 が大きい時は、そのまま。
  whole[51] = 0.35;
  assert.equal(threeToTwoAlternative(tempogram, whole, 51, 23, 104, framesPerSecond), 51);
});

test('wholeAutocorrelation: 一定の列 → すべて 0、20 フレームおきの山 → 20 で高く、30 で負', () => {
  assert.ok(wholeAutocorrelation(new Float32Array(400).fill(1), 10, 40).every((value) => value === 0));
  const pulses = Float32Array.from({ length: 400 }, (_, index) => (index % 20 === 0 ? 1 : 0));
  const correlations = wholeAutocorrelation(pulses, 10, 40);
  assert.equal(correlations[5], 0);
  assert.ok(correlations[20] > 0.9);
  assert.ok(correlations[30] < 0);
});

test('estimateBpm: 2拍目と3拍目の裏を食う 150 BPM の曲 → 2/3 の 100 と読まない（main とこの変更の前は 100）', SLOW, async () => {
  // ユーザーの照合で、160 BPM の曲（441）を 106.7（2/3）と読んだのと同じ形の読み違い。倍・半分（75）は許す。
  for (const seed of [1, 2]) {
    const estimated = await estimateBpm(synthesizeSong(150, { sampleRate: RATE, seconds: 60, pattern: 'syncopated', seed }), RATE);
    assert.ok(estimated !== null && [150, 75].some((bpm) => Math.abs(estimated - bpm) <= 0.5), `seed ${seed}: expected 150 or 75, got ${estimated}`);
  }
});

test('estimateBpm: 途中で倍速・半速の候補が入れ替わる曲 → 120 のまま、四つ打ち 140 から 70 のロックへ移る曲は後半の 70（前の方式は 140）', SLOW, async () => {
  // 120 BPM のロックから同じテンポのハーフタイム（強い拍が 60 BPM）へ移る曲。前の方式も 120。
  const rockThenHalf = concatenate(
    synthesizeSong(120, { sampleRate: RATE, seconds: 30, pattern: 'rock' }),
    synthesizeSong(120, { sampleRate: RATE, seconds: 30, pattern: 'halftime', seed: 3 }),
  );
  const halfTime = await estimateBpm(rockThenHalf, RATE);
  assert.ok(halfTime !== null && Math.abs(halfTime - 120) <= 0.5, `expected 120, got ${halfTime}`);
  // 140 BPM の四つ打ちから、半分の 70 BPM のロックへ移る曲。main と 65b7754 は 140（倍速の 140 で読み続ける）。
  // 前半の四つ打ちにはスネアが無く、キックの後にスネアが交互に鳴るのは後半の 70 だけなので、70 と読む。どちらの区間の速さとも言えるため、後半の速さを期待値にする。
  const fourThenHalf = concatenate(
    synthesizeSong(140, { sampleRate: RATE, seconds: 30, pattern: 'four' }),
    synthesizeSong(70, { sampleRate: RATE, seconds: 30, pattern: 'rock', seed: 4 }),
  );
  const switched = await estimateBpm(fourThenHalf, RATE);
  assert.ok(switched !== null && Math.abs(switched - 70) <= 0.5, `expected 70, got ${switched}`);
});

test('estimateBpm: キックとスネアが交互に鳴る速いロック 170・160、遅いロック 74、ハーフタイム 80 → 倍・半分に読まない（65b7754 は 85・80・148・160）', SLOW, async () => {
  await assertTempo(170, { pattern: 'rock' });
  await assertTempo(160, { pattern: 'rock' });
  await assertTempo(74, { pattern: 'rock' });
  await assertTempo(80, { pattern: 'halftime' });
});

/** 拍の間隔 beatLag ごとに、低音（キック）と中音（スネア）を交互に置いた強さの列を作る。 */
function alternatingStrengths(beatLag, length) {
  const low = new Float32Array(length);
  const mid = new Float32Array(length);
  for (let beat = 0; beat * beatLag < length; beat++) {
    (beat % 2 === 0 ? low : mid)[Math.round(beat * beatLag)] = 1;
  }
  return { low, mid };
}

test('octaveOfAlternation: キックの1拍後にスネアが鳴る間隔へ、倍・半分から選び直す。交互に鳴らない列や範囲外の速さでは動かさない', () => {
  const fps = FRAMES_PER_SECOND;
  const beatLag = (60 * fps) / 100;
  const { low, mid } = alternatingStrengths(beatLag, Math.round(fps * 60));
  // 半分の 50 BPM で読んでいたら速い方の 100 へ、倍の 200 BPM で読んでいたら遅い方の 100 へ。
  assert.equal(octaveOfAlternation(low, mid, beatLag * 2, fps), beatLag);
  assert.equal(octaveOfAlternation(low, mid, beatLag / 2, fps), beatLag);
  assert.equal(octaveOfAlternation(low, mid, beatLag, fps), beatLag);
  // 低音と中音が同時に鳴るだけの列では、交互に鳴る間隔が無いので動かさない。
  const together = new Float32Array(low.length);
  for (let index = 0; index < together.length; index += Math.round(beatLag)) together[index] = 1;
  assert.equal(octaveOfAlternation(together, together, beatLag, fps), beatLag);
  // 半分にすると 50 BPM 未満、倍にすると 220 BPM を超える時は、その向きを試さない。
  const slowLag = (60 * fps) / 60;
  const slow = alternatingStrengths(slowLag / 2, Math.round(fps * 60));
  assert.equal(octaveOfAlternation(slow.low, slow.mid, slowLag * 1.2, fps), slowLag * 1.2);
  const fastLag = (60 * fps) / 200;
  const fast = alternatingStrengths(fastLag * 2, Math.round(fps * 60));
  assert.equal(octaveOfAlternation(fast.low, fast.mid, fastLag, fps), fastLag * 2);
  // 音の無い列（全て 0）でも止まらず、そのまま返す。
  const silent = new Float32Array(low.length);
  assert.equal(octaveOfAlternation(silent, silent, beatLag, fps), beatLag);
});

test('estimateBpm: 白色雑音 → null、不規則な雑音の塊（既知の誤検出）→ 今は BPM が付く。減ったら期待値をこの結果に合わせて更新する', SLOW, async () => {
  // 拍の無い雑音を 0（テンポ無し）にしたいが、テンポのある曲を取りこぼさない側に寄せた今の判定では、不規則な雑音の塊に BPM が付く（前の方式は 0）。
  // 白色雑音は、拍の間隔そのものの相関を見るようにしてから null になった。
  // 誤検出の増減を追えるよう、どれに BPM が付くかをそのまま確かめる。朗読の録音は結合試験（integration/bpm.test.mjs）で追う。
  const random = seededRandom(7);
  const whiteNoise = Float32Array.from({ length: RATE * 30 }, () => (random() * 2 - 1) * 0.3);
  const burstRandom = seededRandom(11);
  const bursts = new Float32Array(RATE * 30);
  for (let start = 0; start < bursts.length;) {
    start += Math.floor((0.05 + burstRandom() * 0.9) * RATE);
    for (let offset = 0; offset < RATE * 0.03 && start + offset < bursts.length; offset++) {
      bursts[start + offset] = (burstRandom() * 2 - 1) * 0.5 * Math.exp(-offset / (RATE * 0.01));
    }
  }
  const detected = [];
  for (const [name, samples] of [['white noise', whiteNoise], ['irregular bursts', bursts]]) {
    if (await estimateBpm(samples, RATE) !== null) detected.push(name);
  }
  assert.deepEqual(detected, ['irregular bursts']);
});

// ここから下は、打撃音の強さの列（オンセット包絡）を直接作って、周期性の判定だけを確かめる。
const FRAMES_PER_SECOND = ANALYSIS_SAMPLE_RATE / 128;
// 220〜50 BPM の拍の間隔（フレーム数）と、周期性に使う最も長い倍数の間隔。
const SHORTEST_LAG = 23;
const LONGEST_LAG = 104;

/** 打撃音1つを、標準偏差 2 フレーム・半径 6 フレームの山として足した列を作る（[位置, 強さ] の並び。強さは省略で 1）。 */
function envelopeWithHits(length, hits) {
  const envelope = new Float32Array(length);
  for (const [at, strength = 1] of hits) {
    for (let offset = -6; offset <= 6; offset++) {
      if (at + offset >= 0 && at + offset < length) envelope[at + offset] += strength * Math.exp(-(offset * offset) / 8);
    }
  }
  return envelope;
}

/** 拍を置かず、count 個の打撃を一様乱数の位置に並べる（重なりを許す）。 */
function irregularHits(length, count, random) {
  return Array.from({ length: count }, () => [Math.floor(random() * (length - 12)) + 6]);
}

/**
 * bpm の拍に打撃を置く。各打撃を ±jitterFrames ずらし、拍の間隔を 40 拍周期で ±drift 揺らし、missProbability の割合で抜き、
 * 強さを 0.5〜1.5 でばらつかせる。
 */
function beatHits(length, bpm, { jitterFrames = 0, drift = 0, missProbability = 0 }, random) {
  const hits = [];
  const period = (60 * FRAMES_PER_SECOND) / bpm;
  for (let time = 6, beat = 0; time < length - 6; time += period * (1 + drift * Math.sin((2 * Math.PI * beat) / 40)), beat++) {
    const at = Math.round(time + (random() * 2 - 1) * jitterFrames);
    if (random() >= missProbability) hits.push([at, 0.5 + random()]);
  }
  return hits;
}

/** estimateBpm と同じ判定（最大の周期性が requiredPeriodicity 以上か）を通るか。 */
async function passesPeriodicityCheck(envelope) {
  const tempogram = await averagedAutocorrelation(envelope, FRAMES_PER_SECOND, SHORTEST_LAG, LONGEST_LAG * 4);
  return strongestPeriodicity(tempogram, SHORTEST_LAG, LONGEST_LAG) >= requiredPeriodicity(tempogram);
}

/** seconds 秒の列を trials 回作り、判定を通った回数を返す。 */
async function countPasses(seconds, trials, seed, makeHits) {
  const length = Math.round(seconds * FRAMES_PER_SECOND);
  const random = seededRandom(seed);
  let passes = 0;
  for (let trial = 0; trial < trials; trial++) {
    if (await passesPeriodicityCheck(envelopeWithHits(length, makeHits(length, random)))) passes++;
  }
  return passes;
}

test('strongestPeriodicity: 2回だけの打撃 → 4倍の間隔の相関が 1 を超えても周期は無い（間隔そのものの相関も見る）', async () => {
  // 689 フレーム（8秒）の 100 と 500 に1つずつ。400 フレームの自己相関は重なる 289 点で割るため 1 を超える。
  // 倍数の間隔の平均だけで見ていた前の方式は、100 フレーム（52 BPM）の周期性を 0.285 とし、判定を通していた。
  const tempogram = await averagedAutocorrelation(envelopeWithHits(689, [[100], [500]]), FRAMES_PER_SECOND, SHORTEST_LAG, LONGEST_LAG * 4);
  assert.ok(tempogram.correlations[400] > 1);
  assert.ok(strongestPeriodicity(tempogram, SHORTEST_LAG, LONGEST_LAG) < requiredPeriodicity(tempogram));
});

test('requiredPeriodicity: 区間1つ → 0.3、区間が多いほど下がり、約57区間以上は 0.04', () => {
  assert.equal(requiredPeriodicity({ windowCount: 0 }), 0.3);
  assert.equal(requiredPeriodicity({ windowCount: 1 }), 0.3);
  assert.ok(Math.abs(requiredPeriodicity({ windowCount: 23 }) - 0.3 / Math.sqrt(23)) < 1e-12);
  assert.equal(requiredPeriodicity({ windowCount: 113 }), 0.04);
});

test('周期性の判定: 拍の無い不規則な打撃（毎秒 2.5 回）を 6・8・30・120 秒で → どの長さでも 5% 以下しか通らない', { timeout: 120_000 }, async () => {
  // 前の方式（閾値 0.04 固定、倍数の間隔の平均だけ）は、同じ列で 6秒 40/40、8秒 40/40、30秒 26/40、120秒 0/20 が通っていた。
  const irregular = (seconds) => (length, random) => irregularHits(length, Math.round(2.5 * seconds), random);
  assert.ok(await countPasses(6, 40, 6, irregular(6)) <= 2);
  assert.ok(await countPasses(8, 40, 8, irregular(8)) <= 2);
  assert.ok(await countPasses(30, 40, 30, irregular(30)) <= 2);
  assert.ok(await countPasses(120, 20, 120, irregular(120)) <= 1);
});

test('周期性の判定: 拍のある列を 6・8・30・120 秒で → 揺れない拍は全部、揺れる拍は 30 秒以上で通る。短い揺れる拍の取りこぼしは既知', { timeout: 120_000 }, async () => {
  // 揺れない拍（60〜180 BPM、ずれ ±1 フレーム）は、6・8秒でも全部通る。
  const steady = (length, random) => beatHits(length, 60 + 120 * random(), { jitterFrames: 1 }, random);
  assert.equal(await countPasses(6, 20, 306, steady), 20);
  assert.equal(await countPasses(8, 20, 308, steady), 20);
  // 揺れる拍（100 BPM、ずれ ±4 フレーム＝約 46 ms、テンポ ±15%、2割の拍が抜ける）は、30・120 秒で全部通る。
  const rubato = (length, random) => beatHits(length, 100, { jitterFrames: 4, drift: 0.15, missProbability: 0.2 }, random);
  assert.equal(await countPasses(30, 20, 130, rubato), 20);
  assert.equal(await countPasses(120, 20, 220, rubato), 20);
  // 既知の取りこぼし（前の方式は全部通っていた）。6・8秒は区間が1つで、不規則な打撃と区別できる差が無い。減ったら期待値を更新する。
  assert.equal(await countPasses(6, 20, 106, rubato), 20 - 10);
  assert.equal(await countPasses(8, 20, 108, rubato), 20 - 13);
  // さらに揺れる拍（70 BPM、ずれ ±6 フレーム＝約 70 ms、テンポ ±15%、4割の拍が抜ける）は、30 秒で 20 回中 6 回、
  // 120 秒で 1 回取りこぼす（前の方式は 30 秒 0 回、120 秒 1 回）。
  const heavy = (length, random) => beatHits(length, 70, { jitterFrames: 6, drift: 0.15, missProbability: 0.4 }, random);
  assert.equal(await countPasses(30, 20, 230, heavy), 20 - 6);
  assert.equal(await countPasses(120, 20, 320, heavy), 20 - 1);
});
