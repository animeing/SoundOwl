import { ensureColumn } from './ensureColumn.js';

const BPM_COLUMN = 'bpm';
// bpm は曲のテンポ。NULL は未計測、0 は測ったがテンポを決められなかった曲（拍の無い曲・短い効果音など）。
const BPM_COLUMN_DDL = 'ALTER TABLE sound_link ADD COLUMN `bpm` decimal(5,1) DEFAULT NULL AFTER `loudness_target`';

/**
 * 既存の DB の sound_link に、曲のテンポを保存する bpm 列を足します。
 * 新規の DB は schema SQL で同じ列を作るため、ここでは列が無い時だけ追加します（ensureColumn を参照）。
 * 追加した列は全曲 NULL（未計測）で始まり、次の曲登録で測ります。既存の行は消しません。
 * @param {{query:(sql:string,params?:Array<string|number>)=>Promise<[Array<{count:number|string}>,unknown]>}} db mysql2 互換の query 関数を持つ DB client。
 * @returns {Promise<boolean>} 列を追加した時は true。
 */
function ensureSoundLinkBpmColumn(db) {
  return ensureColumn(db, { table: 'sound_link', column: BPM_COLUMN, ddl: BPM_COLUMN_DDL });
}

export { BPM_COLUMN, BPM_COLUMN_DDL, ensureSoundLinkBpmColumn };
