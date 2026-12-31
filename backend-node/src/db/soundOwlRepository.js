import { SoundCatalogRepository } from './repositories/soundCatalogRepository.js';
import { ArtistRepository } from './repositories/artistRepository.js';
import { AlbumRepository } from './repositories/albumRepository.js';
import { PlaylistRepository } from './repositories/playlistRepository.js';
import { HistoryRepository } from './repositories/historyRepository.js';
import { NextSoundRepository } from './repositories/nextSoundRepository.js';
import { MetricsRepository } from './repositories/metricsRepository.js';

/**
 * @typedef {Record<string, any>} SoundRow
 * sound_link 系の API 応答または登録処理で扱う楽曲レコードです。
 */

/**
 * 楽曲、アーティスト、アルバム、プレイリスト、履歴、集計の各 Repository を束ねる Facade です。
 * API 層や登録処理が複数 Repository の場所を意識しなくて済むように、用途単位のメソッド名で委譲します。
 */
class SoundOwlRepository {
  /**
   * DB クライアントを各 Repository に渡して Facade を初期化します。
   * @param {import('mysql2/promise').Pool} db query と getConnection を持つ mysql2 Pool。
   */
  constructor(db) {
    this.soundCatalog = new SoundCatalogRepository(db);
    this.artist = new ArtistRepository(db);
    this.album = new AlbumRepository(db);
    this.playlist = new PlaylistRepository(db);
    this.history = new HistoryRepository(db);
    this.nextSound = new NextSoundRepository(db);
    this.metrics = new MetricsRepository(db);
  }

  /** @param {string} soundHash 楽曲を一意に識別する sound_hash。 @returns {Promise<SoundRow|null>} 一致した楽曲行。存在しない場合は null。 */
  findSoundByHash(soundHash) { return this.soundCatalog.findSoundByHash(soundHash); }

  /** @param {string} dataLink 音声ファイルの保存パス。 @returns {Promise<SoundRow|null>} 一致した楽曲行。存在しない場合は null。 */
  findSoundByPath(dataLink) { return this.soundCatalog.findSoundByPath(dataLink); }

  /** @param {number} [limit=100] 取得する最大件数。 @returns {Promise<SoundRow[]>} 追加日時の新しい順に整形した楽曲一覧。 */
  listSoundsByAddTime(limit = 100) { return this.soundCatalog.listSoundsByAddTime(limit); }

  /** @param {number} [limit=100] 取得する最大件数。 @returns {Promise<SoundRow[]>} 再生回数の多い順に整形した楽曲一覧。 */
  listSoundsByPlayCount(limit = 100) { return this.soundCatalog.listSoundsByPlayCount(limit); }

  /** @param {string} soundHash 詳細を取得する sound_hash。 @returns {Promise<(SoundRow & {mime:string})|null>} API 応答用に整形した楽曲詳細。存在しない場合は null。 */
  findSoundDetail(soundHash) { return this.soundCatalog.findSoundDetail(soundHash); }

  /** @param {string} word 検索語。曲名、アーティスト名、アルバム名を部分一致検索します。 @param {{limit:number, offset:number}} page 1ページの件数と飛ばす件数。 @returns {Promise<SoundRow[]>} 検索語に一致した楽曲のうち、そのページの分。 */
  searchSounds(word, page) { return this.soundCatalog.searchSounds(word, page); }

  /** @param {string} soundHash 再生済みにする sound_hash。 @param {Date} playedAt 再生日時。 @param {string|null} [previousSoundHash] 直前に再生を終えた曲の sound_hash。 @returns {Promise<void>} 再生回数と履歴を更新し、値は返しません。 */
  incrementPlayCount(soundHash, playedAt, previousSoundHash = null) { return this.soundCatalog.incrementPlayCount(soundHash, playedAt, previousSoundHash); }

  /** @param {SoundRow} sound 登録または更新する楽曲レコード。 @returns {Promise<{action:'inserted'|'updated',sound:SoundRow}>} 追加か更新かと保存後の楽曲情報。 */
  upsertSound(sound) { return this.soundCatalog.upsertSound(sound); }

  /** @param {string} albumHash アルバムを一意に識別する album_hash。 @returns {Promise<SoundRow[]>} アルバム内の楽曲一覧。 */
  listAlbumSounds(albumHash) { return this.soundCatalog.listAlbumSounds(albumHash); }

