const ER_DUP_FIELDNAME = 1060;

/**
 * 既存の DB の表に、列が無い時だけ列を足します。
 * 新規の DB は schema SQL で同じ列を作るため、ここでは足りない列だけを追加します。既存の行は消しません。
 * 表がまだ無い（初期設定前の）DB では何もしません。
 * 同時に起動した別の backend が先に追加した場合は、列があるので成功として扱います。
 * @param {{query:(sql:string,params?:Array<string|number>)=>Promise<[Array<{count:number|string}>,unknown]>}} db mysql2 互換の query 関数を持つ DB client。query は [行の配列, 列の情報] を返す。
 * @param {{table:string,column:string,ddl:string}} column 足す列。table と column はコードの定数だけを渡します（SQL にそのまま入るため）。
 * @returns {Promise<boolean>} 列を追加した時は true。
 */
async function ensureColumn(db, { table, column, ddl }) {
  const [tables] = await db.query(
    `SELECT COUNT(*) AS count FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${table}'`,
  );
  if (Number(tables?.[0]?.count) === 0) {
    return false;
  }
  const [columns] = await db.query(
    `SELECT COUNT(*) AS count FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${table}' AND COLUMN_NAME = ?`,
    [column],
  );
  if (Number(columns?.[0]?.count) > 0) {
    return false;
  }
  try {
    await db.query(ddl);
  } catch (error) {
    if (error?.errno === ER_DUP_FIELDNAME) {
      return false;
    }
    throw error;
  }
  return true;
}

export { ensureColumn };
