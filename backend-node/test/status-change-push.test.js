import assert from 'node:assert/strict';
import { StatusChangeNotifier, createLockChangeHandler } from '../src/realtime/statusChangeNotifier.js';
import { LockService } from '../src/api/lockService.js';
import { AudioWorker } from '../src/services/audioWorker.js';
import { SoundRegistrar } from '../src/services/soundRegistrar.js';
import { createStatusWebSocket } from '../src/realtime/statusWebSocket.js';
import { EventEmitter } from 'node:events';

/** 手動で進める時計と timer。setTimeout の予約を記録し、run で発火させる。 */
function fakeTimers(start = 1000) {
  const state = { now: start, timers: [], cleared: [] };
  return {
    state,
    clock: () => state.now,
    setTimeoutImpl: (fn, delay) => {
      const timer = { fn, delay, unref() { timer.unrefed = true; } };
      state.timers.push(timer);
      return timer;
    },
    clearTimeoutImpl: (timer) => state.cleared.push(timer),
  };
}

test('StatusChangeNotifier sends the first count change at once and folds a burst into one trailing send', () => {
  const timers = fakeTimers();
  const notifier = new StatusChangeNotifier({ minIntervalMs: 500, ...timers });
  const calls = [];
  notifier.subscribe(() => calls.push(timers.state.now));

  notifier.notifyChanged();
  assert.deepEqual(calls, [1000]);

  timers.state.now = 1100;
  notifier.notifyChanged();
  notifier.notifyChanged();
  notifier.notifyChanged();
  assert.deepEqual(calls, [1000], 'changes within the interval wait');
  assert.equal(timers.state.timers.length, 1, 'a burst schedules one send');
  assert.equal(timers.state.timers[0].delay, 400);
  assert.equal(timers.state.timers[0].unrefed, true);

  timers.state.now = 1500;
  timers.state.timers[0].fn();
  assert.deepEqual(calls, [1000, 1500], 'the last change of the burst still reaches the screen');

  timers.state.now = 2100;
  notifier.notifyChanged();
  assert.deepEqual(calls, [1000, 1500, 2100], 'after the interval a change goes out at once');
});

test('StatusChangeNotifier sends registration start and finish at once and cancels a waiting count send', () => {
  const timers = fakeTimers();
  const notifier = new StatusChangeNotifier({ minIntervalMs: 500, ...timers });
  const calls = [];
  notifier.subscribe(() => calls.push(timers.state.now));

  notifier.notifyChanged();
  timers.state.now = 1200;
  notifier.notifyChanged();
  assert.equal(timers.state.timers.length, 1);

  timers.state.now = 1250;
  notifier.notifyNow();
  assert.deepEqual(calls, [1000, 1250], 'status change is not held back by the interval');
  assert.deepEqual(timers.state.cleared, [timers.state.timers[0]], 'the waiting count send is dropped');

  notifier.notifyNow();
  assert.deepEqual(calls, [1000, 1250, 1250]);
  notifier.cancelPending();
  assert.equal(timers.state.cleared.length, 1, 'cancel without a waiting send does nothing');
});

test('StatusChangeNotifier keeps registration running when a listener fails and stops calling removed listeners', async () => {
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args[0]);
  try {
    const notifier = new StatusChangeNotifier({ minIntervalMs: 0 });
    const calls = [];
    notifier.subscribe(() => {
      throw new Error('sync failure');
    });
    notifier.subscribe(() => Promise.reject(new Error('async failure')));
    const unsubscribe = notifier.subscribe(() => calls.push('called'));

    notifier.notifyChanged();
    notifier.notifyChanged();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls, ['called', 'called'], 'with no interval every change is sent');
    assert.equal(errors.length, 4);

    unsubscribe();
    notifier.notifyNow();
    assert.deepEqual(calls, ['called', 'called']);
  } finally {
    console.error = originalError;
  }
});

test('StatusChangeNotifier treats an invalid interval as zero and uses real timers by default', () => {
  const notifier = new StatusChangeNotifier({ minIntervalMs: 'not-a-number' });
  assert.equal(notifier.minIntervalMs, 0);
  const defaults = new StatusChangeNotifier();
  assert.equal(defaults.minIntervalMs, 500);
  const calls = [];
  defaults.subscribe(() => calls.push(1));
  defaults.notifyChanged();
  defaults.notifyChanged();
  assert.equal(calls.length, 1);
  assert.notEqual(defaults.pendingTimer, null);
  defaults.cancelPending();
  assert.equal(defaults.pendingTimer, null);
});

