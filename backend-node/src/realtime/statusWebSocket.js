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
 * 接続直後に現在状態を送り、以後は interval または statusChanges からの broadcastStatus 呼び出しで全 client へ配信します。
 * 画面から届いたメッセージは処理しません。件数やロックの変化はサーバー側から通知するため、中継は不要になった（#543）。
 * 接続時には HTTP API と同じ許可一覧で送信元（Origin）を確かめ、許可しないページからの接続は 403 で断ります。
 * 重なった配信では、後から始まった配信が先に送られていれば、それより古い状態は送りません。
 * @param {{statusProvider:()=>Promise<Record<string, any>>,cors?:{allowOrigins?:string[]},logger?:{error:Function},intervalMs?:number,WebSocketServerImpl?:typeof WebSocketServer,clock?:()=>number,setIntervalImpl?:(callback:()=>void,delayMs:number)=>any,clearIntervalImpl?:(timer:any)=>void,server?:import('node:http').Server,port?:number,host?:string}} options
 *   状態取得関数、送信元の許可一覧（httpServer と同じ cors 設定。要求ごとに allowOrigins を読む）、初回の状態が取れないときのログ出力先、待受設定、テスト差し替え用の WebSocket/timer 実装。
 * @returns {{server:any,formatPayload:(context:Record<string, any>)=>string,broadcastStatus:()=>Promise<string>,start:()=>void,stop:()=>Promise<void>}} WebSocket サーバと制御関数。
 */
function createStatusWebSocket(options) {
  const {
    statusProvider,
    cors,
    intervalMs = 5000,
    WebSocketServerImpl = WebSocketServer,
    clock = Date.now,
    setIntervalImpl = setInterval,
    clearIntervalImpl = clearInterval,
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
  let timer = null;
  // 配信は開始順に番号を振る。状態は statusProvider の呼び出し直後に読まれ、件数集計を待つ間に後発の配信が
  // 先に届くことがあるため、より新しい状態を送り終えた後に届いた古い状態は送らない。
  let nextBroadcastSeq = 0;
  let lastSentSeq = -1;
  // 接続ごとに、届けた中で一番新しい状態の番号。初回の状態は、取得を始めた時点の nextBroadcastSeq より
  // 前に始まった配信より新しく、それ以降の配信より古いので「その番号 - 0.5」として扱う。
  // 届いた状態より古い状態は、初回でも全体配信でもその接続へ送らない（送ると登録中の表示などが次の通知まで戻る）。
  const newestSeqByConnection = new WeakMap();

  const formatPayload = (context) => JSON.stringify({ time: clock(), context });

  const broadcastStatus = async () => {
    const seq = nextBroadcastSeq++;
    const payload = formatPayload(await statusProvider());
    if (seq < lastSentSeq) {
      return payload;
    }
    lastSentSeq = seq;
    for (const client of server.clients || []) {
      if ((client.readyState === 1 || client.readyState === undefined)
        && seq > (newestSeqByConnection.get(client) ?? -1)) {
        client.send(payload);
        newestSeqByConnection.set(client, seq);
      }
    }
    return payload;
  };

  server.on('connection', async (connection) => {
    // 上限を超えたメッセージや壊れたフレームでは ws が接続を閉じ、その接続に error を出す。
    // error の受け手が無いと Node の process ごと落ちるため、受け取って閉じるのを ws に任せる。
    connection.on('error', () => {});
    // この番号以降の配信は、初回の状態より後に読んだ状態を運ぶ。
    const initialStatusSeq = nextBroadcastSeq;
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
    const initialStatusOrder = initialStatusSeq - 0.5;
    if ((newestSeqByConnection.get(connection) ?? -1) > initialStatusOrder) {
      return;
    }
    // 初回の送信はこの接続だけのものなので、全体配信の lastSentSeq は変えない。
    // 変えると、初回より先に始まった全体配信まで他の端末で捨ててしまう。
    connection.send(formatPayload(initialStatus));
    newestSeqByConnection.set(connection, initialStatusOrder);
  });

  return {
    server,
    formatPayload,
    broadcastStatus,
    /** @returns {void} 定期配信 timer を開始します。すでに開始済みの場合は何もしません。 */
    start() {
      if (!timer) {
        timer = setIntervalImpl(() => {
          broadcastStatus().catch(() => {});
        }, intervalMs);
      }
    },
    /** @returns {Promise<void>} 定期配信 timer を止め、WebSocket server を close します。 */
    stop() {
      if (timer) {
        clearIntervalImpl(timer);
        timer = null;
      }
      return new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

export { MAX_CLIENT_MESSAGE_BYTES, createStatusWebSocket };
