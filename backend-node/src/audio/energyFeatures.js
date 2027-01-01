// 曲の音の詰まり具合・勢いの変化・明るさを、音の強さから推定する処理です（学習済みのモデルは使いません）。
// 曲の登録で積まれる解析ジョブ（Step2、AudioWorker）が、調と歌の高さに続けて analyzeEnergyFeatures を呼び、
// 結果を sound_link.onset_rate・loudness_range・brightness に保存します（保存は services/energyFeatureMeasurement.js）。
// どれも次に再生する曲のおすすめで、BPM・調・歌の高さと並べて使う特徴量です。
// - 音の詰まり具合（onsetRate）: 1秒あたりの打撃音（音の鳴り始め）の数。同じ BPM でも、細かく刻む曲ほど大きい。
// - 勢いの変化（loudnessRange）: 曲の中の音量の幅（EBU R128 のラウドネスレンジ、LU）。静かな所と盛り上がる所の差が大きい曲ほど大きい。
// - 明るさ（brightness）: 振幅のうち 1500 Hz より高い音の割合（0〜1）。こもった曲ほど小さく、派手な曲ほど大きい。
import { execFile } from 'node:child_process';
import FFT from 'fft.js';
import { pcmFromBuffer } from './bpm.js';
import { LOG_COMPRESSION_GAIN, binMagnitude, hannWindow, yieldEverySlice } from './spectrum.js';

// 打撃音と明るさは 22050 Hz で解析する。シンバルやハイハットの音（〜11 kHz）まで明るさに入る。
const ANALYSIS_SAMPLE_RATE = 22050;
// 曲の先頭から最大2分だけを解析する（bpm.js・pitchFeatures.js と同じ）。PCM は約 10.6 MB に収まる。
// 勢いの変化だけは、曲の後半の盛り上がりも入るよう、ffmpeg で曲全体を測る（下の analyzeLoudnessRange）。
const MAX_ANALYSIS_SECONDS = 120;
const BYTES_PER_SAMPLE = 4;
// ffmpeg の出力を受け取る上限は、指定した長さの PCM に余裕として 1.5 倍を掛けた大きさ（bpm.js と同じ）。
const MAX_PCM_BYTES = Math.ceil(MAX_ANALYSIS_SECONDS * ANALYSIS_SAMPLE_RATE * BYTES_PER_SAMPLE * 1.5);
// これより短い音源（効果音など）はどの値も、先頭2分がほぼ無音（-60 dBFS 相当）の音源は打撃音の数と明るさを決めない（bpm.js と同じ）。
const MIN_ANALYSIS_SECONDS = 6;
const MIN_RMS = 0.001;
// 曲全体の音量（EBU R128 の積分ラウドネス）がこれ以下の曲は、ほぼ無音として音量の幅を決めない（MIN_RMS の -60 dBFS に合わせる）。
// ffmpeg は無音の曲に -70.0 LUFS と LRA 0.0 を出すため、そのままでは「幅 0」として保存してしまう。
const MIN_INTEGRATED_LUFS = -60;
// 打撃音を探す前に、曲の音の大きさ（RMS）をこの値（約 -30 dBFS）にそろえる。対数振幅の増え方は音の大きさで変わるため、
// そろえないと同じ曲でも小さく録音した方が少なく数える（讃美歌で -10 dB ごとに約1割減った）。
// 値は GuitarSet 360 曲で 0.1・0.05・0.03 を比べ、順位相関の最も高い 0.03 にした（0.701・0.715・0.729。そろえない時は 0.718）。
const ONSET_REFERENCE_RMS = 0.03;
// ebur128 の結果は ffmpeg の標準エラーの最後に出る。その前に入力のタグ（長い歌詞など）も出るため、execFile の既定（1 MiB）より大きく受け取る。
const MAX_LOG_BYTES = 8 * 1024 * 1024;

