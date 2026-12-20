import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.js';
import { createMysqlPool } from './db/mysql.js';
import { ensurePlayHistoryPartitions } from './db/playHistoryPartitions.js';
import { ensureSoundLinkAlbumIndex } from './db/soundLinkIndexes.js';
import { ensureSoundLinkBpmColumn } from './db/soundLinkColumns.js';
import { createSchema, databaseHasData } from './db/schema.js';
import { SoundOwlRepository } from './db/soundRepository.js';
import { RegistrationFailureStore } from './db/registrationFailureStore.js';
import { createRedisClient } from './redis/soundRedis.js';
import { analyzeLoudness } from './audio/ffmpeg.js';
import { analyzeBpm } from './audio/bpm.js';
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
  const db = await createMysqlPool(config.db);
  await ensurePlayHistoryPartitions(db);
  // アルバム一覧の収録アーティスト集計は sound_link を album_hash で絞るため、既存の DB にも索引を足す。
  // 索引は速さのためだけなので、追加に失敗しても起動は止めない。
  await ensureSoundLinkAlbumIndex(db).catch((error) => console.error('sound_link album_hash index maintenance failed:', error));
  // 曲のテンポを保存する bpm 列を既存の DB にも足す。既存の曲は NULL（未計測）になり、次の曲登録で測る。
  // 列が足せなくても曲の再生・登録はできるため、起動は止めない（BPM の保存だけが失敗として記録される）。
  await ensureSoundLinkBpmColumn(db).catch((error) => console.error('sound_link bpm column maintenance failed:', error));
  const repository = new SoundOwlRepository(db);
  const failureStore = new RegistrationFailureStore(db);
  const redis = await createRedisClient(config.redis);
  await redis.recoverAudioProcessing();
  const settingsStore = createSettingsStore(config.settingsPath);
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
  const playlistArtService = new PlaylistArtService({ repository });
  const mediaService = new MediaService({ repository, redis, blankImagePath: config.blankImagePath, playlistArtService });
  const handlers = createApiHandlers({
    repository,
    settingsStore,
    allowedOrigins,
    schemaService: {
      hasData: () => databaseHasData(db),
      create: async () => {
        await createSchema(db, {
          // 再生履歴の保持期間（1年）は DB のイベントで管理するため、セットアップではその定義も作る。
          schemaPath: [
            path.resolve(__dirname, '../../parts/setup/db/soundowl_table_mysql.sql'),
            path.resolve(__dirname, '../../parts/setup/db/play_history_retention.sql'),
          ],
          databaseName: config.db.database,
        });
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
  });
  const httpServer = createHttpServer(handlers, { cors: allowedOrigins });
  const websocket = config.websocket.enabled ? createStatusWebSocket({
    port: config.websocket.port,
    host: config.websocket.host,
    intervalMs: config.websocket.intervalMs,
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
    failureStore,
    lockService,
    onDataChanged: () => statusChanges.notifyChanged(),
  });
  let partitionTimer = null;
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
          if (websocket) {
            websocket.start();
          }
          if (workerLoop) {
            workerLoop.start();
          }
          partitionTimer = setInterval(() => {
            ensurePlayHistoryPartitions(db).catch((error) => console.error('Play history partition maintenance failed:', error));
          }, 60 * 60 * 1000);
          partitionTimer.unref();
          resolve();
        });
      });
    },
    stop() {
      if (partitionTimer) {
        clearInterval(partitionTimer);
        partitionTimer = null;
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
