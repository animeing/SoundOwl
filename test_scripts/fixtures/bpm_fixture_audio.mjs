// テンポが分かっている試験用の曲と、拍の無い持続音・解析できない音源を合成します。
// ドラム（キック・スネア・ハイハット）、ベース、和音、旋律を重ねた単純な曲で、
// 同じ引数からは常に同じ波形を作ります（乱数は種から作る）。
// node test_scripts/fixtures/bpm_fixture_audio.mjs <出力先ディレクトリ> で BPM 結合試験用の音源を書き出します。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 実際の録音（recordings/README.md に出所と権利を書いた、パブリックドメインと CC BY 4.0 の録音）を置いたディレクトリ。 */
const RECORDINGS_DIRECTORY = path.join(path.dirname(fileURLToPath(import.meta.url)), 'recordings');

const FIXTURE_SAMPLE_RATE = 22050;

/**
 * BPM 結合試験で書き出す音源。
 * state は試験開始時の曲の状態（new: 未登録、unmeasured: 登録済み・BPM 未計測、measured: 登録済み・BPM 計測済み）、
 * audio は音源の種類（beat: 拍あり、no_beat: 拍の無い持続音、broken: ffmpeg が解析できない音源、
 * recording: 実際の録音（recording にファイル名、expect に確かめ方。下の一覧の注を参照））。
 * bpm は拍ありの曲の正解、storedBpm は計測済みとして試験前に入れておく値（測り直されないことを確かめる）。
 */
