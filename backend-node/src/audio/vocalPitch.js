// 歌の高さ（よく出る音の高さ）を音から推定する処理です（pitchFeatures.js から呼ぶ）。
// 流れ: 左右で同じに鳴る成分（多くの曲で歌は真ん中に置かれる）を取り出し、倍音の強さの和が最も大きい音の高さを
// フレームごとに選び、倍音の和が大きいフレームの中央値を歌の高さとする。
import FFT from 'fft.js';
import {
  LOG_COMPRESSION_GAIN,
  binMagnitude,
  hannWindow,
  midiToHz,
  removeSpectralEnvelope,
  yieldEverySlice,
} from './spectrum.js';
import { stereoRootMeanSquare } from './stereoPcm.js';

// 周波数成分を求める窓の長さ。1024 サンプル（11025 Hz で約 93 ms）で、約 10.8 Hz 刻み。
const FRAME_SIZE_BITS = 10;
const FRAME_SIZE = 1 << FRAME_SIZE_BITS;
const BIN_COUNT = FRAME_SIZE >> 1;
// 窓をずらす幅（約 23 ms）。歌の高さは曲の中の中央値で決めるので、細かく見る必要は無い。
const HOP_SIZE = FRAME_SIZE >> 2;
// 歌の高さの候補。A2（MIDI 45、110 Hz）〜C6（MIDI 84、1047 Hz）を 0.2 半音刻みで調べる。
// A2 より低い候補は、ベースの音を歌と取り違えるため含めない（歌の正解のある 127 曲で、よく出る音が1半音以内の曲は A2 からで 51%、E2 からで 45%）。
const LOWEST_PITCH_MIDI = 45;
const HIGHEST_PITCH_MIDI = 84;
const PITCH_STEP_SEMITONES = 0.2;
// 倍音の数と重み。n 番目の倍音に 0.8^(n-1) を掛けて足す。8 番目までを使い、MAX_HZ より上の倍音は使わない。
const HARMONIC_COUNT = 8;
const HARMONIC_DECAY = 0.8;
// 歌の倍音として使う周波数の範囲。70 Hz より下はキックとベース、5 kHz より上はシンバルが主になる。
const MIN_HZ = 70;
const MAX_HZ = 5000;
// 左右で同じに鳴る成分を取り出す強さ。左右の違いの割合を (1 - 違い)^4 にして掛ける。
// 左右に振った楽器（ギター・鍵盤）を強く抑え、真ん中の歌を残す。127 曲で1半音以内の曲は、4 で 51%、2 で 43%、左右を足しただけで 31%。
const CENTER_SHARPNESS = 4;
// 真ん中の成分の大きさの合計が、左右の平均の大きさの合計のこの割合より小さいフレームは使わない。
// 片方のチャンネルだけに録音した曲では、どのフレームも真ん中の成分がほぼ 0 になり、残ったわずかな値から歌と関係の無い高さを選んでいた
// （合成曲で 64 の旋律が 79.4 になった）。公開データ（MUSDB18 の7秒抜粋）144 曲では、どの曲もフレームの 95% 以上がこの割合 0.073 以上だった。
const MIN_CENTER_RATIO = 0.01;
// 周波数成分の対数振幅から、前後 7 成分ずつ（合わせて 15 成分、約 160 Hz）の平均を引いて、倍音の山だけを残す。
// 太い低音や雑音の広がりが倍音の和を押し上げ、低い候補が選ばれるのを防ぐ（127 曲で1半音以内の曲は、引くと 51%、引かないと 45%）。
const WHITENING_WIDTH_BINS = 15;
// 倍音の和が、曲の中で上位この割合に入るフレームだけを歌の高さに使う。
// 歌の無い間奏などは倍音の和が小さくなりやすく、それを除くため。
const VOICED_FRAME_RATIO = 0.5;
// ほぼ無音のフレームは使わない（-60 dBFS 相当、bpm.js と同じ）。
const MIN_FRAME_RMS = 0.001;
// 左右の違いの割合を求める時、0 で割らないために足すごく小さな値。
const MAGNITUDE_FLOOR = 1e-12;
// 歌の高さは小数第1位まで返す。
const PITCH_DECIMAL_SCALE = 10;

