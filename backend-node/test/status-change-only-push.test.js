import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createApiHandlers, statusPayload } from '../src/api/handlers.js';
import { countUndetectedBpmSounds, summarizeRegistrationFailures } from '../src/api/statusSummary.js';
import { createStatusWebSocket } from '../src/realtime/statusWebSocket.js';

// WebSocket は値が変わった時だけ送る。設定画面は、届いた値が変わった一覧だけを読み直す。
// そのため、状態に一覧の変化を見分ける値を載せ、値を変える API では状態の配信へ知らせる。

test('summarizeRegistrationFailures returns the counts and the newest update time, or null when the records cannot be read', async () => {
  const pages = [];
  const store = {
    list: async (page) => {
      pages.push(page);
      return { counts: { step1: 2, step2: 1 }, failures: [{ updatedAt: '2026-12-29T10:00:00.000Z' }] };
    },
  };
  assert.deepEqual(await summarizeRegistrationFailures(store), { step1: 2, step2: 1, latest: '2026-12-29T10:00:00.000Z' });
  assert.deepEqual(pages, [{ limit: 1, offset: 0 }]);
  assert.deepEqual(
    await summarizeRegistrationFailures({ list: async () => ({ counts: { step1: 0, step2: 0 }, failures: [] }) }),
    { step1: 0, step2: 0, latest: null },
  );
  assert.equal(await summarizeRegistrationFailures({ list: async () => { throw new Error('table missing'); } }), null);
});

test('countUndetectedBpmSounds asks only for the total of sounds with BPM 0', async () => {
  const pages = [];
  assert.equal(await countUndetectedBpmSounds({
    listSoundsWithUndetectedBpm: async (page) => {
      pages.push(page);
      return { total: 283, sounds: [] };
    },
  }), 283);
  assert.deepEqual(pages, [{ limit: 0, offset: 0 }]);
  // 起動時に bpm 列を足せなかった古い DB では数えられない。その項目だけ null にする。
  assert.equal(await countUndetectedBpmSounds({
    listSoundsWithUndetectedBpm: async () => { throw Object.assign(new Error("Unknown column 'bpm'"), { code: 'ER_BAD_FIELD_ERROR' }); },
  }), null);
});

test('a database without the bpm column still gives the status over HTTP and as the first WebSocket message', async () => {
  const repository = {
    countSounds: async () => 8,
    countArtists: async () => 4,
    countAlbums: async () => 3,
    countAnalysisSounds: async () => 6,
    listSoundsWithUndetectedBpm: async () => { throw Object.assign(new Error("Unknown column 'bpm'"), { code: 'ER_BAD_FIELD_ERROR' }); },
  };
  const lockService = { status: async () => ({ regist_status: false, regist_status_step1: false, regist_status_step2: false }) };
  const failureStore = { list: async () => ({ counts: { step1: 0, step2: 0 }, failures: [] }) };
  const handlers = createApiHandlers({ repository, lockService, failureStore });
  const response = await handlers.siteStatus();
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.regist_data_count, { sound: 8, artist: 4, album: 3, analysis_sound: 6, undetected_bpm: null });
  assert.deepEqual(response.body.registration_failures, { step1: 0, step2: 0, latest: null });

  const websocket = createStatusWebSocket({
    port: 8080,
    clock: () => 1,
    statusProvider: () => handlers.siteStatus().then((result) => result.body),
    WebSocketServerImpl: FakeWebSocketServer,
  });
  const connection = new FakeConnection();
  websocket.server.emit('connection', connection);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(connection.closed, null);
  assert.equal(JSON.parse(connection.sent[0]).context.regist_data_count.undetected_bpm, null);
});