const BPM_FIXTURE_SONGS = [
  { file: 'bpm-new-beat-128.wav', state: 'new', audio: 'beat', bpm: 128, pattern: 'four' },
  { file: 'bpm-new-no-beat.wav', state: 'new', audio: 'no_beat' },
  { file: 'bpm-new-broken.wav', state: 'new', audio: 'broken' },
  { file: 'bpm-unmeasured-beat-92.wav', state: 'unmeasured', audio: 'beat', bpm: 92, pattern: 'rock' },
  { file: 'bpm-unmeasured-no-beat.wav', state: 'unmeasured', audio: 'no_beat' },
  { file: 'bpm-unmeasured-broken.wav', state: 'unmeasured', audio: 'broken' },
  { file: 'bpm-measured-beat-120.wav', state: 'measured', audio: 'beat', bpm: 120, pattern: 'rock', storedBpm: 77 },
  { file: 'bpm-measured-no-beat.wav', state: 'measured', audio: 'no_beat', storedBpm: 0 },
  { file: 'bpm-measured-broken.wav', state: 'measured', audio: 'broken', storedBpm: 66 },
  // 0（テンポを決められない）で計測済みの曲は、全体登録で測り直さない。測り直すと 120 が入る拍のある曲にして、0 のままであることを確かめる。
  { file: 'bpm-measured-zero-beat-120.wav', state: 'measured', audio: 'beat', bpm: 120, pattern: 'rock', storedBpm: 0 },
  // 実際の録音。expect で確かめ方を分ける。
  //   tempo:            正解のテンポ（referenceBpm）と、拍の同じ速さ（倍・半分でない）で ±4%（tolerance があればその割合）以内。
  //                     ±4% は、テンポ推定の評価で一般的な許容幅で、ffmpeg の版の違いも含む。reference は正解の出所:
  //                     annotation はデータセットに付いた拍の注釈（人が付けた拍、または演奏が合わせたメトロノーム）の間隔の中央値、
  //                     librosa は人の注釈が無い録音で、librosa 0.11 の beat_track（既定の 22050 Hz・hop 512）の
  //                     拍の間隔の中央値（この PR とは別の求め方）。読み込みの設定を変えても拍の速さが変わらない録音だけに使う。
  //   tempo-unverified: 0 ではないことだけを確かめる。人の注釈が無く、別の方法の値が合わないか、設定で大きく変わるため、期待値にしない。
  //   none:             テンポの無い録音（鯨の歌、加速し続けるスネア、朗読2つ）。0 が入る。
  //   false-tempo:      拍の無い朗読。0 にしたいが今は BPM が付く（既知の誤検出）。BPM が付くこと（0 でないこと）を確かめ、
  //                     0 になったら none に移す。
  // 前の方式（#551）で 0 になっていた録音（弦楽合奏、吹奏の讃美歌2つ、ギターの演奏2つ）を含め、そのうち4つは登録済みで BPM 未計測の曲として BPM だけを測る。
  { file: 'bpm-unmeasured-brahms.ogg', state: 'unmeasured', audio: 'recording', recording: 'brahms-hungarian-dance-5.ogg', expect: 'tempo', reference: 'librosa', referenceBpm: 152.0 },
  // テンポを揺らした讃美歌。今の推定は 105.2 だが、librosa は読み込みの設定（11025〜48000 Hz、hop 256・512）だけで 99.4〜129.2 と変わり、裏付けにならない。
  { file: 'bpm-unmeasured-chorale-tempo.ogg', state: 'unmeasured', audio: 'recording', recording: 'drese-jesu-geh-voran-tempo.ogg', expect: 'tempo-unverified' },
  // ギターの演奏（GuitarSet）。演奏者がメトロノーム（130・84 BPM）に合わせて弾いた録音で、拍の注釈もメトロノームの拍。
  { file: 'bpm-unmeasured-guitar-jazz.ogg', state: 'unmeasured', audio: 'recording', recording: 'guitarset-jazz-130-comp.ogg', expect: 'tempo', reference: 'annotation', referenceBpm: 130.0 },
  { file: 'bpm-unmeasured-guitar-solo.ogg', state: 'unmeasured', audio: 'recording', recording: 'guitarset-singer-songwriter-84-solo.ogg', expect: 'tempo', reference: 'annotation', referenceBpm: 84.0 },
  { file: 'bpm-new-orchestra.ogg', state: 'new', audio: 'recording', recording: 'sugar-plum-fairy.ogg', expect: 'tempo', reference: 'librosa', referenceBpm: 112.3 },
  // カンドンベの太鼓の合奏。専門家が付けた拍の注釈（先頭 45 秒の拍の間隔の中央値 134.6）。
  { file: 'bpm-new-candombe.ogg', state: 'new', audio: 'recording', recording: 'candombe-ansina-1995-01.ogg', expect: 'tempo', reference: 'annotation', referenceBpm: 134.6 },
  // 一定テンポの讃美歌。録音の元の ChoraleBricks に付いた、楽譜の4分音符と録音の時刻の対応（この録音のサックス・クラリネット・
  // トランペットの3本の中央値）から拍の間隔の中央値が 72.6。拍ごとのテンポが中央の半分で 69〜76 と揺れ、フェルマータもあるため ±6% にした。
  // librosa の 136 はこの拍とも倍の拍とも合わない値だった。
  { file: 'bpm-new-chorale.ogg', state: 'new', audio: 'recording', recording: 'drese-jesu-geh-voran.ogg', expect: 'tempo', reference: 'annotation', referenceBpm: 72.6, tolerance: 0.06 },
  // ジャズ。今の推定（前の方式も）は 104.1 だが、librosa は 129.2、1.85 秒ごとに繰り返す4拍の型からは約 130 で、今の推定は 4:5 の読み違い。
  { file: 'bpm-new-jazz.ogg', state: 'new', audio: 'recording', recording: 'vibe-ace.ogg', expect: 'tempo-unverified' },
  // テンポの無い録音（周期の無い鯨の歌、加速し続けるスネア）。テンポを決められない印の 0 が入る。
  { file: 'bpm-new-humpback.ogg', state: 'new', audio: 'recording', recording: 'glacier-bay-humpback.ogg', expect: 'none' },
  { file: 'bpm-new-accelerating-snare.ogg', state: 'new', audio: 'recording', recording: 'snare-accelerate.ogg', expect: 'none' },
  // 朗読3つ。2つは拍の間隔そのものの相関を見るようにしてから 0 になった。残る1つは既知の誤検出。
  { file: 'bpm-new-speech-1.ogg', state: 'new', audio: 'recording', recording: 'speech-sense-and-sensibility.ogg', expect: 'none' },
  { file: 'bpm-new-speech-2.ogg', state: 'new', audio: 'recording', recording: 'speech-age-of-chivalry.ogg', expect: 'none' },
  { file: 'bpm-new-speech-3.ogg', state: 'new', audio: 'recording', recording: 'speech-ashiel-mystery.ogg', expect: 'false-tempo' },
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
  // 無い名前を黙ってロックとして合成すると、別の曲を試したつもりの試験が通ってしまう。
  if (!['rock', 'four', 'halftime'].includes(pattern)) throw new Error(`Unknown pattern: ${pattern}`);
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
 * テンポの揺れる、拍を刻む打楽器の無いピアノ曲を合成します。毎拍の和音と8分の分散和音を、人の演奏のように拍ごとに少しずらし、
 * テンポを周期的に揺らします（ルバート）。前の方式（#551）は、こうした曲の多くでテンポを決められず 0 にしていた。
 * @param {number} bpm 揺れの中心のテンポ。
 * @param {{sampleRate?:number,seconds?:number,seed?:number,jitterMs?:number,driftPercent?:number,driftSeconds?:number}} [options]
 * jitterMs は音ごとのずれの標準偏差、driftPercent はテンポの揺れ幅、driftSeconds は揺れの周期。
 * @returns {Float32Array} -1〜1 のモノラル波形。
 */
function synthesizeRubatoPiano(bpm, { sampleRate = 22050, seconds = 60, seed = 1, jitterMs = 25, driftPercent = 10, driftSeconds = 9 } = {}) {
  const random = createRandom(seed);
  const length = Math.floor(sampleRate * seconds);
  const samples = new Float32Array(length);
  const gaussian = () => Math.sqrt(-2 * Math.log(random() + 1e-12)) * Math.cos(2 * Math.PI * random());
  const note = (start, frequency, level, decaySeconds) => {
    const first = Math.floor(start * sampleRate);
    for (let index = 0; index < sampleRate * decaySeconds * 3 && first + index < length; index += 1) {
      if (first + index < 0) continue;
      const time = index / sampleRate;
      let value = 0;
      for (let harmonic = 1; harmonic <= 5; harmonic += 1) value += Math.sin(2 * Math.PI * frequency * harmonic * time) / harmonic;
      samples[first + index] += value * level * Math.min(1, time * 250) * Math.exp(-time / decaySeconds);
    }
  };
  const chords = [[130.8, 164.8, 196], [110, 130.8, 164.8], [87.3, 110, 130.8], [98, 123.5, 146.8]];
  let time = 0.5;
  for (let eighth = 0; time < seconds; eighth += 1) {
    const chord = chords[Math.floor(eighth / 8) % chords.length];
    const played = time + (gaussian() * jitterMs) / 1000;
    if (eighth % 2 === 0) {
      for (const frequency of chord) note(played, frequency, 0.1, 0.8);
    }
    note(played, chord[eighth % 3] * 4, 0.12, 0.5);
    const tempo = bpm * (1 + (driftPercent / 100) * Math.sin((2 * Math.PI * time) / driftSeconds));
    time += 30 / tempo;
  }
  let peak = 0;
  for (let index = 0; index < length; index += 1) peak = Math.max(peak, Math.abs(samples[index]));
  for (let index = 0; index < length; index += 1) samples[index] = (samples[index] / peak) * 0.8;
  return samples;
}

/**
 * テンポが一定に定まらない（加速し続ける）スネアの連打を合成します。拍の間隔が毎拍変わるため、1つのテンポには決まらない。
 * @param {{sampleRate?:number,seconds?:number,startBpm?:number,endBpm?:number,seed?:number}} [options] 始めと終わりのテンポ。
 * @returns {Float32Array} -1〜1 のモノラル波形。
 */
function synthesizeAcceleratingSnare({ sampleRate = 22050, seconds = 30, startBpm = 60, endBpm = 240, seed = 5 } = {}) {
  const random = createRandom(seed);
  const samples = new Float32Array(Math.floor(sampleRate * seconds));
  for (let time = 0.2; time < seconds;) {
    const first = Math.floor(time * sampleRate);
    for (let index = 0; index < sampleRate * 0.06 && first + index < samples.length; index += 1) {
      samples[first + index] += (random() * 2 - 1) * 0.5 * Math.exp((-index / sampleRate) * 60);
    }
    time += 60 / (startBpm * (endBpm / startBpm) ** (time / seconds));
  }
  return samples;
}

/**
 * 拍の無い持続音（オルガンのように鳴り続ける和音）を合成します。音の立ち上がりも音量の揺れも無い。
 * @param {{sampleRate?:number,seconds?:number,frequencies?:number[]}} [options] 和音の周波数。
 * @returns {Float32Array} -1〜1 のモノラル波形。
 */
function synthesizeDrone({ sampleRate = 22050, seconds = 20, frequencies = [110, 164.8, 220] } = {}) {
  const samples = new Float32Array(Math.floor(sampleRate * seconds));
  const level = 0.6 / frequencies.length;
  for (let index = 0; index < samples.length; index += 1) {
    const time = index / sampleRate;
    for (const frequency of frequencies) {
      samples[index] += Math.sin(2 * Math.PI * frequency * time) * level;
    }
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

/**
 * 結合試験の音源1件分のファイル内容を作ります。
 * broken は WAV の形式番号を存在しない値（0x7777）にしたもので、タグは読めても ffmpeg は音声を取り出せない。
 * recording は recordings ディレクトリの録音をそのまま使う。
 * @param {{audio:'beat'|'no_beat'|'broken'|'recording',bpm?:number,pattern?:'rock'|'four'|'halftime',recording?:string}} song BPM_FIXTURE_SONGS の1件。
 * @returns {Buffer} 音源ファイルの内容（合成した曲は WAV）。
 */
function fixtureFile(song) {
  const sampleRate = FIXTURE_SAMPLE_RATE;
  if (song.audio === 'recording') {
    return fs.readFileSync(path.join(RECORDINGS_DIRECTORY, song.recording));
  }
  if (song.audio === 'beat') {
    return encodeWav(synthesizeSong(song.bpm, { sampleRate, pattern: song.pattern }), sampleRate);
  }
  if (song.audio === 'no_beat') {
    return encodeWav(synthesizeDrone({ sampleRate }), sampleRate);
  }
  const wav = encodeWav(synthesizeSong(120, { sampleRate, seconds: 10 }), sampleRate);
  wav.writeUInt16LE(0x7777, 20);
  return wav;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outputDirectory = process.argv[2];
  if (!outputDirectory) {
    console.error('usage: node bpm_fixture_audio.mjs <output directory>');
    process.exit(1);
  }
  fs.mkdirSync(outputDirectory, { recursive: true });
  for (const song of BPM_FIXTURE_SONGS) {
    fs.writeFileSync(path.join(outputDirectory, song.file), fixtureFile(song));
  }
}

export {
  BPM_FIXTURE_SONGS,
  createRandom,
  encodeWav,
  fixtureFile,
  synthesizeAcceleratingSnare,
  synthesizeDrone,
  synthesizeRubatoPiano,
  synthesizeSong,
};
