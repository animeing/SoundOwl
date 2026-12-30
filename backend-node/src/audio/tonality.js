// 曲の調（ハ長調・イ短調など）と、歌の高さ（よく出る音の高さ）を音から推定する処理です。
// 曲の登録で積まれる解析ジョブ（Step2、AudioWorker）が、BPM に続けて analyzeTonality を呼び、
// 結果を sound_link.music_key・sound_link.vocal_pitch に保存します（保存は services/tonalityMeasurement.js）。
// 次に再生する曲のおすすめで、BPM と並べて使う特徴量です。学習済みのモデルは使いません。
// 流れ: ffmpeg で先頭最大2分を 11025 Hz ステレオにする
// → 調: 左右を足した音の周波数成分を 12 の音名に集め、長調・短調の音の出やすさの型と比べて最も近い調を選ぶ
// → 歌の高さ: 左右で同じに鳴る成分（多くの曲で歌は真ん中に置かれる）を取り出し、倍音の強さの和が最も大きい音の高さを
//   フレームごとに選び、強く鳴っているフレームの中央値を歌の高さとする。
import { execFile } from 'node:child_process';
import FFT from 'fft.js';

// 解析は 11025 Hz で行う。調を決める音（〜1 kHz）と、歌の倍音（〜5 kHz）が入る。
const ANALYSIS_SAMPLE_RATE = 11025;
// 曲の先頭から最大2分だけを解析する（bpm.js と同じ）。長いライブ音源や作業用BGMでも、メモリ（約 10.6 MB）と時間を一定に抑える。
const MAX_ANALYSIS_SECONDS = 120;
const CHANNEL_COUNT = 2;
// ffmpeg が出力する f32le の1サンプルのバイト数。
const BYTES_PER_SAMPLE = 4;
// ffmpeg の出力を受け取る上限。2分 × 11025 Hz × 2 ch × 4 byte ≒ 10.6 MB に、余裕として 1.5 倍を見込む。
const MAX_PCM_BYTES = Math.ceil(MAX_ANALYSIS_SECONDS * ANALYSIS_SAMPLE_RATE * CHANNEL_COUNT * BYTES_PER_SAMPLE * 1.5);
// これより短い音源（効果音など）では調も歌の高さも決めない。
const MIN_ANALYSIS_SECONDS = 6;
// ほぼ無音の音源・フレームは使わない（-60 dBFS 相当、bpm.js と同じ）。
const MIN_RMS = 0.001;
const SEMITONES_PER_OCTAVE = 12;
// MIDI の音番号で A4（440 Hz）は 69。歌の高さはこの番号（60 が中央のド C4）で返す。
const A4_MIDI = 69;
const A4_HZ = 440;

// 調: 周波数成分を求める窓の長さ。4096 サンプル（約 0.37 秒）で、約 2.7 Hz 刻みになり、
// 低い G2（100 Hz）付近の半音の差（約 6 Hz）まで分けられる。調は曲全体の音の集まりで決めるので、時間の細かさは要らない。
const KEY_FRAME_SIZE_BITS = 12;
const KEY_FRAME_SIZE = 1 << KEY_FRAME_SIZE_BITS;
// 調の窓は半分ずつ重ねる。
const KEY_HOP_SIZE = KEY_FRAME_SIZE >> 1;
// 調を決めるのに使う音の範囲。100〜1000 Hz（G2〜B5 あたり）。和音と旋律の基音が多く入る。
// これより低い音はベースとキックの胴鳴りが、高い音は倍音が多くなり、どの音名も同じくらい強くなる。
// 調の正解付きの録音451曲（GiantSteps+ EDM Key、単一の調の曲）の正解率は、65〜2100 Hz: 50%、55〜5000 Hz: 30%、100〜1000 Hz: 53%。
const KEY_MIN_HZ = 100;
const KEY_MAX_HZ = 1000;
// 振幅を対数に近い尺度にする時の倍率（bpm.js と同じ）。大きな低音だけで音名の集計が決まらないようにする。
const LOG_COMPRESSION_GAIN = 100;
// 対数振幅から前後 20 成分ずつ（合わせて 41 成分、約 110 Hz）の平均を引き、音の山だけを残す。打楽器の雑音の広がりで、
// 鳴っていない音名まで強くなるのを防ぐ。451曲の正解率は、平均を引かない対数振幅で 15%、引くと 50%（65〜2100 Hz の時）。
const KEY_WHITENING_WIDTH_BINS = 41;
// 長調・短調の音の出やすさの型（Aarden が民謡の楽譜集から数えた、調ごとの各音の出現の割合）。主音から半音ずつの 12 個。
// 451曲の正解率は、この型で 53%、Krumhansl と Kessler の聴き取り実験の型で 42%、EDM の録音から作られた型で 45%。
// EDM だけで作られた型は、評価に使った EDM の曲に合わせ過ぎるため選ばない。
const MAJOR_PROFILE = [17.77, 0.15, 14.93, 0.16, 19.8, 11.36, 0.29, 22.06, 0.15, 8.15, 0.23, 4.95];
const MINOR_PROFILE = [18.26, 0.74, 14.05, 16.86, 0.7, 14.44, 0.7, 18.62, 4.57, 1.93, 7.38, 1.76];
// 調の番号。0〜11 は C〜B の長調、12〜23 は C〜B の短調（例: イ短調は 12 + 9 = 21）。
const MINOR_KEY_OFFSET = 12;

