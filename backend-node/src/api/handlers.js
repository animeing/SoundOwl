import fs from 'node:fs/promises';
import path from 'node:path';
import { decompressHash } from '../utils/hash.js';
import { describeInvalidExclusionPatterns, findInvalidExclusionPatterns } from '../services/exclusionPatterns.js';
import { createAllowedOriginHandlers } from './allowedOrigins.js';
import { MAX_IMPULSE_RESPONSE_FILE_BYTES } from './bodyLimits.js';
import { SEARCH_PAGE_SIZE_MAX, parseSearchPage } from './searchPaging.js';
import { parseHistoryCursor } from './historyCursor.js';
import { parsePreviousSoundHash } from './previousSoundHash.js';
import { countUndetectedBpmSounds, summarizeRegistrationFailures } from './statusSummary.js';
import {
  SETTINGS_SOURCE,
  databaseCacheNamespace,
  databaseConfigFromForm,
  invalidDatabaseConfig,
  sameDatabaseTarget,
} from '../db/databaseConnection.js';

/**
 * @typedef {Object} ApiResponse
 * @property {number} status HTTP status。
 * @property {Object.<string,string|number>} headers HTTP headers。
 * @property {unknown} body JSON化する値、Buffer、文字列、またはnull。
 */

/** sound_link.sound_hash の形（ファイルパスの SHA-1 を16進40桁で表したもの）。 */
const SOUND_HASH_PATTERN = /^[0-9a-f]{40}$/;

/**
 * API handler群を作成する。
 *
 * @param {Object} deps 依存オブジェクト。テストではVitest mockを注入する。
 * @returns {Object.<string, Function>} 各APIのhandler関数。
 */