// 周波数成分を求める窓は 1024 サンプル（約 46 ミリ秒）、ずらす幅は 256 サンプル（約 11.6 ミリ秒）。
const FRAME_SIZE_BITS = 10;
const FRAME_SIZE = 1 << FRAME_SIZE_BITS;
const BIN_COUNT = FRAME_SIZE >> 1;
const HOP_SIZE = FRAME_SIZE >> 2;
// 打撃音を探す周波数の帯。30 Hz から半音（12 分の 1 オクターブ）ずつの帯に周波数成分を集め、帯ごとの対数振幅の増え方を見る。
// 低い音ほど細かく、高い音ほど粗く分けることで、高い倍音の多い楽器だけに強く反応しないようにする。
const ONSET_BAND_MIN_HZ = 30;
const BANDS_PER_OCTAVE = 12;
// 増え方は、2 フレーム（約 23 ミリ秒）前の、同じ帯と隣の帯の大きい方と比べる（SuperFlux、Böck と Widmer 2013）。
// ビブラートのように隣の帯へ音が動いただけの所を、鳴り始めに数えないため。
const ONSET_LAG_FRAMES = 2;
// 打撃音として数える山は、前後 PEAK_RADIUS_FRAMES（約 58 ミリ秒）の中で最も強く、前後 AVERAGE_RADIUS_FRAMES（約 105 ミリ秒）の平均より、
// 曲全体の増え方の上位 5% の値の THRESHOLD_RATIO 倍（MIN_THRESHOLD 以上）強い瞬間。山と山の間は PEAK_RADIUS_FRAMES より空く。
// 値は、音の鳴り始めの時刻の注釈がある GuitarSet 360 曲で、注釈の数との順位相関が最も高くなる組み合わせを選んだ（音の大きさをそろえた後で 0.73）。
// ドラムを含む全楽器の曲（Slakh2100 の151曲、MIDI の音の数が正解）でも順位相関 0.72。ただし音が重なる分、実際より少なく数え、
// 1秒に7回以上鳴る曲では約半分になる。THRESHOLD_RATIO を下げると実際の数に近づくが順位相関が下がる（0.2 で 0.68）ため、曲どうしの順番を優先した。
const PEAK_RADIUS_FRAMES = 5;
const AVERAGE_RADIUS_FRAMES = 9;
const THRESHOLD_PERCENTILE = 0.95;
const THRESHOLD_RATIO = 0.3;
// 上の差の最小。ずっと同じ音が鳴るだけの曲では増え方の上位 5% も小さく（合成の正弦波で 0.1 ほど）、わずかな揺れを打撃音と数えてしまうため。
// 評価に使った録音（GuitarSet・カンドンベ・讃美歌）では上位 5% の値の 0.3 倍が 3.0 以上あり、この最小は効かない。
const MIN_THRESHOLD = 2;
// 明るさの境目。振幅（周波数成分の大きさ）のうち、これより高い周波数の割合を明るさとする（MIRtoolbox の brightness と同じ 1500 Hz）。
// 振幅の2乗（エネルギー）で割合を取ると、低音のエネルギーが大き過ぎて多くの曲が 0.01〜0.1 に固まるため、振幅で取る。
const BRIGHTNESS_CUTOFF_HZ = 1500;
// 直流（0 Hz）に近い成分は音として聞こえないので、明るさの分母にも打撃音の帯にも入れない。
const MIN_AUDIBLE_HZ = 20;

/**
 * 音の強さから求める曲の特徴量。決められない値は null。
 * @typedef {object} EnergyFeatures
 * @property {number|null} onsetRate 1秒あたりの打撃音の数（小数第2位まで）。
 * @property {number|null} loudnessRange 曲の中の音量の幅（LU、小数第1位まで）。
 * @property {number|null} brightness 振幅のうち 1500 Hz より高い音の割合（0〜1、小数第3位まで）。
 */

/**
 * ffmpeg で音源の先頭最大2分を 22050 Hz モノラルにして打撃音の数と明るさを求め、続けて曲全体の音量の幅を求めます。
 * 6秒未満の音源は、音量の幅も測らずにすべて null を返します。先頭2分が無音でも、音量の幅は曲全体で測ります
 * （長い無音の後に演奏が始まる曲では、打撃音の数と明るさだけが null になる）。
 * @param {string} filePath 解析対象の音声ファイルパス。
 * @param {{execFileImpl?: typeof import('node:child_process').execFile}} [options] ffmpeg 実行関数を差し替えるためのオプション。
 * @returns {Promise<EnergyFeatures>} 音の詰まり具合・勢いの変化・明るさ。ffmpeg が音声を読めない場合は reject します。
 */
async function analyzeEnergyFeatures(filePath, { execFileImpl = execFile } = {}) {
  const samples = await decodeMono(filePath, execFileImpl);
  // 先頭2分が6秒より短いなら、曲全体も6秒より短い。
  if (samples.length < ANALYSIS_SAMPLE_RATE * MIN_ANALYSIS_SECONDS) {
    return { onsetRate: null, loudnessRange: null, brightness: null };
  }
  const { onsetRate, brightness } = await estimateOnsetRateAndBrightness(samples, ANALYSIS_SAMPLE_RATE);
  return { onsetRate, loudnessRange: await analyzeLoudnessRange(filePath, { execFileImpl }), brightness };
}

