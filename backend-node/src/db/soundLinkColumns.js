import { ensureColumn } from './ensureColumn.js';

const BPM_COLUMN = 'bpm';
// bpm は曲のテンポ。NULL は未計測、0 は測ったがテンポを決められなかった曲（拍の無い曲・短い効果音など）。
const BPM_COLUMN_DDL = 'ALTER TABLE sound_link ADD COLUMN `bpm` decimal(5,1) DEFAULT NULL AFTER `loudness_target`';
const BPM_VERSION_COLUMN = 'bpm_version';
// bpm_version は bpm を測った方式の版（audio/bpm.js の BPM_ANALYSIS_VERSION）。NULL は最初の方式（#551）で測ったか、未計測。
// 前の方式で「テンポを決められない（0）」とした曲を、全体登録で測り直すために使う。
const BPM_VERSION_COLUMN_DDL = 'ALTER TABLE sound_link ADD COLUMN `bpm_version` tinyint unsigned DEFAULT NULL AFTER `bpm`';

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

/**
 * 既存の DB の sound_link に、BPM を測った方式の版を保存する bpm_version 列を足します。bpm 列の後ろに足すため、bpm 列を足した後に呼びます。
 * 追加した列は全曲 NULL（最初の方式で測ったか、未計測）で始まり、0 の曲は次の全体登録で測り直します。既存の行は消しません。
 * @param {{query:(sql:string,params?:Array<string|number>)=>Promise<[Array<{count:number|string}>,unknown]>}} db mysql2 互換の query 関数を持つ DB client。
 * @returns {Promise<boolean>} 列を追加した時は true。
 */
function ensureSoundLinkBpmVersionColumn(db) {
  return ensureColumn(db, { table: 'sound_link', column: BPM_VERSION_COLUMN, ddl: BPM_VERSION_COLUMN_DDL });
}

export {
  BPM_COLUMN,
  BPM_COLUMN_DDL,
  BPM_VERSION_COLUMN,
  BPM_VERSION_COLUMN_DDL,
  ensureSoundLinkBpmColumn,
  ensureSoundLinkBpmVersionColumn,
};
