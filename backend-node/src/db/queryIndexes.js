const ER_DUP_KEYNAME = 1061;
const ER_CANT_DROP_FIELD_OR_KEY = 1091;
// 索引の変更が待つメタデータロックの上限（秒）。MariaDB の既定は 86400 秒（1日）で、
// 長いトランザクション（バックアップの mysqldump --single-transaction など）があると、
// 起動時の保守がその間ずっと待ち、HTTP も始まらない。上限を超えると 1205 で失敗し、
// 記録して残りの変更を続け、次の起動でもう一度試す。
const DDL_LOCK_WAIT_SECONDS = 10;

/**
 * よく使う一覧のクエリに合わせて、既存の DB の索引を足したり重複を消したりする変更の一覧。
 * 新規の DB は schema SQL（parts/setup/db/soundowl_table_mysql.sql）で同じ形に作るため、
 * ここでは今の形と違う時だけ変えます。
 * - add: 索引が無い時だけ足す。
 * - drop: 索引が schema SQL どおりの形（UNIQUE でない、column だけの1列、先頭だけの索引でもない）で、
 *   代わりに同じ列を先頭に持つ索引（coveredBy）がある時だけ消す。
 *   同じ名前でも複合索引や UNIQUE 索引に変えてある DB では、一意性や別の絞り込みを支えている
 *   かもしれないため消さない。外部キーは先頭列が同じ索引があれば満たされるため、coveredBy が
 *   無い DB でも消さない。
 */
const QUERY_INDEX_CHANGES = Object.freeze([
  {
    // 新着の曲（ORDER BY add_time DESC LIMIT）と未解析の曲の一覧を、全件の並べ替えなしで読む。
    action: 'add',
    table: 'sound_link',
    index: 'add_time',
    ddl: 'ALTER TABLE sound_link ADD INDEX add_time (add_time)',
  },
  {
    // アーティストの曲一覧（WHERE artist_id = ?）を全件読まずに絞る。artist_id は text 列のため先頭だけを索引にする。
    action: 'add',
    table: 'sound_link',
    index: 'artist_id',
    ddl: 'ALTER TABLE sound_link ADD INDEX artist_id (artist_id(64))',
  },
  {
    // 再生履歴の一覧（v_history を play_date の新しい順に1ページずつ）を、全履歴の並べ替えなしで読む。
    action: 'add',
    table: 'sound_play_history',
    index: 'play_date',
    ddl: 'ALTER TABLE sound_play_history ADD INDEX play_date (play_date)',
  },
  {
    // play_list だけの索引は2つあり、どちらも Uni_Playlist (play_list, sound_point) の先頭列と同じ。
    action: 'drop',
    table: 'playlist',
    index: 'play_list',
    column: 'play_list',
    coveredBy: { index: 'Uni_Playlist', column: 'play_list' },
    ddl: 'ALTER TABLE playlist DROP INDEX play_list',
  },
  {
    action: 'drop',
    table: 'playlist',
    index: 'idx_playlist_play_list',
    column: 'play_list',
    coveredBy: { index: 'Uni_Playlist', column: 'play_list' },
    ddl: 'ALTER TABLE playlist DROP INDEX idx_playlist_play_list',
  },
]);

/**
 * @param {{query:function(string, Array<unknown>=):Promise<unknown>}} db DB client。
 * @param {string} sql 件数を COUNT(*) AS count で返す SQL。
 * @param {Array<unknown>} params SQL の値。
 * @returns {Promise<number>} 件数。
 */
async function count(db, sql, params) {
  const [rows] = await db.query(sql, params);
  return Number(rows?.[0]?.count) || 0;
}

async function tableExists(db, table) {
  return await count(
    db,
    'SELECT COUNT(*) AS count FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?',
    [table],
  ) > 0;
}

async function indexExists(db, table, index) {
  return await count(
    db,
    'SELECT COUNT(*) AS count FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?',
    [table, index],
  ) > 0;
}

async function leadingColumnIndexExists(db, table, { index, column }) {
  return await count(
    db,
    'SELECT COUNT(*) AS count FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ? AND SEQ_IN_INDEX = 1 AND COLUMN_NAME = ?',
    [table, index, column],
  ) > 0;
}

/**
 * 消す索引が、schema SQL で重複していた形（UNIQUE でない、column だけの1列、列全体）のままかを確かめます。
 * @returns {Promise<boolean>} その形のままなら true。
 */
async function isPlainSingleColumnIndex(db, table, index, column) {
  const [rows] = await db.query(
    'SELECT COUNT(*) AS count, SUM(NON_UNIQUE = 1 AND SEQ_IN_INDEX = 1 AND COLUMN_NAME = ? AND SUB_PART IS NULL) AS matching ' +
    'FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?',
    [column, table, index],
  );
  return Number(rows?.[0]?.count) === 1 && Number(rows?.[0]?.matching) === 1;
}

/**
 * 1つの変更を、今の DB の形を見てから当てます。
 * @returns {Promise<boolean>} DB を変えた時は true。
 */
async function applyChange(db, change) {
  if (!await tableExists(db, change.table)) {
    // 初期設定前の DB。テーブルはセットアップで schema SQL から作られる。
    return false;
  }
  const exists = await indexExists(db, change.table, change.index);
  if (change.action === 'add' ? exists : !exists) {
    return false;
  }
  if (change.action === 'drop') {
    // 同じ名前でも形を変えてある索引や、外部キーを代わりに支える索引が無い DB では消さない。
    if (!await isPlainSingleColumnIndex(db, change.table, change.index, change.column)) {
      return false;
    }
    if (!await leadingColumnIndexExists(db, change.table, change.coveredBy)) {
      return false;
    }
  }
  try {
    await db.query(`SET STATEMENT lock_wait_timeout=${DDL_LOCK_WAIT_SECONDS} FOR ${change.ddl}`);
  } catch (error) {
    // 同時に起動した別の backend が先に足した・消した場合は、目的の形になっているので成功として扱う。
    const done = change.action === 'add' ? ER_DUP_KEYNAME : ER_CANT_DROP_FIELD_OR_KEY;
    if (error?.errno === done) {
      return false;
    }
    throw error;
  }
  return true;
}

/**
 * 既存の DB に、一覧のクエリで使う索引を足し、重複した索引を消します。
 * 索引は速さのためだけなので、1つの変更が失敗しても残りの変更は続け、失敗は log に渡します。
 * @param {{query:function(string, Array<unknown>=):Promise<unknown>}} db mysql2 互換の query 関数を持つ DB client。
 * @param {{log?:function(string, unknown):void, changes?:ReadonlyArray<object>}} [options] 失敗の記録先と、当てる変更の一覧
 *   （既定は QUERY_INDEX_CHANGES。列を足した後に索引を足すモジュール（playHistoryColumns.js）とテストが別の一覧を渡す）。
 * @returns {Promise<string[]>} 変えた索引の「テーブル.索引」の一覧。
 */
async function ensureQueryIndexes(db, { log = console.error, changes = QUERY_INDEX_CHANGES } = {}) {
  const changed = [];
  for (const change of changes) {
    const name = `${change.table}.${change.index}`;
    try {
      if (await applyChange(db, change)) {
        changed.push(name);
      }
    } catch (error) {
      log(`Query index maintenance failed (${change.action} ${name}):`, error);
    }
  }
  return changed;
}

export { ensureQueryIndexes, QUERY_INDEX_CHANGES, DDL_LOCK_WAIT_SECONDS };
