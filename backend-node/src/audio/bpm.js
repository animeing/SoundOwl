// 曲のテンポ（BPM）を音から推定する処理です。曲の登録で積まれる解析ジョブ（Step2、AudioWorker）が、
// 音量の解析に続けて analyzeBpm を呼び、結果を sound_link.bpm に保存します（保存は bpmMeasurement.js）。
// 流れ: ffmpeg で先頭最大2分を 11025 Hz モノラルにする → 短い区間ごとの周波数成分から打撃音の強さの列を作る
// → その列の周期（自己相関の山）を拍の間隔として BPM にする。拍の無い音源は null を返す。
import { execFile } from 'node:child_process';
import FFT from 'fft.js';

const SECONDS_PER_MINUTE = 60;
// 解析は 11025 Hz モノラルで行う。テンポを決める打撃音の立ち上がりはこの帯域で十分に捉えられ、
// 44.1 kHz ステレオのまま解析するより、ffmpeg の出力量と計算量がおよそ8分の1になる。
const ANALYSIS_SAMPLE_RATE = 11025;
// 曲の先頭から最大2分だけを解析する。テンポを決めるには十分な長さで、
// 長いライブ音源や作業用BGMでもメモリ（約5MB）と時間を一定に抑える。
const MAX_ANALYSIS_SECONDS = 120;
// ffmpeg が出力する f32le の1サンプルのバイト数。
const BYTES_PER_SAMPLE = 4;
// ffmpeg の出力を受け取る上限。2分 × 11025 Hz × 4 byte ≒ 5.3 MB に、余裕として 1.5 倍を見込む。
const MAX_PCM_BYTES = Math.ceil(MAX_ANALYSIS_SECONDS * ANALYSIS_SAMPLE_RATE * BYTES_PER_SAMPLE * 1.5);

// テンポとして選ぶ範囲。遅いバラード（60 前後）から速い曲（200 前後）までの一般的な曲を含め、両端に少し余裕を持たせた。
// 50 BPM より遅い拍は1拍が 1.2 秒を超え、多くの曲では倍の速さの刻みの方がはっきり聞こえるため、候補にしない。
const MIN_BPM = 50;
// 220 BPM より速い候補は1拍が約 0.27 秒（23 フレーム）を下回り、1フレームの誤差がテンポの 4% を超えるうえ、
// 多くは8分音符の刻みを拍と取り違えたものなので、候補にしない。範囲の外の曲は倍・半分のテンポとして読まれる。
const MAX_BPM = 220;
// 4拍が2回以上入らない短い音源（効果音など）ではテンポを決めない。
// 最も遅い MIN_BPM でも、2拍分（2.4 秒）の周期が解析範囲の半分（3 秒）に収まる長さにしている。
const MIN_ANALYSIS_SECONDS = 6;

// 周波数成分を求める区間（窓）の長さ。FFT（fft.js）は2のべき乗の長さでしか計算できないため、べきで指定する。
// 2^10 = 1024 サンプル（約 93 ms）で、低い音（約 11 Hz 刻み）まで分けつつ、打撃音の立ち上がりもぼかしすぎない。
const FRAME_SIZE_BITS = 10;
const FRAME_SIZE = 1 << FRAME_SIZE_BITS;
// 窓をずらす幅。窓の長さの 1/8（128 サンプル、約 11.6 ms）にして、窓を 7/8 ずつ重ねる。
// 窓の長さに連動させ、窓を変えても重なりの割合が変わらないようにしている。
const HOP_SIZE = FRAME_SIZE >> 3;
// 周波数成分の数（直流から上の半分。上半分は実数の入力では鏡写しになる）。
const BIN_COUNT = FRAME_SIZE >> 1;

