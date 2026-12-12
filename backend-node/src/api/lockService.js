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
