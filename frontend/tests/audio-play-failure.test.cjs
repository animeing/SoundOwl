// #464: audio.play() が拒否されたとき、再生中の表示が残らないことと、古い再生要求が後の操作を書き換えないことを確かめる。
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = readFileSync(
  path.join(__dirname, '../src/audio/AudioPlaybackController.js'),
  'utf8'
);

/** 外から解決・拒否できる Promise。 */
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

async function controllerFixture() {
  const notices = [];
  const preparations = [];
  const plays = [];
  const events = [];
  const lockActions = [];
  const titles = [];
  const conversions = [];

  class MessageWindow {
    constructor() {
      this.attributes = {};
      this.opened = false;
      this.closeDelay = null;
      notices.push(this);
    }
    setAttribute(name, value) { this.attributes[name] = value; }
    open() { this.opened = true; }
    close(delay) { this.closeDelay = delay; }
  }

  const BaseFrameWork = {
    waitForValue() {
      const preparation = deferred();
      preparations.push(preparation);
      return preparation.promise;
    }
  };

  const context = vm.createContext({ CustomEvent, Promise });
  const module = new vm.SourceTextModule(source, { context });
  const exportsByImport = {
    '../base': { BaseFrameWork, MessageWindow, setTitle: (title) => titles.push(title) },
    './enum/AudioPlayStateEnum': { AudioPlayStateEnum: { PLAY: 'play', PAUSE: 'pause', STOP: 'stop' } },
    './wavFallback': {
      isConversionSource: (src) => String(src ?? '').includes('sound_create'),
      playConvertedSound: (player, convert) => conversions.push({ player, convert, src: player.audio.src })
    },
    './conversionToWav': { conversionToWav: async () => 'blob:wav' }
  };
  await module.link((specifier) => {
    const exports = exportsByImport[specifier];
    if (!exports) throw new Error('Unexpected import: ' + specifier);
    return new vm.SyntheticModule(Object.keys(exports), function () {
      for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
    }, { context });
  });
  await module.evaluate();

  const clip = (name) => ({ title: name, src: name + '.flac', equals(other) { return other === this; } });
  const audio = {
    src: '',
    paused: true,
    currentTime: 0,
    pauseCount: 0,
    play() {
      const playing = deferred();
      plays.push({ src: this.src, ...playing });
      this.paused = false;
      return playing.promise;
    },
    pause() { this.paused = true; this.pauseCount += 1; }
  };
  const eventSupport = new EventTarget();
  for (const name of ['play', 'pause', 'stop', 'audioSet']) {
    eventSupport.addEventListener(name, () => events.push(name));
  }
  const playState = { currentPlayState: 'stop', lockEventTarget: { action: (name) => lockActions.push(name) } };
  const player = {
    audio,
    eventSupport,
    audioEffectManager: { audioContext: {} },
    exAudioEffect: { reset() {} },
    loudnessNormalize: { soundClip: null },
    audioPlayStateAction: playState,
    playList: {
      clips: [],
      currentAudioClip: undefined,
      pendingAdvance: null,
      findAudioClipPosition(target) { return this.clips.indexOf(target); },
      appendAudioClipNext(target) { this.clips.push(target); }
    }
  };
  const controller = new module.namespace.AudioPlaybackController(player);
  return { controller, player, audio, playState, notices, preparations, plays, events, lockActions, titles, clip, conversions };
}

test('a rejected play() puts the player back to pause and tells the user', async () => {
  const f = await controllerFixture();
  f.controller.play(f.clip('a'));
  f.preparations[0].resolve();
  await flush();
  assert.equal(f.playState.currentPlayState, 'play');
  f.plays[0].reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }));
  await flush();

  assert.equal(f.playState.currentPlayState, 'pause');
  assert.deepEqual(f.events.filter((name) => name !== 'audioSet'), ['play', 'pause']);
  assert.equal(f.audio.paused, true);
  assert.equal(f.notices.length, 1);
  assert.equal(f.notices[0].value, 'The browser blocked playback. Press play again.');
  assert.equal(f.notices[0].attributes.role, 'alert');
  assert.equal(f.notices[0].opened, true);
  assert.equal(f.notices[0].closeDelay, 4500);
  assert.deepEqual(f.lockActions, ['setStopUpdate', 'setUpdate']);
});