test('statusPayload adds the BPM 0 count and the failure summary with the counts', async () => {
  const repository = {
    countSounds: async () => 8,
    countArtists: async () => 4,
    countAlbums: async () => 3,
    countAnalysisSounds: async () => 6,
    listSoundsWithUndetectedBpm: async () => ({ total: 2, sounds: [] }),
  };
  const lockService = { status: async () => ({ regist_status: false, regist_status_step1: false, regist_status_step2: false }) };
  const failureStore = { list: async () => ({ counts: { step1: 0, step2: 1 }, failures: [{ updatedAt: '2026-12-29T10:00:00.000Z' }] }) };
  assert.deepEqual(await statusPayload(repository, lockService, true, undefined, failureStore), {
    regist_status: false,
    regist_status_step1: false,
    regist_status_step2: false,
    regist_data_count: { sound: 8, artist: 4, album: 3, analysis_sound: 6, undetected_bpm: 2 },
    registration_failures: { step1: 0, step2: 1, latest: '2026-12-29T10:00:00.000Z' },
  });
  // 件数を含めない LockStatus には載せない。
  assert.deepEqual(await statusPayload(repository, lockService, false, undefined, failureStore), {
    regist_status: false,
    regist_status_step1: false,
    regist_status_step2: false,
  });
});

/** 状態の配信への通知を数える handlers を作る。 */
function handlersWithNotifications({ onStatusChanged, hasData = false, remeasured = { count: 1, queued: 1 } } = {}) {
  const notifications = [];
  const handlers = createApiHandlers({
    settingsStore: { read: async () => ({}), write: async () => {} },
    schemaService: { hasData: async () => hasData, create: async () => {} },
    registrar: { remeasureUndetectedBpm: async () => remeasured },
    onStatusChanged: onStatusChanged ?? (() => notifications.push('changed')),
  });
  return { handlers, notifications };
}

test('saving settings notifies the status broadcast only when the settings were saved', async () => {
  const { handlers, notifications } = handlersWithNotifications();
  assert.equal((await handlers.updateSetting({ form: { websocket_retry_count: '3' } })).status, 200);
  assert.deepEqual(notifications, ['changed']);
  // 正規表現として使えない除外パスがあると何も保存しないので、知らせない。
  assert.equal((await handlers.updateSetting({ form: { exclusionPaths: ['('] } })).status, 400);
  assert.deepEqual(notifications, ['changed']);
});

test('setting up the database notifies the status broadcast after the tables are created, not when confirmation is asked', async () => {
  const asked = handlersWithNotifications({ hasData: true });
  assert.equal((await asked.handlers.setupDatabaseTable({ method: 'POST', form: {} })).body.status, 'confirm_required');
  assert.deepEqual(asked.notifications, []);
  const created = handlersWithNotifications();
  assert.deepEqual((await created.handlers.setupDatabaseTable({ method: 'POST', form: {} })).body, { status: 'success' });
  assert.deepEqual(created.notifications, ['changed']);
});

test('re-measuring BPM notifies the status broadcast only when some sounds were set back to unmeasured', async () => {
  const one = handlersWithNotifications();
  assert.equal((await one.handlers.bpmRemeasure({ method: 'POST', form: { all: '1' } })).status, 200);
  assert.deepEqual(one.notifications, ['changed']);
  const none = handlersWithNotifications({ remeasured: { count: 0, queued: 0 } });
  assert.equal((await none.handlers.bpmRemeasure({ method: 'POST', form: { all: '1' } })).status, 200);
  assert.deepEqual(none.notifications, []);
});

test('a failing status notification does not change the API result, and handlers work without a notifier', async () => {
  const errors = [];
  const originalError = console.error;
  console.error = (...args) => errors.push(args);
  try {
    const { handlers } = handlersWithNotifications({ onStatusChanged: () => { throw new Error('broadcast failed'); } });
    assert.deepEqual((await handlers.setupDatabaseTable({ method: 'POST', form: {} })).body, { status: 'success' });
  } finally {
    console.error = originalError;
  }
  assert.equal(errors.length, 1);
  assert.match(errors[0][1].message, /broadcast failed/);
  const handlers = createApiHandlers({
    settingsStore: { read: async () => ({}), write: async () => {} },
    schemaService: { hasData: async () => false, create: async () => {} },
  });
  assert.deepEqual((await handlers.setupDatabaseTable({ method: 'POST', form: {} })).body, { status: 'success' });
});

class FakeWebSocketServer extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.clients = new Set();
  }
}

class FakeConnection extends EventEmitter {
  constructor() {
    super();
    this.readyState = 1;
    this.sent = [];
    this.closed = null;
  }

  send(payload) {
    this.sent.push(payload);
  }

  close(code, reason) {
    this.closed = [code, reason];
  }
}
