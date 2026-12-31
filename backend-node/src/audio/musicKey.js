// 曲の調（ハ長調・イ短調など）を音から推定する処理です（pitchFeatures.js から呼ぶ）。
// 流れ: 左右を足した音の周波数成分を 12 の音名に集め（クロマ）、長調・短調の音の出やすさの型と比べて最も近い調を選ぶ。
import FFT from 'fft.js';
import {
  LOG_COMPRESSION_GAIN,
  SEMITONES_PER_OCTAVE,
  binMagnitude,
  hannWindow,
  hzToMidi,
  removeSpectralEnvelope,
  yieldEverySlice,
} from './spectrum.js';

// 周波数成分を求める窓の長さ。4096 サンプル（11025 Hz で約 0.37 秒）で、約 2.7 Hz 刻みになり、
// 低い G2（100 Hz）付近の半音の差（約 6 Hz）まで分けられる。調は曲全体の音の集まりで決めるので、時間の細かさは要らない。
const FRAME_SIZE_BITS = 12;
const FRAME_SIZE = 1 << FRAME_SIZE_BITS;
const BIN_COUNT = FRAME_SIZE >> 1;
// 窓は半分ずつ重ねる。
const HOP_SIZE = FRAME_SIZE >> 1;
// 調を決めるのに使う音の範囲。100〜1000 Hz（G2〜B5 あたり）。和音と旋律の基音が多く入る。
// これより低い音はベースとキックの胴鳴りが、高い音は倍音が多くなり、どの音名も同じくらい強くなる。
// 調の正解付きの録音451曲（GiantSteps+ EDM Key、単一の調の曲）の正解率は、65〜2100 Hz: 50%、55〜5000 Hz: 30%、100〜1000 Hz: 53%。
const MIN_HZ = 100;
const MAX_HZ = 1000;
// 対数振幅から前後 20 成分ずつ（合わせて 41 成分、約 110 Hz）の平均を引き、音の山だけを残す。打楽器の雑音の広がりで、
// 鳴っていない音名まで強くなるのを防ぐ。451曲の正解率は、平均を引かない対数振幅で 15%、引くと 50%（65〜2100 Hz の時）。
const WHITENING_WIDTH_BINS = 41;
// 長調・短調の音の出やすさの型（Aarden が民謡の楽譜集から数えた、調ごとの各音の出現の割合）。主音から半音ずつの 12 個。
// 451曲の正解率は、この型で 53%、Krumhansl と Kessler の聴き取り実験の型で 42%、EDM の録音から作られた型で 45%。
// EDM だけで作られた型は、評価に使った EDM の曲に合わせ過ぎるため選ばない。
const MAJOR_PROFILE = [17.77, 0.15, 14.93, 0.16, 19.8, 11.36, 0.29, 22.06, 0.15, 8.15, 0.23, 4.95];
const MINOR_PROFILE = [18.26, 0.74, 14.05, 16.86, 0.7, 14.44, 0.7, 18.62, 4.57, 1.93, 7.38, 1.76];
// 調の番号。0〜11 は C〜B の長調、12〜23 は C〜B の短調（例: イ短調は 12 + 9 = 21）。
const MINOR_KEY_OFFSET = 12;

/**
 * 左右のサンプル列から曲の調を推定します。
 * @param {Float32Array} left 左のサンプル列（FRAME_SIZE 以上）。
 * @param {Float32Array} right 右のサンプル列（left と同じ長さ）。
 * @param {number} sampleRate サンプリング周波数。
 * @returns {Promise<number|null>} 調の番号（0〜11 が C〜B の長調、12〜23 が C〜B の短調）。どの音名も同じ強さなら null。
 */
async function estimateMusicKey(left, right, sampleRate) {
  return keyFromPitchClassProfile(await pitchClassProfile(left, right, sampleRate));
}

/**
 * 左右を足した音の周波数成分を、C〜B の 12 の音名ごとに集めます（クロマ）。
 * 各フレームの対数振幅から周りの平均を引いた山の高さを、その周波数に最も近い音名に足します。
 * @param {Float32Array} left 左のサンプル列。
 * @param {Float32Array} right 右のサンプル列。
 * @param {number} sampleRate サンプリング周波数。
 * @returns {Promise<Float64Array>} 音名ごとの強さの合計（0 が C）。
 */
