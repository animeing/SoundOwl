import { formatDateTime, mapSoundRecord, mimeFromPath, queryRows } from './common.js';
import { insertPlayHistory } from './playHistoryWriter.js';

const ER_BAD_FIELD_ERROR = 1054;
const INCREMENT_PLAY_COUNT = 'UPDATE sound_link SET play_count = play_count + 1 WHERE sound_hash = ?';
// 最後に再生した日時は、今より新しい日時が入っていれば変えない。同じ曲の再生の通知が重なり、先に日時を決めた方の
// UPDATE が後から届いた時に、日時を古い方へ戻さないため（再生回数は毎回増やす）。
const INCREMENT_PLAY_COUNT_WITH_DATE = `UPDATE sound_link SET play_count = play_count + 1,
  last_play_date = IF(last_play_date IS NULL OR last_play_date < ?, ?, last_play_date) WHERE sound_hash = ?`;

/**
 * sound_linkを中心に、音源の検索・詳細・登録更新・再生回数・音量解析値を扱うDAO。
 */
class SoundCatalogRepository {
  /**
   * @param {import('mysql2/promise').Pool} db トランザクション用の接続を取得できるmysql2 Pool。
   */
  constructor(db) {
    this.db = db;
  }

  /**
   * sound_hashで音源を1件取得する。
   *
   * @param {string} soundHash 音源hash。
   * @returns {Promise<Object|null>} sound_link行。存在しない場合はnull。
   */
  async findSoundByHash(soundHash) {
    const rows = await queryRows(this.db, 'SELECT * FROM sound_link WHERE sound_hash = ?', [soundHash]);
    return rows[0] || null;
  }

  /**
   * data_linkで音源を1件取得する。
   *
   * @param {string} dataLink 音声ファイルパス。
   * @returns {Promise<Object|null>} sound_link行。存在しない場合はnull。
   */
  async findSoundByPath(dataLink) {
    const rows = await queryRows(this.db, 'SELECT * FROM sound_link WHERE data_link = ?', [dataLink]);
    return rows[0] || null;
  }

  /**
   * add_time降順で音源一覧を取得する。
   *
   * @param {number} [limit=100] 最大件数。
   * @returns {Promise<Object[]>} API表示用sound DTO配列。
   */
  async listSoundsByAddTime(limit = 100) {
    return mapSoundRows(await queryRows(this.db, 'SELECT * FROM sound_link ORDER BY add_time DESC LIMIT ?', [limit]));
  }

  /**
   * play_count降順で音源一覧を取得する。
   *
   * @param {number} [limit=100] 最大件数。
   * @returns {Promise<Object[]>} API表示用sound DTO配列。
   */
  async listSoundsByPlayCount(limit = 100) {
    return mapSoundRows(await queryRows(this.db, 'SELECT * FROM sound_link ORDER BY play_count DESC LIMIT ?', [limit]));
  }

  /**
   * 音源詳細を取得し、MIMEを付与する。
   *
   * @param {string} soundHash 音源hash。
   * @returns {Promise<Object|null>} API詳細DTO。存在しない場合はnull。
   */
  async findSoundDetail(soundHash) {
    const sound = await this.findSoundByHash(soundHash);
    return sound ? { ...mapSoundRecord(sound), mime: mimeFromPath(sound.data_link) } : null;
  }

  /**
   * artist/title/album_titleから音源を検索し、指定した範囲の1ページ分を返す。
   * 並び順は、完全一致を先に、名前の短い順に並べ、同じ長さの曲は sound_hash で決める。
   * 順序が毎回同じになるので、ページを続けて読んでも曲が重複・欠落しない（読む間に曲が増減しない限り）。
   *
   * @param {string} word 検索語。空文字ならすべての曲が一致する。
   * @param {{limit:number, offset:number}} page 1ページの件数と、先頭から飛ばす件数。
   * @returns {Promise<Object[]>} API表示用sound DTO配列。
   */
  async searchSounds(word, { limit, offset }) {
    const like = `%${word}%`;
    return mapSoundRows(await queryRows(
      this.db,
      `SELECT * FROM sound_link
       WHERE artist_name LIKE ? OR title LIKE ? OR album_title LIKE ?
       ORDER BY
         CASE WHEN artist_name = ? THEN 1 WHEN title = ? THEN 1 WHEN album_title = ? THEN 1 ELSE 2 END,
         CHAR_LENGTH(artist_name), CHAR_LENGTH(title), CHAR_LENGTH(album_title), sound_hash
       LIMIT ? OFFSET ?`,
      [like, like, like, word, word, word, limit, offset],
    ));
  }