/**
 * ffmpeg で音源の先頭最大2分を 22050 Hz モノラルの float PCM にします。
 * @param {string} filePath 音声ファイルのパス。
 * @param {typeof import('node:child_process').execFile} execFileImpl ffmpeg 実行関数。
 * @returns {Promise<Float32Array>} -1〜1 のサンプル列。ffmpeg が音声を読めない場合は reject します。
 */
function decodeMono(filePath, execFileImpl) {
  return new Promise((resolve, reject) => {
    execFileImpl(
      'ffmpeg',
      ['-v', 'error', '-nostdin', '-i', filePath, '-vn', '-t', String(MAX_ANALYSIS_SECONDS),
        '-ac', '1', '-ar', String(ANALYSIS_SAMPLE_RATE), '-f', 'f32le', '-'],
      { encoding: 'buffer', maxBuffer: MAX_PCM_BYTES },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(String(stderr || '').trim() || error.message));
          return;
        }
        try {
          resolve(pcmFromBuffer(stdout));
        } catch (parseError) {
          reject(parseError);
        }
      },
    );
  });
}

/**
 * ffmpeg の ebur128 で曲全体のラウドネスレンジ（EBU R128 の LRA）を測ります。
 * 3秒ずつの音量の並びから、ほぼ無音の所と特に静かな所を除き、静かな側 10% と大きな側 5% を外した幅です。
 * @param {string} filePath 音声ファイルのパス。
 * @param {{execFileImpl?: typeof import('node:child_process').execFile}} [options] ffmpeg 実行関数を差し替えるためのオプション。
 * @returns {Promise<number|null>} 音量の幅（LU、小数第1位まで）。曲全体がほぼ無音（-60 LUFS 以下）、または ffmpeg の出力に値が無ければ null。
 * ffmpeg が失敗した場合は reject します。
 */
function analyzeLoudnessRange(filePath, { execFileImpl = execFile } = {}) {
  return new Promise((resolve, reject) => {
    execFileImpl(
      'ffmpeg',
      ['-nostdin', '-hide_banner', '-nostats', '-i', filePath, '-vn', '-af', 'ebur128=framelog=quiet', '-f', 'null', '-'],
      { maxBuffer: MAX_LOG_BYTES },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(String(stderr || '').trim() || error.message));
          return;
        }
        resolve(parseLoudnessRangeSummary(stderr));
      },
    );
  });
}

/**
 * ffmpeg の ebur128 が最後に標準エラーへ書く Summary から、音量の幅を読みます。
 * Summary の「I: -17.5 LUFS」（曲全体の音量）と「LRA: 4.2 LU」を使います。Summary より前に入力のタグ（コメントなど、
 * 誰でも書ける文字列）も出るので、最後の Summary から後だけを読みます。
 * @param {string|Buffer|null|undefined} stderr ffmpeg の標準エラー。
 * @returns {number|null} 音量の幅（LU、小数第1位まで）。Summary・I・LRA のどれかが無い、または曲全体がほぼ無音（-60 LUFS 以下）なら null。
 */
function parseLoudnessRangeSummary(stderr) {
  const text = String(stderr || '');
  const summaryStart = text.lastIndexOf('Summary:');
  if (summaryStart < 0) {
    return null;
  }
  const summary = text.slice(summaryStart);
  const integrated = summary.match(/I:\s+(-?[\d.]+)\s+LUFS/);
  const range = summary.match(/LRA:\s+([\d.]+)\s+LU/);
  if (!integrated || !range || Number(integrated[1]) <= MIN_INTEGRATED_LUFS) {
    return null;
  }
  return Math.round(Number(range[1]) * 10) / 10;
}

/**
 * モノラルのサンプル列から、1秒あたりの打撃音の数と明るさを求めます。
 * @param {Float32Array} samples -1〜1 のサンプル列。
 * @param {number} sampleRate サンプリング周波数。
 * @returns {Promise<{onsetRate:number|null,brightness:number|null}>} 打撃音の数（小数第2位まで）と明るさ（小数第3位まで）。
 * 短すぎる・無音の音源はどちらも null。
 */