function createApiHandlers(deps) {
  const {
    repository,
    settingsStore,
    schemaService,
    registrar,
    failureStore,
    mediaService,
    playlistArtService,
    pulseStore,
    fontPath,
    placeholderImagePath,
    equalizerPresetPath,
    soundDirectoryOverride,
    defaultSoundDirectory,
    database,
    onDatabaseChanged,
    countPendingAnalysis,
    onStatusChanged,
  } = deps;

  /**
   * 状態の配信に載る値（件数、再接続の設定、失敗の記録など）を変えた後に呼ぶ。WebSocket は値が変わった時だけ送るため、
   * 定期配信に頼らずここで知らせる。通知の失敗は API の結果に影響させない。
   * @returns {void}
   */
  function notifyStatusChanged() {
    try {
      onStatusChanged?.();
    } catch (error) {
      console.error('Status change notification failed:', error);
    }
  }

  /** 設定の保存を直列にするための、直前の保存の完了。 */
  let settingsWrites = Promise.resolve();

  /**
   * 設定を保存する。DB 欄が今の接続先と違うときは、新しい値で接続できることを確かめてから保存し、
   * 以後の処理をその DB へ切り替える。接続できない値は保存せず、今の接続のまま 400 を返す。
   * @param {{form?:Record<string, unknown>}} request API request DTO。
   * @returns {Promise<ApiResponse>} 成功時は空文字、失敗時は status と detail を持つ JSON。
   */
  async function saveSettings({ form = {} } = {}) {
    // 正規表現として使えない除外パスがあれば、DB の切替を含めて何も保存せず、番号を示して400を返す。
    const invalidExclusions = findInvalidExclusionPatterns(normalizeExclusionPaths(form.exclusionPaths));
    if (invalidExclusions.length > 0) {
      return invalidExclusionResponse(invalidExclusions);
    }
    const values = { ...form };
    // 接続に使うかどうかの印はバックエンドだけが付ける。送られた値で接続確認を飛ばさせない。
    delete values.db_source;
    if (!database) {
      await settingsStore.write(values);
      return text('');
    }
    const current = database.settings();
    const requested = databaseConfigFromForm(form, database.config);
    if (!requested || sameDatabaseTarget(requested, database.config)) {
      if (current.db_source === SETTINGS_SOURCE) {
        // 再起動後も同じ接続先を使うよう、一部の項目だけ送られた場合も接続中の DB 欄をすべて残す。
        Object.assign(values, databaseFields(database.config), { db_source: SETTINGS_SOURCE });
      }
      await settingsStore.write(values);
      return text('');
    }
    const invalid = invalidDatabaseConfig(requested);
    if (invalid) {
      return json({ status: 'error', detail: invalid }, 400);
    }
    const lockService = deps.lockService;
    // 切替中は新しい登録・解析を始めさせない。確認の後に始まった処理が2つの DB にまたがらないよう、先に切替を宣言する。
    const endSwitch = lockService?.beginDatabaseSwitch ? lockService.beginDatabaseSwitch() : () => {};
    if (!endSwitch) {
      return json({ status: 'error', detail: 'The DB settings are already being changed. Try again in a moment.' }, 409);
    }
    try {
      const lock = lockService ? await lockService.status() : null;
      if (lock?.regist_status) {
        return json({ status: 'error', detail: 'Sound registration is running. Change the DB settings after it finishes.' }, 409);
      }
      if (lockService?.waitForDatabaseWork && !(await lockService.waitForDatabaseWork())) {
        return json({ status: 'error', detail: 'Sound registration, analysis or setup is still using the DB. Try again in a moment.' }, 409);
      }
      // 解析待ちのジョブは今の DB の曲を指す。切替先で探すと見つからずに捨てられるので、残っている間は切り替えない。
      // 同じ DB のユーザーやパスワードだけを変えるときは、ジョブが指す曲は変わらない。認証に失敗してジョブが戻され続けている
      // 場合もあるので、解析待ちが残っていても正しい資格情報への変更は受け付ける。
      const sameDatabase = requested.host === database.config.host && requested.database === database.config.database;
      const pendingAnalysis = countPendingAnalysis && !sameDatabase ? await countPendingAnalysis() : 0;
      if (pendingAnalysis > 0) {
        return json({
          status: 'error',
          detail: `${pendingAnalysis} sounds are still waiting for analysis on the current DB. Change the DB settings after the analysis finishes.`,
        }, 409);
      }
      try {
        await database.verify(requested);
      } catch (error) {
        return json({
          status: 'error',
          detail: `Could not connect to the DB with the new settings, so nothing was saved. (${error?.code || error?.message || 'unknown error'})`,
        }, 400);
      }
      await settingsStore.write({ ...values, ...databaseFields(requested), db_source: SETTINGS_SOURCE });
      database.switchTo(requested, SETTINGS_SOURCE);
      if (onDatabaseChanged) {
        // 切替後の保守（履歴パーティションなど）の失敗では、保存と切替を取り消さない。
        await Promise.resolve().then(onDatabaseChanged).catch((error) => console.error('DB maintenance after the DB change failed:', error));
      }
      return text('');
    } finally {
      endSwitch();
    }
  }


  return {
    // 送信元の許可一覧の確認・変更（#541）。許可一覧を渡されたときだけ使える。
    ...(deps.allowedOrigins ? createAllowedOriginHandlers(deps.allowedOrigins) : {}),

    async siteStatus() {
      return json(await statusPayload(repository, deps.lockService, true, settingsStore, failureStore));
    },

    async lockStatus() {
      return json(await statusPayload(repository, deps.lockService, false, settingsStore));
    },

    /**
     * 保存設定に、実際に走査する音楽ディレクトリと設定元、実際に接続している DB の値を加えて返す。
     * DB 欄は settings.json の値ではなく接続中の値を返すため、画面に出る値と使われている値が食い違わない。
     * @returns {Promise<ApiResponse>} 保存値と有効値を含む設定応答。
     */
    async getSetting() {
      const settings = await settingsStore.read();
      const resolvedSoundDirectory = resolveSoundDirectory(settings.sound_directory, soundDirectoryOverride, defaultSoundDirectory);
      return json({
        ...settings,
        ...(database ? database.settings() : {}),
        effective_sound_directory: resolvedSoundDirectory.path,
        sound_directory_source: resolvedSoundDirectory.source,
      });
    },

    /**
     * 設定を保存する（saveSettings を参照）。保存は届いた順に1件ずつ行う。
     * @param {{form?:Record<string, unknown>}} request API request DTO。
     * @returns {Promise<ApiResponse>} 成功時は空文字、失敗時は status と detail を持つ JSON。
     */
    updateSetting(request) {
      // DB の切替と別の保存が重なると、後から書いた方が接続先と違う DB 欄を残すため、保存を直列にする。
      const run = settingsWrites.then(() => saveSettings(request)).then((response) => {
        // 再接続の設定や接続先の DB（件数）が変わった可能性があるので、保存できたら状態の配信へ知らせる。
        if (response.status === 200) notifyStatusChanged();
        return response;
      });
      settingsWrites = run.catch(() => {});
      return run;
    },

    /**
     * DB とテーブルを作成する。初期化SQLは既存テーブルを DROP するため、
     * 登録済みのデータがある DB は、画面で確認を受けた要求（confirm_rebuild=1）でだけ作り直す。
     * @param {{method?:string,form?:Record<string, unknown>}} request API request DTO。
     * @returns {Promise<ApiResponse>} 作成結果、または作り直しの確認要求。
     */
    async setupDatabaseTable({ method, form = {} } = {}) {
      if (method !== 'POST') {
        const response = json({ status: 'error', detail: 'Use POST to create the database tables.' }, 405);
        response.headers.allow = 'POST';
        return response;
      }
      // データの有無の確認から作成までを1つの DB で行う。途中で DB が切り替わると、確認していない DB を作り直してしまう。
      const leaveDatabase = deps.lockService?.enterDatabaseWork ? deps.lockService.enterDatabaseWork() : () => {};
      if (!leaveDatabase) {
        return json({ status: 'error', detail: 'The DB settings are being changed. Try again in a moment.' }, 409);
      }
      try {
        // 確認は、確認を求めた DB に対するものだけ受け付ける。確認の間に別の画面から DB を切り替えた場合は、
        // 切替先の DB について改めて確認を求める（確認していない DB を作り直さない）。
        const databaseId = database ? databaseCacheNamespace(database.config) : null;
        const confirmed = String(form.confirm_rebuild ?? '') === '1'
          && (databaseId === null || String(form.confirm_database ?? '') === databaseId);
        if (!confirmed && await schemaService.hasData()) {
          return json({
            status: 'confirm_required',
            detail: 'The database already contains data. Rebuilding deletes all registered sounds, playlists, play history and registration failure history.',
            ...(databaseId === null ? {} : { database_id: databaseId }),
          });
        }
        await schemaService.create();
        // 作り直した DB では件数も失敗の記録も変わるので、状態の配信へ知らせる。
        notifyStatusChanged();
        return json({ status: 'success' });
      } finally {
        leaveDatabase();
      }
    },

    /** Return a bounded page of unresolved Step1/Step2 failures for Settings Detail. */
    async registrationFailures({ query }) {
      const requestedStep = query.step || 'all';
      const requestedLimit = query.limit === undefined ? 25 : Number(query.limit);
      const requestedOffset = query.offset === undefined ? 0 : Number(query.offset);
      if (!['all', 'step1', 'step2'].includes(requestedStep)
        || !Number.isSafeInteger(requestedLimit) || requestedLimit < 0 || requestedLimit > 50
        || !Number.isSafeInteger(requestedOffset) || requestedOffset < 0) {
        return json({ status: 'error', detail: 'Invalid failure list parameters.' }, 400);
      }
      try {
        return json(await failureStore.list({
          step: requestedStep === 'all' ? null : Number(requestedStep.slice(-1)),
          limit: requestedLimit,
          offset: requestedOffset,
        }));
      } catch (error) {
        console.error('Could not load registration failures:', error);
        return json({ status: 'error', detail: 'Could not load registration failures.' }, 503);
      }
    },

    /** Return sounds excluded from the Analysis count without labeling them as failures. */
    async unanalysedSounds({ query }) {
      const limit = query.limit === undefined ? 25 : Number(query.limit);
      const offset = query.offset === undefined ? 0 : Number(query.offset);
      const rawSearchTerm = query.search === undefined ? '' : query.search;
      if (!Number.isSafeInteger(limit) || limit < 0 || limit > 50
        || !Number.isSafeInteger(offset) || offset < 0
        || typeof rawSearchTerm !== 'string' || rawSearchTerm.length > 200) {
        return json({ status: 'error', detail: 'Invalid analysis list parameters.' }, 400);
      }
      try {
        return json(await repository.listSoundsWithoutAnalysis({ limit, offset, searchTerm: rawSearchTerm.trim() }));
      } catch (error) {
        console.error('Could not load sounds without analysis:', error);
        return json({ status: 'error', detail: 'Could not load sounds without analysis.' }, 503);
      }
    },

    /** BPM を測ったがテンポを決められなかった（0 の）曲を、設定画面の一覧用に1ページずつ返す。 */
    async undetectedBpmSounds({ query }) {
      const limit = query.limit === undefined ? 25 : Number(query.limit);
      const offset = query.offset === undefined ? 0 : Number(query.offset);
      const rawSearchTerm = query.search === undefined ? '' : query.search;
      if (!Number.isSafeInteger(limit) || limit < 0 || limit > 50
        || !Number.isSafeInteger(offset) || offset < 0
        || typeof rawSearchTerm !== 'string' || rawSearchTerm.length > 200) {
        return json({ status: 'error', detail: 'Invalid BPM list parameters.' }, 400);
      }
      try {
        return json(await repository.listSoundsWithUndetectedBpm({ limit, offset, searchTerm: rawSearchTerm.trim() }));
      } catch (error) {
        console.error('Could not load sounds without a BPM:', error);
        return json({ status: 'error', detail: 'Could not load sounds without a BPM.' }, 503);
      }
    },

    /**
     * BPM が 0 の曲を未計測に戻し、BPM だけを測り直すジョブを積む。hash で1曲、all=1 で 0 の曲すべて。
     * @param {{method?:string,form?:Record<string, unknown>}} request API request DTO。
     * @returns {Promise<ApiResponse>} 未計測に戻した曲数（count）と、ジョブを積めた曲数（queued）。
     */
    async bpmRemeasure({ method, form = {} } = {}) {
      if (method !== 'POST') {
        const response = json({ status: 'error', detail: 'Use POST to re-measure BPM.' }, 405);
        response.headers.allow = 'POST';
        return response;
      }
      const hash = typeof form.hash === 'string' ? form.hash : null;
      const all = form.all === '1';
      if ((hash === null) === !all || (hash !== null && !SOUND_HASH_PATTERN.test(hash))) {
        return json({ status: 'error', detail: 'Send either a sound hash or all=1.' }, 400);
      }
      const leaveDatabase = deps.lockService?.enterDatabaseWork ? deps.lockService.enterDatabaseWork() : () => {};
      if (!leaveDatabase) {
        return json({ status: 'error', detail: 'The DB settings are being changed. Try again in a moment.' }, 409);
      }
      try {
        const result = await registrar.remeasureUndetectedBpm(hash);
        if (hash !== null && result.count === 0) {
          return json({ status: 'error', detail: 'This sound does not have a BPM of 0.' }, 404);
        }
        // 未計測に戻した曲は BPM 0 の数から外れるので、状態の配信へ知らせる。
        if (result.count > 0) notifyStatusChanged();
        return json(result);
      } catch (error) {
        console.error('Could not re-measure BPM:', error);
        return json({ status: 'error', detail: 'Could not re-measure BPM.' }, 503);
      } finally {
        leaveDatabase();
      }
    },

    async soundAddtimeList() {
      return json(await repository.listSoundsByAddTime());
    },

    async playCountList() {
      return json(await repository.listSoundsByPlayCount());
    },

    async soundData({ query }) {
      if (!query.SoundHash) {
        return json([]);
      }
      const hash = decompressHash(decodeURIComponent(query.SoundHash));
      return json(await repository.findSoundDetail(hash) || []);
    },

    /**
     * 検索語に一致する曲を、limit 件ずつのページで返す（#477）。limit を省くと SEARCH_PAGE_SIZE_DEFAULT 件。
     * どの要求も SEARCH_PAGE_SIZE_MAX 件までしか返さないので、一致が多くても1回の応答の大きさが決まる。
     */
    async soundSearch({ form }) {
      if (!Object.hasOwn(form, 'SearchWord')) {
        return json([]);
      }
      const page = parseSearchPage(form);
      if (!page) {
        return json({ status: 'error', detail: `Use a text SearchWord, limit from 1 to ${SEARCH_PAGE_SIZE_MAX} and offset from 0.` }, 400);
      }
      return json(await repository.searchSounds(form.SearchWord, page));
    },

    /**
     * 曲の再生通知を記録する。存在しない曲は404とし、DBの書込み失敗はHTTP層へ伝える。
     * PreviousSoundHash（直前に再生を終えた曲）があれば、その曲の後に続けて再生したことも履歴に残す。
     * @param {{query:Record<string, string>}} request 圧縮済みSoundHashと、任意で圧縮済みPreviousSoundHashを含むリクエスト。
     * @returns {Promise<ApiResponse>} 成功時は空本文、曲がない場合は404。
     */
    async soundPlayed({ query }) {
      if (!query.SoundHash) {
        return json([]);
      }
      const hash = decompressHash(decodeURIComponent(query.SoundHash));
      const previousHash = parsePreviousSoundHash(query.PreviousSoundHash);
      try {
        await repository.incrementPlayCount(hash, new Date(), previousHash);
      } catch (error) {
        if (error.code === 'SOUND_NOT_FOUND') {
          return json({ status: 'error', detail: 'Sound not found.' }, 404);
        }
        throw error;
      }
      return text('');
    },

    /**
     * 指定した曲の再生を終えた後に、続けて再生した曲を回数の多い順に返す。
     * @param {{query:Record<string, string>}} request 圧縮済みSoundHashを含むリクエスト。
     * @returns {Promise<ApiResponse>} 曲情報に next_play_count を足した一覧。SoundHash が無ければ空配列。
     */
    async nextSounds({ query }) {
      if (!query.SoundHash) {
        return json([]);
      }
      return json(await repository.listNextSounds(decompressHash(decodeURIComponent(query.SoundHash))));
    },

    /**
     * 保存値と環境変数から走査先を決め、安全でないパスでは登録を始めない。
     * @param {{query:Record<string,string>}} request 個別更新する曲の hash を指定できるリクエスト。
     * @returns {Promise<ApiResponse>} 登録数、または走査先・除外パスが不正なときの400応答。
     */
    async soundRegist({ query }) {
      const leaveDatabase = deps.lockService?.enterDatabaseWork ? deps.lockService.enterDatabaseWork() : () => {};
      if (!leaveDatabase) {
        return json({ status: 'error', detail: 'The DB settings are being changed. Try again in a moment.' }, 409);
      }
      const release = deps.lockService?.beginStep1 ? deps.lockService.beginStep1() : () => {};
      try {
        if (query.soundhash) {
          const {
            count: registeredSoundCount,
            error: soundRefreshFailure,
          } = await registrar.refreshByHash(decompressHash(decodeURIComponent(query.soundhash)));
          if (soundRefreshFailure) {
            return json({
              status: 'error',
              count: registeredSoundCount,
              failure: soundRefreshFailure,
              detail: `Could not update ${soundRefreshFailure.target}: ${soundRefreshFailure.reason}`,
            }, soundRefreshFailure.code === 'SOUND_NOT_FOUND' ? 404 : 500);
          }
          return json({ count: registeredSoundCount });
        }
        const settings = await settingsStore.read();
        const exclusions = normalizeExclusionPaths(settings.exclusionPaths);
        const invalidExclusions = findInvalidExclusionPatterns(exclusions);
        if (invalidExclusions.length > 0) {
          // 検証を入れる前に保存された値でも、走査の途中で例外にせず直す場所を伝える。
          return invalidExclusionResponse(invalidExclusions);
        }
        const resolvedSoundDirectory = resolveSoundDirectory(settings.sound_directory, soundDirectoryOverride, defaultSoundDirectory);
        if (!resolvedSoundDirectory.path || !path.isAbsolute(resolvedSoundDirectory.path) || isFileSystemRoot(resolvedSoundDirectory.path)) {
          return json({
            status: 'error',
            detail: 'Set an absolute Sound Directory other than the filesystem root inside the backend container.',
          }, 400);
        }
        return json(await registrar.registerDirectory(resolvedSoundDirectory.path, exclusions));
      } finally {
        release();
        leaveDatabase();
      }
    },

    async artistList({ form }) {
      if (!hasRange(form)) {
        return json([]);
      }
      return json(await repository.listArtists(Number(form.start), Number(form.end)));
    },

    async artistSounds({ form }) {
      if (!form.ArtistHash) {
        return json([]);
      }
      return json(await repository.listArtistSounds(decompressHash(form.ArtistHash)));
    },

    async albumList({ form }) {
      if (!hasRange(form)) {
        return json([]);
      }
      return json(await repository.listAlbums(Number(form.start), Number(form.end)));
    },

    async albumSounds({ query }) {
      if (!query.AlbumHash) {
        return json([]);
      }
      return json(await repository.listAlbumSounds(decompressHash(decodeURIComponent(query.AlbumHash))));
    },

    async albumCountList() {
      return json(await repository.listAlbumsByPlayCount());
    },

    /**
     * 再生履歴を新しい順に返す。before_date と before_id があれば、その履歴より古いものから end 件を返す（#587）。
     * 位置が無ければ従来どおり start 件目から end 件を返す。
     * @param {{body:Record<string, unknown>}} request start・end と、続きを取る位置を含む JSON 本文。
     * @returns {Promise<ApiResponse>} 再生履歴の一覧、または位置の形が違うときの 400。
     */
    async historyRangeList({ body }) {
      if (!hasRange(body)) {
        return json([]);
      }
      const { valid, cursor } = parseHistoryCursor(body);
      if (!valid) {
        return json({ status: 'error', detail: 'Give before_date (YYYY-MM-DD HH:MM:SS) and before_id (a whole number) together.' }, 400);
      }
      return json(await repository.listHistory(Number(body.start), Number(body.end), cursor));
    },

    /**
     * プレイリスト操作のAPI応答を作り、作成時の既知のDB制約違反を利用者向けの結果へ変換する。
     * @param {{form:Record<string, unknown>}} request フォームのmethod、名前、曲hashを含むリクエスト。
     * @returns {Promise<ApiResponse>} 操作結果または理由を含むHTTP応答。
     */
    async playlistAction({ form }) {
      switch (form.method) {
        case 'names':
          return json(await repository.listPlaylistSummaries());
        case 'sounds':
          if (!form.name) {
            return json({ status: 'error', detail: 'name is required.' }, 400);
          }
          return json(await repository.listPlaylistSounds(form.name));
        case 'create':
          if (!form.playlist_name || !Array.isArray(form.sounds) || form.sounds.length === 0) {
            return json({ status: 'error', detail: 'Enter a playlist name and add at least one song.' }, 400);
          }
          try {
            await repository.createPlaylist(form.playlist_name, form.sounds.map((hash) => decompressHash(hash)));
          } catch (error) {
            // SQLの詳細は表示せず、利用者が対処できる制約違反だけ公開する。
            if (error.code === 'ER_DUP_ENTRY') {
              return json({ status: 'error', detail: 'This playlist name is already in use. Choose another name.' }, 409);
            }
            if (error.code === 'ER_NO_REFERENCED_ROW_2') {
              return json({ status: 'error', detail: 'A song is no longer available. Refresh the playlist and try again.' }, 422);
            }
            throw error;
          }
          // PHP版と同じく作成時に代表画像を作る。失敗してもプレイリストは使えるため作成は成功として返す。
          try {
            await playlistArtService?.refresh(form.playlist_name);
          } catch (artError) {
            console.error('Playlist art generation failed:', form.playlist_name, artError);
          }
          return json({ status: 'success', detail: 'playlist created.' });
        case 'delete':
          if (!form.name) {
            return json({ status: 'error', detail: 'name is required.' }, 400);
          }
          await repository.deletePlaylist(form.name);
          return text('');
        default:
          return json({ status: 'error', detail: 'method is required.' }, 400);
      }
    },

    async audioPulseDataList() {
      return json(await pulseStore.list());
    },

    async audioPulseDataUpload({ file }) {
      if (!file) {
        return json({ status: 'error', message: 'file upload failed.' });
      }
      // 本文の上限は multipart の区切りの分だけ大きいので、ファイルそのものの大きさはここで確かめる（#544）。
      if (file.buffer?.length > MAX_IMPULSE_RESPONSE_FILE_BYTES) {
        return json({ status: 'error', message: 'pulse file is too large. The limit is 20 MiB.' }, 413);
      }
      return json(await pulseStore.upload(file));
    },

    async audioPulseDataDelete({ form }) {
      if (!form.preset) {
        return json({ status: 'error', message: 'preset is required.' });
      }
      return json(await pulseStore.delete(form.preset));
    },

    /**
     * URL で指定された IR 音声の GET 応答を作ります。
     * 通常ファイルなら音声ストリームを返し、存在しない名前や不正な名前なら空の 404 を返します。
     * @param {{fileName:string}} request URL デコード後の IR ファイル名を含むリクエスト。
     * @returns {Promise<ApiResponse>} 音声または 404 の HTTP 応答。
     */
    async audioPulseFile({ fileName }) {
      const storedImpulseResponse = await pulseStore.read(fileName);
      // no-store: 同名 IR の上書きや、404 の後の新規アップロードを次の取得へ反映するため、応答を保存させません。
      // nosniff: ブラウザーの MIME 形式推測を抑え、指定した音声または 404 の Content-Type で扱わせます。
      const audioResponseHeaders = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
      return storedImpulseResponse
        ? binary(
          { stream: storedImpulseResponse.audioStream },
          storedImpulseResponse.contentType,
          200,
          { ...audioResponseHeaders, 'content-length': storedImpulseResponse.byteLength },
        )
        : binary(null, 'text/plain', 404, audioResponseHeaders);
    },

    async soundEqualizerPreset() {
      return json(JSON.parse(await fs.readFile(equalizerPresetPath, 'utf8')));
    },

    async albumArt({ query }) {
      const result = await mediaService.getAlbumArt(query.media_hash ? decompressHash(decodeURIComponent(query.media_hash)) : null);
      return binary(result.body, result.mime, result.status, result.cacheLoad ? { 'X-Cache-Load': 'True' } : {});
    },

    async playlistArt({ query }) {
      const result = await mediaService.getPlaylistArt(query.playlist);
      return binary(result.body, result.mime, result.status);
    },

    async fontisto() {
      return binary(await fs.readFile(fontPath), 'font/ttf', 200);
    },

    async placeholderImage() {
      return binary(await fs.readFile(placeholderImagePath), 'image/webp', 200);
    },

    async soundStream({ query, headers }) {
      if (!query.media_hash) {
        return binary(null, 'text/plain', 404);
      }
      const hash = decompressHash(decodeURIComponent(query.media_hash));
      if (!/^[0-9a-f]{40}$/i.test(hash)) {
        throw new Error('Invalid media_hash.');
      }
      const result = await mediaService.prepareSoundStream(
        hash,
        headers.range,
      );
      if (result.status === 404) {
        return binary(null, 'text/plain', 404);
      }
      return { status: result.status, headers: result.headers, body: { streamPath: result.path, range: result.range } };
    },
  };
}

