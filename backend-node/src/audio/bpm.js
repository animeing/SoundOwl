import { execFile } from 'node:child_process';

// 解析は 11025 Hz モノラルで行う。テンポを決める打撃音の立ち上がりはこの帯域で十分に捉えられ、
// 44.1 kHz ステレオのまま解析するより、ffmpeg の出力量と計算量がおよそ8分の1になる。
const ANALYSIS_SAMPLE_RATE = 11025;
// 曲の先頭から最大2分だけを解析する。テンポを決めるには十分な長さで、
// 長いライブ音源や作業用BGMでもメモリ（約5MB）と時間を一定に抑える。
const MAX_ANALYSIS_SECONDS = 120;
// 4拍が2回以上入らない短い音源（効果音など）ではテンポを決めない。
const MIN_ANALYSIS_SECONDS = 6;
const FRAME_SIZE = 1024;
const HOP_SIZE = 128;
const MIN_BPM = 50;
const MAX_BPM = 220;
// テンポ候補の重み。倍・半分のテンポは自己相関では区別しづらいため、
// 曲に多い 120 BPM 付近を中心に、0.6 オクターブの幅で優先する（結果はおおむね 85〜170 BPM に入る）。
const PRIOR_CENTER_BPM = 120;
const PRIOR_OCTAVE_WIDTH = 0.6;
// 周期性がこれより弱い音源（持続音、拍の無い環境音、雑音など）はテンポ無しとする。
const MIN_PERIODICITY = 0.1;
// ほぼ無音の音源はテンポ無しとする（-60 dBFS 相当）。
const MIN_RMS = 0.001;
// 拍の無い持続音を見分けるための帯域（FFT のビン番号の境目）。約 21 Hz〜5.5 kHz を1オクターブずつ7つに分ける。
// 鳴り続ける和音や単音でも、解析の窓と音の周期のずれでスペクトルにごく小さな揺れが規則正しく生じ、
// 自己相関は揺れの大きさで割るため、その揺れを拍と取り違える。そこで帯域ごとに約1秒より短い間の音量の揺れを測り、
// どの帯域も揺れていない音源は拍が無いとする。全体の音量ではなく帯域ごとに見るのは、大きな持続音（パッドなど）に
// 小さなドラムが重なった曲でも、キックやハイハットの帯域は大きく揺れるため。
const FLUCTUATION_BAND_EDGES = [2, 8, 16, 32, 64, 128, 256, 512];
// 最も大きい帯域よりこれ以上小さい帯域は、窓の漏れだけでできた揺れやすい値のため数えない。
const FLUCTUATION_BAND_RANGE_DB = 40;
// 帯域ごとの音量の揺れ（dB の二乗平均平方根）の最大がこれより小さい音源は、拍の無い持続音としてテンポ無しとする。
// 合成した和音・正弦波・のこぎり波は最大 0.9 dB 未満、拍のある曲はどれかの帯域が 4 dB 以上揺れる
// （-40 dB に下げた曲、tanh で 16 倍に潰した曲、大きな持続音に半分の音量のドラムを重ねた曲を含む）。
const MIN_BAND_FLUCTUATION_DB = 2;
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
      // 2分 × 11025 Hz × 4 byte ≒ 5.3 MB。余裕を持たせて上限を決める。
      { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024 },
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
  const sampleCount = Math.floor(buffer.length / 4);
  const samples = new Float32Array(sampleCount);
  for (let index = 0; index < sampleCount; index += 1) {
    samples[index] = buffer.readFloatLE(index * 4);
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
  if (samples.length < sampleRate * MIN_ANALYSIS_SECONDS || rms(samples) < MIN_RMS) {
    return null;
  }
  const framesPerSecond = sampleRate / HOP_SIZE;
  const { envelope, bandFluctuation } = await onsetEnvelope(samples, sampleRate);
  const zeroLag = autocorrelation(envelope, 0);
  if (zeroLag === 0 || bandFluctuation < MIN_BAND_FLUCTUATION_DB) {
    return null;
  }

  const minLag = Math.floor((60 * framesPerSecond) / MAX_BPM);
  const maxLag = Math.ceil((60 * framesPerSecond) / MIN_BPM);
  let bestLag = minLag;
  let bestScore = -Infinity;
  let bestPeriodicity = 0;
  for (let lag = minLag; lag <= maxLag; lag += 1) {
    const periodicity = autocorrelation(envelope, lag) / zeroLag;
    const bpm = (60 * framesPerSecond) / lag;
    const weight = Math.exp(-0.5 * (Math.log2(bpm / PRIOR_CENTER_BPM) / PRIOR_OCTAVE_WIDTH) ** 2);
    const score = periodicity * weight;
    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
      bestPeriodicity = periodicity;
    }
  }
  if (bestPeriodicity < MIN_PERIODICITY) {
    return null;
  }

  return Math.round(((60 * framesPerSecond) / refineLag(envelope, bestLag)) * 10) / 10;
}