// テンポ候補の重み。自己相関は倍・半分のテンポでも同じように山ができ、それだけでは区別できないため、
// テンポの対数（オクターブ）上の正規分布で、曲に多い 120 BPM 付近を優先する。
// librosa（音楽解析ライブラリ）のテンポ推定も、同じ形の重み（中心 120 BPM、幅 1 オクターブ）を使っている。
// 幅は合成曲の試験で、キックが1・3拍目の 150 BPM の曲を半分の 75 と読まない 0.6 オクターブにした。
// このため、およそ 85 BPM より遅い曲や 170 BPM より速い曲は、倍・半分のテンポとして読まれることがある。
const PRIOR_CENTER_BPM = 120;
const PRIOR_OCTAVE_WIDTH = 0.6;
// 周期性（自己相関を0ずらしの値で割ったもの）がこれより弱い音源（拍の無い環境音、雑音など）はテンポ無しとする。
const MIN_PERIODICITY = 0.1;
// ほぼ無音の音源はテンポ無しとする（-60 dBFS 相当）。
const MIN_RMS = 0.001;
// 拍の間隔を小数まで求め直す時に測る拍の数。長い周期で測るほど、1フレームの誤差の影響が小さくなる。
// 4拍分が解析範囲の半分に収まらない短い音源では2拍分で測る。
const REFINE_BEATS = 4;
const REFINE_BEATS_FOR_SHORT_AUDIO = 2;
// BPM は小数第1位まで返す。
const BPM_DECIMAL_SCALE = 10;

// 振幅を対数に近い尺度にする時の倍率。log(1 + 100 × 振幅) は、小さな音の変化も大きな音の変化も同じくらいに数える。
const LOG_COMPRESSION_GAIN = 100;
// メル尺度（人の音高の感じ方）の折れ目の周波数。これより低い音は周波数の差を、高い音は比を同じくらいに感じる。
const MEL_CORNER_HZ = 700;

// 拍の無い持続音を見分けるための帯域（FFT の周波数成分の番号の境目）。約 21 Hz〜5.5 kHz を1オクターブずつ7つに分ける。
// 鳴り続ける和音や単音でも、解析の窓と音の周期のずれでスペクトルにごく小さな揺れが規則正しく生じ、
// 自己相関は揺れの大きさで割るため、その揺れを拍と取り違える。そこで帯域ごとに約1秒より短い間の音量の揺れを測り、
// どの帯域も揺れていない音源は拍が無いとする。全体の音量ではなく帯域ごとに見るのは、大きな持続音（パッドなど）に
// 小さなドラムが重なった曲でも、キックやハイハットの帯域は大きく揺れるため。
const FLUCTUATION_BAND_EDGES = [2, 8, 16, 32, 64, 128, 256, BIN_COUNT];
// 最も大きい帯域よりこれ以上小さい帯域は、窓の漏れだけでできた揺れやすい値のため数えない。
const FLUCTUATION_BAND_RANGE_DB = 40;
// 帯域ごとの音量の揺れ（dB の二乗平均平方根）の最大がこれより小さい音源は、拍の無い持続音としてテンポ無しとする。
// 合成した和音・正弦波・のこぎり波は最大 0.9 dB 未満、拍のある曲はどれかの帯域が 4 dB 以上揺れる
// （-40 dB に下げた曲、tanh で 16 倍に潰した曲、大きな持続音に半分の音量のドラムを重ねた曲を含む）。
const MIN_BAND_FLUCTUATION_DB = 2;
// 音の無い帯域でも対数（dB）が有限になるよう、帯域のエネルギーに足すごく小さな値（-120 dB 相当）。
const BAND_ENERGY_FLOOR = 1e-12;
// 解析は同じプロセスで API と並んで動くため、この数のフレームごとに処理を譲り、
// 1曲の解析で HTTP や WebSocket の応答を止めない。
const FRAMES_PER_SLICE = 256;

