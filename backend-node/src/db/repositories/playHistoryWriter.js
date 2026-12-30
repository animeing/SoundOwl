const ER_BAD_FIELD_ERROR = 1054;

const INSERT_HISTORY = 'INSERT INTO sound_play_history (sound_hash, play_date) VALUES (?, ?)';
const INSERT_HISTORY_WITH_PREVIOUS = 'INSERT INTO sound_play_history (sound_hash, play_date, previous_sound_hash) VALUES (?, ?, ?)';
// 前の曲が登録済みかを、ロックを取らない読み取りで確かめる。INSERT の中の副問い合わせで読むと、
// REPEATABLE READ では前の曲の行に共有ロックが掛かり、2台が互いの曲を前の曲として同時に記録すると
// 互いの再生回数の更新（排他ロック）を待ち合ってデッドロックになり得る。
const FIND_PREVIOUS_SOUND = 'SELECT sound_hash FROM sound_link WHERE sound_hash = ?';

/**
 * 再生履歴を1行足します。直前に再生を終えた曲があれば、その曲を previous_sound_hash に残します。
 * 前の曲は登録済みの別の曲だけを残し、同じ曲・消えた曲・知らない hash は前の曲なしにします。
 * previous_sound_hash 列を足せなかった DB（権限不足など）では、前の曲を付けずに今までどおりの行を書きます。
 * 再生回数と履歴を失わないためで、次に再生した曲が記録されないだけになります。
 * @param {{query:(sql:string,params:Array<string>)=>Promise<[unknown, unknown]>}} connection 再生回数の更新と同じトランザクションの接続。
 * @param {{soundHash:string,playDate:string,previousSoundHash?:string|null}} history 再生を終えた曲、日時（YYYY-MM-DD HH:MM:SS）、前の曲。
 * @returns {Promise<void>} 行を足したときに resolve。
 * @throws {Error} 列が無いこと以外で書き込みに失敗したときは元のエラー。
 */
async function insertPlayHistory(connection, { soundHash, playDate, previousSoundHash }) {
  // 同じ曲を前の曲として受け取った（API を直接呼んだ）時も、前の曲なしで書く。画面は同じ曲の繰り返しを送らない。
  const previous = previousSoundHash == null || previousSoundHash === soundHash
    ? null
    : await findRegisteredSound(connection, previousSoundHash);
  if (previous !== null) {
    try {
      await connection.query(INSERT_HISTORY_WITH_PREVIOUS, [soundHash, playDate, previous]);
      return;
    } catch (error) {
      if (error?.errno !== ER_BAD_FIELD_ERROR) {
        throw error;
      }
      // 失敗した文だけが取り消され、トランザクションは続いているので、下で前の曲なしで書き直す。
    }
  }
  await connection.query(INSERT_HISTORY, [soundHash, playDate]);
}

/**
 * @param {{query:(sql:string,params:Array<string>)=>Promise<[Array<{sound_hash:string}>, unknown]>}} connection DB の接続。
 * @param {string} soundHash 前の曲の hash。
 * @returns {Promise<string|null>} 登録済みならその hash、無ければ null。
 */
async function findRegisteredSound(connection, soundHash) {
  const [rows] = await connection.query(FIND_PREVIOUS_SOUND, [soundHash]);
  return rows.length > 0 ? soundHash : null;
}

export { insertPlayHistory, FIND_PREVIOUS_SOUND, INSERT_HISTORY, INSERT_HISTORY_WITH_PREVIOUS };
