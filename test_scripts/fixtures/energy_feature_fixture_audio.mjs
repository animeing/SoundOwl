// 音の詰まり具合・勢いの変化・明るさの推定（backend-node/src/audio/energyFeatures.js）を確かめる、合成したモノラル音源を作ります。
// 結合試験（backend-node/integration/energy-features.test.mjs）の音源は、次で書き出します。
//   node test_scripts/fixtures/energy_feature_fixture_audio.mjs <書き出し先のディレクトリ>
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 打撃音は、5 ミリ秒で消える雑音（ハイハットやスネアに近い音）。乱数は種を固定し、毎回同じ音にする。
const CLICK_DECAY_SECONDS = 0.005;
const CLICK_LENGTH_SECONDS = 0.03;
const CLICK_AMPLITUDE = 0.5;
// 拍の間を刻む音は、拍の音より小さくする（実際の曲のハイハットのように）。
const SUBDIVISION_AMPLITUDE = 0.25;
const TONE_AMPLITUDE = 0.3;
const NOISE_AMPLITUDE = 0.3;

/** 種を固定した乱数（-1〜1）。 */
function noiseSource(seed = 1) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state / 0xffffffff) * 2 - 1;
  };
}

/**
 * 1秒に perSecond 回の打撃音を鳴らし、subdivisions が 2 以上なら拍の間をその数に刻む小さな打撃音も鳴らします。
 * @param {{seconds:number,sampleRate:number,perSecond:number,subdivisions?:number}} options
 * @returns {Float32Array} モノラルのサンプル列。
 */
function clickTrack({ seconds, sampleRate, perSecond, subdivisions = 1 }) {
  const samples = new Float32Array(Math.round(seconds * sampleRate));
  const noise = noiseSource();
  const step = 1 / (perSecond * subdivisions);
  for (let index = 0; index * step < seconds; index++) {
    const amplitude = index % subdivisions === 0 ? CLICK_AMPLITUDE : SUBDIVISION_AMPLITUDE;
    const first = Math.round(index * step * sampleRate);
    const end = Math.min(samples.length, first + Math.round(CLICK_LENGTH_SECONDS * sampleRate));
    for (let position = first; position < end; position++) {
      samples[position] += amplitude * noise() * Math.exp(-(position - first) / sampleRate / CLICK_DECAY_SECONDS);
    }
  }
  return samples;
}

// 弾いてすぐ消える音（ギターやピアノに近い音）。0.15 秒で小さくなる正弦波を、4度ずつ高さを変えて鳴らす。
const PLUCK_DECAY_SECONDS = 0.15;
const PLUCK_LENGTH_SECONDS = 0.6;
const PLUCK_BASE_HZ = 220;

/**
 * 1秒に perSecond 回、弾いてすぐ消える音を、振幅 amplitude で鳴らします。
 * @param {{seconds:number,sampleRate:number,perSecond:number,amplitude:number}} options
 * @returns {Float32Array} モノラルのサンプル列。
 */
function pluckedNotes({ seconds, sampleRate, perSecond, amplitude }) {
  const samples = new Float32Array(Math.round(seconds * sampleRate));
  for (let index = 0; index * (1 / perSecond) < seconds; index++) {
    const hz = PLUCK_BASE_HZ * 2 ** (((index * 5) % 12) / 12);
    const first = Math.round((index / perSecond) * sampleRate);
    const end = Math.min(samples.length, first + Math.round(PLUCK_LENGTH_SECONDS * sampleRate));
    for (let position = first; position < end; position++) {
      const time = (position - first) / sampleRate;
      samples[position] += amplitude * Math.sin(2 * Math.PI * hz * time) * Math.exp(-time / PLUCK_DECAY_SECONDS);
    }
  }
  return samples;
}

/**
 * 1つの低い音（正弦波）を鳴らし続けます。
 * @param {{seconds:number,sampleRate:number,hz:number}} options
 * @returns {Float32Array} モノラルのサンプル列。
 */
function lowTone({ seconds, sampleRate, hz }) {
  return Float32Array.from({ length: Math.round(seconds * sampleRate) }, (_, index) => TONE_AMPLITUDE * Math.sin((2 * Math.PI * hz * index) / sampleRate));
}

/**
 * 白色雑音（すべての高さが同じ強さ）を鳴らし続けます。
 * @param {{seconds:number,sampleRate:number}} options
 * @returns {Float32Array} モノラルのサンプル列。
 */
function whiteNoise({ seconds, sampleRate }) {
  const noise = noiseSource(7);
  return Float32Array.from({ length: Math.round(seconds * sampleRate) }, () => NOISE_AMPLITUDE * noise());
}

