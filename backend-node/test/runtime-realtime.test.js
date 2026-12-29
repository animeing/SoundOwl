import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { MAX_CLIENT_MESSAGE_BYTES, createStatusWebSocket } from '../src/realtime/statusWebSocket.js';
import { createWorkerLoop } from '../src/runtime/workerLoop.js';

test('createStatusWebSocket sends initial status, ignores client messages, has no periodic broadcast, and stops', async () => {
  let statusReads = 0;
  let status = { regist_status: false };
  const websocket = createStatusWebSocket({
    port: 8080,
    statusProvider: async () => {
      statusReads += 1;
      return status;
    },
    clock: () => 123,
    WebSocketServerImpl: FakeWebSocketServer,
  });

  assert.equal(websocket.server.options.port, 8080);
  assert.equal(websocket.server.options.maxPayload, MAX_CLIENT_MESSAGE_BYTES);
  // 一定間隔で配る仕組みは無い（値が変わった時だけ送る）。
  assert.equal(websocket.start, undefined);
  const connection = new FakeConnection();
  websocket.server.clients.add(connection);
  websocket.server.emit('connection', connection);
  await nextTick();
  assert.deepEqual(JSON.parse(connection.sent[0]), { time: 123, context: { regist_status: false } });
  assert.equal(statusReads, 1);

  // #543: 画面からのメッセージは中継せず、状態の集計もしない。
  connection.emit('message', Buffer.from('{"refresh":true}'));
  await nextTick();
  assert.equal(connection.sent.length, 1);
  assert.equal(statusReads, 1);

  // 初回と同じ状態は送り直さない。配信の本文は返す。
  const payload = await websocket.broadcastStatus();
  assert.deepEqual(JSON.parse(payload), { time: 123, context: { regist_status: false } });
  assert.equal(connection.sent.length, 1);

  status = { regist_status: true };
  await websocket.broadcastStatus();
  assert.deepEqual(JSON.parse(connection.sent[1]), { time: 123, context: { regist_status: true } });
  await websocket.broadcastStatus();
  assert.equal(connection.sent.length, 2);

  await websocket.stop();
  assert.equal(websocket.server.closed, true);
});

test('createStatusWebSocket sends a changed status only to the connections that have not received it', async () => {
  let status = { regist_status: false };
  const websocket = createStatusWebSocket({
    port: 8080,
    clock: () => 1,
    statusProvider: async () => status,
    WebSocketServerImpl: FakeWebSocketServer,
  });
  const before = new FakeConnection();
  websocket.server.clients.add(before);
  websocket.server.emit('connection', before);
  await nextTick();
  status = { regist_status: true };
  const after = new FakeConnection();
  websocket.server.clients.add(after);
  websocket.server.emit('connection', after);
  await nextTick();
  await websocket.broadcastStatus();
  // 先に接続した端末には変わった状態が届き、後から接続して同じ状態を受け取った端末には送らない。
  assert.deepEqual(registStatuses(before), [false, true]);
  assert.deepEqual(registStatuses(after), [true]);
});

test('createStatusWebSocket attaches to an HTTP server and skips closed clients', async () => {
  const httpServer = {};
  const websocket = createStatusWebSocket({
    server: httpServer,
    statusProvider: () => ({ ok: true }),
    WebSocketServerImpl: FakeWebSocketServer,
  });
  assert.equal(websocket.server.options.server, httpServer);
  const open = new FakeConnection();
  const closed = new FakeConnection();
  closed.readyState = 3;
  const unknownState = new FakeConnection();
  unknownState.readyState = undefined;
  websocket.server.clients.add(open);
  websocket.server.clients.add(closed);
  websocket.server.clients.add(unknownState);
  await websocket.broadcastStatus();
  assert.match(open.sent[0], /ok/);
  assert.match(unknownState.sent[0], /ok/);
  assert.equal(closed.sent.length, 0);
  await websocket.stop();
});