  /**
   * 同じ接続のトランザクションで再生回数と履歴を一括確定する。
   * 更新対象がなければ履歴を作らず、途中失敗時は両方の変更を戻す。
   *
   * @param {string} soundHash 音源hash。
   * @param {Date} playedAt 再生日時。
   * @param {string|null} [previousSoundHash] 直前に再生を終えた曲の hash。続けて再生した時だけ渡し、履歴に残す。
   * @returns {Promise<void>} 両方の書込みが確定したときにresolve。
   * @throws {Error & {code?:string}} 曲がない場合はSOUND_NOT_FOUND、DB失敗時は元のエラー。
   */
  async incrementPlayCount(soundHash, playedAt, previousSoundHash = null) {
    const playConnection = await this.db.getConnection();
    let connectionReusable = true;
    try {
      try {
        await playConnection.beginTransaction();
      } catch (beginError) {
        // BEGIN may have reached the server even if its response was lost.
        connectionReusable = false;
        throw beginError;
      }
      try {
        const playDate = formatDateTime(playedAt);
        const updateResult = await incrementPlayCountAndDate(playConnection, soundHash, playDate);
        if (updateResult.affectedRows === 0) {
          throw Object.assign(new Error('Sound not found.'), { code: 'SOUND_NOT_FOUND' });
        }
        if (updateResult.affectedRows !== 1) {
          throw new Error('Unexpected number of updated sounds.');
        }
        await insertPlayHistory(playConnection, {
          soundHash,
          playDate,
          previousSoundHash,
        });
        await playConnection.commit();
      } catch (playError) {
        try {
          await playConnection.rollback();
        } catch (rollbackError) {
          // A failed rollback can leave an open transaction on this connection.
          connectionReusable = false;
          throw new AggregateError([playError, rollbackError], 'play recording and rollback failed');
        }
        throw playError;
      }
    } finally {
      if (connectionReusable) {
        playConnection.release();
      } else {
        playConnection.destroy();
      }
    }
  }

