import { ensureColumn } from './ensureColumn.js';

const BPM_COLUMN = 'bpm';
// bpm は曲のテンポ。NULL は未計測、0 は測ったがテンポを決められなかった曲（拍の無い曲・短い効果音など）。
const BPM_COLUMN_DDL = 'ALTER TABLE sound_link ADD COLUMN `bpm` decimal(5,1) DEFAULT NULL AFTER `loudness_target`';

// 曲の調と歌の高さ（services/pitchFeatureMeasurement.js が保存する）。次の曲のおすすめに使う。
// music_key は調の番号（0〜11 が C〜B の長調、12〜23 が C〜B の短調）。NULL は未計測、-1 は測ったが調を決められなかった曲。
// vocal_pitch は歌のよく出る音の高さ（MIDI の音番号、60 が C4）。NULL は未計測、0 は測ったが決められなかった曲。
// artist.vocal_pitch は、そのアーティストの曲の vocal_pitch（0 を除く）の中央値。曲が1つも測れていなければ NULL。
const PITCH_FEATURE_COLUMNS = Object.freeze([
  { table: 'sound_link', column: 'music_key', ddl: 'ALTER TABLE sound_link ADD COLUMN `music_key` tinyint(4) DEFAULT NULL AFTER `bpm`' },
  { table: 'sound_link', column: 'vocal_pitch', ddl: 'ALTER TABLE sound_link ADD COLUMN `vocal_pitch` decimal(4,1) DEFAULT NULL AFTER `music_key`' },
  { table: 'artist', column: 'vocal_pitch', ddl: 'ALTER TABLE artist ADD COLUMN `vocal_pitch` decimal(4,1) DEFAULT NULL AFTER `artist_name`' },
]);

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
 * 既存の DB に、曲の調・歌の高さ（sound_link.music_key・vocal_pitch）と、アーティストの歌の高さ（artist.vocal_pitch）の列を足します。
 * 列が無い時だけ、上の順に追加します。追加した列は NULL（未計測）で始まり、次の曲登録で測ります。
 * 途中の列を足せなければ、その後の列は足さずに例外を返します（後の列は前の列の後ろに置くため）。
 * @param {Parameters<typeof ensureSoundLinkBpmColumn>[0]} db mysql2 互換の query 関数を持つ DB client。
 * @returns {Promise<string[]>} 追加した列（表.列）の一覧。
 */
async function ensurePitchFeatureColumns(db) {
  const added = [];
  for (const column of PITCH_FEATURE_COLUMNS) {
    if (await ensureColumn(db, column)) {
      added.push(`${column.table}.${column.column}`);
    }
  }
  return added;
}

export { BPM_COLUMN, BPM_COLUMN_DDL, PITCH_FEATURE_COLUMNS, ensureSoundLinkBpmColumn, ensurePitchFeatureColumns };