/**
 * 左右のサンプル列から歌の高さを推定します。
 * @param {Float32Array} left 左のサンプル列（FRAME_SIZE 以上）。
 * @param {Float32Array} right 右のサンプル列（left と同じ長さ）。
 * @param {number} sampleRate サンプリング周波数。
 * @returns {Promise<number|null>} 歌の高さ（MIDI の音番号、60 が C4、小数第1位まで）。
 * 音があり、真ん中にも音のあるフレームが1つも無ければ null。
 */
async function estimateVocalPitch(left, right, sampleRate) {
  const analyzer = createFrameAnalyzer(sampleRate);
  const frameCount = Math.floor((left.length - FRAME_SIZE) / HOP_SIZE) + 1;
  const frames = [];
  for (let frameIndex = 0; frameIndex < frameCount; frameIndex++) {
    await yieldEverySlice(frameIndex);
    const frame = analyzer.strongestPitchAt(left, right, frameIndex * HOP_SIZE);
    if (frame) {
      frames.push(frame);
    }
  }
  if (frames.length === 0) {
    return null;
  }
  const threshold = quantile(frames.map((frame) => frame.salience), 1 - VOICED_FRAME_RATIO);
  const voicedPitches = frames.filter((frame) => frame.salience >= threshold).map((frame) => frame.pitch);
  return Math.round(quantile(voicedPitches, 0.5) * PITCH_DECIMAL_SCALE) / PITCH_DECIMAL_SCALE;
}

/**
 * 1フレームずつ、真ん中の成分から倍音の和が最も大きい音の高さを選ぶ処理を作ります。
 * FFT・窓・作業用の列・高さの候補は、曲の間で1回だけ作って使い回します。
 * @param {number} sampleRate サンプリング周波数。
 * @returns {{strongestPitchAt:(left:Float32Array,right:Float32Array,offset:number)=>({pitch:number,salience:number}|null)}}
 * offset から FRAME_SIZE 分のフレームの、選んだ高さ（MIDI の音番号）と倍音の和。無音や真ん中に音の無いフレームは null。
 */
function createFrameAnalyzer(sampleRate) {
  const window = hannWindow(FRAME_SIZE);
  const fft = new FFT(FRAME_SIZE);
  const leftFrame = new Float64Array(FRAME_SIZE);
  const rightFrame = new Float64Array(FRAME_SIZE);
  const leftSpectrum = fft.createComplexArray();
  const rightSpectrum = fft.createComplexArray();
  const levels = new Float64Array(BIN_COUNT);
  const peaks = new Float64Array(BIN_COUNT);
  const candidates = pitchCandidates(sampleRate);
  const minBin = Math.ceil((MIN_HZ * FRAME_SIZE) / sampleRate);
  const maxBin = Math.min(BIN_COUNT - 1, Math.floor((MAX_HZ * FRAME_SIZE) / sampleRate));

  return {
    strongestPitchAt(left, right, offset) {
      if (stereoRootMeanSquare(left.subarray(offset, offset + FRAME_SIZE), right.subarray(offset, offset + FRAME_SIZE)) < MIN_FRAME_RMS) {
        return null;
      }
      for (let position = 0; position < FRAME_SIZE; position++) {
        leftFrame[position] = left[offset + position] * window[position];
        rightFrame[position] = right[offset + position] * window[position];
      }
      fft.realTransform(leftSpectrum, leftFrame);
      fft.realTransform(rightSpectrum, rightFrame);
      levels.fill(0);
      let centerSum = 0;
      let channelSum = 0;
      for (let bin = minBin; bin <= maxBin; bin++) {
        const center = centerMagnitude(leftSpectrum, rightSpectrum, bin);
        centerSum += center;
        channelSum += (binMagnitude(leftSpectrum, bin) + binMagnitude(rightSpectrum, bin)) / 2;
        levels[bin] = Math.log1p(LOG_COMPRESSION_GAIN * center);
      }
      // 真ん中にほとんど音が無いフレーム（片方のチャンネルだけに録音した曲など）は、歌の高さの手掛かりにならないので使わない。
      if (centerSum < MIN_CENTER_RATIO * channelSum) {
        return null;
      }
      removeSpectralEnvelope(levels, peaks, WHITENING_WIDTH_BINS);
      return strongestPitch(peaks, candidates);
    },
  };
}

