import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { sha1 } from '../utils/hash.js';
import { FailureHistoryUnavailableError } from '../db/registrationFailureStore.js';
import { needsBpmMeasurement, queueBpmMeasurement, remeasureUndetectedBpm } from './bpmMeasurement.js';
import {
  needsPitchFeatureMeasurement,
  queuePitchFeatureMeasurement,
  refreshPreviousArtistVocalPitch,
  refreshStaleArtistVocalPitches,
} from './pitchFeatureMeasurement.js';
import { needsEnergyFeatureMeasurement, queueEnergyFeatureMeasurement } from './energyFeatureMeasurement.js';

const SOUND_EXTENSIONS = /\.(mp3|m4a|wav|ogg|flac|ape)$/i;

/** Public stage description; the original exception remains available as cause for server logs. */
class RegistrationFailure extends Error {
  constructor(reason, cause) {
    super(reason, { cause });
  }
}

/** Return a safe reason without exposing database or parser exception details to clients. */
function registrationFailureReason(error) {
  return error instanceof RegistrationFailure ? error.message : 'Could not process this sound.';
}

/**
 * 音楽ディレクトリの走査、タグ読み込み、アーティスト・アルバム・曲データ登録を担当するサービスです。
 */
class SoundRegistrar {
  /**
   * SoundRegistrar を初期化します。
   * @param {{repository:Record<string, Function>,redis:{enqueueAudioProcessing:(job:{file_path:string,hash:string})=>Promise<unknown>},metadataReader:(filePath:string)=>Promise<{hasTags:boolean,title:string|false,artist:string|false,album:string|false,genre:string|false,lyrics:string|false,track:string|false,year:string|false,picture:{data?:Buffer,mime?:string|null,length?:number|null}|null,raw:unknown}>,failureStore?:{record:Function,resolve:Function}|null,clock?:()=>Date}} dependencies 曲登録に必要な依存関係。
   * @param {object} dependencies.repository 曲、アーティスト、アルバム、件数を読み書きする repository。
   * @param {Function} dependencies.repository.findSoundByPath data_link から既存曲を検索します。
   * @param {Function} dependencies.repository.findSoundByHash sound_hash から既存曲を検索します。
   * @param {Function} dependencies.repository.upsertSound 登録用に組み立てた曲レコードを追加または更新します。
   * @param {Function} dependencies.repository.findArtistByName アーティスト名から既存アーティストを検索します。
   * @param {Function} dependencies.repository.insertArtist アーティストを新規登録します。
   * @param {Function} dependencies.repository.findAlbumByTitle アルバム名から同名アルバム候補を取得します。
   * @param {Function} dependencies.repository.insertAlbum アルバムを新規登録します。
   * @param {Function} dependencies.repository.countSounds 登録済み曲数を取得します。
   * @param {Function} dependencies.repository.refreshArtistVocalPitch 曲を登録し直してアーティストが変わった時に、前のアーティストの歌の高さを集計し直します。
   * @param {object} dependencies.redis 音量解析キューへ登録ジョブを投入する DAO。
   * @param {Function} dependencies.redis.enqueueAudioProcessing Step2 の音量解析キューへ {file_path, hash} を投入します。
   * @param {Function} dependencies.metadataReader 音声ファイルパスから正規化済みメタデータを読み込む関数。
   * @param {object|null} [dependencies.failureStore] Step1 の未解決失敗を保存し、成功時に消すストア。
   * @param {Function} [dependencies.clock] add_time を固定したいテストで差し替える現在時刻取得関数。
   * @param {(()=>void)|null} [dependencies.onDataChanged] 曲・アーティスト・アルバムを保存した直後に呼ぶ関数。WebSocket で登録数を画面へ届けるために使います。
   */
  constructor({ repository, redis, metadataReader, failureStore = null, clock = () => new Date(), onDataChanged = null }) {
    this.repository = repository;
    this.redis = redis;
    this.metadataReader = metadataReader;
    this.failureStore = failureStore;
    this.clock = clock;
    this.onDataChanged = onDataChanged;
  }

  /** @returns {void} 登録数が変わったことを通知します。通知の失敗は登録結果に影響させません。 */
  notifyDataChanged() {
    try {
      this.onDataChanged?.();
    } catch (error) {
      console.error('Registration count notification failed:', error);
    }
  }