/**
 * ffmpeg で音源を 11025 Hz モノラルの float PCM に変換し、テンポ（BPM）を推定します。
 * @param {string} filePath 解析対象の音声ファイルパス。
 * @param {{execFileImpl?: typeof import('node:child_process').execFile}} [options] ffmpeg 実行関数を差し替えるためのオプション。
 * @returns {Promise<{bpm:number|null}>} 推定した BPM（小数第1位まで）。拍の周期が見つからない音源は null。
 * ffmpeg が音声を読めない場合は reject します。
 */
function analyzeBpm(filePath, { execFileImpl = execFile } = {}) {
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
        let samples;
        try {
          samples = pcmFromBuffer(stdout);
        } catch (parseError) {
          reject(parseError);
          return;
        }
        estimateBpm(samples, ANALYSIS_SAMPLE_RATE).then((bpm) => resolve({ bpm }), reject);
      },
    );
  });
}

/**
 * ffmpeg の f32le 出力を Float32Array に変換します。端数のバイトは捨てます。
 * @param {Buffer} buffer ffmpeg の標準出力。
 * @returns {Float32Array} モノラルのサンプル列。
 */
function pcmFromBuffer(buffer) {
  const sampleCount = Math.floor(buffer.length / BYTES_PER_SAMPLE);
  const samples = new Float32Array(sampleCount);
  for (let sampleIndex = 0; sampleIndex < sampleCount; sampleIndex++) {
    samples[sampleIndex] = buffer.readFloatLE(sampleIndex * BYTES_PER_SAMPLE);
  }
  return samples;
}

/**
 * モノラルのサンプル列からテンポを推定します。
 * 短時間スペクトルの増加量（スペクトルフラックス）を打撃音の強さとして求め、その自己相関が
 * 最も強くなる周期を拍の間隔とします。候補には 120 BPM 付近を優先する重みを掛け、
 * 最後に4拍分（短い音源では2拍分）の周期で精度を上げます。
 * @param {Float32Array|number[]} samples -1〜1 のモノラルサンプル列。
 * @param {number} sampleRate サンプリング周波数。
 * @returns {Promise<number|null>} 推定した BPM（小数第1位まで）。短すぎる・無音・どの帯域も音量が揺れない持続音・拍の周期が弱い音源は null。
 */
async function estimateBpm(samples, sampleRate) {
  if (samples.length < sampleRate * MIN_ANALYSIS_SECONDS || rootMeanSquare(samples) < MIN_RMS) {
    return null;
  }
  const framesPerSecond = sampleRate / HOP_SIZE;
  const { envelope, bandFluctuation } = await onsetEnvelope(samples, sampleRate);
  const zeroLagCorrelation = autocorrelation(envelope, 0);
  if (zeroLagCorrelation === 0 || bandFluctuation < MIN_BAND_FLUCTUATION_DB) {
    return null;
  }
  const { lag, periodicity } = strongestBeatLag(envelope, zeroLagCorrelation, framesPerSecond);
  if (periodicity < MIN_PERIODICITY) {
    return null;
  }
  const bpm = lagToBpm(refineLag(envelope, lag), framesPerSecond);
  return Math.round(bpm * BPM_DECIMAL_SCALE) / BPM_DECIMAL_SCALE;
}

/**
 * 拍の間隔（フレーム数）を BPM にします。
 * @param {number} lag 拍の間隔（フレーム数、小数可）。
 * @param {number} framesPerSecond 1秒あたりのフレーム数。
 * @returns {number} BPM。
 */
function lagToBpm(lag, framesPerSecond) {
  return (SECONDS_PER_MINUTE * framesPerSecond) / lag;
}

/**
 * BPM を拍の間隔（フレーム数、小数を含む）にします。
 * @param {number} bpm テンポ。
 * @param {number} framesPerSecond 1秒あたりのフレーム数。
 * @returns {number} 拍の間隔（フレーム数）。
 */
function bpmToLag(bpm, framesPerSecond) {
  return (SECONDS_PER_MINUTE * framesPerSecond) / bpm;
}

/**
 * テンポ候補の重み（PRIOR_CENTER_BPM で 1、そこから1オクターブ離れるごとに小さくなる）を求めます。
 * @param {number} bpm テンポ候補。
 * @returns {number} 0〜1 の重み。
 */
