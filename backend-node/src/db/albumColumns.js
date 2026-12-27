const ALBUM_ARTIST_COLUMN = 'album_artist';
// album_artist はアルバムアーティストのタグ（#468）。NULL はタグが無かったか、列を足す前に登録したアルバム。
const ALBUM_ARTIST_COLUMN_DDL = 'ALTER TABLE album ADD COLUMN `album_artist` text DEFAULT NULL AFTER `artist_id`';
const ER_DUP_FIELDNAME = 1060;

/**
 * 既存の DB の album に、アルバムアーティストを保存する album_artist 列を足します（#468）。
 * 新規の DB は schema SQL で同じ列を作るため、ここでは列が無い時だけ追加します。
 * 追加した列は既存のアルバムでは NULL で始まります。既存の行と album_key は変えません。
 * album がまだ無い（初期設定前の）DB では何もしません。
 * @param {{query:(sql:string,params?:Array<string|number>)=>Promise<[Array<{count:number|string}>,unknown]>}} db mysql2 互換の query 関数を持つ DB client。
 * @returns {Promise<boolean>} 列を追加した時は true。
 */
async function ensureAlbumArtistColumn(db) {
  const [tables] = await db.query(
    "SELECT COUNT(*) AS count FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'album'",
  );
  if (Number(tables?.[0]?.count) === 0) {
    return false;
  }
  const [columns] = await db.query(
    "SELECT COUNT(*) AS count FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'album' AND COLUMN_NAME = ?",
    [ALBUM_ARTIST_COLUMN],
  );
  if (Number(columns?.[0]?.count) > 0) {
    return false;
  }
  try {
    await db.query(ALBUM_ARTIST_COLUMN_DDL);
  } catch (error) {
    // 同時に起動した別の backend が先に追加した場合は、列があるので成功として扱う。
    if (error?.errno === ER_DUP_FIELDNAME) {
      return false;
    }
    throw error;
  }
  return true;
}

export { ALBUM_ARTIST_COLUMN, ALBUM_ARTIST_COLUMN_DDL, ensureAlbumArtistColumn };