  /**
   * 音楽ディレクトリを再帰走査し、未登録の音源ファイルを登録します。
   * 登録済みで BPM が未計測の曲には BPM だけを、調と歌の高さが未計測の曲には調と歌の高さだけを測る解析を積みます。
   * @param {string} rootDirectory 走査を開始する音楽ディレクトリ。
   * @param {string[]} [exclusionPaths=[]] 走査対象から除外するパス正規表現文字列。
   * @returns {Promise<{count:number,failedCount:number,failures:Array<{target:string,reason:string}>}> 曲総数と今回処理できなかった音源。
   */
  async registerDirectory(rootDirectory, exclusionPaths = []) {
    const files = await listSoundFiles(rootDirectory, exclusionPaths);
    const failures = [];
    let historyUnavailable = false;
    let retryTargets = new Set();
    if (this.failureStore?.listRetryTargets) {
      try {
        retryTargets = new Set(await this.failureStore.listRetryTargets(1));
      } catch (error) {
        console.error('Could not load registration retries:', error);
        historyUnavailable = true;
      }
    }
    for (const file of files) {
      const existing = await this.repository.findSoundByPath(file);
      if (!existing || retryTargets.has(file)) {
        try {
          await this.registerFile(file, existing?.sound_hash ?? null);
        } catch (error) {
          // Continue the scan, but report each incomplete file instead of presenting the whole run as successful.
          console.error('Sound registration failed:', file, error);
          if (error.code === 'FAILURE_HISTORY_UNAVAILABLE') {
            historyUnavailable = true;
            continue;
          }
          const reason = registrationFailureReason(error);
          try {
            await this.failureStore?.record(1, file, reason);
          } catch (historyError) {
            console.error('Could not save registration failure history:', file, historyError);
            historyUnavailable = true;
          }
          failures.push({ target: file, reason });
        }
      } else {
        // 登録済みでも BPM が未計測（bpm 列を足す前に登録した曲など）なら、BPM だけを測る解析を積む。
        if (needsBpmMeasurement(existing)) {
          await queueBpmMeasurement(this.redis, existing);
        }
        // 調と歌の高さも同じ。列を足す前に登録した曲は、調と歌の高さだけを測る解析を積む。
        if (needsPitchFeatureMeasurement(existing)) {
          await queuePitchFeatureMeasurement(this.redis, existing);
        }
        // 音の詰まり具合・勢いの変化・明るさも同じ。列を足す前に登録した曲は、それだけを測る解析を積む。
        if (needsEnergyFeatureMeasurement(existing)) {
          await queueEnergyFeatureMeasurement(this.redis, existing);
        }
      }
    }
    // 曲を保存した後のアーティストの集計が前に失敗していても、ここで音源を解析し直さずに直す。
    await refreshStaleArtistVocalPitches(this.repository);
    return {
      count: await this.repository.countSounds(),
      failedCount: failures.length,
      failures,
      ...(historyUnavailable ? { historyUnavailable: true } : {}),
    };
  }

  /**
   * 既存曲のファイルパスを使ってメタデータを再読み込みし、曲情報を再登録します。
   * @param {string} soundHash 再登録対象の sound_hash。
   * @returns {Promise<{count:number,error?:{target:string,reason:string,code?:string}}>} 成功時の曲総数、または対象と公開用の失敗理由。
   */
  async refreshByHash(soundHash) {
    const existingSoundRecord = await this.repository.findSoundByHash(soundHash);
    if (!existingSoundRecord) {
      return {
        count: await this.repository.countSounds(),
        error: { target: soundHash, reason: 'Sound not found.', code: 'SOUND_NOT_FOUND' },
      };
    }
    try {
      const soundUpsertResult = await this.registerFile(existingSoundRecord.data_link, existingSoundRecord.sound_hash);
      if (soundUpsertResult === null) {
        throw new RegistrationFailure('Unsupported audio format.');
      }
    } catch (error) {
      console.error('Sound update failed:', existingSoundRecord.data_link, error);
      if (error.code === 'FAILURE_HISTORY_UNAVAILABLE') throw error;
      const reason = registrationFailureReason(error);
      await this.failureStore?.record(1, existingSoundRecord.data_link, reason);
      return {
        count: await this.repository.countSounds(),
        error: { target: existingSoundRecord.data_link, reason },
      };
    }
    return { count: await this.repository.countSounds() };
  }