  /**
   * 音源をinsertまたはupdateする。
   *
   * @param {Object} sound 保存するsound_link DTO。
   * @returns {Promise<{action:'inserted'|'updated', sound:Object}>} 新規登録の場合は action が inserted、既存更新の場合は updated になり、保存後の sound_link DTO を sound に持つ結果。
   */
  async upsertSound(sound) {
    const exists = await this.findSoundByHash(sound.sound_hash);
    if (exists) {
      await queryRows(
        this.db,
        `UPDATE sound_link
         SET title = ?, genre = ?, lyrics = ?, album_hash = ?, album_title = ?,
             artist_id = ?, artist_name = ?, track_no = ?, play_count = ?,
             data_link = ?, loudness_target = ?
         WHERE sound_hash = ?`,
        [
          sound.title,
          sound.genre ?? null,
          sound.lyrics ?? null,
          sound.album_hash ?? null,
          sound.album_title ?? null,
          sound.artist_id ?? null,
          sound.artist_name ?? null,
          sound.track_no ?? null,
          sound.play_count ?? exists.play_count ?? 0,
          sound.data_link,
          sound.loudness_target ?? exists.loudness_target ?? 0,
          sound.sound_hash,
        ],
      );
      return { action: 'updated', sound: { ...exists, ...sound } };
    }

    await queryRows(
      this.db,
      `INSERT INTO sound_link
       (sound_hash, add_time, title, genre, lyrics, album_hash, album_title,
        artist_id, artist_name, track_no, play_count, data_link, loudness_target)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        sound.sound_hash,
        sound.add_time,
        sound.title,
        sound.genre ?? null,
        sound.lyrics ?? null,
        sound.album_hash ?? null,
        sound.album_title ?? null,
        sound.artist_id ?? null,
        sound.artist_name ?? null,
        sound.track_no ?? null,
        sound.play_count ?? 0,
        sound.data_link,
        sound.loudness_target ?? 0,
      ],
    );
    return { action: 'inserted', sound };
  }

  /**
   * album配下の音源をtrack_no順で取得する。
   *
   * @param {string} albumHash album_key。
   * @returns {Promise<Object[]>} API表示用sound DTO配列。
   */
  async listAlbumSounds(albumHash) {
    return mapSoundRows(await queryRows(this.db, 'SELECT * FROM sound_link WHERE album_hash = ? ORDER BY LENGTH(track_no), track_no', [albumHash]));
  }

  /**
   * artist配下の音源をtrack_no順で取得する。
   *
   * @param {string} artistHash artist_id。
   * @returns {Promise<Object[]>} API表示用sound DTO配列。
   */
  async listArtistSounds(artistHash) {
    return mapSoundRows(await queryRows(this.db, 'SELECT * FROM sound_link WHERE artist_id = ? ORDER BY LENGTH(track_no), track_no', [artistHash]));
  }

  /**
   * 音源のloudness_targetを更新する。
   *
   * @param {string} soundHash 音源hash。
   * @param {number} loudnessTarget ffmpeg volumedetectのmean_volume値。
   * @returns {Promise<void>} 更新完了時にresolve。
   */
  async updateLoudness(soundHash, loudnessTarget) {
    await queryRows(this.db, 'UPDATE sound_link SET loudness_target = ? WHERE sound_hash = ?', [loudnessTarget, soundHash]);
  }

  /**
   * 音源のbpmを更新する。
   *
   * @param {string} soundHash 音源hash。
   * @param {number} bpm 測ったテンポ。テンポを決められなかった曲は0。
   * @returns {Promise<void>} 更新完了時にresolve。
   */
  async updateBpm(soundHash, bpm) {
    await queryRows(this.db, 'UPDATE sound_link SET bpm = ? WHERE sound_hash = ?', [bpm, soundHash]);
  }

  /**
   * 音源の調と歌の高さを更新する。
   *
   * @param {string} soundHash 音源hash。
   * @param {number} musicKey 調の番号（0〜11 が C〜B の長調、12〜23 が C〜B の短調）。決められなかった曲は -1。
   * @param {number} vocalPitch 歌の高さ（MIDI の音番号）。決められなかった曲は 0。
   * @returns {Promise<void>} 更新完了時にresolve。
   */
  async updatePitchFeatures(soundHash, musicKey, vocalPitch) {
    await queryRows(this.db, 'UPDATE sound_link SET music_key = ?, vocal_pitch = ? WHERE sound_hash = ?', [musicKey, vocalPitch, soundHash]);
  }

  /**
   * 音源の音の詰まり具合・勢いの変化・明るさを更新する。
   *
   * @param {string} soundHash 音源hash。
   * @param {number} onsetRate 1秒あたりの打撃音の数。決められなかった曲は -1。
   * @param {number} loudnessRange 曲の中の音量の幅（LU）。決められなかった曲は -1。
   * @param {number} brightness 振幅のうち 1500 Hz より高い音の割合（0〜1）。決められなかった曲は -1。
   * @returns {Promise<void>} 更新完了時にresolve。
   */
  async updateEnergyFeatures(soundHash, onsetRate, loudnessRange, brightness) {
    await queryRows(
      this.db,
      'UPDATE sound_link SET onset_rate = ?, loudness_range = ?, brightness = ? WHERE sound_hash = ?',
      [onsetRate, loudnessRange, brightness, soundHash],
    );
  }

  /**
   * BPM が 0（テンポを決められなかった）の曲を取得する。測り直しの対象を選ぶために使う。
   *
   * @param {string|null} [soundHash=null] 1曲に絞る sound_hash。null の時は 0 の曲すべて。
   * @returns {Promise<Array<{sound_hash:string,data_link:string}>>} 対象の曲。
   */
  async findSoundsWithUndetectedBpm(soundHash = null) {
    return soundHash === null
      ? queryRows(this.db, 'SELECT sound_hash, data_link FROM sound_link WHERE bpm = 0')
      : queryRows(this.db, 'SELECT sound_hash, data_link FROM sound_link WHERE bpm = 0 AND sound_hash = ?', [soundHash]);
  }

  /**
   * BPM が 0 の曲を未計測（NULL）に戻す。測り直しのジョブを積む前に戻し、積めなかった時も次の全体登録で測られるようにする。
   * 0 以外の値の曲は変えない。
   *
   * @param {string} soundHash 音源hash。
   * @returns {Promise<void>} 更新完了時にresolve。
   */
  async clearUndetectedBpm(soundHash) {
    await queryRows(this.db, 'UPDATE sound_link SET bpm = NULL WHERE sound_hash = ? AND bpm = 0', [soundHash]);
  }
}

/**
 * sound_link行配列をAPI表示用sound DTOへ変換する。
 *
 * @param {Object[]} rows DB行配列。
 * @returns {Object[]} API表示用sound DTO配列。
 */
function mapSoundRows(rows) {
  return rows.map((row) => mapSoundRecord(row));
}

/**
 * 再生回数を1増やし、最後に再生した日時（last_play_date）を再生履歴と同じ日時にします（入っている日時の方が新しければ変えません）。
 * last_play_date 列を足せなかった DB（権限不足など）では、今までどおり再生回数だけを増やします。
 * 再生回数と履歴を失わないためで、最後に再生した日時が残らないだけになります。
 * @param {{query:(sql:string,params:Array<string>)=>Promise<[{affectedRows:number}, unknown]>}} connection 履歴と同じトランザクションの接続。
 * @param {string} soundHash 再生した曲の hash。
 * @param {string} playDate 再生した日時（YYYY-MM-DD HH:MM:SS）。
 * @returns {Promise<{affectedRows:number}>} UPDATE の結果。
 * @throws {Error} 列が無いこと以外で書き込みに失敗したときは元のエラー。
 */
async function incrementPlayCountAndDate(connection, soundHash, playDate) {
  try {
    const [result] = await connection.query(INCREMENT_PLAY_COUNT_WITH_DATE, [playDate, playDate, soundHash]);
    return result;
  } catch (error) {
    if (error?.errno !== ER_BAD_FIELD_ERROR) {
      throw error;
    }
    // 失敗した文だけが取り消され、トランザクションは続いているので、日時なしで数え直す。
    const [result] = await connection.query(INCREMENT_PLAY_COUNT, [soundHash]);
    return result;
  }
}

export { SoundCatalogRepository };