  /** @param {string} artistHash アーティストを一意に識別する artist_id。 @returns {Promise<SoundRow[]>} アーティストに紐づく楽曲一覧。 */
  listArtistSounds(artistHash) { return this.soundCatalog.listArtistSounds(artistHash); }

  /** @param {string} soundHash 音量解析結果を更新する sound_hash。 @param {number|string|null} loudnessTarget ffmpeg 解析で得た loudness_target。 @returns {Promise<void>} DB を更新し、値は返しません。 */
  updateLoudness(soundHash, loudnessTarget) { return this.soundCatalog.updateLoudness(soundHash, loudnessTarget); }

  /** @param {string} soundHash テンポを更新する sound_hash。 @param {number} bpm 測ったテンポ。テンポを決められなかった曲は 0。 @returns {Promise<void>} DB を更新し、値は返しません。 */
  updateBpm(soundHash, bpm) { return this.soundCatalog.updateBpm(soundHash, bpm); }

  /** @param {string} soundHash 調と歌の高さを更新する sound_hash。 @param {number} musicKey 調の番号。決められなかった曲は -1。 @param {number} vocalPitch 歌の高さ（MIDI の音番号）。決められなかった曲は 0。 @returns {Promise<void>} DB を更新し、値は返しません。 */
  updatePitchFeatures(soundHash, musicKey, vocalPitch) { return this.soundCatalog.updatePitchFeatures(soundHash, musicKey, vocalPitch); }

  /** @param {string} soundHash 音の詰まり具合・勢いの変化・明るさを更新する sound_hash。 @param {number} onsetRate 1秒あたりの打撃音の数。 @param {number} loudnessRange 音量の幅（LU）。 @param {number} brightness 1500 Hz より高い音の割合。決められなかった値は -1。 @returns {Promise<void>} DB を更新し、値は返しません。 */
  updateEnergyFeatures(soundHash, onsetRate, loudnessRange, brightness) { return this.soundCatalog.updateEnergyFeatures(soundHash, onsetRate, loudnessRange, brightness); }

  /** @param {string} artistId 歌の高さを集計し直す artist_id。 @returns {Promise<void>} */
  refreshArtistVocalPitch(artistId) { return this.artist.refreshVocalPitch(artistId); }

  /** @returns {Promise<number>} 曲の歌の高さの中央値と食い違っていたため更新したアーティストの数。 */
  refreshStaleArtistVocalPitches() { return this.artist.refreshStaleVocalPitches(); }

  /** @param {string|null} [soundHash=null] 1曲に絞る sound_hash。 @returns {Promise<Array<{sound_hash:string,data_link:string}>>} BPM が 0 の曲。 */
  findSoundsWithUndetectedBpm(soundHash = null) { return this.soundCatalog.findSoundsWithUndetectedBpm(soundHash); }

  /** @param {string} soundHash BPM を未計測に戻す sound_hash。 @returns {Promise<void>} BPM が 0 の時だけ NULL にします。 */
  clearUndetectedBpm(soundHash) { return this.soundCatalog.clearUndetectedBpm(soundHash); }

  /** @param {string} artistName アーティスト名。 @returns {Promise<Record<string, any>|null>} 一致した artist 行。存在しない場合は null。 */
  findArtistByName(artistName) { return this.artist.findArtistByName(artistName); }

  /** @param {number} start 取得開始位置。 @param {number} end 取得件数。 @returns {Promise<Array<{artist_id:string,artist_name:string,album:{album_key:string,title:string}}>>} アーティスト一覧と代表アルバム。 */
  listArtists(start, end) { return this.artist.listArtists(start, end); }

  /** @param {{artist_id:string,artist_name:string}} artist 登録するアーティスト。 @returns {Promise<{artist_id:string,artist_name:string}>} 登録したアーティスト。 */
  insertArtist(artist) { return this.artist.insertArtist(artist); }

  /** @param {string} title アルバムタイトル。 @returns {Promise<Array<Record<string, any>>>} タイトルが一致した album 行一覧。 */
  findAlbumByTitle(title) { return this.album.findAlbumByTitle(title); }

  /** @param {string} albumKey アルバムの album_key。 @param {string} folder 区切りが / のフォルダ。 @returns {Promise<boolean>} フォルダの直下にアルバムの曲があれば true。 */
  albumHasSoundInFolder(albumKey, folder) { return this.album.albumHasSoundInFolder(albumKey, folder); }

  /** @param {number} start 取得開始位置。 @param {number} end 取得件数。 @returns {Promise<Array<{album_key:string,title:string,artist:{artist_id:string,artist_name:string}}>>} アルバム一覧。 */
  listAlbums(start, end) { return this.album.listAlbums(start, end); }