/**
 * site/lock status payloadを作成する。
 *
 * @param {Object} repository 件数取得DAO。
 * @param {Object} lockService lock状態取得service。
 * @param {boolean} includeCounts 件数を含めるか。
 * @param {{read:Function}} [settingsStore] WebSocket retry設定取得store。
 * @param {{list:Function}} [failureStore] 登録失敗の記録。件数を含めるときに、失敗の記録の件数と最新の更新時刻を加える。
 * @returns {Promise<Object>} PHP互換status payload。
 */
async function statusPayload(repository, lockService, includeCounts, settingsStore, failureStore) {
  const lock = await lockService.status();
  const payload = {
    regist_status: lock.regist_status,
    regist_status_step1: lock.regist_status_step1,
    regist_status_step2: lock.regist_status_step2,
  };
  if (includeCounts) {
    payload.regist_data_count = {
      sound: await repository.countSounds(),
      artist: await repository.countArtists(),
      album: await repository.countAlbums(),
      analysis_sound: repository.countAnalysisSounds ? await repository.countAnalysisSounds() : 0,
    };
    // 設定画面の BPM 0 の一覧と失敗の記録は、この値が変わった時だけ読み直す。
    if (repository.listSoundsWithUndetectedBpm) {
      payload.regist_data_count.undetected_bpm = await countUndetectedBpmSounds(repository);
    }
    if (failureStore) {
      payload.registration_failures = await summarizeRegistrationFailures(failureStore);
    }
  }
  if (settingsStore) {
    const settings = await settingsStore.read();
    payload.websocket = {
      retry_count: Object.hasOwn(settings, 'websocket_retry_count') ? settings.websocket_retry_count : 0,
      retry_interval: Object.hasOwn(settings, 'websocket_retry_interval') ? settings.websocket_retry_interval : 10000,
    };
  }
  return payload;
}

