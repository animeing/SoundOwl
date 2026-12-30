// 調と歌の高さの推定（backend-node/src/audio/pitchFeatures.js）を確かめる、合成した曲のステレオ音源を作ります。
// 結合試験（backend-node/integration/pitch-features.test.mjs）の音源は、次で書き出します。
//   node test_scripts/fixtures/pitch_feature_fixture_audio.mjs <書き出し先のディレクトリ>
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 左右に振った和音の伴奏（I-IV-V-I を2秒ずつ）と、真ん中に置いた旋律（その調の音階の 1〜5 番目の音を 0.5 秒ずつ）を重ねます。
// 旋律の音は 1・2・3・4・5 番目の音の繰り返しなので、よく出る音の高さ（中央値）は 3 番目の音になります。

const MIDI_A4 = 69;
const HZ_A4 = 440;
const HARMONIC_COUNT = 6;
// 和音は C3（MIDI 48）から主音の分だけ上げて鳴らす。
const CHORD_ROOT_MIDI = 48;
const BAR_SECONDS = 2;
const NOTE_SECONDS = 0.5;
const NOTE_GAP_SECONDS = 0.05;
// 伴奏の各音は左右どちらかに大きく振る（真ん中の旋律だけを歌として残すため）。
const ACCOMPANIMENT_PAN = 0.9;
const ACCOMPANIMENT_AMPLITUDE = 0.05;
const MELODY_AMPLITUDE = 0.08;
// 音の立ち上がりと終わりを 20 ms でなめらかにし、プチという音の広がりを避ける。
const FADE_PER_SECOND = 50;

const MAJOR_CHORDS = [[0, 4, 7], [5, 9, 12], [7, 11, 14], [0, 4, 7]];
const MINOR_CHORDS = [[0, 3, 7], [5, 8, 12], [7, 11, 14], [0, 3, 7]];
const MAJOR_SCALE = [0, 2, 4, 5, 7];
const MINOR_SCALE = [0, 2, 3, 5, 7];
const MELODY_STEPS = 5;

/** MIDI の音番号を周波数にする。 */
function midiToHz(midi) {
  return HZ_A4 * 2 ** ((midi - MIDI_A4) / 12);
}

/**
 * 音の一覧を、倍音を含む音として左右の列に書き込む。
 * @param {{seconds:number,sampleRate:number,notes:Array<{start:number,duration:number,midi:number,pan:number,amplitude:number}>}} options
 * @returns {{left:Float32Array,right:Float32Array}} 左右のサンプル列。
 */
function renderNotes({ seconds, sampleRate, notes }) {
  const length = Math.round(seconds * sampleRate);
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  for (const { start, duration, midi, pan, amplitude } of notes) {
    const first = Math.round(start * sampleRate);
    const end = Math.min(length, Math.round((start + duration) * sampleRate));
    const hz = midiToHz(midi);
    for (let index = first; index < end; index++) {
      const time = (index - first) / sampleRate;
      const fade = Math.min(1, time * FADE_PER_SECOND, ((end - index) / sampleRate) * FADE_PER_SECOND);
      let value = 0;
      for (let harmonic = 1; harmonic <= HARMONIC_COUNT; harmonic++) {
        if (hz * harmonic < sampleRate / 2) {
          value += Math.sin(2 * Math.PI * hz * harmonic * time) / harmonic;
        }
      }
      value *= amplitude * fade;
      left[index] += value * (1 - pan);
      right[index] += value * (1 + pan);
    }
  }
  return { left, right };
}

/**
 * 調と旋律の高さが分かっている合成曲を作る。
 * @param {{tonic:number,minor:boolean,melodyTonicMidi:number,seconds:number,sampleRate:number,melodyPan?:number}} options
 * 主音の音名（0 が C）、短調か、旋律の主音の MIDI の音番号、長さ（秒）、サンプリング周波数、旋律の左右の位置（既定は真ん中の 0）。
 * @returns {{left:Float32Array,right:Float32Array,key:number,vocalPitch:number}} 左右のサンプル列と、正解の調の番号・歌の高さ。
 */