// 歌の高さ: 周波数成分を求める窓の長さ。1024 サンプル（約 93 ms）で、約 10.8 Hz 刻み。
const PITCH_FRAME_SIZE_BITS = 10;
const PITCH_FRAME_SIZE = 1 << PITCH_FRAME_SIZE_BITS;
const PITCH_BIN_COUNT = PITCH_FRAME_SIZE >> 1;
// 窓をずらす幅（約 23 ms）。歌の高さは曲の中の中央値で決めるので、細かく見る必要は無い。
const PITCH_HOP_SIZE = PITCH_FRAME_SIZE >> 2;
// 歌の高さの候補。A2（MIDI 45、110 Hz）〜C6（MIDI 84、1047 Hz）を 0.2 半音刻みで調べる。
// A2 より低い候補は、ベースの音を歌と取り違えるため含めない（歌の正解のある 127 曲で、よく出る音が1半音以内の曲は A2 からで 51%、E2 からで 45%）。
const LOWEST_PITCH_MIDI = 45;
const HIGHEST_PITCH_MIDI = 84;
const PITCH_STEP_SEMITONES = 0.2;
// 倍音の数と重み。n 番目の倍音に 0.8^(n-1) を掛けて足す。8 番目までを使い、PITCH_MAX_HZ より上の倍音は使わない。
const HARMONIC_COUNT = 8;
const HARMONIC_DECAY = 0.8;
// 歌の倍音として使う周波数の範囲。70 Hz より下はキックとベース、5 kHz より上はシンバルが主になる。
const PITCH_MIN_HZ = 70;
const PITCH_MAX_HZ = 5000;
// 左右で同じに鳴る成分を取り出す強さ。左右の違いの割合を (1 - 違い)^4 にして掛ける。
// 左右に振った楽器（ギター・鍵盤）を強く抑え、真ん中の歌を残す。127 曲で1半音以内の曲は、4 で 51%、2 で 43%、左右を足しただけで 31%。
const CENTER_SHARPNESS = 4;
// 真ん中の成分の大きさの合計が、左右の平均の大きさの合計のこの割合より小さいフレームは使わない。
// 片方のチャンネルだけに録音した曲では、どのフレームも真ん中の成分がほぼ 0 になり、残ったわずかな値から歌と関係の無い高さを選んでいた
// （合成曲で 64 の旋律が 79.4 になった）。公開データ（MUSDB18 の7秒抜粋）144 曲では、どの曲もフレームの 95% 以上がこの割合 0.073 以上だった。
const MIN_CENTER_RATIO = 0.01;
// 周波数成分の対数振幅から、前後 7 成分ずつ（合わせて 15 成分、約 160 Hz）の平均を引いて、倍音の山だけを残す。
// 太い低音や雑音の広がりが倍音の和を押し上げ、低い候補が選ばれるのを防ぐ（127 曲で1半音以内の曲は、引くと 51%、引かないと 45%）。
const PITCH_WHITENING_WIDTH_BINS = 15;
// 倍音の和の最も大きな値が、曲の中で上位この割合に入るフレームだけを歌の高さに使う。
// 歌の無い間奏などは倍音の和が小さくなりやすく、それを除くため。
const VOICED_FRAME_RATIO = 0.5;
// 左右の違いの割合を求める時、0 で割らないために足すごく小さな値。
const MAGNITUDE_FLOOR = 1e-12;
// 歌の高さは小数第1位まで返す。
const PITCH_DECIMAL_SCALE = 10;
// 解析は同じプロセスで API と並んで動くため、この数のフレームごとに処理を譲る（bpm.js と同じ）。
const FRAMES_PER_SLICE = 256;

