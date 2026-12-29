import { WebSocketServer } from 'ws';
import { isAllowedOrigin } from '../api/originPolicy.js';

/**
 * 画面から届くメッセージの大きさの上限（バイト）。
 * 状態はサーバーから送るだけで、画面からは何も送らない（#543 で中継をやめた）。
 * ws の既定（100MiB）のままだと大きなメッセージを受け取るたびにメモリを使うため、
 * 制御フレーム（ping/pong は最大 125 バイト）が収まる小さな値にする。超えた接続は ws が 1009 で閉じる。
 */
const MAX_CLIENT_MESSAGE_BYTES = 1024;

/**
 * WebSocket で状態通知を配信するサーバを作成します。
 * 接続直後にその接続へだけ現在状態を送り、以後は statusChanges からの broadcastStatus 呼び出しで、
 * 前回その接続へ送った状態と違う時だけ送ります。一定間隔の配信はしません（値が変わらない配信は意味がないため）。
 * 画面から届いたメッセージは処理しません。件数やロックの変化はサーバー側から通知するため、中継は不要になった（#543）。
 * 接続時には HTTP API と同じ許可一覧で送信元（Origin）を確かめ、許可しないページからの接続は 403 で断ります。
 * 重なった配信では、後から始まった配信が先に送られていれば、それより古い状態は送りません。
 * @param {{statusProvider:()=>Promise<Record<string, any>>,cors?:{allowOrigins?:string[]},logger?:{error:Function},WebSocketServerImpl?:typeof WebSocketServer,clock?:()=>number,server?:import('node:http').Server,port?:number,host?:string}} options
 *   状態取得関数、送信元の許可一覧（httpServer と同じ cors 設定。要求ごとに allowOrigins を読む）、初回の状態が取れないときのログ出力先、待受設定、テスト差し替え用の WebSocket 実装と時計。
 * @returns {{server:any,formatPayload:(context:Record<string, any>)=>string,broadcastStatus:()=>Promise<string>,stop:()=>Promise<void>}} WebSocket サーバと制御関数。
 */
function createStatusWebSocket(options) {
  const {
    statusProvider,
    cors,
    WebSocketServerImpl = WebSocketServer,
    clock = Date.now,
    logger = console,
  } = options;
  const listenOptions = options.server ? { server: options.server } : { port: options.port, host: options.host };
  const server = new WebSocketServerImpl({
    ...listenOptions,
    maxPayload: MAX_CLIENT_MESSAGE_BYTES,
    // 許可一覧は API から変更できるため、接続のたびに cors.allowOrigins を読み直す。
    verifyClient: (info, accept) => {
      if (isAllowedOrigin(info.req, cors?.allowOrigins)) {
        accept(true);
      } else {
        accept(false, 403, 'Forbidden');
      }
    },
  });
  // 状態は statusProvider の呼び出し直後に読まれ、件数集計を待つ間に後から読んだ状態が先に届くことがある。
  // そこで、初回の送信も全体配信も、状態を読む直前に同じ連番で番号を振り、新しい状態を送った後に届いた古い状態は送らない。
  let nextStatusSeq = 0;
  // 全体配信だけが更新する、送り終えた一番新しい全体配信の番号。初回の送信はこれを変えないので、
  // ある接続の初回が先に届いても、それより先に読み始めた全体配信は他の端末へ届く。
  let lastBroadcastSeq = -1;
  // 接続ごとに、その接続へ送った一番新しい状態の番号。これより古い状態はその接続へ送らない。
  const lastSentSeqByConnection = new WeakMap();
  const isNewerForConnection = (connection, seq) => seq > (lastSentSeqByConnection.get(connection) ?? -1);
  // 接続ごとに、その接続へ最後に送った状態（送った時刻を除く）。同じ状態は送り直さない。
  const lastSentContextByConnection = new WeakMap();

  const formatPayload = (context) => JSON.stringify({ time: clock(), context });

  const broadcastStatus = async () => {
    const seq = nextStatusSeq++;
    const context = await statusProvider();
    const payload = formatPayload(context);
    if (seq < lastBroadcastSeq) {
      return payload;
    }
    lastBroadcastSeq = seq;
    const contextText = JSON.stringify(context);
    for (const client of server.clients || []) {
      const isOpen = client.readyState === 1 || client.readyState === undefined;
      if (isOpen && isNewerForConnection(client, seq)) {
        lastSentSeqByConnection.set(client, seq);
        if (lastSentContextByConnection.get(client) !== contextText) {
          client.send(payload);
          lastSentContextByConnection.set(client, contextText);
        }
      }
    }
    return payload;
  };

  server.on('connection', async (connection) => {
    // 上限を超えたメッセージや壊れたフレームでは ws が接続を閉じ、その接続に error を出す。
    // error の受け手が無いと Node の process ごと落ちるため、受け取って閉じるのを ws に任せる。
    connection.on('error', () => {});
    const seq = nextStatusSeq++;
    let initialStatus;
    try {
      initialStatus = await statusProvider();
    } catch (error) {
      // DB の一時障害などで初回の状態が取れないとき、拒否を listener の外へ出すと process ごと落ちて
      // 他の端末の接続も切れる。この接続だけを 1011 で閉じ、画面の再接続処理に任せる。
      logger.error('WebSocket initial status could not be read:', error);
      connection.close(1011, 'Status unavailable');
      return;
    }
    // 初回の状態を集計している間に、後から読んだ全体配信がこの接続へ届いていれば、古い初回は送らない。
    if (!isNewerForConnection(connection, seq)) {
      return;
    }
    connection.send(formatPayload(initialStatus));
    lastSentSeqByConnection.set(connection, seq);
    lastSentContextByConnection.set(connection, JSON.stringify(initialStatus));
  });

  return {
    server,
    formatPayload,
    broadcastStatus,
    /** @returns {Promise<void>} WebSocket server を close します。 */
    stop() {
      return new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

export { MAX_CLIENT_MESSAGE_BYTES, createStatusWebSocket };
