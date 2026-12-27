import { compressNullableHash, queryRows } from './common.js';

/** 列が無い時の MariaDB のエラー番号。 */
const ER_BAD_FIELD_ERROR = 1054;

/**
 * LIKE の検索語で、% と _ と区切りの ! を文字として扱うようにします。
 * @param {string} value 検索語。
 * @returns {string} ! で逃がした検索語。
 */
function escapeLike(value) {
  return String(value).replace(/[!%_]/g, (character) => `!${character}`);
}

/**
 * 列名と値の組から INSERT を1件実行します。列名はコードの定数だけを渡します（SQL にそのまま入るため）。
 * @param {{query:function(string, Array<unknown>=):Promise<unknown>}} db mysql2互換の query 関数を持つ DB client。
 * @param {string} table 表の名前。
 * @param {Array<[string, unknown]>} columns 列名と値の組。
 * @returns {Promise<unknown>} query の結果。
 */
function insertRow(db, table, columns) {
  return queryRows(
    db,
    `INSERT INTO ${table} (${columns.map(([name]) => name).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
    columns.map(([, value]) => value),
  );
}

/**
 * AlbumRepositoryを扱う class です。
 */
class AlbumRepository {
/**
 * 依存関係を受け取って instance を初期化します。
 * @param {{query:function(string, Array<unknown>=):Promise<unknown>}} db mysql2互換の query 関数を持つ DB client。
 */
    constructor(db) {
    this.db = db;
  }

    /**
     * findAlbumByTitle は、指定条件に一致する1件のデータを取得します。
     * @param {string} title findAlbumByTitle の処理で使用する title。
     * @returns {Promise<unknown>} findAlbumByTitle の処理結果。
     */
    async findAlbumByTitle(title) {
    return queryRows(this.db, 'SELECT * FROM album WHERE title = ?', [title]);
  }

    /**
     * listAlbums は、指定条件に一致するデータ一覧を取得します。
     * artist は album 登録時の代表アーティストで、従来の応答互換のため残します。
     * artists はアルバムに収録された曲のアーティスト全員で、オムニバスのように曲ごとにアーティストが違うアルバムの表示に使います。
     * 収録アーティストの集計に失敗した時は、artists を代表アーティストだけにして一覧を返します。
     * @param {number} start 取得範囲の開始位置または offset。
     * @param {number} end 取得範囲の終了位置または limit。
     * @returns {Promise<unknown[]>} 条件に一致したデータ一覧。
     */
    async listAlbums(start, end) {
    const albums = await queryRows(this.db, 'SELECT a.*, r.artist_name FROM album a LEFT JOIN artist r ON a.artist_id = r.artist_id LIMIT ? OFFSET ?', [end, start]);
    let artistsByAlbum = new Map();
    try {
      artistsByAlbum = await this.listAlbumArtists(albums.map((album) => album.album_key));
    } catch (error) {
      // 収録アーティストの集計は表示を補うだけなので、失敗しても一覧は代表アーティストだけで返す。
      console.warn('album artists aggregation failed; falling back to representative artists', error);
    }
    return albums.map((album) => {
      const representative = {
        artist_id: album.artist_id,
        artist_name: album.artist_name || '',
      };
      return {
        album_key: compressNullableHash(album.album_key),
        title: album.title,
        artist: representative,
        artists: orderAlbumArtists(representative, artistsByAlbum.get(album.album_key) || []),
      };
    });
  }

    /**
     * アルバムごとに、収録曲のアーティストと曲数を sound_link から 1 回の SQL でまとめて取得します。
     * @param {string[]} albumKeys 対象アルバムの album_key。
     * @returns {Promise<Map<string, Array<{artist_id:string,artist_name:string,sound_count:number}>>>} album_key ごとのアーティスト一覧。
     */
    async listAlbumArtists(albumKeys) {
    const keys = albumKeys.filter(Boolean);
    const byAlbum = new Map();
    if (keys.length === 0) {
      return byAlbum;
    }
    const rows = await queryRows(
      this.db,
      `SELECT album_hash, artist_id, MAX(artist_name) AS artist_name, COUNT(*) AS sound_count
       FROM sound_link
       WHERE album_hash IN (${keys.map(() => '?').join(', ')})
         AND artist_id IS NOT NULL AND artist_id <> ''
       GROUP BY album_hash, artist_id`,
      keys,
    );
    for (const row of rows) {
      if (!byAlbum.has(row.album_hash)) {
        byAlbum.set(row.album_hash, []);
      }
      byAlbum.get(row.album_hash).push({
        artist_id: row.artist_id,
        artist_name: row.artist_name || '',
        sound_count: Number(row.sound_count) || 0,
      });
    }
    return byAlbum;
  }

    /**
     * listAlbumsByPlayCount は、指定条件に一致するデータ一覧を取得します。
     * @param {number} limit 取得する最大件数。
     * @returns {Promise<unknown[]>} 条件に一致したデータ一覧。
     */
    async listAlbumsByPlayCount(limit = 100) {
    const rows = await queryRows(
      this.db,
      `SELECT album_title AS title, album_hash AS albumKey
       FROM sound_link
       WHERE album_title IS NOT NULL
       GROUP BY album_hash, album_title
       ORDER BY SUM(play_count) DESC
       LIMIT ?`,
      [limit],
    );
    return rows
      .filter((row) => row.albumKey)
      .map((row) => ({ title: row.title, albumKey: compressNullableHash(row.albumKey) }));
  }

    /**
     * findAlbumByHash は、指定条件に一致する1件のデータを取得します。
     * @param {string} albumHash アルバムを一意に識別する album_key または album_hash。
     * @returns {Promise<unknown>} findAlbumByHash の処理結果。
     */
    async findAlbumByHash(albumHash) {
    const rows = await queryRows(this.db, 'SELECT * FROM album WHERE album_key = ?', [albumHash]);
    return rows[0] || null;
  }

    /**
     * アルバムの曲のうち、指定したフォルダの直下にあるものが1曲でもあるか確かめます（#468）。
     * 同名アルバムを、タグや画像で決まらない時に同じフォルダの曲でまとめるために使います。
     * @param {string} albumKey 確かめるアルバムの album_key。
     * @param {string} folder 区切りが / のフォルダのパス（末尾の / は無し）。
     * @returns {Promise<boolean>} 直下に曲があれば true。
     */
    async albumHasSoundInFolder(albumKey, folder) {
    const prefix = `${escapeLike(folder)}/`;
    const rows = await queryRows(
      this.db,
      "SELECT 1 AS found FROM sound_link WHERE album_hash = ? AND data_link LIKE ? ESCAPE '!' AND data_link NOT LIKE ? ESCAPE '!' LIMIT 1",
      [albumKey, `${prefix}%`, `${prefix}%/%`],
    );
    return rows.length > 0;
  }

    /**
     * insertAlbum は、新規レコードを DB に追加します。
     * @param {Record<string, unknown>} album insertAlbum の処理で使用する album。
     * @returns {Promise<unknown>} insertAlbum の処理結果。
     */
    async insertAlbum(album) {
    const columns = [
      ['album_key', album.album_key],
      ['album_id', album.album_id],
      ['title', album.title],
      ['artist_id', album.artist_id ?? null],
      ['album_artist', album.album_artist ?? null],
      ['album_art', album.album_art ?? null],
      ['art_mime', album.art_mime ?? null],
      ['art_length', album.art_length ?? null],
      ['year', album.year ?? null],
    ];
    try {
      await insertRow(this.db, 'album', columns);
    } catch (error) {
      // 起動時の保守で album_artist 列を足せなかった DB でも、曲の登録は止めない（アルバムアーティストだけ保存しない）。
      if (error?.errno !== ER_BAD_FIELD_ERROR) {
        throw error;
      }
      await insertRow(this.db, 'album', columns.filter(([name]) => name !== 'album_artist'));
    }
    return album;
  }
}

/**
 * アルバムのアーティスト一覧を表示順に並べます。代表アーティストを先頭に置き、残りは収録曲の多い順、同数なら名前順です。
 * 代表アーティストが未設定の場合は、収録曲のアーティストだけを返します。
 * @param {{artist_id:string|null,artist_name:string}} representative album 登録時の代表アーティスト。
 * @param {Array<{artist_id:string,artist_name:string,sound_count:number}>} soundArtists 収録曲のアーティスト。
 * @returns {Array<{artist_id:string,artist_name:string}>} 重複の無いアーティスト一覧。
 */
function orderAlbumArtists(representative, soundArtists) {
  const others = soundArtists
    .filter((artist) => artist.artist_id !== representative.artist_id)
    .sort((left, right) => right.sound_count - left.sound_count || left.artist_name.localeCompare(right.artist_name));
  const ordered = representative.artist_id ? [representative, ...others] : others;
  return ordered.map((artist) => ({ artist_id: artist.artist_id, artist_name: artist.artist_name }));
}

export { AlbumRepository, escapeLike, orderAlbumArtists };