async function estimateOnsetRateAndBrightness(samples, sampleRate) {
  const rms = samples.length < sampleRate * MIN_ANALYSIS_SECONDS ? 0 : rootMeanSquare(samples);
  if (rms < MIN_RMS) {
    return { onsetRate: null, brightness: null };
  }
  // 明るさは割合なので、音の大きさをそろえても変わらない。
  const { flux, highMagnitude, audibleMagnitude } = await spectralFluxAndMagnitude(samples, sampleRate, ONSET_REFERENCE_RMS / rms);
  const onsets = countOnsets(flux);
  return {
    onsetRate: Math.round((onsets / (samples.length / sampleRate)) * 100) / 100,
    brightness: Math.round((highMagnitude / audibleMagnitude) * 1000) / 1000,
  };
}

/**
 * 窓をずらしながら周波数成分を求め、フレームごとの打撃音の強さ（帯ごとの対数振幅が増えた分の合計）と、
 * 曲全体の高い音（1500 Hz 以上）と聞こえる音（20 Hz 以上）の振幅の合計を返します。
 * @param {Float32Array} samples サンプル列（FRAME_SIZE 以上）。
 * @param {number} sampleRate サンプリング周波数。
 * @param {number} gain サンプルに掛ける倍率（曲の RMS を ONSET_REFERENCE_RMS にそろえる）。
 * @returns {Promise<{flux:Float64Array,highMagnitude:number,audibleMagnitude:number}>} フレームごとの打撃音の強さと、振幅の合計。
 */
async function spectralFluxAndMagnitude(samples, sampleRate, gain) {
  const frameCount = Math.floor((samples.length - FRAME_SIZE) / HOP_SIZE) + 1;
  const window = hannWindow(FRAME_SIZE);
  const fft = new FFT(FRAME_SIZE);
  const frame = new Float64Array(FRAME_SIZE);
  const spectrum = fft.createComplexArray();
  const { bandOfBin, bandCount } = onsetBands(sampleRate);
  // 比べるのは ONSET_LAG_FRAMES 前のフレームだけなので、帯ごとの対数振幅はその分だけ持つ。
  const recentLevels = Array.from({ length: ONSET_LAG_FRAMES + 1 }, () => new Float64Array(bandCount));
  const flux = new Float64Array(frameCount);
  const cutoffBin = Math.ceil((BRIGHTNESS_CUTOFF_HZ * FRAME_SIZE) / sampleRate);
  const audibleBin = Math.ceil((MIN_AUDIBLE_HZ * FRAME_SIZE) / sampleRate);
  let highMagnitude = 0;
  let audibleMagnitude = 0;
  for (let frameIndex = 0; frameIndex < frameCount; frameIndex++) {
    await yieldEverySlice(frameIndex);
    const offset = frameIndex * HOP_SIZE;
    for (let position = 0; position < FRAME_SIZE; position++) {
      frame[position] = samples[offset + position] * gain * window[position];
    }
    fft.realTransform(spectrum, frame);
    const levels = recentLevels[frameIndex % recentLevels.length];
    levels.fill(0);
    for (let bin = audibleBin; bin < BIN_COUNT; bin++) {
      const magnitude = binMagnitude(spectrum, bin);
      audibleMagnitude += magnitude;
      if (bin >= cutoffBin) {
        highMagnitude += magnitude;
      }
      if (bandOfBin[bin] >= 0) {
        levels[bandOfBin[bin]] += magnitude;
      }
    }
    for (let band = 0; band < bandCount; band++) {
      levels[band] = Math.log1p(LOG_COMPRESSION_GAIN * levels[band]);
    }
    if (frameIndex >= ONSET_LAG_FRAMES) {
      flux[frameIndex] = superFlux(levels, recentLevels[(frameIndex - ONSET_LAG_FRAMES) % recentLevels.length]);
    }
  }
  return { flux, highMagnitude, audibleMagnitude };
}

/**
 * 周波数成分の番号ごとに、打撃音を探す帯（30 Hz から半音ずつ）の番号を決めます。30 Hz より低い成分は -1（使わない）。
 * @param {number} sampleRate サンプリング周波数。
 * @returns {{bandOfBin:Int32Array,bandCount:number}} 成分ごとの帯の番号と、帯の数。
 */
function onsetBands(sampleRate) {
  const bandOfBin = new Int32Array(BIN_COUNT).fill(-1);
  let bandCount = 0;
  for (let bin = 1; bin < BIN_COUNT; bin++) {
    const hz = (bin * sampleRate) / FRAME_SIZE;
    if (hz >= ONSET_BAND_MIN_HZ) {
      bandOfBin[bin] = Math.floor(BANDS_PER_OCTAVE * Math.log2(hz / ONSET_BAND_MIN_HZ));
      bandCount = bandOfBin[bin] + 1;
    }
  }
  return { bandOfBin, bandCount };
}