test('LockService reports only the moments when Step1 or Step2 starts or stops running', async () => {
  const changes = [];
  const service = new LockService({ onChange: (step, running) => changes.push([step, running]) });

  const releaseFirst = service.beginStep1();
  const releaseSecond = service.beginStep1();
  assert.deepEqual(changes, [[1, true]], 'a second registration while running is not a new start');
  releaseFirst();
  assert.deepEqual(changes, [[1, true]]);
  releaseSecond();
  assert.deepEqual(changes, [[1, true], [1, false]]);

  const releaseStep2 = service.beginStep2();
  assert.deepEqual((await service.status()).regist_status_step2, true);
  releaseStep2();
  assert.deepEqual(changes.slice(2), [[2, true], [2, false]]);

  releaseStep2();
  assert.equal(changes.length, 4, 'an extra release below zero reports nothing');
});

test('LockService keeps counting when the change callback fails or is missing', async () => {
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args[0]);
  try {
    const failing = new LockService({
      onChange: () => {
        throw new Error('broadcast failed');
      },
    });
    const release = failing.beginStep1();
    assert.equal((await failing.status()).regist_status, true);
    release();
    assert.equal((await failing.status()).regist_status, false);
    assert.equal(errors.length, 2);

    const silent = new LockService();
    silent.beginStep2()();
    assert.equal((await silent.status()).regist_status, false);
  } finally {
    console.error = originalError;
  }
});

test('SoundRegistrar reports a count change after each saved sound and ignores a failing callback', async () => {
  const saved = [];
  const repository = {
    findSoundByHash: async () => null,
    findArtistByName: async () => ({ artist_id: 1 }),
    findAlbumByTitle: async () => [{ album_key: 'a', artist_id: 1, album_title: 'A' }],
    upsertSound: async (record) => {
      saved.push(record.sound_hash);
      return { action: 'inserted', sound: record };
    },
  };
  const metadataReader = async () => ({
    title: 'T', artist: 'Artist', album: 'A', genre: false, lyrics: false, track: '1', year: '2026', picture: null,
  });
  let changes = 0;
  const registrar = new SoundRegistrar({
    repository,
    redis: { enqueueAudioProcessing: async () => {} },
    metadataReader,
    onDataChanged: () => {
      assert.equal(saved.length, changes + 1, 'the count is reported after the sound is saved');
      changes += 1;
    },
  });
  await registrar.registerFile('/fixture/a.wav');
  await registrar.registerFile('/fixture/b.wav');
  assert.equal(changes, 2);

  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args[0]);
  try {
    const failing = new SoundRegistrar({
      repository,
      redis: { enqueueAudioProcessing: async () => {} },
      metadataReader,
      onDataChanged: () => {
        throw new Error('broadcast failed');
      },
    });
    assert.equal((await failing.registerFile('/fixture/c.wav')).action, 'inserted');
    assert.equal(errors.length, 1);
  } finally {
    console.error = originalError;
  }
});

test('AudioWorker reports a count change only when a loudness value was saved', async () => {
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args[0]);
  try {
    const makeWorker = (meanVolume, onDataChanged) => new AudioWorker({
      redis: {
        popAudioProcessing: async () => ({ hash: 'h', file_path: '/fixture/a.wav' }),
        acknowledgeAudioProcessing: async () => {},
      },
      repository: {
        findSoundByHash: async () => ({ sound_hash: 'h', data_link: '/fixture/a.wav' }),
        updateLoudness: async () => {},
      },
      analyzeLoudness: async () => ({ mean_volume: meanVolume }),
      onDataChanged,
    });

    let changes = 0;
    assert.equal((await makeWorker(-10, () => { changes += 1; }).processOne()).status, 'updated');
    assert.equal(changes, 1);
    assert.equal((await makeWorker(null, () => { changes += 1; }).processOne()).status, 'failed');
    assert.equal(changes, 1, 'a failed analysis does not change the analysed count');

    const failing = makeWorker(-10, () => {
      throw new Error('broadcast failed');
    });
    assert.equal((await failing.processOne()).status, 'updated');
    assert.equal(errors.length, 1);
  } finally {
    console.error = originalError;
  }
});

