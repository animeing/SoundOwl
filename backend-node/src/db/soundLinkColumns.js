const BPM_COLUMN = 'bpm';
// bpm は曲のテンポ。NULL は未計測、0 は測ったがテンポを決められなかった曲（拍の無い曲・短い効果音など）。
const BPM_COLUMN_DDL = 'ALTER TABLE sound_link ADD COLUMN `bpm` decimal(5,1) DEFAULT NULL AFTER `loudness_target`';
const ER_DUP_FIELDNAME = 1060;

/**
 * 既存の DB の sound_link に、曲のテンポを保存する bpm 列を足します。
 * 新規の DB は schema SQL で同じ列を作るため、ここでは列が無い時だけ追加します。
 * 追加した列は全曲 NULL（未計測）で始まり、次の曲登録で測ります。既存の行は消しません。
 * sound_link がまだ無い（初期設定前の）DB では何もしません。
 * @param {{query:(sql:string,params?:Array<string|number>)=>Promise<[Array<{count:number|string}>,unknown]>}} db mysql2 互換の query 関数を持つ DB client。query は [行の配列, 列の情報] を返す。
 * @returns {Promise<boolean>} 列を追加した時は true。
 */
async function ensureSoundLinkBpmColumn(db) {
  const [tables] = await db.query(
    "SELECT COUNT(*) AS count FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sound_link'",
  );
  if (Number(tables?.[0]?.count) === 0) {
    return false;
  }
  const [columns] = await db.query(
    "SELECT COUNT(*) AS count FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sound_link' AND COLUMN_NAME = ?",
    [BPM_COLUMN],
  );
  if (Number(columns?.[0]?.count) > 0) {
    return false;
  }
  try {
    await db.query(BPM_COLUMN_DDL);
  } catch (error) {
    // 同時に起動した別の backend が先に追加した場合は、列があるので成功として扱う。
    if (error?.errno === ER_DUP_FIELDNAME) {
      return false;
    }
    throw error;
  }
  return true;
}

export { BPM_COLUMN, BPM_COLUMN_DDL, ensureSoundLinkBpmColumn };