test('a play() that starts keeps the play state and shows no notice', async () => {
  const f = await controllerFixture();
  f.controller.play(f.clip('a'));
  f.preparations[0].resolve();
  await flush();
  f.plays[0].resolve();
  await flush();

  assert.equal(f.playState.currentPlayState, 'play');
  assert.deepEqual(f.events.filter((name) => name !== 'audioSet'), ['play']);
  assert.deepEqual(f.titles, ['a']);
  assert.equal(f.notices.length, 0);
  assert.deepEqual(f.lockActions, ['setStopUpdate', 'setUpdate']);
});

test('other play failures say the sound could not be played', async () => {
  const f = await controllerFixture();
  f.controller.play(f.clip('a'));
  f.preparations[0].resolve();
  await flush();
  f.plays[0].reject(Object.assign(new Error('decode'), { name: 'NotSupportedError' }));
  await flush();

  assert.equal(f.playState.currentPlayState, 'pause');
  assert.equal(f.notices.length, 1);
  assert.equal(f.notices[0].value, 'Could not play this sound.');
});

test('a play() aborted by the current request pauses without a notice', async () => {
  const f = await controllerFixture();
  f.controller.play(f.clip('a'));
  f.preparations[0].resolve();
  await flush();
  f.plays[0].reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
  await flush();

  assert.equal(f.playState.currentPlayState, 'pause');
  assert.deepEqual(f.events.filter((name) => name !== 'audioSet'), ['play', 'pause']);
  assert.equal(f.notices.length, 0);
});

test('a preparation that never finishes puts the player back to pause and tells the user', async () => {
  const f = await controllerFixture();
  f.playState.currentPlayState = 'play';
  f.controller.play(f.clip('a'));
  f.preparations[0].reject(new Error('Timeout'));
  await flush();

  assert.equal(f.plays.length, 0);
  assert.equal(f.playState.currentPlayState, 'pause');
  assert.deepEqual(f.events.filter((name) => name !== 'audioSet'), ['pause']);
  assert.equal(f.notices.length, 1);
  assert.equal(f.notices[0].value, 'Could not play this sound.');
  assert.deepEqual(f.lockActions, ['setStopUpdate', 'setUpdate']);
});

test('an older play request finishing late does not play over the newer song', async () => {
  const f = await controllerFixture();
  const first = f.clip('first');
  const second = f.clip('second');
  f.controller.play(first);
  f.controller.play(second);
  f.preparations[1].resolve();
  await flush();
  f.preparations[0].resolve();
  await flush();

  assert.equal(f.plays.length, 1);
  assert.equal(f.plays[0].src, 'second.flac');
  assert.deepEqual(f.titles, ['second']);
  assert.equal(f.player.playList.currentAudioClip, second);
});

test('an older play() rejecting after a newer song started does not pause the newer song', async () => {
  const f = await controllerFixture();
  f.controller.play(f.clip('first'));
  f.preparations[0].resolve();
  await flush();
  f.controller.play(f.clip('second'));
  f.preparations[1].resolve();
  await flush();
  f.plays[1].resolve();
  f.plays[0].reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
  await flush();

  assert.equal(f.playState.currentPlayState, 'play');
  assert.equal(f.notices.length, 0);
  assert.deepEqual(f.events.filter((name) => name !== 'audioSet'), ['play', 'play']);
});

test('pause or stop during preparation keeps the sound from starting afterwards', async () => {
  for (const action of ['pause', 'stop']) {
    const f = await controllerFixture();
    f.controller.play(f.clip('a'));
    f.controller[action]();
    f.preparations[0].resolve();
    await flush();

    assert.equal(f.plays.length, 0, action);
    assert.equal(f.playState.currentPlayState, action, action);
    assert.equal(f.notices.length, 0, action);
  }
});

