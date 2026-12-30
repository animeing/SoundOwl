import { compressNullableHash, queryRows } from './common.js';

/** 歌の高さは小数第1位まで保存する（列は decimal(4,1)）。 */
const VOCAL_PITCH_DECIMAL_SCALE = 10;

/**
 * 小さい順に並んだ値の中央値（個数が偶数なら真ん中の2つの平均）を、小数第1位に丸めて求める。
 *
 * @param {number[]} sortedValues 小さい順の値。
 * @returns {number|null} 中央値。値が無ければ null。
 */
function medianOfSorted(sortedValues) {
  if (sortedValues.length === 0) {
    return null;
  }
  const middle = sortedValues.length >> 1;
  const median = sortedValues.length % 2 === 1 ? sortedValues[middle] : (sortedValues[middle - 1] + sortedValues[middle]) / 2;
  return Math.round(median * VOCAL_PITCH_DECIMAL_SCALE) / VOCAL_PITCH_DECIMAL_SCALE;
}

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
   *
   * @param {string} artistId artist_id。
   * @returns {Promise<number|null>} 保存した値。
   */
  async refreshVocalPitch(artistId) {
    const rows = await queryRows(
      this.db,
      'SELECT vocal_pitch FROM sound_link WHERE artist_id = ? AND vocal_pitch > 0 ORDER BY vocal_pitch',
      [artistId],
    );
    const vocalPitch = medianOfSorted(rows.map((row) => Number(row.vocal_pitch)));
    await queryRows(this.db, 'UPDATE artist SET vocal_pitch = ? WHERE artist_id = ?', [vocalPitch, artistId]);
    return vocalPitch;
  }

  /**
   * 曲の歌の高さの中央値と artist.vocal_pitch が食い違うアーティストだけを、中央値で更新する。
   * 曲を保存した後の集計が失敗したアーティストなど、古い値のまま残ったアーティストを、音源を解析し直さずに直すために使う。
   * 数え方は refreshVocalPitch と同じ（0 と NULL の曲は数えず、数える曲が無ければ NULL）。
   *
   * @returns {Promise<string[]>} 更新した artist_id。
   */
  async refreshStaleVocalPitches() {
    const songs = await queryRows(
      this.db,
      'SELECT artist_id, vocal_pitch FROM sound_link WHERE artist_id IS NOT NULL AND vocal_pitch > 0 ORDER BY artist_id, vocal_pitch',
    );
    const pitchesByArtist = new Map();
    for (const song of songs) {
      const pitches = pitchesByArtist.get(song.artist_id) ?? [];
      pitches.push(Number(song.vocal_pitch));
      pitchesByArtist.set(song.artist_id, pitches);
    }
    const artists = await queryRows(this.db, 'SELECT artist_id, vocal_pitch FROM artist');
    const updated = [];
    for (const artist of artists) {
      const vocalPitch = medianOfSorted(pitchesByArtist.get(artist.artist_id) ?? []);
      const stored = artist.vocal_pitch === null ? null : Number(artist.vocal_pitch);
      if (stored !== vocalPitch) {
        await queryRows(this.db, 'UPDATE artist SET vocal_pitch = ? WHERE artist_id = ?', [vocalPitch, artist.artist_id]);
        updated.push(artist.artist_id);
      }
    }
    return updated;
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