function tempoPriorWeight(bpm) {
  const octavesFromCenter = Math.log2(bpm / PRIOR_CENTER_BPM);
  return Math.exp(-0.5 * (octavesFromCenter / PRIOR_OCTAVE_WIDTH) ** 2);
}

/**
 * MIN_BPM〜MAX_BPM の範囲で、周期性に重みを掛けた値が最も大きい拍の間隔を探します。
 * @param {Float32Array} envelope 打撃音の強さの列。
 * @param {number} zeroLagCorrelation ずらさない時の自己相関（周期性を割合にするための基準）。
 * @param {number} framesPerSecond 1秒あたりのフレーム数。
 * @returns {{lag:number,periodicity:number}} 選んだ拍の間隔（フレーム数）と、その周期性（重みを掛ける前）。
 */
function strongestBeatLag(envelope, zeroLagCorrelation, framesPerSecond) {
  const shortestLag = Math.floor(bpmToLag(MAX_BPM, framesPerSecond));
  const longestLag = Math.ceil(bpmToLag(MIN_BPM, framesPerSecond));
  let best = { lag: shortestLag, periodicity: 0, score: -Infinity };
  for (let lag = shortestLag; lag <= longestLag; lag++) {
    const periodicity = autocorrelation(envelope, lag) / zeroLagCorrelation;
    const score = periodicity * tempoPriorWeight(lagToBpm(lag, framesPerSecond));
    if (score > best.score) {
      best = { lag, periodicity, score };
    }
  }
  return { lag: best.lag, periodicity: best.periodicity };
}

/**
 * 整数の拍間隔を、4拍分（短い音源では2拍分）の周期の頂点から小数まで求め直します。
 * 長い周期で測るほど、1フレームの誤差が拍間隔に与える影響が小さくなります。
 * 解析する音源は MIN_ANALYSIS_SECONDS 以上あるため、最も遅い MIN_BPM でも2拍分は必ず収まります。
 * @param {Float32Array} envelope 打撃音の強さの列。
 * @param {number} lag 整数の拍間隔（フレーム数）。
 * @returns {number} 小数を含む拍間隔（フレーム数）。
 */
function refineLag(envelope, lag) {
  // 4拍分の周期の前後4フレームを探し、さらにその頂点の左右1フレームを使う。自己相関は列の半分より長くずらすと
  // 重なる部分が少なく不安定になるため、使う最も長いずらし幅が列の半分に収まる時だけ4拍分で測る。
  const longestLagUsed = lag * REFINE_BEATS + REFINE_BEATS + 1;
  const beats = longestLagUsed < envelope.length / 2 ? REFINE_BEATS : REFINE_BEATS_FOR_SHORT_AUDIO;
  const expectedPeakLag = lag * beats;
  let peakLag = expectedPeakLag;
  for (let candidateLag = expectedPeakLag - beats; candidateLag <= expectedPeakLag + beats; candidateLag++) {
    if (autocorrelation(envelope, candidateLag) > autocorrelation(envelope, peakLag)) {
      peakLag = candidateLag;
    }
  }
  // 頂点と左右の値を放物線で結び、頂点の位置を小数まで求める（ずれは左右半フレームまでに抑える）。
  const left = autocorrelation(envelope, peakLag - 1);
  const middle = autocorrelation(envelope, peakLag);
  const right = autocorrelation(envelope, peakLag + 1);
  const curvature = left - 2 * middle + right;
  const peakOffset = curvature < 0 ? (0.5 * (left - right)) / curvature : 0;
  return (peakLag + Math.max(-0.5, Math.min(0.5, peakOffset))) / beats;
}

