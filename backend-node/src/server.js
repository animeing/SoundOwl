import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { DatabaseConnection, databaseCacheNamespace, resolveDatabaseConfig } from './db/databaseConnection.js';
import { ensurePlayHistoryPartitions } from './db/playHistoryPartitions.js';
import { ensurePlayHistoryRetention } from './db/playHistoryRetention.js';
import { ensureSoundLinkAlbumIndex } from './db/soundLinkIndexes.js';
import { ensureQueryIndexes } from './db/queryIndexes.js';
import {
  ensureEnergyFeatureColumns,
  ensureLastPlayDateColumn,
  ensurePitchFeatureColumns,
  ensureSoundLinkBpmColumn,
} from './db/soundLinkColumns.js';
import { ensureAlbumArtistColumn } from './db/albumColumns.js';
import { ensurePreviousSoundColumnAndIndex } from './db/playHistoryColumns.js';
import { createSchema, databaseHasData } from './db/schema.js';
import { SoundOwlRepository } from './db/soundRepository.js';
import { RegistrationFailureStore } from './db/registrationFailureStore.js';
import { createRedisClient } from './redis/soundRedis.js';
import { analyzeLoudness } from './audio/ffmpeg.js';
import { analyzeBpm } from './audio/bpm.js';
import { analyzePitchFeatures } from './audio/pitchFeatures.js';
import { analyzeEnergyFeatures } from './audio/energyFeatures.js';
import { readMetadata } from './audio/metadata.js';
import { SoundRegistrar } from './services/soundRegistrar.js';
import { AudioWorker } from './services/audioWorker.js';
import { MediaService } from './media/mediaService.js';
import { PlaylistArtService } from './media/playlistArt.js';
import { createSettingsStore } from './api/settingsStore.js';
import { createAllowedOrigins } from './api/allowedOrigins.js';
import { PulseStore } from './api/pulseStore.js';
import { LockService } from './api/lockService.js';
import { createApiHandlers } from './api/handlers.js';
import { createHttpServer } from './api/httpServer.js';
import { createStatusWebSocket } from './realtime/statusWebSocket.js';
import { StatusChangeNotifier, createLockChangeHandler } from './realtime/statusChangeNotifier.js';
import { createWorkerLoop } from './runtime/workerLoop.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SCHEMA_SQL_PATH = path.resolve(__dirname, '../../parts/setup/db/soundowl_table_mysql.sql');
const RETENTION_SQL_PATH = path.resolve(__dirname, '../../parts/setup/db/play_history_retention.sql');

/**
 * 起動時の接続先を決めるため settings.json を読みます。ファイルが無い・壊れている場合は環境変数で接続します。
 * @param {{read:()=>Promise<Record<string, unknown>>}} settingsStore 設定ファイルのストア。
 * @returns {Promise<Record<string, unknown>>} 保存済みの設定。読めなければ空。
 */
async function readSavedSettings(settingsStore) {
  try {
    return await settingsStore.read();
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      console.error('Could not read settings.json. Using the DB settings from the environment:', error);
    }
    return {};
  }
}

/**
 * 環境変数から runtime を構築し、HTTP server だけを返します。
 * テストや外部起動コードが WebSocket/Worker を直接扱わず API server だけ必要な場合に使います。
 * @param {NodeJS.ProcessEnv} [env=process.env] process.env 互換の環境変数。
 * @returns {Promise<import('node:http').Server>} API を処理する HTTP server。
 */
async function buildServer(env = process.env) {
  return (await buildRuntime(env)).httpServer;
}
/**
 * HTTP API、WebSocket status broadcaster、Redis worker loop を同じ Node runtime に組み立てる。
 * PHP では常駐 script を分けていた処理も、Node.js 側では同一 process 内の非同期処理として管理する。
 *
 * @param {NodeJS.ProcessEnv} [env=process.env] 環境変数。
 * @returns {Promise<{config:Object,httpServer:import('node:http').Server,websocket:Object|null,workerLoop:Object|null,start:(options?:{port?:number,host?:string})=>Promise<void>,stop:()=>Promise<void>}>} backend runtime。
 */
