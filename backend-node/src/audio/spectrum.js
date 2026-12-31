// 周波数成分（FFT の結果）を扱う、調・歌の高さの解析（musicKey.js・vocalPitch.js）で共通の処理です。

const SEMITONES_PER_OCTAVE = 12;
// MIDI の音番号で A4（440 Hz）は 69。60 が中央のド（C4）。
const A4_MIDI = 69;
const A4_HZ = 440;
// 振幅を対数に近い尺度にする時の倍率（bpm.js と同じ）。log(1 + 100 × 振幅) は、小さな音の変化も大きな音の変化も同じくらいに数える。
const LOG_COMPRESSION_GAIN = 100;
// 解析は同じプロセスで API と並んで動くため、この数のフレームごとに処理を譲る（bpm.js と同じ）。
const FRAMES_PER_SLICE = 256;

/**
 * フレームの番号が処理を譲る区切りに当たる時だけ、ほかの処理（HTTP・WebSocket の応答）に順番を譲ります。
 * @param {number} frameIndex 今のフレームの番号。
 * @returns {Promise<void>|undefined} 譲る時は、譲った後に解決する Promise。
 */
function yieldEverySlice(frameIndex) {
  if (frameIndex % FRAMES_PER_SLICE === FRAMES_PER_SLICE - 1) {
    return new Promise((resolve) => setImmediate(resolve));
  }
  return undefined;
}

/**
 * ハン窓を作ります。窓の両端を0に近づけ、区間の切れ目で生じる偽の周波数成分を抑えます。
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
 * fft.js の結果（実部と虚部が交互）の、周波数成分 bin の大きさを求めます。
 * @param {number[]|Float64Array} spectrum FFT の結果。
 * @param {number} bin 周波数成分の番号。
 * @returns {number} 大きさ。
 */
function binMagnitude(spectrum, bin) {
  return Math.hypot(spectrum[2 * bin], spectrum[2 * bin + 1]);
}

/**
 * 対数振幅から前後 width 成分（自分を含む）の平均を引き、平均より高い山だけを peaks に入れます。
 * 太い低音や打楽器の雑音の広がりを除き、音の山（基音・倍音）だけを残すために使います。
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

export {
  LOG_COMPRESSION_GAIN,
  SEMITONES_PER_OCTAVE,
  binMagnitude,
  hannWindow,
  hzToMidi,
  midiToHz,
  removeSpectralEnvelope,
  yieldEverySlice,
};