/**
 * 周波数成分 bin の、左右で同じに鳴る成分の大きさを求めます。
 * 左右を足した大きさに、左右の違いが小さいほど 1 に近い重み (1 - |L - R| / (|L| + |R|))^CENTER_SHARPNESS を掛けます。
 * @param {number[]|Float64Array} leftSpectrum 左の FFT 結果（実部と虚部が交互）。
 * @param {number[]|Float64Array} rightSpectrum 右の FFT 結果。
 * @param {number} bin 周波数成分の番号。
 * @returns {number} 真ん中の成分の大きさ。
 */
function centerMagnitude(leftSpectrum, rightSpectrum, bin) {
  const leftReal = leftSpectrum[2 * bin];
  const leftImaginary = leftSpectrum[2 * bin + 1];
  const rightReal = rightSpectrum[2 * bin];
  const rightImaginary = rightSpectrum[2 * bin + 1];
  const channelMagnitudeSum = Math.hypot(leftReal, leftImaginary) + Math.hypot(rightReal, rightImaginary);
  // 左右とも 0 の成分では違いの割合を 0 とし（足した大きさも 0 なので結果は 0）、0 での割り算を避ける。
  const difference = Math.hypot(leftReal - rightReal, leftImaginary - rightImaginary) / (channelMagnitudeSum + MAGNITUDE_FLOOR);
  return (Math.hypot(leftReal + rightReal, leftImaginary + rightImaginary) / 2) * (1 - difference) ** CENTER_SHARPNESS;
}

/**
 * 歌の高さの候補ごとに、倍音の位置の周波数成分の番号（小数）と重みを作ります。
 * @param {number} sampleRate サンプリング周波数。
 * @returns {Array<{pitch:number,harmonics:Array<{bin:number,weight:number}>}>} 低い候補から順の一覧。
 */
function pitchCandidates(sampleRate) {
  const candidates = [];
  const binWidthHz = sampleRate / FRAME_SIZE;
  const stepCount = Math.round((HIGHEST_PITCH_MIDI - LOWEST_PITCH_MIDI) / PITCH_STEP_SEMITONES);
  for (let step = 0; step <= stepCount; step++) {
    const pitch = LOWEST_PITCH_MIDI + step * PITCH_STEP_SEMITONES;
    const harmonics = [];
    for (let harmonic = 1; harmonic <= HARMONIC_COUNT; harmonic++) {
      const bin = (midiToHz(pitch) * harmonic) / binWidthHz;
      if (bin < BIN_COUNT - 1) {
        harmonics.push({ bin, weight: HARMONIC_DECAY ** (harmonic - 1) });
      }
    }
    candidates.push({ pitch, harmonics });
  }
  return candidates;
}

/**
 * 倍音の位置の山の高さに重みを掛けて足した値（倍音の和）が最も大きい候補を選びます。
 * 倍音の位置が成分の間に来る時は、隣の2成分の値を位置で按分します。
 * @param {Float64Array} peaks 周波数成分ごとの山の高さ。
 * @param {ReturnType<typeof pitchCandidates>} candidates 歌の高さの候補。
 * @returns {{pitch:number,salience:number}} 選んだ高さ（MIDI の音番号）と、その倍音の和。
 */
function strongestPitch(peaks, candidates) {
  let best = { pitch: candidates[0].pitch, salience: -1 };
  for (const { pitch, harmonics } of candidates) {
    let salience = 0;
    for (const { bin, weight } of harmonics) {
      const lowerBin = Math.floor(bin);
      const fraction = bin - lowerBin;
      salience += weight * (peaks[lowerBin] * (1 - fraction) + peaks[lowerBin + 1] * fraction);
    }
    if (salience > best.salience) {
      best = { pitch, salience };
    }
  }
  return best;
}

/**
 * 値の分位点（線形補間）を求めます。
 * @param {number[]} values 値の一覧（1件以上）。
 * @param {number} fraction 0〜1 の位置（0.5 で中央値）。
 * @returns {number} 分位点の値。
 */
function quantile(values, fraction) {
  const sorted = [...values].sort((first, second) => first - second);
  const position = (sorted.length - 1) * fraction;
  const lowerIndex = Math.floor(position);
  const upperIndex = Math.min(sorted.length - 1, lowerIndex + 1);
  return sorted[lowerIndex] + (sorted[upperIndex] - sorted[lowerIndex]) * (position - lowerIndex);
}

export { estimateVocalPitch };