  /**
   * BPM が 0（テンポを決められなかった）の曲を、未計測に戻して BPM だけを測り直すジョブを積みます。
   * 設定画面の測り直しのボタンから使います。音量は測り直しません。
   * @param {string|null} [soundHash=null] 1曲に絞る sound_hash。null の時は 0 の曲すべて。
   * @returns {Promise<{count:number,queued:number}>} 未計測に戻した曲数と、そのうちジョブを積めた曲数。
   */
  remeasureUndetectedBpm(soundHash = null) {
    return remeasureUndetectedBpm({ repository: this.repository, redis: this.redis, soundHash });
  }

  /**
   * 1つの音声ファイルを読み込み、曲・アーティスト・アルバムを DB へ保存し、音量解析キューへ投入します。
   * @param {string} filePath 登録対象の音声ファイルパス。
   * @param {string|null} [soundHashOverride=null] 既存曲更新時に使用する sound_hash。未指定時はファイルパスから生成します。
   * @returns {Promise<{action:'inserted'|'updated',sound:Record<string,unknown>}|null>} 保存の種別と保存後の曲レコード。対応拡張子でない場合は null。
   */
  async registerFile(filePath, soundHashOverride = null) {
    if (!SOUND_EXTENSIONS.test(filePath)) {
      return null;
    }

    let soundMetadata;
    try {
      soundMetadata = await this.metadataReader(filePath);
    } catch (error) {
      throw new RegistrationFailure('Could not read audio metadata.', error);
    }
    const soundHash = soundHashOverride || sha1(filePath);
    // Persist the retry intent before saving the sound, so a crash before Redis enqueue is recoverable.
    try {
      await this.failureStore?.record(1, filePath, 'Registration awaiting audio analysis queue.');
    } catch (error) {
      throw new FailureHistoryUnavailableError(error);
    }
    /** @type {{action:'inserted'|'updated',sound:Record<string,unknown>}} */
    let soundUpsertResult;
    let existingSoundRecord;
    let soundRecordToSave;
    try {
      existingSoundRecord = await this.repository.findSoundByHash(soundHash);
      soundRecordToSave = await this.buildSoundRecord(filePath, soundHash, soundMetadata, existingSoundRecord);
      soundUpsertResult = await this.repository.upsertSound(soundRecordToSave);
    } catch (error) {
      throw new RegistrationFailure('Could not save sound information.', error);
    }
    this.notifyDataChanged();
    // タグの変更でアーティストが変わった曲は、前のアーティストの歌の高さから外れるため集計し直す。
    await refreshPreviousArtistVocalPitch(this.repository, existingSoundRecord?.artist_id, soundRecordToSave.artist_id);
    try {
      await this.redis.enqueueAudioProcessing({ file_path: filePath, hash: soundHash });
    } catch (error) {
      throw new RegistrationFailure('Sound saved, but audio analysis could not be queued.', error);
    }
    await this.failureStore?.resolve(1, filePath);
    return soundUpsertResult;
  }

  /**
   * 正規化済みメタデータと既存曲情報から sound_data 保存用レコードを作成します。
   * @param {string} filePath 登録対象ファイルパス。
   * @param {string} soundHash 保存する sound_hash。
   * @param {{title:string|false,artist:string|false,album:string|false,genre:string|false,lyrics:string|false,track:string|false,year:string|false,picture?:{data?:Buffer,mime?:string|null,length?:number|null}|null}} soundMetadata 正規化済みタグ情報。
   * @param {{play_count?:number,loudness_target?:number}|null|undefined} existingSoundRecord 既存登録済み曲。再登録時に再生回数と音量解析値を引き継ぎます。
   * @returns {Promise<Record<string, unknown>>} sound_link へ保存する曲レコード。
   */
  async buildSoundRecord(filePath, soundHash, soundMetadata, existingSoundRecord) {
    const soundRecord = {
      sound_hash: soundHash,
      add_time: formatDateTime(this.clock()),
      title: soundMetadata.title || path.basename(filePath),
      genre: soundMetadata.genre === false ? '' : soundMetadata.genre,
      lyrics: soundMetadata.lyrics === false ? null : soundMetadata.lyrics,
      album_hash: null,
      album_title: null,
      artist_id: null,
      artist_name: null,
      track_no: soundMetadata.track === false ? null : soundMetadata.track,
      play_count: existingSoundRecord?.play_count ?? 0,
      data_link: filePath,
      loudness_target: existingSoundRecord?.loudness_target ?? 0,
    };

    if (soundMetadata.artist) {
      const artist = await this.findOrCreateArtist(soundMetadata.artist);
      soundRecord.artist_id = artist.artist_id;
      soundRecord.artist_name = artist.artist_name;
    }

    if (soundMetadata.album) {
      const album = await this.findOrCreateAlbum(soundMetadata.album, soundRecord.artist_id, soundMetadata, filePath);
      soundRecord.album_hash = album.album_key;
      soundRecord.album_title = album.title;
    } else if (soundMetadata.album === false) {
      soundRecord.album_hash = '';
    }

    return soundRecord;
  }

