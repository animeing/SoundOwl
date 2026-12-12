import { WebSocketServer } from 'ws';

/**
 * WebSocket で状態通知を配信するサーバを作成します。
 * 接続直後に現在状態を送り、以後は interval または受信メッセージを契機に全 client へ配信します。
 * 重なった配信では、後から始まった配信が先に送られていれば、それより古い状態は送りません。
 * @param {{statusProvider:()=>Promise<Record<string, any>>,intervalMs?:number,WebSocketServerImpl?:typeof WebSocketServer,clock?:()=>number,setIntervalImpl?:(callback:()=>void,delayMs:number)=>any,clearIntervalImpl?:(timer:any)=>void,server?:import('node:http').Server,port?:number,host?:string}} options 状態取得関数、待受設定、テスト差し替え用の WebSocket/timer 実装。
 * @returns {{server:any,formatPayload:(context:Record<string, any>)=>string,broadcastStatus:(message?:any)=>Promise<string>,start:()=>void,stop:()=>Promise<void>}} WebSocket サーバと制御関数。
 */
function createStatusWebSocket(options) {
  const {
    statusProvider,
    intervalMs = 5000,
    WebSocketServerImpl = WebSocketServer,
    clock = Date.now,
    setIntervalImpl = setInterval,
    clearIntervalImpl = clearInterval,
  } = options;
  const server = new WebSocketServerImpl(options.server ? { server: options.server } : { port: options.port, host: options.host });
  let timer = null;
  // 配信は開始順に番号を振る。状態は statusProvider の呼び出し直後に読まれ、件数集計を待つ間に後発の配信が
  // 先に届くことがあるため、より新しい状態を送り終えた後に届いた古い状態は送らない。
  let nextBroadcastSeq = 0;
  let lastSentSeq = -1;

  const formatPayload = (context) => JSON.stringify({ time: clock(), context });

  const broadcastStatus = async (message) => {
    const seq = nextBroadcastSeq++;
    const context = await statusProvider();
    if (message !== undefined) {
      context.message = message;
    }
    const payload = formatPayload(context);
    // client からのメッセージは中継そのものが目的なので、古い状態でも捨てずに送る。
    if (message === undefined && seq < lastSentSeq) {
      return payload;
    }
    lastSentSeq = Math.max(lastSentSeq, seq);
    for (const client of server.clients || []) {
      if (client.readyState === 1 || client.readyState === undefined) {
        client.send(payload);
      }
    }
    return payload;
  };

  server.on('connection', async (connection) => {
    connection.send(formatPayload(await statusProvider()));
    connection.on('message', async (message) => {
      const text = Buffer.isBuffer(message) ? message.toString('utf8') : String(message);
      let parsed = text;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
      await broadcastStatus(parsed);
    });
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

export { createStatusWebSocket };