/**
 * 帯ごとの対数振幅が、前のフレームの同じ帯と隣の帯の大きい方より増えた分を合計します（SuperFlux）。
 * @param {Float64Array} levels 今のフレームの帯ごとの対数振幅。
 * @param {Float64Array} previousLevels 比べるフレーム（ONSET_LAG_FRAMES 前）の帯ごとの対数振幅。
 * @returns {number} 増えた分の合計。
 */
function superFlux(levels, previousLevels) {
  let increase = 0;
  for (let band = 0; band < levels.length; band++) {
    const lower = band > 0 ? previousLevels[band - 1] : 0;
    const upper = band < levels.length - 1 ? previousLevels[band + 1] : 0;
    increase += Math.max(0, levels[band] - Math.max(previousLevels[band], lower, upper));
  }
  return increase;
}

/**
 * 打撃音の強さの山のうち、打撃音とみなすものを数えます。
 * 山は、前後 PEAK_RADIUS_FRAMES で最も強く（同じ強さが続く時は最初のフレーム）、前後 AVERAGE_RADIUS_FRAMES の平均より、
 * 曲全体の上位 5% の値の THRESHOLD_RATIO 倍（MIN_THRESHOLD より小さければ MIN_THRESHOLD）以上強いものです。
 * @param {Float64Array} flux フレームごとの打撃音の強さ。
 * @returns {number} 打撃音の数。
 */
function countOnsets(flux) {
  const sorted = Float64Array.from(flux).sort();
  const delta = Math.max(MIN_THRESHOLD, sorted[Math.floor(flux.length * THRESHOLD_PERCENTILE)] * THRESHOLD_RATIO);
  const prefix = new Float64Array(flux.length + 1);
  for (let frameIndex = 0; frameIndex < flux.length; frameIndex++) {
    prefix[frameIndex + 1] = prefix[frameIndex] + flux[frameIndex];
  }
  let count = 0;
  for (let frameIndex = 0; frameIndex < flux.length; frameIndex++) {
    if (!isLocalMaximum(flux, frameIndex)) {
      continue;
    }
    const start = Math.max(0, frameIndex - AVERAGE_RADIUS_FRAMES);
    const end = Math.min(flux.length, frameIndex + AVERAGE_RADIUS_FRAMES + 1);
    if (flux[frameIndex] >= (prefix[end] - prefix[start]) / (end - start) + delta) {
      count += 1;
    }
  }
  return count;
}

/**
 * flux[frameIndex] が前後 PEAK_RADIUS_FRAMES の中で最も強いか（同じ強さが前にあれば、前の方を山とする）を返します。
 * @param {Float64Array} flux フレームごとの打撃音の強さ。
 * @param {number} frameIndex 調べるフレーム。
 * @returns {boolean} 山なら true。0（増えていない）は山にしない。
 */
function isLocalMaximum(flux, frameIndex) {
  const value = flux[frameIndex];
  if (value <= 0) {
    return false;
  }
  for (let neighbor = Math.max(0, frameIndex - PEAK_RADIUS_FRAMES); neighbor < frameIndex; neighbor++) {
    if (flux[neighbor] >= value) {
      return false;
    }
  }
  for (let neighbor = frameIndex + 1; neighbor <= Math.min(flux.length - 1, frameIndex + PEAK_RADIUS_FRAMES); neighbor++) {
    if (flux[neighbor] > value) {
      return false;
    }
  }
  return true;
}

/**
 * サンプル列の二乗平均平方根（RMS、音の大きさの目安）を求めます。
 * @param {Float32Array} samples サンプル列（1件以上）。
 * @returns {number} RMS。
 */
function rootMeanSquare(samples) {
  let squaredSampleSum = 0;
  for (let sampleIndex = 0; sampleIndex < samples.length; sampleIndex++) {
    squaredSampleSum += samples[sampleIndex] * samples[sampleIndex];
  }
  return Math.sqrt(squaredSampleSum / samples.length);
}

export {
  ANALYSIS_SAMPLE_RATE,
  MAX_ANALYSIS_SECONDS,
  analyzeEnergyFeatures,
  analyzeLoudnessRange,
  countOnsets,
  estimateOnsetRateAndBrightness,
  parseLoudnessRangeSummary,
};
