import { compressHash } from '../../utils/hash.js';

/**
 * @typedef {Record<string, any>} DbRow
 * MariaDB から返る 1 行分のオブジェクトです。列構成は SELECT 対象によって変わります。
 */

/**
 * mysql2 の query 結果から行配列だけを取り出します。
 * @param {{query:(sql:string, params?:Array<any>)=>Promise<[DbRow[], any]>|Promise<DbRow[]>}} db mysql2 互換の query 関数を持つ DB クライアント。
 * @param {string} sql 実行する SQL。
 * @param {Array<any>} [params=[]] プレースホルダへ渡す値。
 * @returns {Promise<DbRow[]>} SELECT 結果の行配列。テスト fake が行配列を直接返した場合もそのまま返します。
 */
async function queryRows(db, sql, params = []) {
  const result = await db.query(sql, params);
  return Array.isArray(result) && Array.isArray(result[0]) ? result[0] : result;
}

/**
 * 曲情報として API に返す sound_link の列。ここに無い列（音声ファイルのサーバー上のパス data_link や、
 * 今後 DB に足す列）は、SELECT * で読んでも応答に含めません。docs/openapi.yaml の SoundVisible と合わせます。
 */
const SOUND_RECORD_FIELDS = Object.freeze([
  'sound_hash', 'add_time', 'title', 'genre', 'lyrics', 'album_hash', 'album_title',
  'artist_id', 'artist_name', 'track_no', 'play_count', 'loudness_target', 'bpm',
]);

/** 再生履歴（v_history）として API に返す列。docs/openapi.yaml の HistoryItem と合わせます。 */
const HISTORY_RECORD_FIELDS = Object.freeze([
  'id', 'sound_hash', 'play_date', 'title', 'genre', 'lyrics', 'album_hash', 'album_title',
  'artist_id', 'artist_name', 'track_no', 'play_count', 'loudness_target',
]);

/** プレイリストの曲（v_playlist）として API に返す列。docs/openapi.yaml の PlaylistSound と合わせます。 */
const PLAYLIST_SOUND_RECORD_FIELDS = Object.freeze([
  'play_list', 'sound_point', 'sound_hash', 'title', 'genre', 'lyrics', 'album_hash', 'album_title',
  'artist_id', 'artist_name', 'track_no', 'play_count',
]);

/**
 * sound_link の DB 行を API 応答用の楽曲レコードへ整形します。
 * @param {DbRow} row sound_link の 1 行。
 * @returns {DbRow & {album:{album_hash:string|null,album_title:string|null}}} 公開する列だけを持ち、hash 圧縮、日時整形、
 *   歌詞改行正規化、album オブジェクト追加後の楽曲レコード。
 */
function mapSoundRecord(row) {
  const record = mapPublicFields(row, SOUND_RECORD_FIELDS);
  if (typeof record.lyrics === 'string') {
    record.lyrics = normalizeLineBreaks(record.lyrics);
  }
  record.album = {
    album_hash: record.album_hash ?? null,
    album_title: record.album_title ?? null,
  };
  return record;
}

/**
 * v_history の DB 行を、再生履歴 API の応答用レコードへ整形します。
 * @param {DbRow} row v_history の 1 行。
 * @returns {DbRow} 公開する列だけを持ち、hash と日時を整形したレコード。
 */
function mapHistoryRecord(row) {
  return mapPublicFields(row, HISTORY_RECORD_FIELDS);
}

/**
 * v_playlist の DB 行を、プレイリストの曲一覧 API の応答用レコードへ整形します。
 * @param {DbRow} row v_playlist の 1 行。
 * @returns {DbRow} 公開する列だけを持ち、hash を整形したレコード。
 */
function mapPlaylistSoundRecord(row) {
  return mapPublicFields(row, PLAYLIST_SOUND_RECORD_FIELDS);
}