/**
 * ffmpeg で音源を 11025 Hz ステレオの float PCM に変換し、調と歌の高さを推定します。
 * @param {string} filePath 解析対象の音声ファイルパス。
 * @param {{execFileImpl?: typeof import('node:child_process').execFile}} [options] ffmpeg 実行関数を差し替えるためのオプション。
 * @returns {Promise<{key:number|null,vocalPitch:number|null}>} 調の番号（0〜11 が C〜B の長調、12〜23 が C〜B の短調）と、
 * 歌の高さ（MIDI の音番号、60 が C4、小数第1位まで）。決められない音源（短い・無音）はそれぞれ null。
 * ffmpeg が音声を読めない場合は reject します。
 */
function analyzeTonality(filePath, { execFileImpl = execFile } = {}) {
  return new Promise((resolve, reject) => {
    execFileImpl(
      'ffmpeg',
      ['-v', 'error', '-nostdin', '-i', filePath, '-vn', '-t', String(MAX_ANALYSIS_SECONDS),
        '-ac', String(CHANNEL_COUNT), '-ar', String(ANALYSIS_SAMPLE_RATE), '-f', 'f32le', '-'],
      { encoding: 'buffer', maxBuffer: MAX_PCM_BYTES },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(String(stderr || '').trim() || error.message));
          return;
        }
        let channels;
        try {
          channels = stereoFromBuffer(stdout);
        } catch (parseError) {
          reject(parseError);
          return;
        }
        estimateTonality(channels.left, channels.right, ANALYSIS_SAMPLE_RATE).then(resolve, reject);
      },
    );
  });
}

/**
 * ffmpeg の f32le ステレオ出力（左右が交互に並ぶ）を左右の Float32Array に分けます。端数のバイトは捨てます。
 * @param {Buffer} buffer ffmpeg の標準出力。
 * @returns {{left:Float32Array,right:Float32Array}} 左右のサンプル列。
 */
function stereoFromBuffer(buffer) {
  const frameCount = Math.floor(buffer.length / (BYTES_PER_SAMPLE * CHANNEL_COUNT));
  const left = new Float32Array(frameCount);
  const right = new Float32Array(frameCount);
  for (let sampleIndex = 0; sampleIndex < frameCount; sampleIndex++) {
    const offset = sampleIndex * BYTES_PER_SAMPLE * CHANNEL_COUNT;
    left[sampleIndex] = buffer.readFloatLE(offset);
    right[sampleIndex] = buffer.readFloatLE(offset + BYTES_PER_SAMPLE);
  }
  return { left, right };
}

/**
 * 左右のサンプル列から調と歌の高さを推定します。
 * @param {Float32Array} left 左のサンプル列（-1〜1）。
 * @param {Float32Array} right 右のサンプル列（left と同じ長さ）。
 * @param {number} sampleRate サンプリング周波数。
 * @returns {Promise<{key:number|null,vocalPitch:number|null}>} 調の番号と歌の高さ。短すぎる・無音の音源はどちらも null。
 */
