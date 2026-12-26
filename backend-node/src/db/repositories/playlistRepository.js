import { mapPlaylistSummaryRecord, mapPlaylistSoundRecord, queryRows } from './common.js';

/**
 * playlistとplaylist_dataを扱うDAO。
 */
class PlaylistRepository {
  /**
   * @param {import('mysql2/promise').Pool} db トランザクション用の接続を取得できる mysql2 Pool。
   */
  constructor(db) {
    this.db = db;
  }

  /**
   * playlist_dataを1件取得する。
   *
   * @param {string} playList playlist名。
   * @returns {Promise<Object|null>} playlist_data行。存在しない場合はnull。
   */
  async findPlaylistData(playList) {
    const rows = await queryRows(this.db, 'SELECT * FROM playlist_data WHERE play_list = ?', [playList]);
    return rows[0] || null;
  }

  /**
   * playlist名一覧を、各playlistの曲数とともに取得する（#586）。
   * playlist の sound_point は曲の並び順の値で曲数ではないため、playlist の行を数える。
   * 曲が消えた行は外部キーの ON DELETE CASCADE で消えるので、数えるのは今も再生できる曲だけになる。
   *
   * @returns {Promise<{play_list:string,sound_count:number}[]>} 更新日時の新しい順のplaylist名と曲数。
   */
  async listPlaylistSummaries() {
    const rows = await queryRows(this.db, `SELECT d.play_list, COUNT(p.sound_hash) AS sound_count
      FROM playlist_data d
      LEFT JOIN playlist p ON p.play_list = d.play_list
      GROUP BY d.play_list, d.update_datetime
      ORDER BY d.update_datetime DESC`);
    return rows.map(mapPlaylistSummaryRecord);
  }

  /**
   * playlist内の音源を順序付きで取得する。
   *
   * @param {string} name playlist名。
   * @returns {Promise<Object[]>} API表示用sound DTO配列。
   */
  async listPlaylistSounds(name) {
    return (await queryRows(this.db, 'SELECT * FROM v_playlist WHERE play_list = ? ORDER BY sound_point', [name]))
      .map((row) => mapPlaylistSoundRecord(row));
  }

  /**
   * 親playlist_dataと順序付きの全曲明細を、同じDB接続上でまとめて作成する。
   * INSERTや確定に失敗した場合はrollbackを試み、元のエラーを呼び出し側へ返す。
   *
   * @param {string} name playlist名。
   * @param {string[]} soundHashes sound_hash配列。配列内の順序をsound_pointに保存する。
   * @returns {Promise<void>} 全行の確定完了時にresolve。
   */
  async createPlaylist(name, soundHashes) {
    const playlistConnection = await this.db.getConnection();
    try {
      await playlistConnection.beginTransaction();
      try {
        await queryRows(playlistConnection, 'INSERT INTO playlist_data (play_list) VALUES (?)', [name]);
        for (const [index, soundHash] of soundHashes.entries()) {
          await queryRows(
            playlistConnection,
            'INSERT INTO playlist (play_list, sound_point, sound_hash) VALUES (?, ?, ?)',
            [name, index, soundHash],
          );
        }
        await playlistConnection.commit();
      } catch (createError) {
        try {
          await playlistConnection.rollback();
        } catch (rollbackError) {
          throw new AggregateError([createError, rollbackError], 'playlist creation and rollback failed');
        }
        throw createError;
      }
    } finally {
      playlistConnection.release();
    }
  }

  /**
   * 代表画像に使うアルバムを、プレイリストの曲順で重複なく取得する。
   * PHP版の VPlaylistDao::getAlbumArts と同じく album_hash が NULL の曲は除き、最初に現れた位置で並べる。
   *
   * @param {string} name playlist名。
   * @param {number} limit 最大件数。
   * @returns {Promise<string[]>} album_hash（album.album_key）の配列。
   */
  async listPlaylistArtAlbumHashes(name, limit) {
    const rows = await queryRows(
      this.db,
      `SELECT album_hash FROM v_playlist
        WHERE play_list = ? AND album_hash IS NOT NULL
        GROUP BY album_hash
        ORDER BY MIN(sound_point) ASC
        LIMIT ?`,
      [name, limit],
    );
    return rows.map((row) => row.album_hash);
  }

  /**
   * playlist_data に代表画像を保存する。
   *
   * @param {string} name playlist名。
   * @param {Buffer} art PNG 画像。
   * @returns {Promise<void>} 保存完了時にresolve。
   */
  async updatePlaylistArt(name, art) {
    await queryRows(this.db, 'UPDATE playlist_data SET art = ? WHERE play_list = ?', [art, name]);
  }

  /**
   * playlistを削除する。
   *
   * @param {string} name playlist名。
   * @returns {Promise<void>} 削除完了時にresolve。
   */
  async deletePlaylist(name) {
    await queryRows(this.db, 'DELETE FROM playlist_data WHERE play_list = ?', [name]);
  }
}

export { PlaylistRepository };