  /** @param {number} [limit=100] 取得する最大件数。 @returns {Promise<Array<{title:string,albumKey:string}>>} 再生回数順のアルバム一覧。 */
  listAlbumsByPlayCount(limit = 100) { return this.album.listAlbumsByPlayCount(limit); }

  /** @param {string} albumHash アルバムを一意に識別する album_key。 @returns {Promise<Record<string, any>|null>} 一致した album 行。存在しない場合は null。 */
  findAlbumByHash(albumHash) { return this.album.findAlbumByHash(albumHash); }

  /** @param {Record<string, any>} album 登録するアルバム行。 @returns {Promise<Record<string, any>>} 登録したアルバム行。 */
  insertAlbum(album) { return this.album.insertAlbum(album); }

  /** @param {string} playList プレイリスト名。 @returns {Promise<Record<string, any>|null>} playlist_data の行。存在しない場合は null。 */
  findPlaylistData(playList) { return this.playlist.findPlaylistData(playList); }

  /** @returns {Promise<Array<{play_list:string,sound_count:number}>>} 更新日時の新しい順に並んだプレイリスト名と曲数。 */
  listPlaylistSummaries() { return this.playlist.listPlaylistSummaries(); }

  /** @param {string} name プレイリスト名。 @returns {Promise<Array<Record<string, any>>>} 指定プレイリストに含まれる楽曲一覧。 */
  listPlaylistSounds(name) { return this.playlist.listPlaylistSounds(name); }

  /** @param {string} name 作成するプレイリスト名。 @param {string[]} soundHashes 並び順どおりの sound_hash 配列。 @returns {Promise<void>} playlist_data と playlist を登録し、値は返しません。 */
  createPlaylist(name, soundHashes) { return this.playlist.createPlaylist(name, soundHashes); }

  /** @param {string} name プレイリスト名。 @param {number} limit 最大件数。 @returns {Promise<string[]>} 代表画像に使う album_hash を曲順で返します。 */
  listPlaylistArtAlbumHashes(name, limit) { return this.playlist.listPlaylistArtAlbumHashes(name, limit); }

  /** @param {string} name プレイリスト名。 @param {Buffer} art PNG 画像。 @returns {Promise<void>} playlist_data.art を更新します。 */
  updatePlaylistArt(name, art) { return this.playlist.updatePlaylistArt(name, art); }

  /** @param {string} name 削除するプレイリスト名。 @returns {Promise<void>} playlist_data を削除し、値は返しません。 */
  deletePlaylist(name) { return this.playlist.deletePlaylist(name); }

  /** @param {number} start 取得開始位置。 @param {number} end 取得件数。 @returns {Promise<Array<Record<string, any>>>} 再生履歴一覧。 */
  listHistory(start, end, cursor = null) { return this.history.listHistory(start, end, cursor); }

  /** @param {string} soundHash 前の曲の hash。 @returns {Promise<Array<Record<string, any>>>} その曲の後に続けて再生した曲の一覧（回数の多い順）。 */
  listNextSounds(soundHash) { return this.nextSound.listNextSounds(soundHash); }

  /** @returns {Promise<number>} 登録済み楽曲数。 */
  countSounds() { return this.metrics.countSounds(); }

  /** @returns {Promise<number>} 登録済みアーティスト数。 */
  countArtists() { return this.metrics.countArtists(); }

  /** @returns {Promise<number>} 登録済みアルバム数。 */
  countAlbums() { return this.metrics.countAlbums(); }

  /** @returns {Promise<number>} 音量解析済み楽曲数。 */
  countAnalysisSounds() { return this.metrics.countAnalysisSounds(); }

  /** @param {{limit:number,offset:number,searchTerm?:string}} page ページ指定と検索語。 @returns {Promise<{total:number,sounds:Array<{hash:string,title:string,path:string}>,limit:number,offset:number}>} Analysis 件数に含まれない音源。 */
  listSoundsWithoutAnalysis(page) { return this.metrics.listSoundsWithoutAnalysis(page); }

  /** @param {{limit:number,offset:number,searchTerm?:string}} page ページ指定と検索語。 @returns {Promise<{total:number,sounds:Array<{hash:string,title:string,path:string}>,limit:number,offset:number}>} BPM が 0 の音源。 */
  listSoundsWithUndetectedBpm(page) { return this.metrics.listSoundsWithUndetectedBpm(page); }
}

export { SoundOwlRepository };
