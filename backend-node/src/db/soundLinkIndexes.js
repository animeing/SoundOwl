const ALBUM_HASH_INDEX = 'album_hash';
// album_hash は曲のアルバムを指すハッシュ値。text 列のため先頭だけを索引にする。
const ALBUM_HASH_INDEX_DDL = 'ALTER TABLE sound_link ADD INDEX album_hash (album_hash(64))';
const ER_DUP_KEYNAME = 1061;

/**
 * 既存の DB に、アルバム一覧の収録アーティスト集計で使う sound_link.album_hash の索引を足します。
 * 新規の DB は schema SQL で同じ索引を作るため、ここでは索引が無い時だけ追加します。
 * sound_link がまだ無い（初期設定前の）DB では何もしません。
 * @param {{query:function(string, Array<unknown>=):Promise<unknown>}} db mysql2 互換の query 関数を持つ DB client。
 * @returns {Promise<boolean>} 索引を追加した時は true。
 */
async function ensureSoundLinkAlbumIndex(db) {
  const [tables] = await db.query(
    "SELECT COUNT(*) AS count FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sound_link'",
  );
  if (Number(tables?.[0]?.count) === 0) {
    return false;
  }
  const [indexes] = await db.query(
    "SELECT COUNT(*) AS count FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sound_link' AND INDEX_NAME = ?",
    [ALBUM_HASH_INDEX],
  );
  if (Number(indexes?.[0]?.count) > 0) {
    return false;
  }
  try {
    await db.query(ALBUM_HASH_INDEX_DDL);
  } catch (error) {
    // 同時に起動した別の backend が先に追加した場合は、索引があるので成功として扱う。
    if (error?.errno === ER_DUP_KEYNAME) {
      return false;
    }
    throw error;
  }
  return true;
}

export { ensureSoundLinkAlbumIndex, ALBUM_HASH_INDEX_DDL };
