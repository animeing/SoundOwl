import { ensureColumn } from './ensureColumn.js';

const ALBUM_ARTIST_COLUMN = 'album_artist';
// album_artist はアルバムアーティストのタグ（#468）。NULL はタグが無かったか、列を足す前に登録したアルバム。
const ALBUM_ARTIST_COLUMN_DDL = 'ALTER TABLE album ADD COLUMN `album_artist` text DEFAULT NULL AFTER `artist_id`';

/**
 * 既存の DB の album に、アルバムアーティストを保存する album_artist 列を足します（#468）。
 * 新規の DB は schema SQL で同じ列を作るため、ここでは列が無い時だけ追加します（ensureColumn を参照）。
 * 追加した列は既存のアルバムでは NULL で始まります。既存の行と album_key は変えません。
 * @param {{query:(sql:string,params?:Array<string|number>)=>Promise<[Array<{count:number|string}>,unknown]>}} db mysql2 互換の query 関数を持つ DB client。
 * @returns {Promise<boolean>} 列を追加した時は true。
 */
function ensureAlbumArtistColumn(db) {
  return ensureColumn(db, { table: 'album', column: ALBUM_ARTIST_COLUMN, ddl: ALBUM_ARTIST_COLUMN_DDL });
}

export { ALBUM_ARTIST_COLUMN, ALBUM_ARTIST_COLUMN_DDL, ensureAlbumArtistColumn };
