/**
 * @typedef {{regist_status:boolean,regist_status_step1:boolean,regist_status_step2:boolean}} LockStatus
 * 曲登録処理の Step1/Step2 が実行中かどうかを表す状態です。
 */

/**
 * Node.js プロセス内で曲登録処理の実行状態を保持するロックサービスです。
 * ファイルロックではなくカウンタで保持し、同時実行時も最後の release まで実行中として扱います。
 */
class LockService {
  /**
   * Step1/Step2 の実行中カウンタを 0 で初期化します。
   * @param {{onChange?:((step:1|2,running:boolean)=>void)|null}} [options] Step1/Step2 の実行中かどうかが切り替わった時に、段階と切り替わり後の状態を渡して呼ぶ関数。
   * WebSocket で登録中表示をすぐ切り替えるために使い、カウンタが増減しても状態が同じなら呼びません。
   */
  constructor({ onChange = null } = {}) {
    this.step1Count = 0;
    this.step2Count = 0;
    this.onChange = onChange;
    /** DB を使う登録・解析の処理数。DB の切替は、これが 0 になるまで待つ。 */
    this.databaseWorkCount = 0;
    /** 設定画面から DB の接続先を切り替えている間は true。新しい登録・解析を始めない。 */
    this.databaseSwitching = false;
  }

  /**
   * 登録・解析が DB を使い始めることを記録します。DB の切替中は始めさせません。
   * 確認と記録を同期的に行うため、切替の開始と同時に始まった処理も切替に数えられます。
   * @returns {(()=>void)|null} 処理の終わりに呼ぶ関数。切替中なら null。
   */
  enterDatabaseWork() {
    if (this.databaseSwitching) {
      return null;
    }
    this.databaseWorkCount += 1;
    let left = false;
    return () => {
      if (left) return;
      left = true;
      this.databaseWorkCount = Math.max(0, this.databaseWorkCount - 1);
    };
  }

  /**
   * DB の切替を始めます。切替が終わるまで、新しい登録・解析は enterDatabaseWork で断られます。
   * @returns {(()=>void)|null} 切替の終わりに呼ぶ関数。すでに切替中なら null。
   */
  beginDatabaseSwitch() {
    if (this.databaseSwitching) {
      return null;
    }
    this.databaseSwitching = true;
    return () => {
      this.databaseSwitching = false;
    };
  }

  /**
   * 実行中の登録・解析が DB を使い終わるまで待ちます。
   * @param {{timeoutMs?:number,intervalMs?:number}} [options] 待つ上限と確認の間隔。
   * @returns {Promise<boolean>} 使い終わったら true、上限を過ぎたら false。
   */
  async waitForDatabaseWork({ timeoutMs = 30000, intervalMs = 50 } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (this.databaseWorkCount > 0) {
      if (Date.now() >= deadline) {
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
    return true;
  }

  /**
   * カウンタ変更前後で実行中かどうかが変わった時だけ onChange を呼びます。
   * @param {1|2} step 変化した段階。
   * @param {number} before 変更前のカウンタ。
   * @param {number} after 変更後のカウンタ。
   * @returns {void}
   */
  notifyIfToggled(step, before, after) {
    if ((before > 0) !== (after > 0) && this.onChange) {
      try {
        this.onChange(step, after > 0);
      } catch (error) {
        console.error('Lock status notification failed:', error);
      }
    }
  }

  /**
   * 現在の曲登録処理状態を返します。
   * @returns {Promise<LockStatus>} Step1 または Step2 が実行中かどうかを示す API 応答用オブジェクト。
   */
  async status() {
    const step1 = this.step1Count > 0;
    const step2 = this.step2Count > 0;
    return {
      regist_status: step1 || step2,
      regist_status_step1: step1,
      regist_status_step2: step2,
    };
  }

  /**
   * Step1 の実行中カウンタを増やし、処理終了時に呼ぶ release 関数を返します。
   * @returns {()=>void} Step1 の実行中カウンタを 1 減らす release 関数。
   */
  beginStep1() {
    this.step1Count += 1;
    this.notifyIfToggled(1, this.step1Count - 1, this.step1Count);
    return () => {
      const before = this.step1Count;
      this.step1Count = Math.max(0, this.step1Count - 1);
      this.notifyIfToggled(1, before, this.step1Count);
    };
  }

  /**
   * Step2 の実行中カウンタを増やし、処理終了時に呼ぶ release 関数を返します。
   * @returns {()=>void} Step2 の実行中カウンタを 1 減らす release 関数。
   */
  beginStep2() {
    this.step2Count += 1;
    this.notifyIfToggled(2, this.step2Count - 1, this.step2Count);
    return () => {
      const before = this.step2Count;
      this.step2Count = Math.max(0, this.step2Count - 1);
      this.notifyIfToggled(2, before, this.step2Count);
    };
  }
}

export {
  LockService,
};
