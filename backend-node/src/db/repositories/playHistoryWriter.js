const ER_BAD_FIELD_ERROR = 1054;

const INSERT_HISTORY = 'INSERT INTO sound_play_history (sound_hash, play_date) VALUES (?, ?)';
// 前の曲は登録済みの曲だけを残す。消えた曲や知らない hash は NULL（前の曲なし）にする。
const INSERT_HISTORY_WITH_PREVIOUS = 'INSERT INTO sound_play_history (sound_hash, play_date, previous_sound_hash) '
  + 'VALUES (?, ?, (SELECT sound_hash FROM sound_link WHERE sound_hash = ?))';

/**
 * 再生履歴を1行足します。直前に再生を終えた曲があれば、その曲を previous_sound_hash に残します。
 * previous_sound_hash 列を足せなかった DB（権限不足など）では、前の曲を付けずに今までどおりの行を書きます。
 * 再生回数と履歴を失わないためで、次に再生した曲が記録されないだけになります。
 * @param {{query:(sql:string,params:Array<string>)=>Promise<unknown>}} connection 再生回数の更新と同じトランザクションの接続。
 * @param {{soundHash:string,playDate:string,previousSoundHash?:string|null}} history 再生を終えた曲、日時（YYYY-MM-DD HH:MM:SS）、前の曲。
 * @returns {Promise<void>} 行を足したときに resolve。
 * @throws {Error} 列が無いこと以外で書き込みに失敗したときは元のエラー。
 */
async function insertPlayHistory(connection, { soundHash, playDate, previousSoundHash = null }) {
  if (previousSoundHash == null) {
    await connection.query(INSERT_HISTORY, [soundHash, playDate]);
    return;
  }
  try {
    await connection.query(INSERT_HISTORY_WITH_PREVIOUS, [soundHash, playDate, previousSoundHash]);
  } catch (error) {
    if (error?.errno !== ER_BAD_FIELD_ERROR) {
      throw error;
    }
    // 失敗した文だけが取り消され、トランザクションは続いているので、前の曲なしで書き直す。
    await connection.query(INSERT_HISTORY, [soundHash, playDate]);
  }
}

export { insertPlayHistory, INSERT_HISTORY, INSERT_HISTORY_WITH_PREVIOUS };
