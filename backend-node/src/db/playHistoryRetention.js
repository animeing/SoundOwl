import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { splitMariaDbSql } from './schema.js';

const EVENT_NAME = 'delete_expired_play_history_event';
const PROCEDURE_NAME = 'delete_expired_play_history';
const LOCK_NAME = 'soundowl:play-history-retention';
const COMMENT_PREFIX = 'soundowl-retention:';
// 権限が足りないときに MariaDB が返すエラー番号。
// 1044: DB への権限なし、1142: 表への権限なし、1227: 操作の権限なし、1370: ルーチンの権限なし。
const ACCESS_DENIED_ERRNOS = new Set([1044, 1142, 1227, 1370]);
// 1419: バイナリログが ON で、ルーチンを作るのに SUPER 権限か log_bin_trust_function_creators が要る。
const ER_BINLOG_CREATE_ROUTINE_NEED_SUPER = 1419;

/**
 * 配布している retention SQL の内容から、イベントに付ける版の印を作ります。
 * SQL を変えると印も変わるので、既存の DB でも新しい定義に入れ替わります。改行コードの違いは同じ内容として扱います。
 * @param {string} sql play_history_retention.sql の内容。
 * @returns {string} イベントのコメントに入れる文字列。
 */
function retentionVersion(sql) {
  const digest = createHash('sha256').update(sql.replace(/\r\n/g, '\n')).digest('hex').slice(0, 16);
  return COMMENT_PREFIX + digest;
}

/**
 * 今の DB に、この版のプロシージャとイベントがそろっているかを調べます。
 * @param {{query:function(string, Array<unknown>=):Promise<unknown>}} connection DB の接続。
 * @param {string} version イベントのコメントに入っているべき版の印。
 * @returns {Promise<boolean>} そろっていれば true。
 */
async function isCurrent(connection, version) {
  const [events] = await connection.query(
    "SELECT EVENT_COMMENT AS comment, STATUS AS status FROM information_schema.EVENTS WHERE EVENT_SCHEMA = DATABASE() AND EVENT_NAME = ?",
    [EVENT_NAME],
  );
  const [event] = events;
  if (!event || event.comment !== version || event.status !== 'ENABLED') {
    return false;
  }
  const [routines] = await connection.query(
    "SELECT COUNT(*) AS count FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = DATABASE() AND ROUTINE_TYPE = 'PROCEDURE' AND ROUTINE_NAME = ?",
    [PROCEDURE_NAME],
  );
  return Number(routines[0].count) > 0;
}

/**
 * SQL の文を、ログで見分けられる短い名前にします（1行目だけ）。
 * @param {string} statement 実行する SQL 文。
 * @returns {string} 文の1行目。
 */
function statementName(statement) {
  return statement.split('\n')[0].trim();
}

/**
 * SQL の途中で失敗したときに、どの文で止まり、どこまで入れ替わったかと、直した後の再実行の仕方をエラーに付けます。
 * 文は1つずつ実行するので、失敗した文より前の文（例: プロシージャの入れ替え）は新しい版になっていることがあります。
 * 権限やサーバー設定が原因なら、直す内容も書きます。元のエラーは cause に残します。
 * @param {Error & {errno?:number}} error DB が返したエラー。
 * @param {{failed:string, applied:string[]}} progress 失敗した文の名前と、それより前に成功した文の名前。
 * @returns {Error} 理由を足したエラー。
 */
function explainFailure(error, { failed, applied }) {
  let fix = '';
  if (ACCESS_DENIED_ERRNOS.has(error.errno)) {
    fix = ' Grant EVENT, CREATE ROUTINE and ALTER ROUTINE on this database to the DB user.';
  } else if (error.errno === ER_BINLOG_CREATE_ROUTINE_NEED_SUPER) {
    fix = ' Binary logging is on, so MariaDB refuses to create the procedure for this DB user: set log_bin_trust_function_creators=ON or grant SUPER.';
  }
  const done = applied.length ? applied.map((name) => `"${name}"`).join(', ') : 'none';
  return new Error(
    `Play history retention setup failed at "${failed}": ${error.message}.` +
    ` Already applied: ${done}; the statements after it were not run.${fix}` +
    ' After fixing it, restart the backend (or run the setup again): the retention SQL runs again from the start, because the event is not marked with this version yet.',
    { cause: error },
  );
}

/**
 * 既存の DB にも、1年より古い再生履歴を消すプロシージャとイベントを作ります（#469 の手作業の手順をなくす）。
 * 削除そのものは DB のイベントが行い、バックエンドは配布している SQL を流すだけです。
 * 版の印がそろっていれば何もしないので、起動のたびにイベントの開始時刻を作り直すことはありません。
 * 複数のバックエンドが同時に起動しても、接続ごとのロックで1つずつ流します。
 * sound_play_history がまだ無い（セットアップ前の）DB では何もしません。
 * @param {import('mysql2/promise').Pool} pool MariaDB の接続プール。
 * @param {{sqlPath:string, logger?:{warn:function(string):void}}} options retention SQL の場所と、警告の出力先。
 * @returns {Promise<'missing-table'|'current'|'created'>} 何もしなかった理由、または作った結果。
 */
async function ensurePlayHistoryRetention(pool, { sqlPath, logger = console }) {
  const sql = await fs.readFile(sqlPath, 'utf8');
  const version = retentionVersion(sql);
  const connection = await pool.getConnection();
  let locked = false;
  try {
    const [tables] = await connection.query(
      "SELECT COUNT(*) AS count FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sound_play_history'",
    );
    if (Number(tables[0].count) === 0) {
      return 'missing-table';
    }
    let result = 'current';
    if (!(await isCurrent(connection, version))) {
      const [[lock]] = await connection.query('SELECT GET_LOCK(?, 30) AS acquired', [LOCK_NAME]);
      if (Number(lock.acquired) !== 1) {
        throw new Error('Could not lock play history retention setup.');
      }
      locked = true;
      // ロックを待つ間に別のバックエンドが作り終えていれば、作り直さない。
      if (!(await isCurrent(connection, version))) {
        const steps = splitMariaDbSql(sql).map((statement) => ({ name: statementName(statement), sql: statement }));
        // 全部の文が通ったときだけ版の印を付ける。途中で止まれば印が古いままなので、次の起動で最初から流し直す。
        steps.push({ name: `ALTER EVENT ${EVENT_NAME} ENABLE COMMENT (version mark)`, sql: `ALTER EVENT ${EVENT_NAME} ENABLE COMMENT ?`, params: [version] });
        const applied = [];
        for (const step of steps) {
          try {
            await (step.params ? connection.query(step.sql, step.params) : connection.query(step.sql));
          } catch (error) {
            throw explainFailure(error, { failed: step.name, applied });
          }
          applied.push(step.name);
        }
        result = 'created';
      }
    }
    const [[scheduler]] = await connection.query('SELECT @@global.event_scheduler AS state');
    if (scheduler.state !== 'ON') {
      // スケジューラはサーバー全体の設定で、同じサーバーの他の DB のイベントも動き出すため、ここでは変えない。
      logger.warn(
        `MariaDB event_scheduler is ${scheduler.state}, so play history older than one year is not deleted. Set event_scheduler=ON in the MariaDB settings (Docker Compose already does).`,
      );
    }
    return result;
  } finally {
    try {
      if (locked) await connection.query('SELECT RELEASE_LOCK(?)', [LOCK_NAME]);
    } finally {
      connection.release();
    }
  }
}

export { ensurePlayHistoryRetention, retentionVersion };
