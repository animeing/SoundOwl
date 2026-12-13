const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const effectSource = readFileSync(
  path.join(__dirname, '../src/audio/effect/soundSculpt/SoundSculptEffectComponent.js'),
  'utf8'
);

const BANDS = [8, 16, 32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000, 24000];
const SAMPLE_RATE = 48000;
const BIN_COUNT = 2048;

// 実クラスを読み込み、Web Audio API と setInterval の境界だけを差し替える。
async function createEffect() {
  let tick = null;
  const context = vm.createContext({
    console: { log() {}, error() {} },
    setInterval: callback => {
      tick = callback;
      return 1;
    },
    clearInterval() {}
  });
  const source = new vm.SourceTextModule(effectSource, { context });
  await source.link(specifier => {
    if (specifier === '../../../base') {
      return new vm.SyntheticModule(['BaseFrameWork'], function () {
        this.setExport('BaseFrameWork', { AnimationFrame: class { stopAnimation() {} } });
      }, { context });
    }
    if (specifier === '../AudioComponent') {
      return new vm.SyntheticModule(['AudioComponent'], function () {
        this.setExport('AudioComponent', class {
          setAudioContext(audioContext) {
            this.audioContext = audioContext;
          }
          set isUse(isUse) {
            if (this._isUse === isUse) {
              return;
            }
            this._setUse(isUse);
          }
          get isUse() {
            return this._isUse;
          }
          _setUse(isUse) {
            this._isUse = isUse;
          }
        });
      }, { context });
    }
    if (specifier === '../equalizer/AudioEqualizerComponent') {
      return new vm.SyntheticModule(['AudioEqualizerComponent'], function () {
        this.setExport('AudioEqualizerComponent', class {});
      }, { context });
    }
    throw new Error('Unexpected import: ' + specifier);
  });
  await source.evaluate();

  const filters = {};
  for (const hz of BANDS) {
    filters[hz] = { gain: { value: 0 } };
  }
  const equalizer = { gains: BANDS.map(hz => ({ hz, gain: 0 })), filters };
  let current = new Uint8Array(BIN_COUNT);
  const analyser = {
    fftSize: 0,
    frequencyBinCount: BIN_COUNT,
    getByteFrequencyData(target) {
      target.set(current);
    }
  };
  const effect = new source.namespace.SoundSculptEffectComponent(equalizer);
  effect.isUse = true;
  effect.setAudioContext({ sampleRate: SAMPLE_RATE, createAnalyser: () => analyser });
  effect.reset();
  return {
    effect,
    filters,
    frame(spectrum) {
      current = spectrum;
      tick();
    }
  };
}

// 低域ほど大きく、16.5kHz以上が無い（非可逆圧縮の音源に近い）スペクトル。
function musicSpectrum(level, time = 0) {
  const spectrum = new Uint8Array(BIN_COUNT);
  for (let i = 1; i < BIN_COUNT; i++) {
    const hz = i * SAMPLE_RATE / (BIN_COUNT * 2);
    let value = 200 - 18 * Math.log2(hz / 50 + 1);
    if (hz > 16500) {
      value = 0;
    }
    value += 6 * Math.sin(i * 12.9898 + time * 78.233);
    spectrum[i] = Math.max(0, Math.min(255, Math.round(value * level)));
  }
  return spectrum;
}

test('a quiet first frame after a track change does not pin the gains for the whole track', async () => {
  const { filters, frame } = await createEffect();
  // 曲の切替直後は、前の曲の減衰した余韻など小さな値が入る。
  frame(musicSpectrum(0.1));
  for (let i = 1; i < 600; i++) {
    frame(musicSpectrum(1, i / 60));
  }
  for (const hz of BANDS) {
    assert.ok(
      Math.abs(filters[hz].gain.value) < 9.9,
      `${hz} Hz stays inside the limit after 10 s (was ${filters[hz].gain.value})`
    );
  }
});

test('the result does not depend on the level of the first frame', async () => {
  const quiet = await createEffect();
  const loud = await createEffect();
  quiet.frame(musicSpectrum(0.1));
  loud.frame(musicSpectrum(1));
  for (let i = 1; i < 600; i++) {
    quiet.frame(musicSpectrum(1, i / 60));
    loud.frame(musicSpectrum(1, i / 60));
  }
  for (const hz of BANDS) {
    assert.ok(
      Math.abs(quiet.filters[hz].gain.value - loud.filters[hz].gain.value) < 0.01,
      `${hz} Hz: ${quiet.filters[hz].gain.value} vs ${loud.filters[hz].gain.value}`
    );
  }
});

test('sudden sounds are judged against the immediately preceding frame', async () => {
  const { effect, frame } = await createEffect();
  frame(musicSpectrum(0.1));
  frame(musicSpectrum(1));
  const steady = effect.calculateFrequencyBands();
  assert.ok(Math.abs(steady['1000'].previousAvg - steady['1000'].avg) < 1, 'steady music is not a jump');
  const steadyAdjustments = effect.calculateSuddenSoundAdjustments({ 1000: 1 }, steady);
  assert.equal(steadyAdjustments['1000'], 1);

  // 小さい音から大きい音へ1フレームで変わったときは、従来どおり突発音として強調する。
  frame(musicSpectrum(0.1));
  effect.analyserNode.getByteFrequencyData(effect.frequencyDataArray);
  effect.calculateFrequencyBands();
  effect.frequencyDataArray.set(musicSpectrum(1));
  const jump = effect.calculateFrequencyBands();
  const jumpAdjustments = effect.calculateSuddenSoundAdjustments({ 1000: 1 }, jump);
  assert.ok(jumpAdjustments['1000'] > 1, 'a real jump is still emphasized');
});
