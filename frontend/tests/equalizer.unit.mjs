import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { AudioEqualizerComponent } from '../src/audio/effect/equalizer/AudioEqualizerComponent.js';
import { StereoAudioEqualizerComposite } from '../src/audio/effect/equalizer/StereoAudioEqualizerComposite.js';
import {
  MANUAL_PRESET_NAME,
  gainsForSelection,
  isGainEdited,
  parsePresetState,
  presetGainsForBands,
  presetNamesWithManual,
  serializePresetState,
} from '../src/audio/effect/equalizer/equalizerPreset.js';

// Keep the real effect classes; replace only the Web Audio API boundary.
function audioContext() {
  const node = () => ({ connect() {}, disconnect() {} });
  return {
    createBiquadFilter: () => ({ ...node(), frequency: { value: 0 }, Q: { value: 0 }, gain: { value: 0 } }),
    createChannelSplitter: node,
    createChannelMerger: node,
  };
}

function assertFlat(equalizer) {
  for (const filter of Object.values(equalizer.filters)) {
    assert.equal(filter.gain.value, 0);
  }
}

test('EQ can be toggled before initialization and retains saved gains', () => {
  for (const enabled of [true, false]) {
    const equalizer = new AudioEqualizerComponent();
    equalizer.setGain(125, 6);
    equalizer.isUse = !enabled;
    equalizer.isUse = enabled;
    equalizer.setAudioContext(audioContext());
    equalizer.initializeNodes();
    assert.equal(equalizer.isUse, enabled);
    assert.equal(equalizer.filters[125].gain.value, enabled ? 6 : 0);
    assert.equal(equalizer.gains.find(gain => gain.hz === 125).gain, 6);
  }
});

test('disabling EQ flattens every band and re-enabling restores every gain', () => {
  const equalizer = new AudioEqualizerComponent();
  const settings = equalizer.gains.map(({ hz }, index) => ({ hz, gain: index - 6 }));
  equalizer.applyEffect(settings);
  equalizer.setAudioContext(audioContext());
  equalizer.initializeNodes();
  // The default remains active before the first explicit toggle.
  for (const { hz, gain } of settings) assert.equal(equalizer.filters[hz].gain.value, gain);
  for (let cycle = 0; cycle < 2; cycle++) {
    equalizer.isUse = false;
    equalizer.isUse = false;
    assertFlat(equalizer);
    assert.deepEqual(equalizer.gains, settings);
    equalizer.isUse = true;
    equalizer.isUse = true;
    for (const { hz, gain } of settings) assert.equal(equalizer.filters[hz].gain.value, gain);
  }
});

test('editing gains while disabled stays flat and restores the latest settings', () => {
  const equalizer = new AudioEqualizerComponent();
  equalizer.setAudioContext(audioContext());
  equalizer.initializeNodes();
  equalizer.isUse = false;
  equalizer.setGain(125, 7);
  equalizer.applyEffect([{ hz: 1000, gain: -4 }]);
  assertFlat(equalizer);
  equalizer.isUse = true;
  assert.equal(equalizer.filters[125].gain.value, 7);
  assert.equal(equalizer.filters[1000].gain.value, -4);
});

test('reinitializing disabled EQ keeps it flat without losing settings', () => {
  const equalizer = new AudioEqualizerComponent();
  equalizer.setAudioContext(audioContext());
  equalizer.initializeNodes();
  equalizer.setGain(125, 5);
  equalizer.isUse = false;
  equalizer.setAudioContext(audioContext());
  equalizer.initializeNodes();
  assertFlat(equalizer);
  equalizer.isUse = true;
  assert.equal(equalizer.filters[125].gain.value, 5);
});

test('stereo EQ tracks its state and restores distinct gains on both channels', () => {
  const stereo = new StereoAudioEqualizerComposite();
  stereo.applyEffect({ left: [{ hz: 125, gain: 6 }], right: [{ hz: 125, gain: -3 }] });
  stereo.isUse = true;
  assert.equal(stereo.isUse, true);
  stereo.setAudioContext(audioContext());
  const settings = structuredClone(stereo.getGains());
  for (let cycle = 0; cycle < 2; cycle++) {
    stereo.isUse = false;
    assert.equal(stereo.isUse, false);
    assert.equal(stereo.leftEqualizer.isUse, false);
    assert.equal(stereo.rightEqualizer.isUse, false);
    assertFlat(stereo.leftEqualizer);
    assertFlat(stereo.rightEqualizer);
    assert.deepEqual(stereo.getGains(), settings);
    stereo.isUse = true;
    assert.equal(stereo.isUse, true);
    assert.equal(stereo.leftEqualizer.filters[125].gain.value, 6);
    assert.equal(stereo.rightEqualizer.filters[125].gain.value, -3);
  }
});

