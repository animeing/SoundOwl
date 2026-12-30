import { ensureColumn } from './ensureColumn.js';
import { DDL_LOCK_WAIT_SECONDS, ensureQueryIndexes } from './queryIndexes.js';

const PREVIOUS_SOUND_COLUMN = 'previous_sound_hash';
// previous_sound_hash は、直前に再生を終えた曲。その曲の後に続けてこの曲を再生した時だけ入り、NULL は前の曲なし。
// 再生履歴は数が多いので、メタデータロックを長く待たない（queryIndexes.js の索引の変更と同じ上限）。
const PREVIOUS_SOUND_COLUMN_DDL = `SET STATEMENT lock_wait_timeout=${DDL_LOCK_WAIT_SECONDS} FOR `
  + 'ALTER TABLE sound_play_history ADD COLUMN `previous_sound_hash` varchar(255) DEFAULT NULL AFTER `play_date`';

/** ある曲の後に続けて再生した曲の一覧（WHERE previous_sound_hash = ? GROUP BY sound_hash）を、履歴を全件読まずに数える索引。 */
const PREVIOUS_SOUND_INDEX_CHANGE = Object.freeze({
  action: 'add',
  table: 'sound_play_history',
  index: 'previous_sound_hash',
  ddl: 'ALTER TABLE sound_play_history ADD INDEX previous_sound_hash (previous_sound_hash, sound_hash)',
});

/**
 * 既存の DB の sound_play_history に、直前に再生を終えた曲を残す previous_sound_hash 列と、その索引を足します。
 * 新規の DB は schema SQL で同じ形に作るため、ここでは無い時だけ追加します（ensureColumn・ensureQueryIndexes を参照）。
 * 今までの履歴は NULL（前の曲なし）のまま残ります。列を足せなければ索引は足さずにエラーを投げます。
 * 索引を足せなかった時は log に記録して続けます（一覧が遅くなるだけのため）。
 * @param {{query:(sql:string,params?:Array<string|number>)=>Promise<[Array<{count:number|string}>,unknown]>}} db mysql2 互換の query 関数を持つ DB client。
 * @param {{log?:function(string, unknown):void}} [options] 索引の失敗の記録先。
 * @returns {Promise<boolean>} 列を追加した時は true。
 */
async function ensurePlayHistoryPreviousSoundColumn(db, { log = console.error } = {}) {
  const added = await ensureColumn(db, { table: 'sound_play_history', column: PREVIOUS_SOUND_COLUMN, ddl: PREVIOUS_SOUND_COLUMN_DDL });
  await ensureQueryIndexes(db, { log, changes: [PREVIOUS_SOUND_INDEX_CHANGE] });
  return added;
}

export {
  PREVIOUS_SOUND_COLUMN,
  PREVIOUS_SOUND_COLUMN_DDL,
  PREVIOUS_SOUND_INDEX_CHANGE,
  ensurePlayHistoryPreviousSoundColumn,
};
