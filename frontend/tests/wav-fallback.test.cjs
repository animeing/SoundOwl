// #464: 直接再生できない形式を WAV に変換して鳴らす処理が、失敗と古い要求を正しく扱うことを確かめる。
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = readFileSync(path.join(__dirname, '../src/audio/wavFallback.js'), 'utf8');

async function loadModule() {
  const context = vm.createContext({ Promise, decodeURI, String });
  const module = new vm.SourceTextModule(source, { context });
  await module.link((specifier) => {
    if (specifier !== './enum/AudioPlayStateEnum') throw new Error('Unexpected import: ' + specifier);
    return new vm.SyntheticModule(['AudioPlayStateEnum'], function () {
      this.setExport('AudioPlayStateEnum', { PLAY: 'play', PAUSE: 'pause', STOP: 'stop' });
    }, { context });
  });
  await module.evaluate();
  return module.namespace;
}

function playerFixture({ src = 'http://localhost/sound_create/sound?media_hash=a', state = 'play', playResult = Promise.resolve() } = {}) {
  const failures = [];
  const plays = [];
  const player = {
    audio: {
      src,
      play() { plays.push(this.src); return typeof playResult === 'function' ? playResult() : playResult; }
    },
    playList: { currentAudioClip: { src } },
    audioPlayStateAction: { currentPlayState: state },
    playbackController: {
      playRequestId: 3,
      playFailed: (requestId, error) => failures.push([requestId, error])
    }
  };
  return { player, failures, plays };
}

test('isConversionSource: only the SoundOwl sound delivery is converted', async () => {
  const { isConversionSource } = await loadModule();
  assert.equal(isConversionSource('http://localhost/sound_create/sound?media_hash=a'), true);
  assert.equal(isConversionSource('blob:http://host/123'), false);
  assert.equal(isConversionSource(undefined), false);
});

test('a converted sound plays in place of the original', async () => {
  const { playConvertedSound } = await loadModule();
  const f = playerFixture();
  await playConvertedSound(f.player, async () => 'blob:wav');

  assert.deepEqual(f.plays, ['blob:wav']);
  assert.equal(f.failures.length, 0);
});

test('a conversion that fails is reported as a play failure for the same request', async () => {
  const { playConvertedSound } = await loadModule();
  const f = playerFixture();
  const error = new Error('ffmpeg failed');
  await playConvertedSound(f.player, async () => { throw error; });

  assert.deepEqual(f.plays, []);
  assert.deepEqual(f.failures, [[3, error]]);
});

test('a converted sound that the browser refuses to play is reported as a play failure', async () => {
  const { playConvertedSound } = await loadModule();
  const error = Object.assign(new Error('blocked'), { name: 'NotAllowedError' });
  const f = playerFixture({ playResult: () => Promise.reject(error) });
  await playConvertedSound(f.player, async () => 'blob:wav');

  assert.deepEqual(f.plays, ['blob:wav']);
  assert.deepEqual(f.failures, [[3, error]]);
});

test('a conversion that finishes after another song, a pause or a stop does not play', async () => {
  const { playConvertedSound } = await loadModule();
  const newer = playerFixture();
  await playConvertedSound(newer.player, async () => { newer.player.playbackController.playRequestId += 1; return 'blob:wav'; });
  assert.deepEqual(newer.plays, []);

  const paused = playerFixture({ state: 'pause' });
  await playConvertedSound(paused.player, async () => 'blob:wav');
  assert.deepEqual(paused.plays, []);

  const switched = playerFixture();
  await playConvertedSound(switched.player, async () => { switched.player.playList.currentAudioClip = { src: '/other' }; return 'blob:wav'; });
  assert.deepEqual(switched.plays, []);
  assert.equal(newer.failures.length + paused.failures.length + switched.failures.length, 0);
});

test('a converted sound whose play() returns nothing (older browsers) is treated as started', async () => {
  const { playConvertedSound } = await loadModule();
  const f = playerFixture({ playResult: undefined });
  await playConvertedSound(f.player, async () => 'blob:wav');

  assert.deepEqual(f.plays, ['blob:wav']);
  assert.equal(f.failures.length, 0);
});