test('createStatusWebSocket closes only that connection with 1011 when the first status read fails', async () => {
  const logs = [];
  let failNext = true;
  const websocket = createStatusWebSocket({
    port: 8080,
    clock: () => 1,
    logger: { error: (...args) => logs.push(args) },
    statusProvider: async () => {
      if (failNext) {
        failNext = false;
        throw new Error('db down');
      }
      return { ok: true };
    },
    WebSocketServerImpl: FakeWebSocketServer,
  });
  const first = new FakeConnection();
  websocket.server.emit('connection', first);
  await nextTick();
  assert.deepEqual(first.closed, [1011, 'Status unavailable']);
  assert.equal(first.sent.length, 0);
  assert.equal(logs.length, 1);
  assert.match(logs[0][1].message, /db down/);

  const second = new FakeConnection();
  websocket.server.emit('connection', second);
  await nextTick();
  assert.deepEqual(JSON.parse(second.sent[0]), { time: 1, context: { ok: true } });
  assert.equal(second.closed, null);
});

/** 状態の取得を保留し、取得を始めた順に resolve 関数を並べる偽の WebSocket サーバーを作る。 */
function createHeldStatusWebSocket() {
  const pendingStatusReads = [];
  const websocket = createStatusWebSocket({
    port: 8080,
    clock: () => 1,
    statusProvider: () => new Promise((resolve) => pendingStatusReads.push(resolve)),
    WebSocketServerImpl: FakeWebSocketServer,
  });
  return { websocket, pendingStatusReads };
}

function registStatuses(connection) {
  return connection.sent.map((payload) => JSON.parse(payload).context.regist_status);
}

test('a first status that finishes late does not overwrite a newer broadcast on that connection', async () => {
  const { websocket, pendingStatusReads } = createHeldStatusWebSocket();
  const connection = new FakeConnection();
  websocket.server.clients.add(connection);
  websocket.server.emit('connection', connection);
  const broadcast = websocket.broadcastStatus();
  const [resolveInitialStatus, resolveBroadcast] = pendingStatusReads;

  // 初回の状態（登録前）を集計している間に、登録開始の配信が先に届く。
  resolveBroadcast({ regist_status: true });
  await broadcast;
  resolveInitialStatus({ regist_status: false });
  await nextTick();
  assert.deepEqual(registStatuses(connection), [true]);
});

test('a broadcast read before a new connection still reaches other clients but not that newer connection', async () => {
  const { websocket, pendingStatusReads } = createHeldStatusWebSocket();
  const existing = new FakeConnection();
  websocket.server.clients.add(existing);
  const broadcast = websocket.broadcastStatus();
  const newcomer = new FakeConnection();
  websocket.server.clients.add(newcomer);
  websocket.server.emit('connection', newcomer);
  const [resolveBroadcast, resolveInitialStatus] = pendingStatusReads;

  // 新しい接続の初回（登録中）が、先に読み始めた全体配信（登録前）より先に届く。
  resolveInitialStatus({ regist_status: true });
  await nextTick();
  resolveBroadcast({ regist_status: false });
  await broadcast;
  // 初回の送信は全体配信の順番を進めないので、既存の端末には全体配信が届く。
  assert.deepEqual(registStatuses(existing), [false]);
  // 新しい接続には、初回より前に読んだその配信を後から送らない。
  assert.deepEqual(registStatuses(newcomer), [true]);
});

test('createStatusWebSocket checks the page origin with the current allow list on each connection', () => {
  const cors = { allowOrigins: ['*'] };
  const websocket = createStatusWebSocket({
    port: 8080,
    cors,
    statusProvider: () => ({ ok: true }),
    WebSocketServerImpl: FakeWebSocketServer,
  });
  const verify = (origin, host = '192.168.0.10:8080') => {
    const results = [];
    websocket.server.options.verifyClient(
      { req: { headers: origin === undefined ? { host } : { origin, host } } },
      (...args) => results.push(args),
    );
    return results[0];
  };
  assert.deepEqual(verify('http://192.168.0.10'), [true], 'a page on the same host name connects');
  assert.deepEqual(verify(undefined), [true], 'a client without Origin (not a browser page) connects');
  assert.deepEqual(verify('http://other-site.example'), [false, 403, 'Forbidden']);

  cors.allowOrigins = ['*', 'http://soundowl.lan'];
  assert.deepEqual(verify('http://soundowl.lan'), [true], 'an origin added later is used without restart');
});

