// 曲の調（musicKey.js）と歌の高さ（vocalPitch.js）を、音源を1回読み込んで推定する処理です。
// 曲の登録で積まれる解析ジョブ（Step2、AudioWorker）が、BPM に続けて analyzePitchFeatures を呼び、
// 結果を sound_link.music_key・sound_link.vocal_pitch に保存します（保存は services/pitchFeatureMeasurement.js）。
// どちらも音の高さから求める、次に再生する曲のおすすめで BPM と並べて使う特徴量です。学習済みのモデルは使いません。
// 音の高さから求める特徴量を足す時は、ここで同じ PCM から推定し、結果に加えます。
import { estimateMusicKey } from './musicKey.js';
import { estimateVocalPitch } from './vocalPitch.js';
import { decodeStereo, stereoRootMeanSquare } from './stereoPcm.js';

// 解析は 11025 Hz で行う。調を決める音（〜1 kHz）と、歌の倍音（〜5 kHz）が入る。
const ANALYSIS_SAMPLE_RATE = 11025;
// 曲の先頭から最大2分だけを解析する（bpm.js と同じ）。長いライブ音源や作業用BGMでも、メモリ（約 10.6 MB）と時間を一定に抑える。
const MAX_ANALYSIS_SECONDS = 120;
// これより短い音源（効果音など）では調も歌の高さも決めない。
const MIN_ANALYSIS_SECONDS = 6;
// ほぼ無音の音源では調も歌の高さも決めない（-60 dBFS 相当、bpm.js と同じ）。
const MIN_RMS = 0.001;

/**
 * 音の高さから求める曲の特徴量。決められない値は null。
 * @typedef {object} PitchFeatures
 * @property {number|null} key 調の番号（0〜11 が C〜B の長調、12〜23 が C〜B の短調）。
 * @property {number|null} vocalPitch 歌の高さ（MIDI の音番号、60 が C4、小数第1位まで）。
 */

/**
 * ffmpeg で音源の先頭最大2分を 11025 Hz ステレオにし、調と歌の高さを推定します。
 * @param {string} filePath 解析対象の音声ファイルパス。
 * @param {{execFileImpl?: typeof import('node:child_process').execFile}} [options] ffmpeg 実行関数を差し替えるためのオプション。
 * @returns {Promise<PitchFeatures>} 調と歌の高さ。ffmpeg が音声を読めない場合は reject します。
 */
async function analyzePitchFeatures(filePath, { execFileImpl } = {}) {
  const { left, right } = await decodeStereo(filePath, {
    sampleRate: ANALYSIS_SAMPLE_RATE,
    maxSeconds: MAX_ANALYSIS_SECONDS,
    execFileImpl,
  });
  return estimatePitchFeatures(left, right, ANALYSIS_SAMPLE_RATE);
}

/**
 * 左右のサンプル列から調と歌の高さを推定します。
 * @param {Float32Array} left 左のサンプル列（-1〜1）。
 * @param {Float32Array} right 右のサンプル列（left と同じ長さ）。
 * @param {number} sampleRate サンプリング周波数。
 * @returns {Promise<PitchFeatures>} 調と歌の高さ。短すぎる・無音の音源はどちらも null。
 */
async function estimatePitchFeatures(left, right, sampleRate) {
  if (left.length < sampleRate * MIN_ANALYSIS_SECONDS || stereoRootMeanSquare(left, right) < MIN_RMS) {
    return { key: null, vocalPitch: null };
  }
  return {
    key: await estimateMusicKey(left, right, sampleRate),
    vocalPitch: await estimateVocalPitch(left, right, sampleRate),
  };
}

export { ANALYSIS_SAMPLE_RATE, MAX_ANALYSIS_SECONDS, analyzePitchFeatures, estimatePitchFeatures };
