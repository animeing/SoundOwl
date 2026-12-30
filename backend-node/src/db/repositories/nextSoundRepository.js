import { mapSoundRecord, queryRows } from './common.js';

/** 次に再生した曲の一覧で返す最大の曲数。 */
const NEXT_SOUNDS_LIMIT = 20;

/**
 * ある曲の再生を終えた後に続けて再生した曲を、再生履歴から数える class です。
 * 再生履歴の previous_sound_hash（直前に再生を終えた曲）を使うため、保持期間（1年）を過ぎた履歴は数えません。
 */
class NextSoundRepository {
  /**
   * @param {{query:function(string, Array<unknown>=):Promise<unknown>}} db mysql2互換の query 関数を持つ DB client。
   */
  constructor(db) {
    this.db = db;
  }

  /**
   * 指定した曲の後に続けて再生した曲を、回数の多い順に返します。
   * 回数が同じなら最近再生した順、それも同じなら sound_hash の順に並べます。
   * 消した曲は sound_link と結び付かないので含めません。
   * @param {string} soundHash 前の曲の hash（圧縮前）。
   * @returns {Promise<Array<Object>>} 曲情報に next_play_count（続けて再生した回数）を足した一覧。最大 NEXT_SOUNDS_LIMIT 件。
   */
  async listNextSounds(soundHash) {
    const rows = await queryRows(
      this.db,
      `SELECT s.*, t.next_play_count FROM (
         SELECT sound_hash, COUNT(*) AS next_play_count, MAX(play_date) AS last_play_date
         FROM sound_play_history WHERE previous_sound_hash = ? GROUP BY sound_hash
       ) t
       JOIN sound_link s ON s.sound_hash = t.sound_hash
       ORDER BY t.next_play_count DESC, t.last_play_date DESC, s.sound_hash
       LIMIT ?`,
      [soundHash, NEXT_SOUNDS_LIMIT],
    );
    // COUNT(*) は設定によって BIGINT の文字列で返るため数値に直す。
    return rows.map((row) => ({ ...mapSoundRecord(row), next_play_count: Number(row.next_play_count) }));
  }
}

export { NextSoundRepository, NEXT_SOUNDS_LIMIT };