/**
 * formにrange指定があるか判定する。
 *
 * @param {Object} form POST form。
 * @returns {boolean} start/endが数値ならtrue。
 */
function hasRange(form) {
  return Number.isFinite(Number(form.start))
    && Number.isFinite(Number(form.end))
    && Number(form.start) >= 0
    && Number(form.end) >= 0;
}

/**
 * 環境変数、保存設定、既定値の順に実際の走査先とその出所を決める。
 * @param {string|undefined} savedDirectory 画面から保存したパス。
 * @param {string|null|undefined} overrideDirectory 環境変数で固定したパス。
 * @param {string|null|undefined} defaultDirectory 保存値が空のときの既定パス。
 * @returns {{path:string,source:'environment'|'settings'|'default'|'unconfigured'}} 有効なパスと設定元。
 */
function resolveSoundDirectory(savedDirectory, overrideDirectory, defaultDirectory) {
  const candidates = [
    { path: overrideDirectory, source: 'environment' },
    { path: savedDirectory, source: 'settings' },
    { path: defaultDirectory, source: 'default' },
  ];
  for (const candidate of candidates) {
    if (typeof candidate.path === 'string' && candidate.path.trim()) {
      return { path: candidate.path.trim(), source: candidate.source };
    }
  }
  return { path: '', source: 'unconfigured' };
}