/**
 * 打撃音の強さの列（オンセット包絡）と、帯域ごとの音量の揺れを求めます。
 * 打撃音の強さは、スペクトルフラックス（spectralFrames）から約1秒の移動平均を引いて負の値を0にし、全体の平均を引いたものです。
 * @param {Float32Array|number[]} samples モノラルのサンプル列。
 * @param {number} sampleRate サンプリング周波数。
 * @returns {Promise<{envelope:Float32Array,bandFluctuation:number}>} HOP_SIZE ごとの打撃音の強さと、帯域ごとの音量の揺れの最大（dB）。
 */
async function onsetEnvelope(samples, sampleRate) {
  const { spectralFlux, bandLevels } = await spectralFrames(samples, sampleRate);
  // 前後約0.5秒（合わせて約1秒）の平均を取る半径（フレーム数）。
  const averageRadius = Math.round(sampleRate / HOP_SIZE / 2);
  const bandFluctuation = largestBandFluctuation(bandLevels, averageRadius);

  // 曲の盛り上がりのようなゆっくりした変化を除き、平均より強い瞬間（打撃音）だけを残す。
  const localAverages = movingAverages(spectralFlux, averageRadius);
  const envelope = new Float32Array(spectralFlux.length);
  for (let frameIndex = 0; frameIndex < spectralFlux.length; frameIndex++) {
    envelope[frameIndex] = Math.max(0, spectralFlux[frameIndex] - localAverages[frameIndex]);
  }
  // 全体の平均を引いておく。正の値だけの列のままでは、周期と無関係な雑音でも自己相関が大きくなる。
  subtractMean(envelope);
  return { envelope, bandFluctuation };
}

/**
 * 窓をずらしながら各フレームの周波数成分を求め、スペクトルフラックスと帯域ごとの音量を返します。
 * スペクトルフラックスは、各周波数の対数振幅が前のフレームより増えた分を、メル尺度の重みを付けて合計した値です。
 * @param {Float32Array|number[]} samples モノラルのサンプル列（FRAME_SIZE 以上）。
 * @param {number} sampleRate サンプリング周波数。
 * @returns {Promise<{spectralFlux:Float32Array,bandLevels:Float32Array[]}>} フレームごとのスペクトルフラックスと、帯域ごとの音量（dB）の列。
 */
