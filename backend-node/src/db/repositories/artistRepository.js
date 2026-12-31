import { compressNullableHash, queryRows } from './common.js';

/**
 * そのアーティストの曲の歌の高さ（0 と NULL を除く）の中央値（個数が偶数なら真ん中の2つの平均）を、小数第1位に丸める式。
 * 数える曲が無ければ NULL。artist を a と呼ぶ UPDATE の中で使う。MEDIAN は浮動小数で返るため、
 * 小数第2位の値に直してから丸める（60.65 を 60.6 にしない）。
 */
const ARTIST_MEDIAN_VOCAL_PITCH = `(SELECT DISTINCT ROUND(CAST(MEDIAN(s.vocal_pitch) OVER () AS DECIMAL(6,2)), 1)
  FROM sound_link s WHERE s.artist_id = a.artist_id AND s.vocal_pitch > 0)`;

/**
 * artistテーブルと、artist基準の一覧表示を扱うDAO。
 */
class ArtistRepository {
  /**
   * @param {{query(sql:string, params?:unknown[]): Promise<[unknown[], unknown]|unknown[]>}} db mysql2 Pool/Connection。
   */
  constructor(db) {
    this.db = db;
  }

  /**
   * artist名でartistを検索する。
   *
   * @param {string} artistName artist名。
   * @returns {Promise<Object|null>} artist DTO。存在しない場合はnull。
   */
  async findArtistByName(artistName) {
    const rows = await queryRows(this.db, 'SELECT * FROM artist WHERE artist_name = ?', [artistName]);
    return rows[0] || null;
  }

  /**
   * artist一覧を範囲取得し、代表album情報を付与する。
   *
   * @param {number} start OFFSET。
   * @param {number} end LIMIT。
   * @returns {Promise<Object[]>} API表示用artist DTO配列。
   */
  async listArtists(start, end) {
    const artists = await queryRows(this.db, 'SELECT * FROM artist ORDER BY (artist_name) LIMIT ? OFFSET ?', [end, start]);
    const results = [];
    for (const artist of artists) {
      const albums = await queryRows(
        this.db,
        "SELECT album_key, title FROM album WHERE artist_id = ? AND album_art <> '' LIMIT 1",
        [artist.artist_id],
      );
      results.push({
        artist_id: compressNullableHash(artist.artist_id),
        artist_name: artist.artist_name,
        album: albums[0] ? {
          album_key: compressNullableHash(albums[0].album_key),
          title: albums[0].title,
        } : {
          album_key: '',
          title: '',
        },
      });
    }
    return results;
  }

  /**
   * アーティストの歌の高さ（artist.vocal_pitch）を、そのアーティストの曲の歌の高さの中央値で更新する。
   * 歌の高さを決められなかった曲（0）と未計測の曲（NULL）は数えない。数える曲が無ければ NULL にする。
   * 曲を読むのと書くのを1つの UPDATE で行うため、ほかの曲の保存や refreshStaleVocalPitches と重なっても、
   * 前に読んだ古い曲の値で上書きしない（読んだ曲の行は、この UPDATE が終わるまで InnoDB が書き換えを待たせる）。
   *
   * @param {string} artistId artist_id。
   * @returns {Promise<void>}
   */
  async refreshVocalPitch(artistId) {
    await this.db.query(`UPDATE artist a SET a.vocal_pitch = ${ARTIST_MEDIAN_VOCAL_PITCH} WHERE a.artist_id = ?`, [artistId]);
  }

  /**
   * 曲の歌の高さの中央値と artist.vocal_pitch が食い違うアーティストだけを、中央値で更新する。
   * 曲を保存した後の集計が失敗したアーティストなど、古い値のまま残ったアーティストを、音源を解析し直さずに直すために使う。
   * 数え方と、Step2 の集計と重なっても古い値で上書きしない点は refreshVocalPitch と同じ。
   *
   * @returns {Promise<number>} 更新したアーティストの数。
   */
  async refreshStaleVocalPitches() {
    const [result] = await this.db.query(
      `UPDATE artist a SET a.vocal_pitch = ${ARTIST_MEDIAN_VOCAL_PITCH} WHERE NOT (a.vocal_pitch <=> ${ARTIST_MEDIAN_VOCAL_PITCH})`,
    );
    return result.affectedRows;
  }

  /**
   * artistを登録する。
   *
   * @param {{artist_id:string, artist_name:string}} artist 登録するartist DTO。
   * @returns {Promise<Object>} 登録したartist DTO。
   */
  async insertArtist(artist) {
    await queryRows(this.db, 'INSERT INTO artist (artist_id, artist_name) VALUES (?, ?)', [artist.artist_id, artist.artist_name]);
    return artist;
  }
}

export { ArtistRepository };
