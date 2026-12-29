import { queryRows } from './common.js';

/**
 * MetricsRepositoryを扱う class です。
 */
class MetricsRepository {
/**
 * 依存関係を受け取って instance を初期化します。
 * @param {{query:function(string, Array<unknown>=):Promise<unknown>}} db mysql2互換の query 関数を持つ DB client。
 */
    constructor(db) {
    this.db = db;
  }

    /**
     * countSounds は、対象データの件数を取得します。
     * @returns {Promise<number>} 対象データの件数。
     */
    async countSounds() {
    return countFromRows(await queryRows(this.db, 'SELECT COUNT(*) AS count FROM sound_link'));
  }

    /**
     * countArtists は、対象データの件数を取得します。
     * @returns {Promise<number>} 対象データの件数。
     */
    async countArtists() {
    return countFromRows(await queryRows(this.db, 'SELECT COUNT(*) AS count FROM artist'));
  }

    /**
     * countAlbums は、対象データの件数を取得します。
     * @returns {Promise<number>} 対象データの件数。
     */
    async countAlbums() {
    return countFromRows(await queryRows(this.db, 'SELECT COUNT(*) AS count FROM album'));
  }

    /**
     * countAnalysisSounds は、対象データの件数を取得します。
     * @returns {Promise<number>} 対象データの件数。
     */
    async countAnalysisSounds() {
    return countFromRows(await queryRows(this.db, 'SELECT COUNT(*) AS count FROM sound_link WHERE loudness_target <> 0'));
  }

  /**
   * Analysis/Sound Count の差分に含まれる音源を、安定した順序で取得します。
   * 0 dB は成功した解析値の場合もあるため、失敗と決めつけずに返します。
   * @param {{limit:number,offset:number,searchTerm?:string}} page 一度に返す最大件数、開始位置、タイトル・パスの部分一致検索語。
   * @returns {Promise<{total:number,sounds:Array<{hash:string,title:string,path:string}>,limit:number,offset:number}>} 差分の件数と音源一覧。
   */
  async listSoundsWithoutAnalysis(page) {
    return this.listSoundsWhere('(loudness_target = 0 OR loudness_target IS NULL)', page);
  }

  /**
   * BPM を測ったがテンポを決められなかった（bpm が 0 の）音源を、新しく足した順に取得します。
   * 設定画面で、どの曲が 0 になったかを見せ、測り直す対象を選んでもらうために使います。
   * @param {{limit:number,offset:number,searchTerm?:string}} page 一度に返す最大件数、開始位置、タイトル・パスの部分一致検索語。
   * @returns {Promise<{total:number,sounds:Array<{hash:string,title:string,path:string}>,limit:number,offset:number}>} 件数と音源一覧。
   */
  async listSoundsWithUndetectedBpm(page) {
    return this.listSoundsWhere('bpm = 0', page);
  }

  /**
   * 条件に合う音源を、新しく足した順（同じ時刻は sound_hash 順）に1ページ分取得します。
   * @param {string} condition sound_link の WHERE 条件（利用者の入力を含めない固定の文字列）。
   * @param {{limit:number,offset:number,searchTerm?:string}} page 一度に返す最大件数、開始位置、タイトル・パスの部分一致検索語。
   * @returns {Promise<{total:number,sounds:Array<{hash:string,title:string,path:string}>,limit:number,offset:number}>} 件数と音源一覧。
   */
  async listSoundsWhere(condition, { limit, offset, searchTerm = '' }) {
    // LOCATE は % や _ をワイルドカードにせず、入力を文字列として検索する。
    const searchCondition = searchTerm ? ' AND (LOCATE(?, title) > 0 OR LOCATE(?, data_link) > 0)' : '';
    const where = `${condition}${searchCondition}`;
    const searchParameters = searchTerm ? [searchTerm, searchTerm] : [];
    const total = countFromRows(await queryRows(this.db, `SELECT COUNT(*) AS count FROM sound_link WHERE ${where}`, searchParameters));
    const rows = limit > 0 ? await queryRows(this.db,
      `SELECT sound_hash, title, data_link FROM sound_link WHERE ${where} ORDER BY add_time DESC, sound_hash ASC LIMIT ? OFFSET ?`,
      [...searchParameters, limit, offset]) : [];
    return {
      total,
      sounds: rows.map((row) => ({ hash: row.sound_hash, title: row.title, path: row.data_link })),
      limit,
      offset,
    };
  }
}

/**
 * countFromRows は、対象データの件数を取得します。
 * @param {Record<string, unknown>} rows countFromRows の処理で使用する rows。
 * @returns {number} 対象データの件数。
 */
function countFromRows(rows) {
  return Number(rows[0]?.count || rows[0]?.COUNTER || 0);
}

export { MetricsRepository, countFromRows };
