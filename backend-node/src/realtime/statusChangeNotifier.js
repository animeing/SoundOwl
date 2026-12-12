/**
 * 曲登録の状態や登録数が変わったことを WebSocket 配信へ伝える通知器です。
 * 登録中かどうかの切り替わりは notifyNow で即時に、登録数の増減は notifyChanged で間引いて通知します。
 * 登録中は曲ごとに件数が変わるため、間引かないと 1 曲ごとに件数集計の SQL と全 client への送信が走ります。
 */
class StatusChangeNotifier {
  /**
   * @param {{minIntervalMs?:number,clock?:()=>number,setTimeoutImpl?:(callback:()=>void,delayMs:number)=>any,clearTimeoutImpl?:(timer:any)=>void}} [options]
   * minIntervalMs は件数変化の通知を送る最短間隔、clock と timer はテスト差し替え用です。
   */
  constructor({
    minIntervalMs = 500,
    clock = Date.now,
    setTimeoutImpl = setTimeout,
    clearTimeoutImpl = clearTimeout,
  } = {}) {
    this.minIntervalMs = Math.max(0, Number(minIntervalMs) || 0);
    this.clock = clock;
    this.setTimeoutImpl = setTimeoutImpl;
    this.clearTimeoutImpl = clearTimeoutImpl;
    this.listeners = new Set();
    this.lastNotifiedAt = null;
    this.pendingTimer = null;
  }

  /**
   * 変化時に呼ぶ listener を登録します。
   * @param {()=>unknown} listener 状態を再配信する関数。
   * @returns {()=>void} 登録を外す関数。
   */
  subscribe(listener) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * 登録中かどうかの切り替わりのように、待たせると画面が古い状態のまま残る変化を即時に通知します。
   * 予約済みの間引き通知は、この通知が最新の件数も運ぶため取り消します。
   * @returns {void}
   */
  notifyNow() {
    this.cancelPending();
    this.emit();
  }

  /**
   * 登録数の変化を通知します。前回通知から minIntervalMs 以上空いていれば即時に、
   * そうでなければ間隔が空いた時点で 1 回だけ通知し、最後の変化も必ず画面へ届けます。
   * @returns {void}
   */
  notifyChanged() {
    if (this.pendingTimer) {
      return;
    }
    const now = this.clock();
    const elapsed = this.lastNotifiedAt === null ? Infinity : now - this.lastNotifiedAt;
    if (elapsed >= this.minIntervalMs) {
      this.emit();
      return;
    }
    this.pendingTimer = this.setTimeoutImpl(() => {
      this.pendingTimer = null;
      this.emit();
    }, this.minIntervalMs - elapsed);
    this.pendingTimer?.unref?.();
  }

  /** @returns {void} 予約済みの間引き通知を取り消します。停止時にも使います。 */
  cancelPending() {
    if (this.pendingTimer) {
      this.clearTimeoutImpl(this.pendingTimer);
      this.pendingTimer = null;
    }
  }

  /** @returns {void} 全 listener を呼びます。listener の失敗は登録処理へ伝えません。 */
  emit() {
    this.lastNotifiedAt = this.clock();
    for (const listener of this.listeners) {
      try {
        const result = listener();
        if (result && typeof result.catch === 'function') {
          result.catch((error) => console.error('Status change notification failed:', error));
        }
      } catch (error) {
        console.error('Status change notification failed:', error);
      }
    }
  }
}

/**
 * LockService の切り替わりを通知器へ渡す関数を作ります。
 * Step1 の開始・終了と、Step2 の処理が始まった瞬間は画面を待たせないよう即時に送ります。
 * Step2 は曲ごとに終了と開始を繰り返すため、終了は間引きに乗せ、その終了がまだ送られていない間の再開始は
 * 画面が登録中表示のままなので即時に送らず同じ間引きにまとめます。こうしないと待ち行列を流す間、
 * 曲ごとに件数集計の SQL と全 client への送信が走ります。
 * @param {StatusChangeNotifier} notifier 通知器。
 * @returns {(step:number,running:boolean)=>void} LockService の onChange に渡す関数。
 */
function createLockChangeHandler(notifier) {
  let step2FinishUnsent = false;
  notifier.subscribe(() => {
    step2FinishUnsent = false;
  });
  return (step, running) => {
    if (step !== 2) {
      notifier.notifyNow();
      return;
    }
    if (!running) {
      step2FinishUnsent = true;
      notifier.notifyChanged();
      return;
    }
    if (step2FinishUnsent) {
      notifier.notifyChanged();
      return;
    }
    notifier.notifyNow();
  };
}

export { StatusChangeNotifier, createLockChangeHandler };