async function pitchClassProfile(left, right, sampleRate) {
  const frameCount = Math.floor((left.length - FRAME_SIZE) / HOP_SIZE) + 1;
  const window = hannWindow(FRAME_SIZE);
  const pitchClassOfBin = binPitchClasses(sampleRate);
  const fft = new FFT(FRAME_SIZE);
  const frame = new Float64Array(FRAME_SIZE);
  const spectrum = fft.createComplexArray();
  const levels = new Float64Array(BIN_COUNT);
  const peaks = new Float64Array(BIN_COUNT);
  const chroma = new Float64Array(SEMITONES_PER_OCTAVE);
  for (let frameIndex = 0; frameIndex < frameCount; frameIndex++) {
    await yieldEverySlice(frameIndex);
    const offset = frameIndex * HOP_SIZE;
    for (let position = 0; position < FRAME_SIZE; position++) {
      frame[position] = ((left[offset + position] + right[offset + position]) / 2) * window[position];
    }
    fft.realTransform(spectrum, frame);
    for (let bin = 0; bin < BIN_COUNT; bin++) {
      levels[bin] = Math.log1p(LOG_COMPRESSION_GAIN * binMagnitude(spectrum, bin));
    }
    removeSpectralEnvelope(levels, peaks, WHITENING_WIDTH_BINS);
    for (let bin = 0; bin < BIN_COUNT; bin++) {
      if (pitchClassOfBin[bin] >= 0) {
        chroma[pitchClassOfBin[bin]] += peaks[bin];
      }
    }
  }
  return chroma;
}

/**
 * FFT の周波数成分の番号ごとに、最も近い音名（0 が C）を求めます。MIN_HZ〜MAX_HZ の外は -1（使わない）。
 * @param {number} sampleRate サンプリング周波数。
 * @returns {Int8Array} 成分の番号ごとの音名。
 */
function binPitchClasses(sampleRate) {
  const pitchClasses = new Int8Array(BIN_COUNT).fill(-1);
  for (let bin = 1; bin < BIN_COUNT; bin++) {
    const hz = (bin * sampleRate) / FRAME_SIZE;
    if (hz >= MIN_HZ && hz <= MAX_HZ) {
      pitchClasses[bin] = Math.round(hzToMidi(hz)) % SEMITONES_PER_OCTAVE;
    }
  }
  return pitchClasses;
}

/**
 * 音名ごとの強さを、24 の調の音の出やすさの型と比べ、相関が最も高い調を選びます。
 * @param {Float64Array|number[]} chroma 音名ごとの強さ（0 が C）。
 * @returns {number|null} 調の番号（0〜11 が C〜B の長調、12〜23 が C〜B の短調）。どの音名も同じ強さ（無音など）なら null。
 */
function keyFromPitchClassProfile(chroma) {
  let bestKey = null;
  let bestCorrelation = -Infinity;
  for (let tonic = 0; tonic < SEMITONES_PER_OCTAVE; tonic++) {
    for (const [profile, keyOffset] of [[MAJOR_PROFILE, 0], [MINOR_PROFILE, MINOR_KEY_OFFSET]]) {
      const correlation = correlationWithProfile(chroma, profile, tonic);
      if (correlation > bestCorrelation) {
        bestCorrelation = correlation;
        bestKey = keyOffset + tonic;
      }
    }
  }
  // 音名の強さに差が無い（相関が NaN になり、どの調も選ばれない）時は、どの調にも決めない。
  return bestKey;
}

/**
 * 音名ごとの強さと、主音を tonic にずらした調の型の相関係数（ピアソン）を求めます。
 * @param {Float64Array|number[]} chroma 音名ごとの強さ。
 * @param {number[]} profile 主音を 0 とした調の型。
 * @param {number} tonic 主音の音名（0 が C）。
 * @returns {number} 相関係数。chroma の値がすべて同じ時は NaN。
 */
function correlationWithProfile(chroma, profile, tonic) {
  const chromaMean = mean(chroma);
  const profileMean = mean(profile);
  let covariance = 0;
  let chromaVariance = 0;
  let profileVariance = 0;
  for (let pitchClass = 0; pitchClass < SEMITONES_PER_OCTAVE; pitchClass++) {
    const chromaDeviation = chroma[pitchClass] - chromaMean;
    const profileDeviation = profile[(pitchClass - tonic + SEMITONES_PER_OCTAVE) % SEMITONES_PER_OCTAVE] - profileMean;
    covariance += chromaDeviation * profileDeviation;
    chromaVariance += chromaDeviation * chromaDeviation;
    profileVariance += profileDeviation * profileDeviation;
  }
  return covariance / Math.sqrt(chromaVariance * profileVariance);
}

/**
 * 12 個の値の平均を求めます。
 * @param {Float64Array|number[]} values 音名ごとの値。
 * @returns {number} 平均。
 */
function mean(values) {
  let sum = 0;
  for (let pitchClass = 0; pitchClass < SEMITONES_PER_OCTAVE; pitchClass++) {
    sum += values[pitchClass];
  }
  return sum / SEMITONES_PER_OCTAVE;
}

export { MINOR_KEY_OFFSET, estimateMusicKey, keyFromPitchClassProfile };