/**
 * 整数の拍間隔を、4拍分（短い音源では2拍分）の周期の頂点から小数まで求め直します。
 * 長い周期で測るほど、1フレームの誤差が拍間隔に与える影響が小さくなります。
 * 解析する音源は 6 秒以上（約 516 フレーム）あるため、最も遅い 50 BPM でも2拍分は必ず収まります。
 * @param {Float32Array} envelope 打撃音の強さの列。
 * @param {number} lag 整数の拍間隔（フレーム数）。
 * @returns {number} 小数を含む拍間隔（フレーム数）。
 */
function refineLag(envelope, lag) {
  const beats = lag * 4 + 5 < envelope.length / 2 ? 4 : 2;
  const center = lag * beats;
  let peak = center;
  for (let candidate = center - beats; candidate <= center + beats; candidate += 1) {
    if (autocorrelation(envelope, candidate) > autocorrelation(envelope, peak)) {
      peak = candidate;
    }
  }
  // 頂点と左右の値を放物線で結び、頂点の位置を小数まで求める。
  const left = autocorrelation(envelope, peak - 1);
  const middle = autocorrelation(envelope, peak);
  const right = autocorrelation(envelope, peak + 1);
  const curvature = left - 2 * middle + right;
  const offset = curvature < 0 ? (0.5 * (left - right)) / curvature : 0;
  return (peak + Math.max(-0.5, Math.min(0.5, offset))) / beats;
}

/**
 * 打撃音の強さの列（オンセット包絡）と、帯域ごとの音量の揺れを求めます。
 * 各フレームの対数振幅スペクトルが前のフレームより増えた分を周波数の重みを付けて合計し、
 * 約1秒の移動平均を引いて負の値を0にし、最後に全体の平均を引きます。
 * 同じ FFT から FLUCTUATION_BAND_EDGES の帯域ごとの音量（dB）も求め、約1秒より短い間の揺れの最大を返します。
 * @param {Float32Array|number[]} samples モノラルのサンプル列。
 * @param {number} sampleRate サンプリング周波数。
 * @returns {Promise<{envelope:Float32Array,bandFluctuation:number}>} HOP_SIZE ごとの打撃音の強さと、帯域ごとの音量の揺れの最大（dB）。
 */