test('createStatusWebSocket falls back to the default allow list when no cors is given', () => {
  const websocket = createStatusWebSocket({
    port: 8080,
    statusProvider: () => ({ ok: true }),
    WebSocketServerImpl: FakeWebSocketServer,
  });
  const results = [];
  websocket.server.options.verifyClient(
    { req: { headers: { origin: 'http://other-site.example', host: '192.168.0.10:8080' } } },
    (...args) => results.push(args),
  );
  assert.deepEqual(results, [[false, 403, 'Forbidden']]);
});

test('createStatusWebSocket covers no-client, status-error, and close-error branches', async () => {
  const noClientWebSocket = createStatusWebSocket({
    port: 8081,
    statusProvider: () => ({ ok: true }),
    WebSocketServerImpl: FakeNoClientsWebSocketServer,
  });
  assert.match(await noClientWebSocket.broadcastStatus(), /ok/);
  await noClientWebSocket.stop();

  const rejectingWebSocket = createStatusWebSocket({
    port: 8082,
    statusProvider: async () => { throw new Error('status failed'); },
    WebSocketServerImpl: FakeWebSocketServer,
  });
  await assert.rejects(rejectingWebSocket.broadcastStatus(), /status failed/);
  await rejectingWebSocket.stop();

  const closeErrorWebSocket = createStatusWebSocket({
    port: 8083,
    statusProvider: () => ({ ok: true }),
    WebSocketServerImpl: FakeCloseErrorWebSocketServer,
  });
  await assert.rejects(closeErrorWebSocket.stop(), /close failed/);
});

test('createWorkerLoop schedules idle, success, error, start idempotency, and stop cleanup', async () => {
  const scheduled = [];
  const cleared = [];
  const logs = [];
  const results = [{ status: 'idle' }, { status: 'updated' }, new Error('boom')];
  const loop = createWorkerLoop({
    worker: {
      processOne: async () => {
        const result = results.shift();
        if (result instanceof Error) {
          throw result;
        }
        return result;
      },
    },
    timeoutSeconds: 9,
    idleDelayMs: 50,
    errorDelayMs: 1000,
    setTimeoutImpl: (fn, delay) => {
      scheduled.push({ fn, delay });
      return `timer-${scheduled.length}`;
    },
    clearTimeoutImpl: (timer) => cleared.push(timer),
    logger: { error: (error) => logs.push(error.message) },
  });

  loop.start();
  loop.start();
  assert.equal(loop.isRunning(), true);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].delay, 0);

  await scheduled[0].fn();
  assert.equal(scheduled[1].delay, 50);
  await scheduled[1].fn();
  assert.equal(scheduled[2].delay, 0);
  await scheduled[2].fn();
  assert.equal(scheduled[3].delay, 1000);
  assert.deepEqual(logs, ['boom']);

  loop.stop();
  assert.equal(loop.isRunning(), false);
  assert.deepEqual(cleared, ['timer-4']);
  assert.deepEqual(await loop.processNext(), undefined);
  loop.stop();
  await scheduled[3].fn();
  assert.equal(scheduled.length, 4);
});

class FakeWebSocketServer extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.clients = new Set();
    this.closed = false;
  }

  close(callback) {
    this.closed = true;
    callback();
  }
}

class FakeNoClientsWebSocketServer extends FakeWebSocketServer {
  constructor(options) {
    super(options);
    delete this.clients;
  }
}

class FakeCloseErrorWebSocketServer extends FakeWebSocketServer {
  close(callback) {
    callback(new Error('close failed'));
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

function nextTick() {
  return new Promise((resolve) => process.nextTick(resolve));
}

