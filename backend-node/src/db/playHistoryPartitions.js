const DAYS_AHEAD = 7;
const LOCK_NAME = 'soundowl:play-history-partitions';
// 再生履歴は1年分だけ残す。旧DBイベントのプロシージャと同じ保持期間。
const RETENTION_INTERVAL = 'INTERVAL 1 YEAR';

function addDays(date, count) {
  const day = new Date(date + 'T00:00:00.000Z');
  day.setUTCDate(day.getUTCDate() + count);
  return day.toISOString().slice(0, 10);
}

async function partitionCoverageEnd(connection) {
  const [[partition]] = await connection.query(
    "SELECT PARTITION_NAME AS name, PARTITION_DESCRIPTION AS boundary, " +
    "DATE_FORMAT(FROM_DAYS(PARTITION_DESCRIPTION), '%Y-%m-%d') AS coverageEnd " +
    "FROM information_schema.PARTITIONS " +
    "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sound_play_history' " +
    "ORDER BY PARTITION_ORDINAL_POSITION DESC LIMIT 1",
  );
  if (!partition?.name) {
    throw new Error('sound_play_history is missing or is not partitioned.');
  }
  return partition.boundary === 'MAXVALUE' ? '9999-12-31' : partition.coverageEnd;
}

/**
 * 保持期間（1年）より古い再生履歴を消す。
 * 上限が保持期限以前のパーティションは丸ごと外し、期限をまたぐパーティションに残る古い行は DELETE で消す。
 * 再生回数は sound_link.play_count に別に持つため、履歴を消しても回数は変わらない。
 * 最後のパーティションと MAXVALUE は外さない（パーティションが無くなると履歴を書けなくなるため）。
 * @param {{query:Function}} connection パーティション保守のロックを持つ接続。
 * @returns {Promise<{droppedPartitions:string[],deletedRows:number}>} 外したパーティション名と DELETE した行数。
 */
async function deleteExpiredPlayHistory(connection) {
  const [[cutoff]] = await connection.query(
    "SELECT DATE_FORMAT(DATE_SUB(CURRENT_DATE(), " + RETENTION_INTERVAL + "), '%Y-%m-%d') AS date, " +
    'TO_DAYS(DATE_SUB(CURRENT_DATE(), ' + RETENTION_INTERVAL + ')) AS days',
  );
  const [partitions] = await connection.query(
    'SELECT PARTITION_NAME AS name, PARTITION_DESCRIPTION AS boundary ' +
    'FROM information_schema.PARTITIONS ' +
    "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'sound_play_history' AND PARTITION_NAME IS NOT NULL " +
    'ORDER BY PARTITION_ORDINAL_POSITION',
  );
  const expired = partitions
    .slice(0, -1)
    .filter((partition) => partition.boundary !== 'MAXVALUE' && Number(partition.boundary) <= Number(cutoff.days))
    .map((partition) => partition.name);
  if (expired.length > 0) {
    await connection.query('ALTER TABLE sound_play_history DROP PARTITION ' + expired.join(', '));
  }
  const [result] = await connection.query('DELETE FROM sound_play_history WHERE play_date < ?', [cutoff.date]);
  return { droppedPartitions: expired, deletedRows: Number(result?.affectedRows || 0) };
}

/**
 * Restore missing daily history partitions without recreating tables or rewriting history,
 * then remove history older than the retention period.
 * A separate connection lock prevents concurrent backend startups from adding the same partition.
 * @param {import('mysql2/promise').Pool} pool Live MariaDB pool.
 */
async function ensurePlayHistoryPartitions(pool) {
  const connection = await pool.getConnection();
  let locked = false;
  try {
    const [[clock]] = await connection.query("SELECT DATE_FORMAT(CURRENT_DATE(), '%Y-%m-%d') AS today");
    const [[lock]] = await connection.query('SELECT GET_LOCK(?, 30) AS acquired', [LOCK_NAME]);
    if (Number(lock.acquired) !== 1) {
      throw new Error('Could not lock play history partition maintenance.');
    }
    locked = true;
    // The old event truncates and rebuilds the history table. Retire it before maintenance.
    await connection.query('DROP EVENT IF EXISTS manage_partitions_event');
    let coverageEnd = await partitionCoverageEnd(connection);
    for (let offset = 0; offset <= DAYS_AHEAD; offset += 1) {
      const date = addDays(clock.today, offset);
      if (coverageEnd > date) continue;
      const nextDate = addDays(date, 1);
      const name = 'p' + date.replaceAll('-', '');
      try {
        await connection.query(
          "ALTER TABLE sound_play_history ADD PARTITION " +
          "(PARTITION " + name + " VALUES LESS THAN (TO_DAYS('" + nextDate + "')))",
        );
      } catch (error) {
        // Another backend process can add the same partition between the check and ALTER.
        const refreshedEnd = await partitionCoverageEnd(connection);
        if (refreshedEnd <= date) throw error;
      }
      coverageEnd = await partitionCoverageEnd(connection);
    }
    // 不足パーティションの追加は履歴の書込みに必要なので先に済ませ、古い履歴の削除の失敗では起動を止めない。
    try {
      await deleteExpiredPlayHistory(connection);
    } catch (error) {
      console.error('Play history retention failed:', error);
    }
  } finally {
    try {
      if (locked) await connection.query('SELECT RELEASE_LOCK(?)', [LOCK_NAME]);
    } finally {
      connection.release();
    }
  }
}

export { deleteExpiredPlayHistory, ensurePlayHistoryPartitions };
