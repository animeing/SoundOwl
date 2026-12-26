import fs from 'node:fs/promises';

/**
 * MariaDB の SQL ファイルを実行可能な文単位へ分割します。
 * DELIMITER ブロックを扱い、コメント行と空文は除外します。
 * @param {string} sql SQL ファイル全体の文字列。
 * @returns {string[]} 実行順に並んだ SQL 文一覧。
 */
function splitMariaDbSql(sql) {
  const statements = [];
  let delimiter = ';';
  let buffer = '';

  for (const rawLine of sql.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('--')) {
      continue;
    }
    if (/^DELIMITER\s+/i.test(line)) {
      flushBuffer(statements, buffer);
      buffer = '';
      delimiter = line.replace(/^DELIMITER\s+/i, '');
      continue;
    }

    buffer += `${rawLine}\n`;
    if (buffer.trimEnd().endsWith(delimiter)) {
      const statement = buffer.trimEnd().slice(0, -delimiter.length).trim();
      if (isExecutableStatement(statement)) {
        statements.push(statement);
      }
      buffer = '';
    }
  }

  flushBuffer(statements, buffer);
  return statements;
}

/**
 * DB を作成して schema SQL を順番に実行します。
 * 初期化SQLは外部キー検査など接続ごとの設定を途中で変え、最後の文で戻します。pool の接続で流すと、
 * 途中で失敗したときや、並行する要求で文が別の接続に分かれたときに、設定を変えたままの接続が pool に残ります（#583）。
 * そのため pool からは1本だけ借りてすべての文をその接続で流し、終わったら成否にかかわらず pool へ返さずに捨てます。
 * @param {{query:(sql:string)=>Promise<any>,getConnection?:()=>Promise<{query:(sql:string)=>Promise<any>,destroy:()=>void}>}} db
 * mysql2 互換の DB クライアント。getConnection を持つ pool なら専用の接続で流し、持たなければ db.query で流します。
 * @param {{schemaPath:string|string[],databaseName?:string}} options schema ファイルパス（複数なら並べた順に実行）と作成対象 DB 名。
 * @returns {Promise<void>} schema 作成完了後に解決します。
 */
async function createSchema(db, { schemaPath, databaseName = 'sound' }) {
  const schemaPaths = Array.isArray(schemaPath) ? schemaPath : [schemaPath];
  const sqlFiles = await Promise.all(schemaPaths.map((filePath) => fs.readFile(filePath, 'utf8')));
  const connection = typeof db.getConnection === 'function' ? await db.getConnection() : null;
  const target = connection ?? db;
  try {
    await target.query(`CREATE DATABASE IF NOT EXISTS \`${databaseName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
    await target.query(`USE \`${databaseName}\``);
    for (const sql of sqlFiles) {
      for (const statement of splitMariaDbSql(sql)) {
        await target.query(statement);
      }
    }
  } finally {
    connection?.destroy();
  }
}

// セットアップが消す、利用者のデータを持つテーブル。初期化SQLが DROP するテーブルに加え、
// 作成後に schemaService.create() が空にする登録失敗の履歴（registration_failures）も含める。
const DATA_TABLES = ['sound_link', 'album', 'artist', 'playlist', 'playlist_data', 'sound_play_history', 'registration_failures'];
const ER_BAD_DB_ERROR = 1049;
const ER_NO_SUCH_TABLE = 1146;

/**
 * 初期化SQLで消えるデータが DB に残っているかを調べます。
 * Docker の初回起動では空のテーブルが既に作られているため、テーブルの有無ではなく行の有無で判定します。
 * @param {{query:(sql:string)=>Promise<any>}} db mysql2 互換の query 関数を持つ DB クライアント。
 * @returns {Promise<boolean>} いずれかのテーブルに行があれば true。
 */
async function databaseHasData(db) {
  for (const table of DATA_TABLES) {
    try {
      const [rows] = await db.query(`SELECT 1 FROM \`${table}\` LIMIT 1`);
      if (rows.length > 0) {
        return true;
      }
    } catch (error) {
      if (error?.errno === ER_NO_SUCH_TABLE || error?.errno === ER_BAD_DB_ERROR) {
        continue;
      }
      throw error;
    }
  }
  return false;
}

/**
 * バッファに残っている SQL 文を実行対象一覧へ追加します。
 * @param {string[]} statements 追加先の SQL 文一覧。
 * @param {string} buffer 現在読み込み中の SQL 断片。
 * @returns {void} 実行可能な文がある場合だけ statements を更新します。
 */
function flushBuffer(statements, buffer) {
  const statement = buffer.trim();
  if (isExecutableStatement(statement)) {
    statements.push(statement);
  }
}

/**
 * 空文字や SQL コメントだけの行を実行対象から除外します。
 * @param {string} statement 判定する SQL 文。
 * @returns {boolean} DB に投げるべき SQL 文の場合は true。
 */
function isExecutableStatement(statement) {
  if (!statement) {
    return false;
  }
  return !statement.startsWith('--');
}

export {
  databaseHasData,
  createSchema,
  splitMariaDbSql,
};