test('stereo EQ can initialize disabled and apply independent edits while bypassed', () => {
  const stereo = new StereoAudioEqualizerComposite();
  stereo.isUse = false;
  stereo.setAudioContext(audioContext());
  stereo.applyHzGain({ left: { hz: 1000, gain: 4 }, right: { hz: 1000, gain: -2 } });
  assertFlat(stereo.leftEqualizer);
  assertFlat(stereo.rightEqualizer);
  stereo.isUse = true;
  assert.equal(stereo.leftEqualizer.filters[1000].gain.value, 4);
  assert.equal(stereo.rightEqualizer.filters[1000].gain.value, -2);
});


const equalizerBands = () => new AudioEqualizerComponent().gains.map(({ hz, gain }) => ({ hz, gain }));

test('every bundled preset sets every equalizer band within the slider range', () => {
  const presets = JSON.parse(readFileSync(new URL('../../backend-node/assets/sound_equalizer_preset.json', import.meta.url), 'utf8'));
  const bandHz = equalizerBands().map(({ hz }) => hz);
  assert.ok(Object.keys(presets).length >= 10, 'presets were expanded beyond Flat');
  assert.ok(Object.hasOwn(presets, 'Flat'));
  assert.equal(Object.hasOwn(presets, MANUAL_PRESET_NAME), false, 'Manual is the user setting, not a bundled preset');
  for (const [name, bands] of Object.entries(presets)) {
    assert.deepEqual(bands.map(({ hz }) => hz), bandHz, `${name} uses the equalizer bands`);
    for (const { gain } of bands) {
      assert.ok(gain >= -15 && gain <= 15, `${name} stays within the slider range`);
    }
  }
});

test('a preset is mapped onto the equalizer bands, with missing bands flat and unknown bands ignored', () => {
  const bands = equalizerBands();
  const gains = presetGainsForBands([{ hz: 125, gain: 4 }, { hz: 31, gain: 9 }, { hz: 'x', gain: 1 }, null], bands);
  assert.deepEqual(gains.map(({ hz }) => hz), bands.map(({ hz }) => hz));
  assert.equal(gains.find(({ hz }) => hz === 125).gain, 4);
  assert.ok(gains.filter(({ hz }) => hz !== 125).every(({ gain }) => gain === 0));
  assert.deepEqual(presetGainsForBands(undefined, bands), bands.map(({ hz }) => ({ hz, gain: 0 })));
});

test('Manual keeps its own values while a preset is selected and comes back when Manual is chosen again', () => {
  const bands = equalizerBands();
  const manual = bands.map(({ hz }, index) => ({ hz, gain: index - 3 }));
  const presets = { Rock: bands.map(({ hz }) => ({ hz, gain: 2 })) };

  const rock = gainsForSelection('Rock', presets, manual, bands);
  assert.ok(rock.every(({ gain }) => gain === 2));
  const restored = gainsForSelection(MANUAL_PRESET_NAME, presets, manual, bands);
  assert.deepEqual(restored, manual);
  assert.notEqual(restored, manual, 'the returned gains are a copy, so slider edits do not change the stored Manual values');
  assert.equal(gainsForSelection('Removed', presets, manual, bands), null);
  assert.equal(gainsForSelection('Rock', null, manual, bands), null);
});

test('the selected preset and Manual values survive a reload, and broken storage falls back to the current sound', () => {
  const bands = equalizerBands();
  const manual = bands.map(({ hz }, index) => ({ hz, gain: index % 3 }));
  const saved = serializePresetState('Jazz', manual);
  assert.deepEqual(parsePresetState(saved, bands), { selected: 'Jazz', manual });

  const current = bands.map(({ hz }) => ({ hz, gain: 1 }));
  for (const broken of [null, '', '{', JSON.stringify({ selected: 3, manual: 'x' }), JSON.stringify({ manual: [] })]) {
    const state = parsePresetState(broken, current);
    assert.equal(state.selected, MANUAL_PRESET_NAME);
    assert.deepEqual(state.manual, current);
    assert.notEqual(state.manual, current);
  }
});

test('Manual is listed once, after the bundled presets', () => {
  assert.deepEqual(presetNamesWithManual({ Flat: [], Rock: [], Manual: [] }), ['Flat', 'Rock', MANUAL_PRESET_NAME]);
  assert.deepEqual(presetNamesWithManual(null), [MANUAL_PRESET_NAME]);
});

test('isGainEdited ignores slider notifications that only echo the value the screen already set', () => {
  assert.equal(isGainEdited(-3, -3), false, 'showing or applying a preset echoes the same value');
  assert.equal(isGainEdited(2, '2'), false, 'the attribute value arrives as a string');
  assert.equal(isGainEdited(0, Number.NaN), false);
  assert.equal(isGainEdited(-3, -2.5), true, 'a drag changes the value');
  assert.equal(isGainEdited(0, 15), true);
});
