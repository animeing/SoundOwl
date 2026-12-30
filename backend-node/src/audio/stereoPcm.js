// 音源を ffmpeg で float のステレオ PCM（左右の列）に変換する処理と、その音の大きさを求める処理です。
// 曲の調・歌の高さの解析（pitchFeatures.js）が使います。左右を分けて読むのは、歌の高さを左右で同じに鳴る成分から求めるためです。
import { execFile } from 'node:child_process';

const CHANNEL_COUNT = 2;
// ffmpeg が出力する f32le の1サンプルのバイト数。
const BYTES_PER_SAMPLE = 4;
// ffmpeg の出力を受け取る上限は、指定した長さの PCM に余裕としてこの倍率を掛けた大きさ。
const OUTPUT_HEADROOM = 1.5;

/**
 * ffmpeg で音源の先頭 maxSeconds 秒を sampleRate のステレオ float PCM にして、左右の列に分けます。
 * モノラルの音源は左右に同じ音が入ります。
 * @param {string} filePath 音声ファイルのパス。
 * @param {{sampleRate:number,maxSeconds:number,execFileImpl?:typeof import('node:child_process').execFile}} options
 * サンプリング周波数、読む長さ（秒）、ffmpeg 実行関数（テストで差し替える。通常は node:child_process の execFile）。
 * @returns {Promise<{left:Float32Array,right:Float32Array}>} 左右のサンプル列（-1〜1）。ffmpeg が音声を読めない場合は reject します。
 */
function decodeStereo(filePath, { sampleRate, maxSeconds, execFileImpl = execFile }) {
  return new Promise((resolve, reject) => {
    execFileImpl(
      'ffmpeg',
      ['-v', 'error', '-nostdin', '-i', filePath, '-vn', '-t', String(maxSeconds),
        '-ac', String(CHANNEL_COUNT), '-ar', String(sampleRate), '-f', 'f32le', '-'],
      { encoding: 'buffer', maxBuffer: Math.ceil(maxSeconds * sampleRate * CHANNEL_COUNT * BYTES_PER_SAMPLE * OUTPUT_HEADROOM) },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(String(stderr || '').trim() || error.message));
          return;
        }
        try {
          resolve(stereoFromBuffer(stdout));
        } catch (parseError) {
          reject(parseError);
        }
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
 * 左右のサンプル列をまとめた二乗平均平方根（RMS、音の大きさの目安）を求めます。
 * @param {Float32Array} left 左のサンプル列（1件以上）。
 * @param {Float32Array} right 右のサンプル列（left と同じ長さ）。
 * @returns {number} RMS。
 */
function stereoRootMeanSquare(left, right) {
  let squaredSampleSum = 0;
  for (let sampleIndex = 0; sampleIndex < left.length; sampleIndex++) {
    squaredSampleSum += left[sampleIndex] * left[sampleIndex] + right[sampleIndex] * right[sampleIndex];
  }
  return Math.sqrt(squaredSampleSum / (CHANNEL_COUNT * left.length));
}

export { decodeStereo, stereoFromBuffer, stereoRootMeanSquare };
