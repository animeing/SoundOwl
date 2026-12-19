// テンポが分かっている試験用の曲を合成します。
// ドラム（キック・スネア・ハイハット）、ベース、和音、旋律を重ねた単純な曲で、
// 同じ引数からは常に同じ波形を作ります（乱数は種から作る）。
// node test_scripts/fixtures/bpm_fixture_audio.mjs <出力先ディレクトリ> で BPM 結合試験用の WAV を書き出します。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** BPM 結合試験で書き出す曲。ファイル名と正解の BPM。 */
const BPM_FIXTURE_SONGS = [
  { file: 'bpm-128-four-on-the-floor.wav', bpm: 128, pattern: 'four' },
  { file: 'bpm-92-rock.wav', bpm: 92, pattern: 'rock' },
];

/**
 * 種から決まった列を返す乱数を作ります。
 * @param {number} seed 種。
 * @returns {()=>number} 0 以上 1 未満の値を返す関数。
 */
function createRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

/**
 * テンポの決まった曲を合成します。
 * @param {number} bpm 曲のテンポ。
 * @param {{sampleRate?:number,seconds?:number,seed?:number,pattern?:'rock'|'four'|'halftime',noise?:number}} [options]
 * pattern は rock（1・3拍目にキック、2・4拍目にスネア、8分のハイハット）、four（毎拍キック、裏拍にハイハット）、
 * halftime（1拍目にキック、3拍目にスネア、8分のハイハット）。noise は全体に足す雑音の大きさ。
 * @returns {Float32Array} -1〜1 のモノラル波形。
 */
function synthesizeSong(bpm, { sampleRate = 22050, seconds = 40, seed = 1, pattern = 'rock', noise = 0.01 } = {}) {
  const random = createRandom(seed);
  const length = Math.floor(sampleRate * seconds);
  const samples = new Float32Array(length);
  const beat = 60 / bpm;
  const add = (start, duration, voice) => {
    const first = Math.floor(start * sampleRate);
    const count = Math.floor(duration * sampleRate);
    for (let index = 0; index < count && first + index < length; index += 1) {
      samples[first + index] += voice(index / sampleRate);
    }
  };
  const kick = (time) => Math.sin(2 * Math.PI * (50 + 80 * Math.exp(-time * 30)) * time) * Math.exp(-time * 12) * 0.8;
  const snare = (time) => ((random() * 2 - 1) * 0.5 + Math.sin(2 * Math.PI * 190 * time) * 0.25) * Math.exp(-time * 20);
  const hat = (time) => (random() * 2 - 1) * 0.15 * Math.exp(-time * 80);
  const tone = (frequency, level) => (time) => Math.sin(2 * Math.PI * frequency * time) * level * Math.min(1, time * 200) * Math.exp(-time * 3);
  // 1小節ごとに変わる和音（I–vi–IV–V）。根音をベースに、3音を和音に使う。
  const chords = [[110, 138.6, 164.8], [92.5, 110, 138.6], [73.4, 92.5, 110], [82.4, 103.8, 123.5]];
  const melody = [440, 493.9, 554.4, 659.3, 554.4, 493.9, 440, 370];

  for (let index = 0; index * beat < seconds; index += 1) {
    const time = index * beat;
    const position = index % 4;
    const chord = chords[Math.floor(index / 4) % chords.length];
    if (pattern === 'four') {
      add(time, 0.25, kick);
      add(time + beat / 2, 0.05, hat);
    } else {
      const kickBeats = pattern === 'halftime' ? [0] : [0, 2];
      const snareBeats = pattern === 'halftime' ? [2] : [1, 3];
      if (kickBeats.includes(position)) add(time, 0.25, kick);
      if (snareBeats.includes(position)) add(time, 0.18, snare);
      add(time, 0.05, hat);
      add(time + beat / 2, 0.05, hat);
    }
    add(time, beat * 0.9, tone(chord[0] / 2, 0.25));
    if (position === 0) {
      for (const frequency of chord) add(time, beat * 3.5, tone(frequency * 2, 0.06));
    }
    if (position % 2 === 1) add(time, beat * 0.45, tone(melody[index % melody.length], 0.08));
  }
  let peak = 0;
  for (let index = 0; index < length; index += 1) {
    samples[index] += (random() * 2 - 1) * noise;
    peak = Math.max(peak, Math.abs(samples[index]));
  }
  for (let index = 0; index < length; index += 1) {
    samples[index] = (samples[index] / peak) * 0.8;
  }
  return samples;
}

/**
 * モノラル波形を 16bit PCM の WAV にします。
 * @param {Float32Array} samples -1〜1 のモノラル波形。
 * @param {number} sampleRate サンプリング周波数。
 * @returns {Buffer} WAV ファイルの内容。
 */
function encodeWav(samples, sampleRate) {
  const dataSize = samples.length * 2;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);
  for (let index = 0; index < samples.length; index += 1) {
    buffer.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[index])) * 32767), 44 + index * 2);
  }
  return buffer;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outputDirectory = process.argv[2];
  if (!outputDirectory) {
    console.error('usage: node bpm_fixture_audio.mjs <output directory>');
    process.exit(1);
  }
  fs.mkdirSync(outputDirectory, { recursive: true });
  for (const song of BPM_FIXTURE_SONGS) {
    const sampleRate = 22050;
    fs.writeFileSync(path.join(outputDirectory, song.file), encodeWav(synthesizeSong(song.bpm, { sampleRate, pattern: song.pattern }), sampleRate));
  }
}

export { BPM_FIXTURE_SONGS, createRandom, encodeWav, synthesizeSong };