async function estimateTonality(left, right, sampleRate) {
  if (left.length < sampleRate * MIN_ANALYSIS_SECONDS || rootMeanSquare(left, right) < MIN_RMS) {
    return { key: null, vocalPitch: null };
  }
  const chroma = await pitchClassProfile(left, right, sampleRate);
  const vocalPitch = await medianVocalPitch(left, right, sampleRate);
  return { key: keyFromPitchClassProfile(chroma), vocalPitch };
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
  const frameCount = Math.floor((left.length - KEY_FRAME_SIZE) / KEY_HOP_SIZE) + 1;
  const window = hannWindow(KEY_FRAME_SIZE);
  const pitchClassOfBin = binPitchClasses(KEY_FRAME_SIZE, sampleRate);
  const fft = new FFT(KEY_FRAME_SIZE);
  const frame = new Float64Array(KEY_FRAME_SIZE);
  const spectrum = fft.createComplexArray();
  const chroma = new Float64Array(SEMITONES_PER_OCTAVE);
  const levels = new Float64Array(KEY_FRAME_SIZE >> 1);
  const peaks = new Float64Array(levels.length);
  for (let frameIndex = 0; frameIndex < frameCount; frameIndex++) {
    if (frameIndex % FRAMES_PER_SLICE === FRAMES_PER_SLICE - 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const offset = frameIndex * KEY_HOP_SIZE;
    for (let position = 0; position < KEY_FRAME_SIZE; position++) {
      frame[position] = ((left[offset + position] + right[offset + position]) / 2) * window[position];
    }
    fft.realTransform(spectrum, frame);
    for (let bin = 0; bin < levels.length; bin++) {
      levels[bin] = Math.log1p(LOG_COMPRESSION_GAIN * Math.hypot(spectrum[2 * bin], spectrum[2 * bin + 1]));
    }
    removeSpectralEnvelope(levels, peaks, KEY_WHITENING_WIDTH_BINS);
    for (let bin = 0; bin < pitchClassOfBin.length; bin++) {
      const pitchClass = pitchClassOfBin[bin];
      if (pitchClass >= 0) {
        chroma[pitchClass] += peaks[bin];
      }
    }
  }
  return chroma;
}

/**
 * FFT の周波数成分の番号ごとに、最も近い音名（0 が C）を求めます。KEY_MIN_HZ〜KEY_MAX_HZ の外は -1（使わない）。
 * @param {number} frameSize 窓の長さ。
 * @param {number} sampleRate サンプリング周波数。
 * @returns {Int8Array} 成分の番号ごとの音名。
 */
function binPitchClasses(frameSize, sampleRate) {
  const pitchClasses = new Int8Array(frameSize >> 1).fill(-1);
  for (let bin = 1; bin < pitchClasses.length; bin++) {
    const hz = (bin * sampleRate) / frameSize;
    if (hz >= KEY_MIN_HZ && hz <= KEY_MAX_HZ) {
      const midi = Math.round(hzToMidi(hz));
      pitchClasses[bin] = ((midi % SEMITONES_PER_OCTAVE) + SEMITONES_PER_OCTAVE) % SEMITONES_PER_OCTAVE;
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
    const majorCorrelation = correlationWithProfile(chroma, MAJOR_PROFILE, tonic);
    if (majorCorrelation > bestCorrelation) {
      bestCorrelation = majorCorrelation;
      bestKey = tonic;
    }
    const minorCorrelation = correlationWithProfile(chroma, MINOR_PROFILE, tonic);
    if (minorCorrelation > bestCorrelation) {
      bestCorrelation = minorCorrelation;
      bestKey = MINOR_KEY_OFFSET + tonic;
    }
  }
  // 音名の強さに差が無い（相関を求められない）時は、どの調にも決めない。
  return Number.isFinite(bestCorrelation) ? bestKey : null;
}

/**
 * 音名ごとの強さと、主音を tonic にずらした調の型の相関係数（ピアソン）を求めます。
 * @param {Float64Array|number[]} chroma 音名ごとの強さ。
 * @param {number[]} profile 主音を 0 とした調の型。
 * @param {number} tonic 主音の音名（0 が C）。
 * @returns {number} 相関係数。chroma の値がすべて同じ時は NaN。
 */
function correlationWithProfile(chroma, profile, tonic) {
  let chromaSum = 0;
  let profileSum = 0;
  for (let pitchClass = 0; pitchClass < SEMITONES_PER_OCTAVE; pitchClass++) {
    chromaSum += chroma[pitchClass];
    profileSum += profile[pitchClass];
  }
  const chromaMean = chromaSum / SEMITONES_PER_OCTAVE;
  const profileMean = profileSum / SEMITONES_PER_OCTAVE;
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
 * 左右で同じに鳴る成分から、フレームごとに倍音の和が最も大きい音の高さを選び、強く鳴っているフレームの中央値を求めます。
 * @param {Float32Array} left 左のサンプル列。
 * @param {Float32Array} right 右のサンプル列。
 * @param {number} sampleRate サンプリング周波数。
 * @returns {Promise<number|null>} 歌の高さ（MIDI の音番号、小数第1位まで）。音があり、真ん中にも音のあるフレームが無ければ null。
 */
async function medianVocalPitch(left, right, sampleRate) {
  const frameCount = Math.floor((left.length - PITCH_FRAME_SIZE) / PITCH_HOP_SIZE) + 1;
  const window = hannWindow(PITCH_FRAME_SIZE);
  const fft = new FFT(PITCH_FRAME_SIZE);
  const leftFrame = new Float64Array(PITCH_FRAME_SIZE);
  const rightFrame = new Float64Array(PITCH_FRAME_SIZE);
  const leftSpectrum = fft.createComplexArray();
  const rightSpectrum = fft.createComplexArray();
  const levels = new Float64Array(PITCH_BIN_COUNT);
  const peaks = new Float64Array(levels.length);
  const candidates = pitchCandidates(sampleRate);
  const minBin = Math.ceil((PITCH_MIN_HZ * PITCH_FRAME_SIZE) / sampleRate);
  const maxBin = Math.min(PITCH_BIN_COUNT - 1, Math.floor((PITCH_MAX_HZ * PITCH_FRAME_SIZE) / sampleRate));
  const framePitches = [];
  const frameSaliences = [];
  for (let frameIndex = 0; frameIndex < frameCount; frameIndex++) {
    if (frameIndex % FRAMES_PER_SLICE === FRAMES_PER_SLICE - 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    const offset = frameIndex * PITCH_HOP_SIZE;
    if (rootMeanSquare(left.subarray(offset, offset + PITCH_FRAME_SIZE), right.subarray(offset, offset + PITCH_FRAME_SIZE)) < MIN_RMS) {
      continue;
    }
    for (let position = 0; position < PITCH_FRAME_SIZE; position++) {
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
      channelSum += (Math.hypot(leftSpectrum[2 * bin], leftSpectrum[2 * bin + 1]) + Math.hypot(rightSpectrum[2 * bin], rightSpectrum[2 * bin + 1])) / 2;
      levels[bin] = Math.log1p(LOG_COMPRESSION_GAIN * center);
    }
    // 真ん中にほとんど音が無いフレーム（片方のチャンネルだけに録音した曲など）は、歌の高さの手掛かりにならないので使わない。
    if (centerSum < MIN_CENTER_RATIO * channelSum) {
      continue;
    }
    removeSpectralEnvelope(levels, peaks, PITCH_WHITENING_WIDTH_BINS);
    const { pitch, salience } = strongestPitch(peaks, candidates);
    framePitches.push(pitch);
    frameSaliences.push(salience);
  }
  if (framePitches.length === 0) {
    return null;
  }
  const threshold = quantile(frameSaliences, 1 - VOICED_FRAME_RATIO);
  const voicedPitches = framePitches.filter((_, index) => frameSaliences[index] >= threshold);
  return Math.round(quantile(voicedPitches, 0.5) * PITCH_DECIMAL_SCALE) / PITCH_DECIMAL_SCALE;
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
  const leftMagnitude = Math.hypot(leftReal, leftImaginary);
  const rightMagnitude = Math.hypot(rightReal, rightImaginary);
  // 左右とも 0 の成分では違いの割合を 0 とし（足した大きさも 0 なので結果は 0）、0 での割り算を避ける。
  const difference = Math.hypot(leftReal - rightReal, leftImaginary - rightImaginary) / (leftMagnitude + rightMagnitude + MAGNITUDE_FLOOR);
  return (Math.hypot(leftReal + rightReal, leftImaginary + rightImaginary) / 2) * (1 - difference) ** CENTER_SHARPNESS;
}

/**
 * 対数振幅から前後 width 成分（自分を含む）の平均を引き、平均より高い山だけを peaks に入れます。
 * 両端では足りない成分を 0 として平均します。
 * @param {Float64Array} levels 周波数成分ごとの対数振幅。
 * @param {Float64Array} peaks 結果を入れる列（levels と同じ長さ、書き換える）。
 * @param {number} width 平均を取る成分の数（奇数）。
 */
function removeSpectralEnvelope(levels, peaks, width) {
  const radius = width >> 1;
  let windowSum = 0;
  for (let bin = 0; bin < Math.min(radius, levels.length); bin++) {
    windowSum += levels[bin];
  }
  for (let bin = 0; bin < levels.length; bin++) {
    const entering = bin + radius;
    if (entering < levels.length) {
      windowSum += levels[entering];
    }
    const leaving = bin - radius - 1;
    if (leaving >= 0) {
      windowSum -= levels[leaving];
    }
    peaks[bin] = Math.max(0, levels[bin] - windowSum / width);
  }
}

/**
 * 歌の高さの候補ごとに、倍音の位置の周波数成分の番号（小数）と重みを作ります。
 * @param {number} sampleRate サンプリング周波数。
 * @returns {Array<{pitch:number,harmonics:Array<{bin:number,weight:number}>}>} 低い候補から順の一覧。
 */
function pitchCandidates(sampleRate) {
  const candidates = [];
  const binWidthHz = sampleRate / PITCH_FRAME_SIZE;
  const stepCount = Math.round((HIGHEST_PITCH_MIDI - LOWEST_PITCH_MIDI) / PITCH_STEP_SEMITONES);
  for (let step = 0; step <= stepCount; step++) {
    const pitch = LOWEST_PITCH_MIDI + step * PITCH_STEP_SEMITONES;
    const fundamentalHz = midiToHz(pitch);
    const harmonics = [];
    for (let harmonic = 1; harmonic <= HARMONIC_COUNT; harmonic++) {
      const bin = (fundamentalHz * harmonic) / binWidthHz;
      if (bin < PITCH_BIN_COUNT - 1) {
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
  let bestPitch = candidates[0].pitch;
  let bestSalience = -1;
  for (const { pitch, harmonics } of candidates) {
    let salience = 0;
    for (const { bin, weight } of harmonics) {
      const lowerBin = Math.floor(bin);
      const fraction = bin - lowerBin;
      salience += weight * (peaks[lowerBin] * (1 - fraction) + peaks[lowerBin + 1] * fraction);
    }
    if (salience > bestSalience) {
      bestSalience = salience;
      bestPitch = pitch;
    }
  }
  return { pitch: bestPitch, salience: bestSalience };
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

/**
 * ハン窓を作ります。
 * @param {number} size 窓の長さ。
 * @returns {Float64Array} 0〜1 の窓関数。
 */
function hannWindow(size) {
  const window = new Float64Array(size);
  for (let position = 0; position < size; position++) {
    window[position] = 0.5 - 0.5 * Math.cos((2 * Math.PI * position) / size);
  }
  return window;
}

/**
 * 周波数を MIDI の音番号（小数）にします。
 * @param {number} hz 周波数。
 * @returns {number} 音番号（69 が A4）。
 */
function hzToMidi(hz) {
  return A4_MIDI + SEMITONES_PER_OCTAVE * Math.log2(hz / A4_HZ);
}

/**
 * MIDI の音番号を周波数にします。
 * @param {number} midi 音番号（69 が A4）。
 * @returns {number} 周波数。
 */
function midiToHz(midi) {
  return A4_HZ * 2 ** ((midi - A4_MIDI) / SEMITONES_PER_OCTAVE);
}

/**
 * 左右のサンプル列をまとめた二乗平均平方根（RMS、音の大きさの目安）を求めます。
 * @param {Float32Array} left 左のサンプル列。
 * @param {Float32Array} right 右のサンプル列。
 * @returns {number} RMS。
 */
function rootMeanSquare(left, right) {
  let squaredSampleSum = 0;
  for (let sampleIndex = 0; sampleIndex < left.length; sampleIndex++) {
    squaredSampleSum += left[sampleIndex] * left[sampleIndex] + right[sampleIndex] * right[sampleIndex];
  }
  return Math.sqrt(squaredSampleSum / (CHANNEL_COUNT * left.length));
}

export {
  ANALYSIS_SAMPLE_RATE,
  MINOR_KEY_OFFSET,
  analyzeTonality,
  estimateTonality,
  keyFromPitchClassProfile,
  medianVocalPitch,
  pitchClassProfile,
  stereoFromBuffer,
};