/**
 * 音楽ディレクトリとして誤指定しやすいファイルシステムのルートか判定する。
 * @param {string} directory 走査候補の絶対パス。
 * @returns {boolean} ルート自体の場合はtrue。
 */
function isFileSystemRoot(directory) {
  const resolvedDirectory = path.resolve(directory);
  return resolvedDirectory === path.parse(resolvedDirectory).root;
}

/**
 * 設定値の除外パスを登録処理用の配列へ正規化する。
 *
 * JSON化後の配列形式を正としつつ、旧設定の`|`区切り文字列も読み込み互換として扱う。
 *
 * @param {string|string[]|null|undefined} value 設定ファイルまたはFormData由来の除外パス。
 * @returns {string[]} 空行を取り除いた除外パス配列。
 */
function normalizeExclusionPaths(value) {
  const paths = Array.isArray(value) ? value : String(value || '').split(/[|\r\n]+/);
  return paths
    .filter((item) => item !== null && item !== undefined)
    .map((item) => String(item).trim())
    .filter(Boolean);
}

/**
 * 正規表現として使えない除外パスがあることを、画面での番号とともに400で返す。
 * @param {{position:number,pattern:string}[]} invalid 使えない除外パス（1件以上）。
 * @returns {ApiResponse} status error と説明を持つ400応答。
 */
