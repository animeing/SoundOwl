import { mapHistoryRecord, queryRows } from './common.js';

/**
 * HistoryRepositoryを扱う class です。
 */
class HistoryRepository {
/**
 * 依存関係を受け取って instance を初期化します。
 * @param {{query:function(string, Array<unknown>=):Promise<unknown>}} db mysql2互換の query 関数を持つ DB client。
 */
    constructor(db) {
    this.db = db;
  }

    /**
     * listHistory は、再生履歴を新しい順に取得します。
     * 同じ秒の履歴も順序が決まるよう、play_date に続けて id でも並べます。
     * cursor があればその履歴より古いものから取り、OFFSET は使いません（#587）。読み進める間に履歴が増えたり消えたりしても、
     * 境界の履歴が重複・欠落しないようにするためです。
     * @param {number} start cursor が無いときの取得開始位置（件数）。
     * @param {number} end 取得する件数。
     * @param {{playDate:string,id:number}|null} [cursor] 最後に受け取った履歴の play_date と id。
     * @returns {Promise<unknown[]>} 条件に一致したデータ一覧。
     */
    async listHistory(start, end, cursor = null) {
    const rows = cursor
      ? await queryRows(this.db, `SELECT * FROM v_history
        WHERE play_date < ? OR (play_date = ? AND id < ?)
        ORDER BY play_date DESC, id DESC LIMIT ?`, [cursor.playDate, cursor.playDate, cursor.id, end])
      : await queryRows(this.db, 'SELECT * FROM v_history ORDER BY play_date DESC, id DESC LIMIT ? OFFSET ?', [end, start]);
    return rows.map((row) => mapHistoryRecord(row));
  }
}

export { HistoryRepository };