test('a failure for an earlier request is ignored after the user paused', async () => {
  const f = await controllerFixture();
  f.controller.play(f.clip('a'));
  f.preparations[0].resolve();
  await flush();
  f.controller.pause();
  f.plays[0].reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
  await flush();

  assert.equal(f.playState.currentPlayState, 'pause');
  assert.equal(f.notices.length, 0);
  assert.deepEqual(f.events.filter((name) => name !== 'audioSet'), ['play', 'pause']);
});

test('switching the song without playing drops the earlier play request', async () => {
  const f = await controllerFixture();
  f.controller.play(f.clip('a'));
  f.controller.setCurrentAudioClip(f.clip('b'));
  f.preparations[0].resolve();
  await flush();

  assert.equal(f.plays.length, 0);
  assert.equal(f.audio.src, 'b.flac');
});

test('the player can be played again after a failure', async () => {
  const f = await controllerFixture();
  const clip = f.clip('a');
  f.controller.play(clip);
  f.preparations[0].resolve();
  await flush();
  f.plays[0].reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }));
  await flush();
  f.controller.play();
  f.preparations[1].resolve();
  await flush();
  f.plays[1].resolve();
  await flush();

  assert.equal(f.playState.currentPlayState, 'play');
  assert.equal(f.plays.length, 2);
  assert.equal(f.notices.length, 1);
});

test('play() returning nothing (older browsers) is treated as started', async () => {
  const f = await controllerFixture();
  f.audio.play = () => undefined;
  f.controller.play(f.clip('a'));
  f.preparations[0].resolve();
  await flush();

  assert.equal(f.playState.currentPlayState, 'play');
  assert.equal(f.notices.length, 0);
});

test('the update loop restarts as soon as play() is requested, before the sound starts', async () => {
  // 読み込みが止まった曲を飛ばす監視は更新処理の中にあるため、鳴り始めを待たずに再開する。
  const f = await controllerFixture();
  f.controller.play(f.clip('a'));
  f.preparations[0].resolve();
  await flush();

  assert.deepEqual(f.lockActions, ['setStopUpdate', 'setUpdate']);
  assert.equal(f.playState.currentPlayState, 'play');
});

test('a format the browser cannot play starts the WAV conversion, without pausing or a notice', async () => {
  const f = await controllerFixture();
  const clip = { title: 'alac', src: 'http://localhost/sound_create/sound?media_hash=alac', equals(other) { return other === this; } };
  f.controller.play(clip);
  f.preparations[0].resolve();
  await flush();
  f.plays[0].reject(Object.assign(new Error('unsupported'), { name: 'NotSupportedError' }));
  await flush();

  assert.equal(f.playState.currentPlayState, 'play');
  assert.deepEqual(f.events.filter((name) => name !== 'audioSet'), ['play']);
  assert.equal(f.notices.length, 0);
  assert.equal(f.conversions.length, 1);
  assert.equal(f.conversions[0].player, f.player);
  assert.equal(f.conversions[0].src, clip.src);
});

test('playing again after pausing during a conversion starts the conversion again for the new request', async () => {
  const f = await controllerFixture();
  const clip = { title: 'alac', src: 'http://localhost/sound_create/sound?media_hash=alac', equals(other) { return other === this; } };
  f.controller.play(clip);
  f.preparations[0].resolve();
  await flush();
  f.plays[0].reject(Object.assign(new Error('unsupported'), { name: 'NotSupportedError' }));
  await flush();
  f.controller.pause();
  f.controller.play();
  f.preparations[1].resolve();
  await flush();
  f.plays[1].reject(Object.assign(new Error('unsupported'), { name: 'NotSupportedError' }));
  await flush();

  assert.equal(f.conversions.length, 2);
  assert.equal(f.playState.currentPlayState, 'play');
  assert.equal(f.notices.length, 0);
});