/**
 * プレイリスト一覧の DB 行を、一覧 API の応答用レコードへ整形します（#586）。
 * 曲数は COUNT の結果で、設定によって BIGINT の文字列で返ることがあるため数値に直します。
 * @param {DbRow} row play_list と sound_count を持つ 1 行。
 * @returns {{play_list:string,sound_count:number}} プレイリスト名と曲数だけを持つレコード。
 */
function mapPlaylistSummaryRecord(row) {
  return { play_list: row.play_list, sound_count: Number(row.sound_count) };
}

/**
 * 公開する列だけを DB 行から写し、hash と日時をフロント互換形式へ変換します。
 * 行に無い列は足しません（SELECT する列が変わっても、無い項目を null で作らない）。
 * 再生・再登録など内部処理は、整形前の DB 行から data_link などを読みます。
 * @param {DbRow} row DB 行。
 * @param {readonly string[]} fields 公開する列名。
 * @returns {DbRow} 公開する列だけを持ち、hash 列を圧縮表現にし、Date を yyyy-MM-dd HH:mm:ss へ整形した行。
 */
function mapPublicFields(row, fields) {
  const record = {};
  for (const field of fields) {
    if (Object.hasOwn(row, field)) {
      record[field] = row[field];
    }
  }
  for (const field of ['add_time', 'play_date']) {
    if (Object.hasOwn(record, field)) {
      record[field] = normalizeDateTime(record[field]);
    }
  }
  for (const field of ['sound_hash', 'album_hash', 'artist_id']) {
    if (Object.hasOwn(record, field)) {
      record[field] = compressNullableHash(record[field]);
    }
  }
  return record;
}

/**
 * null 許容の SHA-1 文字列をフロント互換の短縮 hash へ変換します。
 * @param {string|null|undefined} hash SHA-1 hex 文字列。未設定の場合は null を返します。
 * @returns {string|null} 圧縮済み hash。入力が空の場合は null。
 */
function compressNullableHash(hash) {
  return hash ? compressHash(hash) : null;
}

/**
 * 音声ファイルパスの拡張子から Content-Type を決定します。
 * @param {string} filePath 音声ファイルパス。
 * @returns {string} 推定した MIME type。不明な場合は audio/octet-stream。
 */
function mimeFromPath(filePath) {
  const ext = String(filePath || '').split('.').pop().toLowerCase();
  const mimes = {
    wav: 'audio/wav',
    mp3: 'audio/mpeg',
    m4a: 'audio/mp4',
    ogg: 'audio/ogg',
    flac: 'audio/flac',
    ape: 'audio/ape',
  };
  return mimes[ext] || 'audio/octet-stream';
}

/**
 * DB から Date として返った日時を API 互換文字列へ変換します。
 * @param {Date|string|null|undefined} value DB から返った日時値。
 * @returns {string|null|undefined} Date の場合は yyyy-MM-dd HH:mm:ss、その他は入力値をそのまま返します。
 */
function normalizeDateTime(value) {
  if (value instanceof Date) {
    return formatDateTime(value);
  }
  return value;
}

/**
 * Date を MariaDB と既存 API 互換の日時文字列へ変換します。
 * @param {Date} date 変換する日時。
 * @returns {string} yyyy-MM-dd HH:mm:ss 形式の日時文字列。
 */
function formatDateTime(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/**
 * CRLF/CR の改行を LF に統一します。
 * @param {string} value 改行を含む可能性がある文字列。
 * @returns {string} LF 改行へ統一した文字列。
 */
function normalizeLineBreaks(value) {
  return value.replace(/\r\n?/g, '\n');
}
export {
  HISTORY_RECORD_FIELDS,
  PLAYLIST_SOUND_RECORD_FIELDS,
  SOUND_RECORD_FIELDS,
  compressNullableHash,
  formatDateTime,
  mapHistoryRecord,
  mapPlaylistSummaryRecord,
  mapPlaylistSoundRecord,
  mapSoundRecord,
  mimeFromPath,
  queryRows,
};
