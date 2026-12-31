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

// 曲の音の詰まり具合・勢いの変化・明るさ（services/energyFeatureMeasurement.js が保存する）。次の曲のおすすめに使う。
// onset_rate は1秒あたりの打撃音の数、loudness_range は曲の中の音量の幅（EBU R128 のラウドネスレンジ、LU）、
// brightness は振幅のうち 1500 Hz より高い音の割合（0〜1）。どれも NULL は未計測、-1 は測ったが決められなかった曲（短い効果音・無音など）。
const ENERGY_FEATURE_COLUMNS = Object.freeze([
  { table: 'sound_link', column: 'onset_rate', ddl: 'ALTER TABLE sound_link ADD COLUMN `onset_rate` decimal(4,2) DEFAULT NULL AFTER `vocal_pitch`' },
  { table: 'sound_link', column: 'loudness_range', ddl: 'ALTER TABLE sound_link ADD COLUMN `loudness_range` decimal(4,1) DEFAULT NULL AFTER `onset_rate`' },
  { table: 'sound_link', column: 'brightness', ddl: 'ALTER TABLE sound_link ADD COLUMN `brightness` decimal(4,3) DEFAULT NULL AFTER `loudness_range`' },
]);

// last_play_date は曲を最後に再生した日時（再生回数を数える時に、再生履歴と同じ日時を入れる）。NULL はまだ再生していない曲。
// 再生履歴（sound_play_history）は1年で消えるが、この列は消えない。最近聞いた曲をおすすめに出し過ぎないために使う。
const LAST_PLAY_DATE_COLUMN = Object.freeze({
  table: 'sound_link',
  column: 'last_play_date',
  ddl: 'ALTER TABLE sound_link ADD COLUMN `last_play_date` datetime DEFAULT NULL AFTER `play_count`',
});
// 列を足した時だけ、残っている再生履歴の最後の日時を入れる。列を足した後に再生された曲（列の値の方が新しい曲）は変えない。
const LAST_PLAY_DATE_BACKFILL = `UPDATE sound_link s
  JOIN (SELECT sound_hash, MAX(play_date) AS last_play_date FROM sound_play_history GROUP BY sound_hash) h ON h.sound_hash = s.sound_hash
  SET s.last_play_date = h.last_play_date
  WHERE s.last_play_date IS NULL OR s.last_play_date < h.last_play_date`;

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

/**
 * 既存の DB の sound_link に、曲の音の詰まり具合・勢いの変化・明るさ（onset_rate・loudness_range・brightness）の列を足します。
 * 列が無い時だけ、上の順に追加します。追加した列は NULL（未計測）で始まり、次の曲登録で測ります。
 * 途中の列を足せなければ、その後の列は足さずに例外を返します（後の列は前の列の後ろに置くため）。
 * @param {Parameters<typeof ensureSoundLinkBpmColumn>[0]} db mysql2 互換の query 関数を持つ DB client。
 * @returns {Promise<string[]>} 追加した列（表.列）の一覧。
 */
async function ensureEnergyFeatureColumns(db) {
  const added = [];
  for (const column of ENERGY_FEATURE_COLUMNS) {
    if (await ensureColumn(db, column)) {
      added.push(`${column.table}.${column.column}`);
    }
  }
  return added;
}

/**
 * 既存の DB の sound_link に、曲を最後に再生した日時（last_play_date）の列を足し、足した時だけ残っている再生履歴の最後の日時を入れます。
 * 列が既にある DB では何もしません（起動のたびに再生履歴を数え直さない）。履歴を入れるのに失敗した時は例外を返します。
 * その時も列は残り、曲は次に再生した時から日時が入ります。
 * @param {Parameters<typeof ensureSoundLinkBpmColumn>[0]} db mysql2 互換の query 関数を持つ DB client。
 * @returns {Promise<boolean>} 列を追加した時は true。
 */
async function ensureLastPlayDateColumn(db) {
  if (!(await ensureColumn(db, LAST_PLAY_DATE_COLUMN))) {
    return false;
  }
  await db.query(LAST_PLAY_DATE_BACKFILL);
  return true;
}

export {
  BPM_COLUMN,
  BPM_COLUMN_DDL,
  ENERGY_FEATURE_COLUMNS,
  LAST_PLAY_DATE_BACKFILL,
  LAST_PLAY_DATE_COLUMN,
  PITCH_FEATURE_COLUMNS,
  ensureEnergyFeatureColumns,
  ensureLastPlayDateColumn,
  ensureSoundLinkBpmColumn,
  ensurePitchFeatureColumns,
};