function synthesizeTonalSong({ tonic, minor, melodyTonicMidi, seconds, sampleRate, melodyPan = 0 }) {
  const chords = minor ? MINOR_CHORDS : MAJOR_CHORDS;
  const scale = minor ? MINOR_SCALE : MAJOR_SCALE;
  const notes = [];
  for (let bar = 0; bar * BAR_SECONDS < seconds; bar++) {
    chords[bar % chords.length].forEach((interval, voice) => notes.push({
      start: bar * BAR_SECONDS,
      duration: BAR_SECONDS,
      midi: CHORD_ROOT_MIDI + tonic + interval,
      pan: voice % 2 === 0 ? -ACCOMPANIMENT_PAN : ACCOMPANIMENT_PAN,
      amplitude: ACCOMPANIMENT_AMPLITUDE,
    }));
  }
  for (let step = 0; step * NOTE_SECONDS < seconds; step++) {
    notes.push({
      start: step * NOTE_SECONDS,
      duration: NOTE_SECONDS - NOTE_GAP_SECONDS,
      midi: melodyTonicMidi + scale[step % MELODY_STEPS],
      pan: melodyPan,
      amplitude: MELODY_AMPLITUDE,
    });
  }
  return {
    ...renderNotes({ seconds, sampleRate, notes }),
    key: tonic + (minor ? 12 : 0),
    vocalPitch: melodyTonicMidi + scale[2],
  };
}

// 結合試験の音源。new は未登録、registered は試験が先に登録済み（調と歌の高さは未計測）として入れる曲。
// broken は WAV の形式番号を存在しない値（0x7777）にしたもので、ffmpeg は音声を取り出せない。
const PITCH_FEATURE_FIXTURE_SONGS = Object.freeze([
  { file: 'pitch-features-new-c-major.wav', state: 'new', tonic: 0, minor: false, melodyTonicMidi: 60 },
  { file: 'pitch-features-new-a-minor.wav', state: 'new', tonic: 9, minor: true, melodyTonicMidi: 69 },
  { file: 'pitch-features-registered-g-major.wav', state: 'registered', tonic: 7, minor: false, melodyTonicMidi: 55 },
  { file: 'pitch-features-registered-b-minor.wav', state: 'registered', tonic: 11, minor: true, melodyTonicMidi: 71 },
  { file: 'pitch-features-registered-broken.wav', state: 'registered', broken: true },
]);
const FIXTURE_SAMPLE_RATE = 22050;
const FIXTURE_SECONDS = 12;

/**
 * 左右の波形を 16 bit ステレオの WAV にします。
 * @param {Float32Array} left -1〜1 の左の波形。
 * @param {Float32Array} right -1〜1 の右の波形。
 * @param {number} sampleRate サンプリング周波数。
 * @returns {Buffer} WAV ファイルの内容。
 */
function encodeStereoWav(left, right, sampleRate) {
  const dataSize = left.length * 4;
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write('RIFF', 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write('WAVE', 8);
  buffer.write('fmt ', 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(2, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 4, 28);
  buffer.writeUInt16LE(4, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36);
  buffer.writeUInt32LE(dataSize, 40);
  const toInt16 = (sample) => Math.round(Math.max(-1, Math.min(1, sample)) * 32767);
  for (let index = 0; index < left.length; index += 1) {
    buffer.writeInt16LE(toInt16(left[index]), 44 + index * 4);
    buffer.writeInt16LE(toInt16(right[index]), 46 + index * 4);
  }
  return buffer;
}

/**
 * 結合試験の音源1件分のファイル内容と、正解の調・歌の高さを作ります。
 * @param {typeof PITCH_FEATURE_FIXTURE_SONGS[number]} song PITCH_FEATURE_FIXTURE_SONGS の1件。
 * @returns {{wav:Buffer,key:number|null,vocalPitch:number|null}} WAV の内容と正解（壊れた音源は null）。
 */
function pitchFeatureFixtureFile(song) {
  const tonic = song.broken ? 0 : song.tonic;
  const synthesized = synthesizeTonalSong({
    tonic,
    minor: Boolean(song.minor),
    melodyTonicMidi: song.melodyTonicMidi ?? 60,
    seconds: FIXTURE_SECONDS,
    sampleRate: FIXTURE_SAMPLE_RATE,
  });
  const wav = encodeStereoWav(synthesized.left, synthesized.right, FIXTURE_SAMPLE_RATE);
  if (song.broken) {
    wav.writeUInt16LE(0x7777, 20);
    return { wav, key: null, vocalPitch: null };
  }
  return { wav, key: synthesized.key, vocalPitch: synthesized.vocalPitch };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outputDirectory = process.argv[2];
  if (!outputDirectory) {
    console.error('usage: node pitch_feature_fixture_audio.mjs <output directory>');
    process.exit(1);
  }
  fs.mkdirSync(outputDirectory, { recursive: true });
  for (const song of PITCH_FEATURE_FIXTURE_SONGS) {
    fs.writeFileSync(path.join(outputDirectory, song.file), pitchFeatureFixtureFile(song).wav);
  }
}

export { PITCH_FEATURE_FIXTURE_SONGS, encodeStereoWav, renderNotes, synthesizeTonalSong, pitchFeatureFixtureFile };