async function spectralFrames(samples, sampleRate) {
  const frameCount = Math.floor((samples.length - FRAME_SIZE) / HOP_SIZE) + 1;
  const window = hannWindow(FRAME_SIZE);
  const binWeights = melBinWeights(sampleRate);
  const bandOfBin = bandIndexOfBins();
  const bandCount = FLUCTUATION_BAND_EDGES.length - 1;
  // 周波数成分は npm の fft.js（基数4の FFT）で求める。入力が実数だけなので、左半分だけを計算する realTransform を使う。
  const fft = new FFT(FRAME_SIZE);
  const frame = new Float64Array(FRAME_SIZE);
  const spectrum = fft.createComplexArray();
  let previousLogMagnitudes = new Float64Array(BIN_COUNT);
  let currentLogMagnitudes = new Float64Array(BIN_COUNT);
  const bandEnergy = new Float64Array(bandCount);
  const spectralFlux = new Float32Array(frameCount);
  const bandLevels = Array.from({ length: bandCount }, () => new Float32Array(frameCount));

  for (let frameIndex = 0; frameIndex < frameCount; frameIndex++) {
    if (frameIndex % FRAMES_PER_SLICE === FRAMES_PER_SLICE - 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    loadWindowedFrame(samples, frameIndex * HOP_SIZE, window, frame);
    fft.realTransform(spectrum, frame);
    bandEnergy.fill(0);
    let weightedIncreaseSum = 0;
    for (let bin = 1; bin < BIN_COUNT; bin++) {
      // fft.js の出力は実部と虚部を交互に並べた列（bin 番目の実部が 2*bin、虚部が 2*bin+1）。
      const magnitude = Math.hypot(spectrum[2 * bin], spectrum[2 * bin + 1]);
      currentLogMagnitudes[bin] = Math.log1p(LOG_COMPRESSION_GAIN * magnitude);
      const increase = currentLogMagnitudes[bin] - previousLogMagnitudes[bin];
      if (frameIndex > 0 && increase > 0) {
        weightedIncreaseSum += increase * binWeights[bin];
      }
      if (bandOfBin[bin] >= 0) {
        bandEnergy[bandOfBin[bin]] += magnitude * magnitude;
      }
    }
    spectralFlux[frameIndex] = weightedIncreaseSum;
    for (let band = 0; band < bandCount; band++) {
      bandLevels[band][frameIndex] = 10 * Math.log10(bandEnergy[band] + BAND_ENERGY_FLOOR);
    }
    [previousLogMagnitudes, currentLogMagnitudes] = [currentLogMagnitudes, previousLogMagnitudes];
  }
  return { spectralFlux, bandLevels };
}

/**
 * サンプル列の offset から FRAME_SIZE 分に窓関数を掛け、FFT の入力に入れます。
 * @param {Float32Array|number[]} samples モノラルのサンプル列。
 * @param {number} offset 窓の先頭のサンプル位置。
 * @param {Float64Array} window 窓関数。
 * @param {Float64Array} frame FFT に渡す長さ FRAME_SIZE の実数の列（書き換える）。
 */
function loadWindowedFrame(samples, offset, window, frame) {
  for (let positionInFrame = 0; positionInFrame < FRAME_SIZE; positionInFrame++) {
    frame[positionInFrame] = samples[offset + positionInFrame] * window[positionInFrame];
  }
}

/**
 * ハン窓を作ります。窓の両端を0に近づけ、区間の切れ目で生じる偽の周波数成分を抑えます。
 * @param {number} size 窓の長さ。
 * @returns {Float64Array} 0〜1 の窓関数。
 */
function hannWindow(size) {
  const window = new Float64Array(size);
  for (let positionInFrame = 0; positionInFrame < size; positionInFrame++) {
    window[positionInFrame] = 0.5 - 0.5 * Math.cos((2 * Math.PI * positionInFrame) / size);
  }
  return window;
}

/**
 * 周波数成分ごとの重みを作ります。等間隔の FFT の各成分をそのまま足すと成分の多い高音域（ハイハットなど）が支配するため、
 * メル尺度の幅で重み付けし、低音・中音域の打撃音（キック・スネア）も同じくらい効くようにします。
 * @param {number} sampleRate サンプリング周波数。
 * @returns {Float64Array} 周波数成分の番号ごとの重み（直流の0番は使わない）。
 */
function melBinWeights(sampleRate) {
  const weights = new Float64Array(BIN_COUNT);
  for (let bin = 1; bin < BIN_COUNT; bin++) {
    const frequencyHz = (bin * sampleRate) / FRAME_SIZE;
    weights[bin] = 1 / (MEL_CORNER_HZ + frequencyHz);
  }
  return weights;
}

/**
 * 周波数成分の番号から、音量の揺れを測る帯域の番号を引く表を作ります。どの帯域にも入らない成分は -1 です。
 * @returns {Int8Array} 周波数成分の番号ごとの帯域の番号。
 */
function bandIndexOfBins() {
  const bandOfBin = new Int8Array(BIN_COUNT).fill(-1);
  for (let band = 0; band < FLUCTUATION_BAND_EDGES.length - 1; band++) {
    bandOfBin.fill(band, FLUCTUATION_BAND_EDGES[band], FLUCTUATION_BAND_EDGES[band + 1]);
  }
  return bandOfBin;
}

/**
 * 帯域ごとの短い音量の揺れのうち、最も大きいものを返します。最も大きい帯域より FLUCTUATION_BAND_RANGE_DB 以上小さい帯域は数えません。
 * @param {Float32Array[]} bandLevels 帯域ごとの音量（dB）の列。
 * @param {number} averageRadius 平均を取る前後のフレーム数。
 * @returns {number} 揺れの最大（dB）。
 */
function largestBandFluctuation(bandLevels, averageRadius) {
  const bandMeans = bandLevels.map((levels) => levels.reduce((levelSum, level) => levelSum + level, 0) / levels.length);
  const loudestBandMean = Math.max(...bandMeans);
  let largestFluctuation = 0;
  bandLevels.forEach((levels, band) => {
    if (bandMeans[band] >= loudestBandMean - FLUCTUATION_BAND_RANGE_DB) {
      largestFluctuation = Math.max(largestFluctuation, shortTermFluctuation(levels, averageRadius));
    }
  });
  return largestFluctuation;
}

/**
 * フレームごとの値の各位置について、前後 radius 個（列の端では収まる分だけ）の平均を求めます。
 * 平均を取る範囲を1つずつずらしながら、入る値を足し、出る値を引いて合計を保ちます。
 * @param {Float32Array} frameSeries フレームごとに並んだ値の列（打撃音の強さ、1つの帯域の音量 dB）。
 * @param {number} radius 平均を取る前後の個数。
 * @returns {Float64Array} 各位置の移動平均。
 */
function movingAverages(frameSeries, radius) {
  const averages = new Float64Array(frameSeries.length);
  let rangeSum = 0;
  let rangeStart = 0;
  let rangeEnd = 0;
  for (let center = 0; center < frameSeries.length; center++) {
    while (rangeEnd < frameSeries.length && rangeEnd <= center + radius) {
      rangeSum += frameSeries[rangeEnd];
      rangeEnd++;
    }
    while (rangeStart < center - radius) {
      rangeSum -= frameSeries[rangeStart];
      rangeStart++;
    }
    averages[center] = rangeSum / (rangeEnd - rangeStart);
  }
  return averages;
}

/**
 * 1つの帯域の音量について、前後 radius 個の平均との差の二乗平均平方根を求めます。ゆっくりした変化は平均に含まれ、短い揺れだけが残ります。
 * @param {Float32Array} bandLevelsDb 1つの帯域のフレームごとの音量（dB）。
 * @param {number} radius 平均を取る前後の個数。
 * @returns {number} 短い揺れの大きさ。
 */
function shortTermFluctuation(bandLevelsDb, radius) {
  const averages = movingAverages(bandLevelsDb, radius);
  let squaredDifferenceSum = 0;
  for (let position = 0; position < bandLevelsDb.length; position++) {
    const difference = bandLevelsDb[position] - averages[position];
    squaredDifferenceSum += difference * difference;
  }
  return Math.sqrt(squaredDifferenceSum / bandLevelsDb.length);
}

/**
 * 打撃音の強さの列から、全体の平均をその場で引きます。
 * @param {Float32Array} envelope 打撃音の強さの列（オンセット包絡）。
 */
function subtractMean(envelope) {
  let strengthSum = 0;
  for (let position = 0; position < envelope.length; position++) {
    strengthSum += envelope[position];
  }
  const mean = strengthSum / envelope.length;
  for (let position = 0; position < envelope.length; position++) {
    envelope[position] -= mean;
  }
}

/**
 * 打撃音の強さの列の自己相関（lag だけずらした列との積の平均）を求めます。呼び出し側は lag を列の長さ未満にします。
 * @param {Float32Array} envelope 打撃音の強さの列（オンセット包絡）。
 * @param {number} lag ずらすフレーム数。
 * @returns {number} 自己相関の値。
 */
function autocorrelation(envelope, lag) {
  let productSum = 0;
  const overlapLength = envelope.length - lag;
  for (let position = 0; position < overlapLength; position++) {
    productSum += envelope[position] * envelope[position + lag];
  }
  return productSum / overlapLength;
}

/**
 * サンプル列の二乗平均平方根（RMS、音の大きさの目安）を求めます。
 * @param {Float32Array|number[]} samples サンプル列。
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
  analyzeBpm,
  estimateBpm,
  pcmFromBuffer,
  refineLag,
};
