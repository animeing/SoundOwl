import assert from 'node:assert/strict';
import { once } from 'node:events';
import WebSocket from 'ws';
import { MAX_CLIENT_MESSAGE_BYTES, createStatusWebSocket } from '../src/realtime/statusWebSocket.js';

// #543: 実際の ws サーバーとクライアントで、送信元の確認・中継しないこと・大きなメッセージで閉じることを確かめる。

/**
 * 127.0.0.1 の空きポートで状態配信サーバーを起動し、接続先 URL と後片付けを返す。
 * @param {{allowOrigins?:string[]}} cors 送信元の許可一覧。
 * @param {() => Promise<Record<string, any>>} [statusProvider] 状態の取得。省略時は登録中でない状態を返す。
 */
async function startStatusServer(cors, statusProvider) {
  let statusReads = 0;
  const websocket = createStatusWebSocket({
    port: 0,
    host: '127.0.0.1',
    cors,
    clock: () => 1,
    logger: { error: () => {} },
    statusProvider: async () => {
      statusReads += 1;
      return statusProvider ? statusProvider() : { regist_status: false };
    },
  });
  await once(websocket.server, 'listening');
  const { port } = websocket.server.address();
  return {
    websocket,
    url: `ws://127.0.0.1:${port}/`,
    statusReads: () => statusReads,
    // テストが途中で失敗して接続が残っても stop() が切断を待ち続けないよう、先に全接続を切る。
    // こうしないと元の失敗がタイムアウトに隠れる。
    async stop() {
      for (const client of websocket.server.clients) {
        client.terminate();
      }
      await websocket.stop();
    },
  };
}

/** Origin を付けて接続し、最初に届いた状態・断られた HTTP 状態・閉じられたコードのどれかを返す。 */
function connect(url, origin, headers) {
  return new Promise((resolve) => {
    const socket = new WebSocket(url, { ...(origin === undefined ? {} : { origin }), ...(headers ? { headers } : {}) });
    socket.once('message', (data) => resolve({ socket, first: JSON.parse(String(data)) }));
    socket.once('unexpected-response', (_request, response) => resolve({ rejectedStatus: response.statusCode }));
    socket.once('close', (code) => resolve({ closeCode: code }));
    socket.on('error', () => {});
  });
}

test('a page from another site cannot open the status WebSocket', async () => {
  const server = await startStatusServer({ allowOrigins: ['*'] });
  try {
    assert.deepEqual(await connect(server.url, 'http://other-site.example'), { rejectedStatus: 403 });
    assert.equal(server.websocket.server.clients.size, 0);
  } finally {
    await server.stop();
  }
});

test('a page on the same host name connects and gets the current status', async () => {
  const server = await startStatusServer({ allowOrigins: ['*'] });
  try {
    const { socket, first } = await connect(server.url, 'http://127.0.0.1');
    assert.deepEqual(first, { time: 1, context: { regist_status: false } });
    socket.close();
    await once(socket, 'close');
  } finally {
    await server.stop();
  }
});

test('messages from the page are not relayed and do not trigger a status read', async () => {
  const server = await startStatusServer({ allowOrigins: ['*'] });
  try {
    const sender = await connect(server.url, 'http://127.0.0.1');
    const listener = await connect(server.url, 'http://127.0.0.1');
    const relayed = [];
    listener.socket.on('message', (data) => relayed.push(String(data)));
    const readsBefore = server.statusReads();
    sender.socket.send(JSON.stringify({ messageType: 'sound_update', message: { lock: 'x' } }));
    // 往復1回分待ってから、何も中継されていないことを確かめる。
    sender.socket.ping();
    await once(sender.socket, 'pong');
    assert.deepEqual(relayed, []);
    assert.equal(server.statusReads(), readsBefore);
  } finally {
    await server.stop();
  }
});

test('a message larger than the limit closes the connection with 1009', async () => {
  const server = await startStatusServer({ allowOrigins: ['*'] });
  try {
    const { socket } = await connect(server.url, 'http://127.0.0.1');
    socket.send('x'.repeat(MAX_CLIENT_MESSAGE_BYTES + 1));
    const [code] = await once(socket, 'close');
    assert.equal(code, 1009);
  } finally {
    await server.stop();
  }
});

test('a failed first status read closes only that connection with 1011 and the next one gets the status', async () => {
  let failNext = true;
  const server = await startStatusServer({ allowOrigins: ['*'] }, async () => {
    if (failNext) {
      failNext = false;
      throw new Error('db down');
    }
    return { regist_status: false };
  });
  try {
    assert.deepEqual(await connect(server.url, 'http://127.0.0.1'), { closeCode: 1011 });
    const { first } = await connect(server.url, 'http://127.0.0.1');
    assert.deepEqual(first, { time: 1, context: { regist_status: false } });
  } finally {
    await server.stop();
  }
});

test('the status WebSocket refuses a connection addressed to a domain name that is not allowed', async () => {
  const server = await startStatusServer({ allowOrigins: ['*'] });
  try {
    const { port } = server.websocket.server.address();
    const host = `soundowl.example.com:${port}`;
    assert.deepEqual(await connect(server.url, `http://${host}`, { host }), { rejectedStatus: 403 });
    assert.deepEqual(await connect(server.url, undefined, { host }), { rejectedStatus: 403 });
    assert.equal(server.websocket.server.clients.size, 0);
  } finally {
    await server.stop();
  }
});