  /**
   * アーティスト名から既存アーティストを取得し、無ければ新規作成します。
   * @param {string} artistName 登録または検索するアーティスト名。
   * @returns {Promise<{artist_id:string,artist_name:string}>} 登録済みまたは新規作成したアーティスト。
   */
  async findOrCreateArtist(artistName) {
    const existing = await this.repository.findArtistByName(artistName);
    if (existing) {
      return existing;
    }
    return this.repository.insertArtist({
      artist_id: sha1(artistName),
      artist_name: artistName,
    });
  }

  /**
   * アルバム名と、アルバムアーティスト・曲のアーティスト・画像・フォルダの情報から同一アルバムを探し、無ければ作成します（#468）。
   * 探し方は findExistingAlbum を参照してください。年が同じというだけではまとめません。
   * @param {string} albumTitle 登録または検索するアルバム名。
   * @param {string|null} artistId 曲のアーティストの artist_id。タグが無い場合は null。
   * @param {{albumArtist?:string|false,year?:string|false,picture?:{data?:Buffer,mime?:string|null,length?:number|null}|null}} metadata 正規化済みタグ情報。
   * @param {string|null} [filePath=null] 登録する音源のパス。画像もアーティストも決め手にならない時、同じフォルダの曲を探すのに使います。
   * @returns {Promise<Record<string, unknown>>} 登録済みまたは新規作成したアルバム。
   */
  async findOrCreateAlbum(albumTitle, artistId, metadata, filePath = null) {
    const albumId = sha1(albumTitle);
    const albumKey = newAlbumKey(albumTitle, albumId, artistId, albumArtistMatchKey(metadata.albumArtist), filePath);
    const album = await this.findExistingAlbum(albumTitle, albumKey, artistId, metadata, filePath);
    return album ?? this.repository.insertAlbum({
      album_key: albumKey,
      album_id: albumId,
      title: albumTitle,
      artist_id: artistId,
      album_artist: metadata.albumArtist || null,
      album_art: metadata.picture?.data ?? null,
      art_mime: metadata.picture?.mime ?? null,
      art_length: metadata.picture?.length ?? null,
      year: metadata.year || null,
    });
  }