async function buildRuntime(env = process.env) {
  const config = loadConfig(env);
  const settingsStore = createSettingsStore(config.settingsPath);
  // 設定画面の DB 欄を保存していれば、その値で接続する（Docker でも同じ）。保存していなければ環境変数を使う。
  const database = new DatabaseConnection(resolveDatabaseConfig(config.db, await readSavedSettings(settingsStore)));
  const db = database.pool;
  const maintainDatabase = async () => {
    await ensurePlayHistoryPartitions(db);
    // アルバム一覧の収録アーティスト集計は sound_link を album_hash で絞るため、既存の DB にも索引を足す。
    // 索引は速さのためだけなので、追加に失敗しても保守は止めない。
    await ensureSoundLinkAlbumIndex(db).catch((error) => console.error('sound_link album_hash index maintenance failed:', error));
    // 再生履歴に、直前に再生を終えた曲を残す previous_sound_hash 列とその索引を既存の DB にも足す。
    // 列が足せなくても再生の記録は前の曲なしで続けられるため、保守は止めない（次に再生した曲が記録されないだけ）。
    await ensurePreviousSoundColumnAndIndex(db)
      .catch((error) => console.error('sound_play_history previous_sound_hash column maintenance failed:', error));
    // 新着・アーティストの曲・再生履歴の一覧で使う索引を既存の DB にも足し、playlist の重複した索引を消す（#475）。
    // 変更ごとに失敗を記録して続けるため、ここで起動は止まらない。
    await ensureQueryIndexes(db);
    // 曲のテンポを保存する bpm 列を既存の DB にも足す。既存の曲は NULL（未計測）になり、次の曲登録で測る。
    // 列が足せなくても曲の再生・登録はできるため、保守は止めない（BPM の保存だけが失敗として記録される）。
    await ensureSoundLinkBpmColumn(db).catch((error) => console.error('sound_link bpm column maintenance failed:', error));
    // 曲の調・歌の高さ（sound_link）と、アーティストの歌の高さ（artist）の列を既存の DB にも足す。既存の曲は NULL（未計測）になり、次の曲登録で測る。
    // 列が足せなくても曲の再生・登録はできるため、保守は止めない（調と歌の高さの保存だけが失敗としてログに出る）。
    await ensurePitchFeatureColumns(db).catch((error) => console.error('Pitch feature column maintenance failed:', error));
    // 曲の音の詰まり具合・勢いの変化・明るさの列を既存の DB にも足す。既存の曲は NULL（未計測）になり、次の曲登録で測る。
    // 列が足せなくても曲の再生・登録はできるため、保守は止めない（その保存だけが失敗としてログに出る）。
    await ensureEnergyFeatureColumns(db).catch((error) => console.error('Energy feature column maintenance failed:', error));
    // 曲を最後に再生した日時の列を既存の DB にも足し、足した時だけ残っている再生履歴の最後の日時を入れる。
    // 列が足せなくても再生は記録できるため、保守は止めない（最後に再生した日時が残らないだけ）。
    await ensureLastPlayDateColumn(db).catch((error) => console.error('sound_link last_play_date column maintenance failed:', error));
    // 同名アルバムをアルバムアーティストで分けるため、album に album_artist 列を足す（#468）。既存のアルバムは NULL で始まる。
    // 列が足せなくても曲の登録はできるため、保守は止めない（アルバムアーティストを保存しないだけ）。
    await ensureAlbumArtistColumn(db).catch((error) => console.error('album album_artist column maintenance failed:', error));
    // 1年より古い再生履歴を消す DB のイベントを、既存の DB にも作る（手でコマンドを流さなくてよいように）。
    // 作れなくても再生・登録はできるため、保守は止めない（古い履歴が消えないだけで、理由はログに出る）。
    await ensurePlayHistoryRetention(db, { sqlPath: RETENTION_SQL_PATH })
      .catch((error) => console.error('Play history retention setup failed:', error));
  };
  // DB に接続できない、またはテーブルがまだ無い（セットアップ前）ときも HTTP は起動する。
  // 設定画面で接続先を直したり、セットアップでテーブルを作ったりできるようにするため。
  let databaseReady = false;
  try {
    await database.waitUntilReady(config.db.retry);
    await maintainDatabase();
    databaseReady = true;
  } catch (error) {
    console.error('Could not prepare the DB. Check the DB settings on the settings page, or run the setup:', error);
  }
  const repository = new SoundOwlRepository(db);
  const failureStore = new RegistrationFailureStore(db);
  const redis = await createRedisClient(config.redis);
  // アルバム画像の cache は DB ごとに分け、接続先を切り替えた後に前の DB の画像を返さないようにする。
  redis.setCacheNamespace(databaseCacheNamespace(database.config));
  await redis.recoverAudioProcessing();
  // CORS_ALLOW_ORIGINS に、API から追加した送信元を足して使う（#541）。
  const allowedOrigins = createAllowedOrigins({ envOrigins: config.cors.allowOrigins, filePath: config.allowedOriginsPath });
  await allowedOrigins.load();
  const statusChanges = new StatusChangeNotifier({ minIntervalMs: config.websocket.changeThrottleMs });
  // 登録の開始・終了は画面の登録中表示を待たせないよう即時に送る。
  // Step2 の曲ごとの終了と再開始は間引きにまとめる（createLockChangeHandler を参照）。
  const lockService = new LockService({ onChange: createLockChangeHandler(statusChanges) });
  const registrar = new SoundRegistrar({
    repository,
    redis,
    metadataReader: readMetadata,
    failureStore,
    onDataChanged: () => statusChanges.notifyChanged(),
  });
  const playlistArtService = new PlaylistArtService({ repository, lockService });
  const mediaService = new MediaService({ repository, redis, blankImagePath: config.blankImagePath, playlistArtService, lockService });
  const handlers = createApiHandlers({
    repository,
    settingsStore,
    allowedOrigins,
    schemaService: {
      hasData: () => databaseHasData(db),
      create: async () => {
        await database.ensureDatabaseExists();
        await createSchema(db, {
          schemaPath: SCHEMA_SQL_PATH,
          databaseName: database.config.database,
        });
        // 再生履歴の保持期間（1年）は DB のイベントで管理するため、セットアップではその定義も作る。
        // 起動時と同じ処理で作るので、作れなかったときはセットアップの失敗として理由を返す。
        await ensurePlayHistoryRetention(db, { sqlPath: RETENTION_SQL_PATH });
        await ensurePlayHistoryPartitions(db);
        await failureStore.clearAll();
      },
    },
    registrar,
    failureStore,
    mediaService,
    playlistArtService,
    pulseStore: new PulseStore(path.resolve(__dirname, '../../audio_pulse')),
    lockService,
    fontPath: path.resolve(__dirname, '../assets/fontisto.ttf'),
    placeholderImagePath: config.placeholderImagePath,
    equalizerPresetPath: path.resolve(__dirname, '../assets/sound_equalizer_preset.json'),
    soundDirectoryOverride: config.soundDirectoryOverride,
    defaultSoundDirectory: config.defaultSoundDirectory,
    database,
    countPendingAnalysis: () => redis.countAudioProcessing(),
    // 設定の保存・セットアップ・BPM の測り直しで配信する値が変わる。WebSocket は値が変わった時だけ送る。
    onStatusChanged: () => statusChanges.notifyNow(),
    onDatabaseChanged: async () => {
      // 登録失敗履歴の表は DB ごとに用意するため、切替先で作り直せるようにする。
      failureStore.reset();
      redis.setCacheNamespace(databaseCacheNamespace(database.config));
      await maintainDatabase();
      databaseReady = true;
    },
  });
  const httpServer = createHttpServer(handlers, { cors: allowedOrigins });
  const websocket = config.websocket.enabled ? createStatusWebSocket({
    port: config.websocket.port,
    host: config.websocket.host,
    // HTTP API と同じ送信元の許可一覧で、外部サイトのページからの接続を断る（#543）。
    cors: allowedOrigins,
    statusProvider: () => handlers.siteStatus().then((response) => response.body),
  }) : null;
  if (websocket) {
    statusChanges.subscribe(() => websocket.broadcastStatus());
  }
  const worker = new AudioWorker({
    redis,
    repository,
    analyzeLoudness,
    analyzeBpm,
    analyzePitchFeatures,
    analyzeEnergyFeatures,
    failureStore,
    lockService,
    onDataChanged: () => statusChanges.notifyChanged(),
  });
  let partitionTimer = null;
  let recoveryTimer = null;
  const workerLoop = config.worker.enabled ? createWorkerLoop({
    worker,
    timeoutSeconds: config.worker.timeoutSeconds,
    idleDelayMs: config.worker.idleDelayMs,
    errorDelayMs: config.worker.errorDelayMs,
  }) : null;

  return {
    config,
    httpServer,
    websocket,
    workerLoop,
    start(options = {}) {
      const port = Number(options.port || env.PORT || 3000);
      const host = options.host || env.HOST || '0.0.0.0';
      return new Promise((resolve) => {
        httpServer.listen(port, host, () => {
          if (workerLoop) {
            workerLoop.start();
          }
          partitionTimer = setInterval(() => {
            ensurePlayHistoryPartitions(db).catch((error) => console.error('Play history partition maintenance failed:', error));
          }, 60 * 60 * 1000);
          partitionTimer.unref();
          if (!databaseReady) {
            // 起動時に DB を準備できなかったときは、DB が後から使えるようになるのを短い間隔で待つ。
            recoveryTimer = setInterval(() => {
              maintainDatabase().then(() => {
                databaseReady = true;
                clearInterval(recoveryTimer);
                recoveryTimer = null;
              }).catch(() => {});
            }, 30 * 1000);
            recoveryTimer.unref();
          }
          resolve();
        });
      });
    },
    stop() {
      if (partitionTimer) {
        clearInterval(partitionTimer);
        partitionTimer = null;
      }
      if (recoveryTimer) {
        clearInterval(recoveryTimer);
        recoveryTimer = null;
      }
      if (workerLoop) {
        workerLoop.stop();
      }
      statusChanges.cancelPending();
      const closeHttp = new Promise((resolve, reject) => {
        httpServer.close((error) => (error ? reject(error) : resolve()));
      });
      return Promise.all([closeHttp, websocket ? websocket.stop() : Promise.resolve()]).then(() => {});
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  buildRuntime().then((runtime) => {
    const port = Number(process.env.PORT || 3000);
    const host = process.env.HOST || '0.0.0.0';
    runtime.start({ port, host }).then(() => {
      console.log(`SoundOwl backend-node listening on http://${host}:${port}`);
      if (runtime.websocket) {
        console.log(`SoundOwl backend-node websocket listening on ws://${runtime.config.websocket.host}:${runtime.config.websocket.port}`);
      }
      if (runtime.workerLoop) {
        console.log('SoundOwl backend-node audio worker loop started');
      }
    });
  }).catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

export { buildRuntime, buildServer };