function invalidExclusionResponse(invalid) {
  return json({
    status: 'error',
    detail: describeInvalidExclusionPatterns(invalid),
    invalidExclusionPaths: invalid,
  }, 400);
}

/**
 * JSON response DTOを作成する。
 *
 * @param {Record<string, any>|Array<any>|string|number|boolean|null} body JSON.stringify 可能なレスポンス本文。
 * @param {number} [status=200] HTTP status。
 * @returns {ApiResponse} response DTO。
 */
/**
 * 接続設定を settings.json の DB 欄の形にします。
 * @param {{host:string,database:string,user:string,password:string}} config 接続設定。
 * @returns {{db_ip_address:string,db_name:string,db_user:string,db_pass:string}} DB 欄の値。
 */
function databaseFields(config) {
  return {
    db_ip_address: String(config.host ?? ''),
    db_name: String(config.database ?? ''),
    db_user: String(config.user ?? ''),
    db_pass: String(config.password ?? ''),
  };
}

function json(body, status = 200) {
  return { status, headers: { 'content-type': 'application/json' }, body };
}

/**
 * text response DTOを作成する。
 *
 * @param {string} body text body。
 * @param {number} [status=200] HTTP status。
 * @returns {ApiResponse} response DTO。
 */
function text(body, status = 200) {
  return { status, headers: { 'content-type': 'text/plain' }, body };
}

/**
 * binary response DTOを作成する。
 *
 * @param {Buffer|null|unknown} body binary body。
 * @param {string} mime content-type。
 * @param {number} [status=200] HTTP status。
 * @param {Object.<string,string>} [headers={}] 追加header。
 * @returns {ApiResponse} response DTO。
 */
function binary(body, mime, status = 200, headers = {}) {
  const responseHeaders = { 'content-type': mime, ...headers };
  if (Buffer.isBuffer(body) || typeof body === 'string') {
    responseHeaders['content-length'] = Buffer.byteLength(body);
  }
  return { status, headers: responseHeaders, body };
}

export {
  binary,
  createApiHandlers,
  hasRange,
  json,
  normalizeExclusionPaths,
  statusPayload,
  text,
};