  /**
   * 同名のアルバムの中から、今回登録する音源のアルバムを次の順に探します（#468）。
   * 1. アルバムアーティストが同じアルバム（候補の並びに左右されないよう、先に全候補から探す）
   * 2. albumMatch が SAME の候補（曲のアーティストか画像が同じ）
   * 3. albumMatch が UNDECIDED で、どちらかに画像が無い候補のうち、同じフォルダの直下に曲があるもの
   *    （画像の無いコンピレーションなど。両方に画像があって違うと分かっている時は、同じフォルダでも別のアルバム）
   * 4. 新しく作る album_key と同じ album_key の候補（album_artist を保存できなかった DB では 1 で見つからないが、
   *    album_key が同じならアルバム名もアルバムアーティストも同じ）
   * @param {string} albumTitle アルバム名。
   * @param {string} albumKey 見つからない時に新しく作る album_key。
   * @param {string|null} artistId 曲のアーティストの artist_id。
   * @param {{albumArtist?:string|false,picture?:{data?:Buffer,mime?:string|null,length?:number|null}|null}} metadata 正規化済みタグ情報。
   * @param {string|null} filePath 登録する音源のパス。
   * @returns {Promise<Record<string, unknown>|null>} 見つかったアルバム。無ければ null。
   */
  async findExistingAlbum(albumTitle, albumKey, artistId, metadata, filePath) {
    const existing = await this.repository.findAlbumByTitle(albumTitle);
    const albumArtistKey = albumArtistMatchKey(metadata.albumArtist);
    if (albumArtistKey) {
      const sameAlbumArtist = existing.find((album) => albumArtistMatchKey(album.album_artist) === albumArtistKey);
      if (sameAlbumArtist) {
        return sameAlbumArtist;
      }
    }
    const context = { artistId, metadata };
    const undecided = [];
    for (const album of existing) {
      const match = albumMatch(album, context);
      if (match === ALBUM_MATCH.SAME) {
        return album;
      }
      if (match === ALBUM_MATCH.UNDECIDED) {
        undecided.push(album);
      }
    }
    const folder = filePath ? soundFolder(filePath) : null;
    if (folder && this.repository.albumHasSoundInFolder) {
      // 両方に画像があれば、albumMatch で同じではないと分かっている（画像が違う）ので、フォルダでまとめない。
      const lacksArtworkToCompare = (candidate) => !candidate.album_art || !metadata.picture?.data;
      for (const album of undecided.filter(lacksArtworkToCompare)) {
        if (await this.repository.albumHasSoundInFolder(album.album_key, folder)) {
          return album;
        }
      }
    }
    return existing.find((album) => album.album_key === albumKey) ?? null;
  }
}

/** albumMatch の判定結果。 */
const ALBUM_MATCH = Object.freeze({
  SAME: 'same',
  DIFFERENT: 'different',
  UNDECIDED: 'undecided',
});

/**
 * アルバムアーティストを比べるための値にします。タグの表記ゆれで分かれないよう、前後の空白を除いて小文字にします。
 * DB のアーティスト名の検索（照合順序で大文字と小文字を区別しない）と扱いを揃えるためです。
 * @param {string|false|null|undefined} albumArtist アルバムアーティストのタグ、または album_artist 列の値。
 * @returns {string|null} 比べるための値。空なら null。
 */
function albumArtistMatchKey(albumArtist) {
  const key = typeof albumArtist === 'string' ? albumArtist.trim().toLowerCase() : '';
  return key || null;
}

/**
 * 新しく作るアルバムの album_key を作ります。
 * 曲のアーティストが同じでもアルバムアーティストが違えば別のアルバムになるため、アルバムアーティストがあればそれを使います。
 * 既存のアルバムの album_key（アルバム名と曲のアーティスト）とは重ならないよう、アルバムアーティストには接頭辞を付けます。
 * @param {string} albumTitle アルバム名。
 * @param {string} albumId アルバム名の sha1。
 * @param {string|null} artistId 曲のアーティストの artist_id。
 * @param {string|null} albumArtistKey albumArtistMatchKey で比べる形にしたアルバムアーティスト。
 * @param {string|null} filePath 最初に登録する音源のパス。アーティストの無いアルバムを、同じ時刻に作っても重ならないようにします。
 * @returns {string} album_key。
 */
function newAlbumKey(albumTitle, albumId, artistId, albumArtistKey, filePath) {
  if (albumArtistKey) {
    return `${albumId}${sha1(`album-artist:${albumArtistKey}`)}`;
  }
  return artistId ? `${albumId}${artistId}` : `${albumId}${sha1(`${albumTitle}:${filePath ?? ''}:${Date.now()}`)}`;
}

/**
 * 既存アルバムが今回登録する音源のアルバムかどうかを、タグと画像から判定します（#468）。
 * - 両方にアルバムアーティストがあれば、それが同じなら SAME、違えば DIFFERENT（大文字と小文字、前後の空白は区別しない）。
 * - そうでなければ、曲のアーティストが同じ（どちらも未設定の場合は除く）か、画像が同じなら SAME。
 * - それ以外は UNDECIDED（フォルダで判断する）。年が同じというだけではまとめません。
 * @param {{artist_id:string|null,album_artist?:string|null,album_art?:Buffer,art_length?:number|null,art_mime?:string|null}} album DB から取得した同名アルバム候補。
 * @param {{artistId:string|null,metadata:{albumArtist?:string|false,picture?:{data?:Buffer,mime?:string|null,length?:number|null}|null}}} context 今回登録する音源のアーティスト ID とメタデータ。
 * @returns {'same'|'different'|'undecided'} ALBUM_MATCH のいずれか。
 */
