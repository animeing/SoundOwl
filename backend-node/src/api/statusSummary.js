/**
 * WebSocket の状態配信に載せる、設定画面の一覧の変化を見分けるための値を作ります。
 * 配信は値が変わった時だけ届くため、画面はこれらの値が変わった一覧だけを API から読み直します。
 */

/**
 * 失敗の記録の件数（Step1・Step2）と、いちばん新しい記録の更新時刻を返します。
 * 件数が同じまま記録が入れ替わった場合も、更新時刻が変わるので画面は読み直せます。
 * @param {{list:(page:{limit:number,offset:number})=>Promise<{counts:{step1:number,step2:number},failures:Array<{updatedAt?:string|null}>}>}} failureStore 失敗の記録。
 * @returns {Promise<{step1:number,step2:number,latest:string|null}|null>} 集計できなかったときは null。
 *   失敗の記録の表が読めなくても、件数や登録中かどうかの配信は止めない（一覧の読み込みでは理由を出す）。
 */
async function summarizeRegistrationFailures(failureStore) {
  try {
    const { counts, failures } = await failureStore.list({ limit: 1, offset: 0 });
    return { step1: counts.step1, step2: counts.step2, latest: failures[0]?.updatedAt ?? null };
  } catch {
    return null;
  }
}

/**
 * BPM を測ったがテンポを決められなかった（0 の）曲の数を返します。
 * @param {{listSoundsWithUndetectedBpm:(page:{limit:number,offset:number})=>Promise<{total:number}>}} repository 曲の一覧を返す DAO。
 * @returns {Promise<number|null>} BPM が 0 の曲の数。数えられなかったときは null。
 *   起動時に bpm 列を足せなかった古い DB でも、件数や登録中かどうかの配信は止めない（一覧の読み込みでは理由を出す）。
 */
async function countUndetectedBpmSounds(repository) {
  try {
    const { total } = await repository.listSoundsWithUndetectedBpm({ limit: 0, offset: 0 });
    return total;
  } catch {
    return null;
  }
}

export { countUndetectedBpmSounds, summarizeRegistrationFailures };