test('a registration start reaches connected WebSocket clients without waiting for the timer', async () => {
  class FakeServer extends EventEmitter {
    constructor() {
      super();
      this.clients = new Set();
    }
  }
  const lock = new LockService();
  const notifier = new StatusChangeNotifier({ minIntervalMs: 500 });
  const websocket = createStatusWebSocket({
    port: 8080,
    WebSocketServerImpl: FakeServer,
    statusProvider: () => lock.status(),
    clock: () => 1,
  });
  notifier.subscribe(() => websocket.broadcastStatus());
  lock.onChange = createLockChangeHandler(notifier);
  const client = { readyState: 1, sent: [], send(payload) { this.sent.push(JSON.parse(payload)); } };
  websocket.server.clients.add(client);

  const release = lock.beginStep1();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(client.sent.at(-1).context.regist_status, true);
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(client.sent.at(-1).context.regist_status, false);
  assert.equal(client.sent.length, 2);
  notifier.cancelPending();
});

test('Step2 restarts while its finish is still waiting are folded into the throttled send', () => {
  const timers = fakeTimers();
  const notifier = new StatusChangeNotifier({ minIntervalMs: 500, ...timers });
  const calls = [];
  notifier.subscribe(() => calls.push(timers.state.now));
  const lock = new LockService({ onChange: createLockChangeHandler(notifier) });

  const releaseFirst = lock.beginStep2();
  assert.deepEqual(calls, [1000], 'the first start of the queue goes out at once');
  releaseFirst();
  for (let i = 0; i < 100; i += 1) {
    const release = lock.beginStep2();
    release();
  }
  assert.deepEqual(calls, [1000], '100 quick jobs send nothing more within the interval');
  assert.equal(timers.state.timers.length, 1, 'they share one trailing send');

  timers.state.now = 1500;
  timers.state.timers[0].fn();
  assert.deepEqual(calls, [1000, 1500]);

  timers.state.now = 1600;
  const releaseAfterIdle = lock.beginStep2();
  assert.deepEqual(calls, [1000, 1500, 1600], 'a start after the finish was sent goes out at once');
  releaseAfterIdle();
  notifier.cancelPending();
});

test('Step1 start and finish stay immediate even while a Step2 finish is waiting', () => {
  const timers = fakeTimers();
  const notifier = new StatusChangeNotifier({ minIntervalMs: 500, ...timers });
  const calls = [];
  notifier.subscribe(() => calls.push(timers.state.now));
  const lock = new LockService({ onChange: createLockChangeHandler(notifier) });

  lock.beginStep2()();
  assert.equal(calls.length, 1);
  assert.equal(timers.state.timers.length, 1, 'the Step2 finish waits');
  timers.state.now = 1100;
  const release = lock.beginStep1();
  assert.deepEqual(calls, [1000, 1100]);
  assert.deepEqual(timers.state.cleared, [timers.state.timers[0]], 'the immediate send carries the waiting finish');
  timers.state.now = 1200;
  release();
  assert.deepEqual(calls, [1000, 1100, 1200]);
});

test('an older status that finishes collecting late is not sent over a newer one', async () => {
  class FakeServer extends EventEmitter {
    constructor() {
      super();
      this.clients = new Set();
    }
  }
  const lock = new LockService();
  let releaseSlow;
  const slow = new Promise((resolve) => { releaseSlow = resolve; });
  let calls = 0;
  const websocket = createStatusWebSocket({
    port: 8080,
    WebSocketServerImpl: FakeServer,
    clock: () => 1,
    statusProvider: async () => {
      const status = await lock.status();
      calls += 1;
      if (calls === 1) {
        await slow;
      }
      return { ...status };
    },
  });
  const client = { readyState: 1, sent: [], send(payload) { this.sent.push(JSON.parse(payload)); } };
  websocket.server.clients.add(client);

  const release = lock.beginStep1();
  const startBroadcast = websocket.broadcastStatus();
  await new Promise((resolve) => setImmediate(resolve));
  release();
  await websocket.broadcastStatus();
  releaseSlow();
  await startBroadcast;
  assert.deepEqual(client.sent.map((message) => message.context.regist_status), [false],
    'the finished state stays on the screen');

  await websocket.broadcastStatus('hello');
  assert.equal(client.sent.at(-1).context.message, 'hello', 'client messages are still relayed');
});