function albumMatch(album, { artistId, metadata }) {
  const incoming = albumArtistMatchKey(metadata.albumArtist);
  const stored = albumArtistMatchKey(album.album_artist);
  if (incoming && stored) {
    return incoming === stored ? ALBUM_MATCH.SAME : ALBUM_MATCH.DIFFERENT;
  }
  if (artistId && album.artist_id === artistId) {
    return ALBUM_MATCH.SAME;
  }
  if (hasSameArtwork(album, metadata.picture)) {
    return ALBUM_MATCH.SAME;
  }
  return ALBUM_MATCH.UNDECIDED;
}

/**
 * 音源ファイルの入っているフォルダを、data_link と同じ区切り（/）で返します。
 * @param {string} filePath 音源ファイルのパス。
 * @returns {string} フォルダのパス。
 */
function soundFolder(filePath) {
  return path.posix.dirname(String(filePath).replaceAll('\\', '/'));
}

/**
 * 既存アルバム画像と今回のタグ画像が同じ画像か判定します。
 * @param {{album_art?:Buffer,art_length?:number|null,art_mime?:string|null}} album DB に保存済みのアルバム画像情報。
 * @param {{data?:Buffer,mime?:string|null,length?:number|null}|null|undefined} picture 今回読み込んだタグ画像。
 * @returns {boolean} サイズ、MIME、SHA-256 が矛盾なく一致する場合は true。
 */
function hasSameArtwork(album, picture) {
  if (!picture || !album.album_art) {
    return false;
  }
  if (album.art_length !== null && picture.length !== null && Number(album.art_length) !== Number(picture.length)) {
    return false;
  }
  if (album.art_mime && picture.mime && album.art_mime !== picture.mime) {
    return false;
  }
  return sha256(album.album_art) === sha256(picture.data);
}

/**
 * 値の SHA-256 ハッシュを16進文字列で作成します。
 * @param {string|Buffer|Uint8Array} value ハッシュ化する値。
 * @returns {string} SHA-256 の16進文字列。
 */
function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/**
 * 音楽ディレクトリから登録対象の音源ファイル一覧を取得します。
 * @param {string} rootDirectory 走査を開始するディレクトリ。
 * @param {string[]} [exclusionPaths=[]] 除外対象を表す正規表現文字列。
 * @returns {Promise<string[]>} 登録対象拡張子に一致した音源ファイルパス一覧。
 */
async function listSoundFiles(rootDirectory, exclusionPaths = []) {
  const result = [];
  await walk(rootDirectory, result, exclusionPaths.map((pattern) => new RegExp(pattern)));
  return result;
}

/**
 * ディレクトリを再帰走査し、音源ファイルを result に追加します。
 * @param {string} directory 現在走査しているディレクトリ。
 * @param {string[]} result 見つかった音源ファイルパスを蓄積する配列。
 * @param {RegExp[]} exclusionPatterns 除外判定に使う正規表現配列。
 * @returns {Promise<void>} 走査完了後に解決します。
 */
async function walk(directory, result, exclusionPatterns) {
  if (directory.includes('RECYCLE.BIN') || exclusionPatterns.some((pattern) => pattern.test(directory))) {
    return;
  }
  const entries = await fs.readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const base = directory.replaceAll('\\', '/').replace(/\/$/, '');
    const fullPath = `${base}/${entry.name}`;
    if (entry.isDirectory()) {
      await walk(fullPath, result, exclusionPatterns);
    } else if (entry.isFile() && SOUND_EXTENSIONS.test(fullPath)) {
      result.push(fullPath);
    }
  }
}

/**
 * Date を DB の日時文字列 `YYYY-MM-DD HH:mm:ss` へ変換します。
 * @param {Date} date 変換する日時。
 * @returns {string} DB保存用の日時文字列。
 */
function formatDateTime(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export {
  SOUND_EXTENSIONS,
  SoundRegistrar,
  formatDateTime,
  ALBUM_MATCH,
  albumArtistMatchKey,
  albumMatch,
  hasSameArtwork,
  soundFolder,
  listSoundFiles,
};