async function onsetEnvelope(samples, sampleRate) {
  const frameCount = Math.floor((samples.length - FRAME_SIZE) / HOP_SIZE) + 1;
  const bins = FRAME_SIZE / 2;
  const window = new Float64Array(FRAME_SIZE);
  for (let index = 0; index < FRAME_SIZE; index += 1) {
    window[index] = 0.5 - 0.5 * Math.cos((2 * Math.PI * index) / FRAME_SIZE);
  }
  // 周波数ごとの重み。等間隔の FFT の各ビンをそのまま足すとビンの多い高音域（ハイハットなど）が支配するため、
  // 人の音高の感じ方に近いメル尺度の幅で重み付けし、低音・中音域の打撃音（キック・スネア）も同じくらい効くようにする。
  const binWeights = new Float64Array(bins);
  for (let bin = 1; bin < bins; bin += 1) {
    binWeights[bin] = 1 / (700 + (bin * sampleRate) / FRAME_SIZE);
  }
  const fft = createFft(FRAME_SIZE);
  const real = new Float64Array(FRAME_SIZE);
  const imaginary = new Float64Array(FRAME_SIZE);
  let previous = new Float64Array(bins);
  let current = new Float64Array(bins);
  const flux = new Float32Array(frameCount);
  const bandCount = FLUCTUATION_BAND_EDGES.length - 1;
  const bandOfBin = new Int8Array(bins).fill(-1);
  for (let band = 0; band < bandCount; band += 1) {
    bandOfBin.fill(band, FLUCTUATION_BAND_EDGES[band], FLUCTUATION_BAND_EDGES[band + 1]);
  }
  const bandEnergy = new Float64Array(bandCount);
  const bandLevels = Array.from({ length: bandCount }, () => new Float32Array(frameCount));

  for (let frame = 0; frame < frameCount; frame += 1) {
    if (frame % FRAMES_PER_SLICE === FRAMES_PER_SLICE - 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const offset = frame * HOP_SIZE;
    for (let index = 0; index < FRAME_SIZE; index += 1) {
      real[index] = samples[offset + index] * window[index];
      imaginary[index] = 0;
    }
    fft(real, imaginary);
    let sum = 0;
    bandEnergy.fill(0);
    for (let bin = 1; bin < bins; bin += 1) {
      const magnitude = Math.hypot(real[bin], imaginary[bin]);
      current[bin] = Math.log1p(100 * magnitude);
      if (frame > 0 && current[bin] > previous[bin]) {
        sum += (current[bin] - previous[bin]) * binWeights[bin];
      }
      if (bandOfBin[bin] >= 0) {
        bandEnergy[bandOfBin[bin]] += magnitude * magnitude;
      }
    }
    flux[frame] = sum;
    for (let band = 0; band < bandCount; band += 1) {
      // 音の無い帯域でも対数が有限になるよう、ごく小さな値を足す。
      bandLevels[band][frame] = 10 * Math.log10(bandEnergy[band] + 1e-12);
    }
    [previous, current] = [current, previous];
  }

  const radius = Math.round(sampleRate / HOP_SIZE / 2);
  const bandMeans = bandLevels.map((levels) => levels.reduce((total, level) => total + level, 0) / frameCount);
  const loudestBand = Math.max(...bandMeans);
  let bandFluctuation = 0;
  for (let band = 0; band < bandCount; band += 1) {
    if (bandMeans[band] >= loudestBand - FLUCTUATION_BAND_RANGE_DB) {
      bandFluctuation = Math.max(bandFluctuation, shortTermFluctuation(bandLevels[band], radius));
    }
  }
  const envelope = new Float32Array(frameCount);
  let windowSum = 0;
  let windowStart = 0;
  let windowEnd = 0;
  for (let frame = 0; frame < frameCount; frame += 1) {
    while (windowEnd < frameCount && windowEnd <= frame + radius) {
      windowSum += flux[windowEnd];
      windowEnd += 1;
    }
    while (windowStart < frame - radius) {
      windowSum -= flux[windowStart];
      windowStart += 1;
    }
    envelope[frame] = Math.max(0, flux[frame] - windowSum / (windowEnd - windowStart));
  }
  // 全体の平均を引いておく。正の値だけの列のままでは、周期と無関係な雑音でも自己相関が大きくなる。
  let mean = 0;
  for (let frame = 0; frame < frameCount; frame += 1) {
    mean += envelope[frame];
  }
  mean /= frameCount;
  for (let frame = 0; frame < frameCount; frame += 1) {
    envelope[frame] -= mean;
  }
  return { envelope, bandFluctuation };
}

/**
 * 列の、前後 radius フレームの平均との差の二乗平均平方根を求めます。ゆっくりした変化は平均に含まれ、短い揺れだけが残ります。
 * @param {Float32Array} values 対象の列（音量の dB など）。
 * @param {number} radius 平均を取る前後のフレーム数。
 * @returns {number} 短い揺れの大きさ。
 */
function shortTermFluctuation(values, radius) {
  let windowSum = 0;
  let windowStart = 0;
  let windowEnd = 0;
  let squareSum = 0;
  for (let index = 0; index < values.length; index += 1) {
    while (windowEnd < values.length && windowEnd <= index + radius) {
      windowSum += values[windowEnd];
      windowEnd += 1;
    }
    while (windowStart < index - radius) {
      windowSum -= values[windowStart];
      windowStart += 1;
    }
    const difference = values[index] - windowSum / (windowEnd - windowStart);
    squareSum += difference * difference;
  }
  return Math.sqrt(squareSum / values.length);
}

/**
 * 列の自己相関（ずらした列との積の平均）を求めます。呼び出し側は lag を列の長さ未満にします。
 * @param {Float32Array} values 対象の列。
 * @param {number} lag ずらすフレーム数。
 * @returns {number} 自己相関の値。
 */
function autocorrelation(values, lag) {
  let sum = 0;
  const count = values.length - lag;
  for (let index = 0; index < count; index += 1) {
    sum += values[index] * values[index + lag];
  }
  return sum / count;
}

/**
 * サンプル列の二乗平均平方根を求めます。
 * @param {Float32Array|number[]} samples サンプル列。
 * @returns {number} RMS。
 */
function rms(samples) {
  let sum = 0;
  for (let index = 0; index < samples.length; index += 1) {
    sum += samples[index] * samples[index];
  }
  return Math.sqrt(sum / samples.length);
}

/**
 * 指定長（2のべき乗）の基数2 FFT 関数を作ります。回転因子は作成時に一度だけ計算します。
 * @param {number} size FFT の長さ。
 * @returns {(real:Float64Array, imaginary:Float64Array)=>void} 配列をその場で変換する関数。
 */
function createFft(size) {
  const levels = Math.log2(size);
  const reversed = new Uint32Array(size);
  for (let index = 0; index < size; index += 1) {
    let value = 0;
    for (let bit = 0; bit < levels; bit += 1) {
      value = (value << 1) | ((index >>> bit) & 1);
    }
    reversed[index] = value;
  }
  const cosine = new Float64Array(size / 2);
  const sine = new Float64Array(size / 2);
  for (let index = 0; index < size / 2; index += 1) {
    cosine[index] = Math.cos((2 * Math.PI * index) / size);
    sine[index] = Math.sin((2 * Math.PI * index) / size);
  }
  return (real, imaginary) => {
    for (let index = 0; index < size; index += 1) {
      const target = reversed[index];
      if (target > index) {
        [real[index], real[target]] = [real[target], real[index]];
        [imaginary[index], imaginary[target]] = [imaginary[target], imaginary[index]];
      }
    }
    for (let length = 2; length <= size; length *= 2) {
      const half = length / 2;
      const step = size / length;
      for (let start = 0; start < size; start += length) {
        for (let index = 0; index < half; index += 1) {
          const angle = index * step;
          const evenIndex = start + index;
          const oddIndex = evenIndex + half;
          const oddReal = real[oddIndex] * cosine[angle] + imaginary[oddIndex] * sine[angle];
          const oddImaginary = imaginary[oddIndex] * cosine[angle] - real[oddIndex] * sine[angle];
          real[oddIndex] = real[evenIndex] - oddReal;
          imaginary[oddIndex] = imaginary[evenIndex] - oddImaginary;
          real[evenIndex] += oddReal;
          imaginary[evenIndex] += oddImaginary;
        }
      }
    }
  };
}

export {
  ANALYSIS_SAMPLE_RATE,
  MAX_ANALYSIS_SECONDS,
  analyzeBpm,
  estimateBpm,
  pcmFromBuffer,
  refineLag,
};
