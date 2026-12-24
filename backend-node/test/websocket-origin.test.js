import assert from 'node:assert/strict';
import { once } from 'node:events';
import WebSocket from 'ws';
import { MAX_CLIENT_MESSAGE_BYTES, createStatusWebSocket } from '../src/realtime/statusWebSocket.js';

// #543: 実際の ws サーバーとクライアントで、送信元の確認・中継しないこと・大きなメッセージで閉じることを確かめる。

/** 127.0.0.1 の空きポートで状態配信サーバーを起動し、接続先 URL と後片付けを返す。 */
async function startStatusServer(cors) {
  let statusReads = 0;
  const websocket = createStatusWebSocket({
    port: 0,
    host: '127.0.0.1',
    cors,
    clock: () => 1,
    statusProvider: async () => {
      statusReads += 1;
      return { regist_status: false };
    },
  });
  await once(websocket.server, 'listening');
  const { port } = websocket.server.address();
  return { websocket, url: `ws://127.0.0.1:${port}/`, statusReads: () => statusReads };
}

/** Origin を付けて接続し、最初に届いた状態か、断られた HTTP 状態を返す。 */
function connect(url, origin) {
  return new Promise((resolve) => {
    const socket = new WebSocket(url, origin === undefined ? {} : { origin });
    socket.once('message', (data) => resolve({ socket, first: JSON.parse(String(data)) }));
    socket.once('unexpected-response', (_request, response) => resolve({ rejectedStatus: response.statusCode }));
  });
}

test('a page from another site cannot open the status WebSocket', async () => {
  const { websocket, url } = await startStatusServer({ allowOrigins: ['*'] });
  try {
    assert.deepEqual(await connect(url, 'http://other-site.example'), { rejectedStatus: 403 });
    assert.equal(websocket.server.clients.size, 0);
  } finally {
    await websocket.stop();
  }
});

test('a page on the same host name connects and gets the current status', async () => {
  const { websocket, url } = await startStatusServer({ allowOrigins: ['*'] });
  try {
    const { socket, first } = await connect(url, 'http://127.0.0.1');
    assert.deepEqual(first, { time: 1, context: { regist_status: false } });
    socket.close();
    await once(socket, 'close');
  } finally {
    await websocket.stop();
  }
});

test('messages from the page are not relayed and do not trigger a status read', async () => {
  const { websocket, url, statusReads } = await startStatusServer({ allowOrigins: ['*'] });
  try {
    const sender = await connect(url, 'http://127.0.0.1');
    const listener = await connect(url, 'http://127.0.0.1');
    const relayed = [];
    listener.socket.on('message', (data) => relayed.push(String(data)));
    const readsBefore = statusReads();
    sender.socket.send(JSON.stringify({ messageType: 'sound_update', message: { lock: 'x' } }));
    // 往復1回分待ってから、何も中継されていないことを確かめる。
    sender.socket.ping();
    await once(sender.socket, 'pong');
    assert.deepEqual(relayed, []);
    assert.equal(statusReads(), readsBefore);
    sender.socket.close();
    listener.socket.close();
    await Promise.all([once(sender.socket, 'close'), once(listener.socket, 'close')]);
  } finally {
    await websocket.stop();
  }
});

test('a message larger than the limit closes the connection with 1009', async () => {
  const { websocket, url } = await startStatusServer({ allowOrigins: ['*'] });
  try {
    const { socket } = await connect(url, 'http://127.0.0.1');
    socket.send('x'.repeat(MAX_CLIENT_MESSAGE_BYTES + 1));
    const [code] = await once(socket, 'close');
    assert.equal(code, 1009);
  } finally {
    await websocket.stop();
  }
});
