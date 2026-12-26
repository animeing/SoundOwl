/**
 * WebSocket の再接続の回数を数える。
 *
 * バックエンドは接続直後の状態取得に失敗すると、その接続を 1011 で閉じる（#566）。
 * 接続が開いた時点で回数を戻すと、DB が使えない間は「開く→閉じられる」を上限なく繰り返すため（#584）、
 * 開いた後に最初の状態を受け取ったときだけ、つながったとみなして回数を戻す。
 *
 * @returns {{opened:()=>void,received:()=>(number|null),closed:(limit:number)=>boolean,reset:()=>void}}
 * opened は接続が開いたとき、received は状態を受け取ったとき（その接続で最初の受信なら戻す前の回数、2回目以降は null）、
 * closed は閉じられたとき（1回数え、limit に届いたら true）、reset は利用者が接続し直すときに呼ぶ。
 */
export function createReconnectCounter() {
  let failures = 0;
  let waitingFirstStatus = false;
  return {
    opened() {
      waitingFirstStatus = true;
    },
    received() {
      if (!waitingFirstStatus) {
        return null;
      }
      waitingFirstStatus = false;
      const before = failures;
      failures = 0;
      return before;
    },
    closed(limit) {
      waitingFirstStatus = false;
      failures += 1;
      return failures >= limit;
    },
    reset() {
      failures = 0;
      waitingFirstStatus = false;
    },
  };
}