// 前半を小さくする量。EBU R128 のラウドネスレンジは、曲の音量より 20 LU 以上静かな所を数えないため、それより小さい差にする。
const QUIET_HALF_DB = -12;

/**
 * 前半を小さく（-12 dB）、後半を大きくした打撃音の曲。音量の幅（LRA）が大きくなる。
 * @param {{seconds:number,sampleRate:number,perSecond:number}} options
 * @returns {Float32Array} モノラルのサンプル列。
 */
function quietThenLoud({ seconds, sampleRate, perSecond }) {
  const samples = clickTrack({ seconds, sampleRate, perSecond });
  const half = samples.length >> 1;
  for (let index = 0; index < half; index++) {
    samples[index] *= 10 ** (QUIET_HALF_DB / 20);
  }
  return samples;
}

// 結合試験の曲。state が new は全体登録で新しく登録する曲、registered は特徴量が未計測のまま登録済みにしておく曲。
// 期待する値の向き（多い・少ない、明るい・暗い、幅が大きい・小さい）を確かめる。
const ENERGY_FEATURE_FIXTURE_SONGS = Object.freeze([
  { file: 'energy-features-sparse.wav', state: 'new', kind: 'clicks', perSecond: 2, subdivisions: 1 },
  { file: 'energy-features-busy.wav', state: 'new', kind: 'clicks', perSecond: 2, subdivisions: 4 },
  { file: 'energy-features-dynamic.wav', state: 'registered', kind: 'quietThenLoud', perSecond: 4 },
  { file: 'energy-features-dark.wav', state: 'registered', kind: 'lowTone', hz: 110 },
  // 先頭2分が無音で、その後に打撃音が鳴る曲。打撃音の数と明るさは決めず、音量の幅は曲全体で測る。
  { file: 'energy-features-late-start.wav', state: 'new', kind: 'lateStart', perSecond: 4, silentSeconds: 130, seconds: 150 },
]);
const FIXTURE_SECONDS = 30;
const FIXTURE_SAMPLE_RATE = 22050;

/**
 * 結合試験の1曲のサンプル列を作ります。
 * @param {(typeof ENERGY_FEATURE_FIXTURE_SONGS)[number]} song 曲。
 * @returns {Float32Array} モノラルのサンプル列。
 */
function energyFeatureFixtureSamples(song) {
  const options = { seconds: song.seconds ?? FIXTURE_SECONDS, sampleRate: FIXTURE_SAMPLE_RATE };
  if (song.kind === 'lateStart') {
    const samples = new Float32Array(Math.round(options.seconds * FIXTURE_SAMPLE_RATE));
    samples.set(clickTrack({ ...options, seconds: options.seconds - song.silentSeconds, perSecond: song.perSecond }), song.silentSeconds * FIXTURE_SAMPLE_RATE);
    return samples;
  }
  if (song.kind === 'clicks') return clickTrack({ ...options, perSecond: song.perSecond, subdivisions: song.subdivisions });
  if (song.kind === 'quietThenLoud') return quietThenLoud({ ...options, perSecond: song.perSecond });
  return lowTone({ ...options, hz: song.hz });
}

/**
 * モノラルのサンプル列を 16 bit の WAV にします。
 * @param {Float32Array} samples サンプル列（-1〜1）。
 * @param {number} sampleRate サンプリング周波数。
 * @returns {Buffer} WAV ファイルの中身。
 */
function wavFile(samples, sampleRate) {
  const buffer = Buffer.alloc(44 + samples.length * 2);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + samples.length * 2, 4);
  buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(samples.length * 2, 40);
  samples.forEach((sample, index) => buffer.writeInt16LE(Math.round(Math.max(-1, Math.min(1, sample)) * 32767), 44 + index * 2));
  return buffer;
}

/**
 * 結合試験の1曲を WAV にします。
 * @param {(typeof ENERGY_FEATURE_FIXTURE_SONGS)[number]} song 曲。
 * @returns {Buffer} WAV ファイルの中身。
 */
function energyFeatureFixtureFile(song) {
  return wavFile(energyFeatureFixtureSamples(song), FIXTURE_SAMPLE_RATE);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const directory = process.argv[2];
  if (!directory) {
    console.error('usage: node test_scripts/fixtures/energy_feature_fixture_audio.mjs <directory>');
    process.exit(2);
  }
  fs.mkdirSync(directory, { recursive: true });
  for (const song of ENERGY_FEATURE_FIXTURE_SONGS) {
    fs.writeFileSync(path.join(directory, song.file), energyFeatureFixtureFile(song));
  }
}

export { ENERGY_FEATURE_FIXTURE_SONGS, clickTrack, energyFeatureFixtureFile, lowTone, pluckedNotes, quietThenLoud, whiteNoise };
