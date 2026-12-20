import assert from 'node:assert/strict';
import {
  DatabaseConnection,
  databaseCacheNamespace,
  databaseConfigFromForm,
  invalidDatabaseConfig,
  resolveDatabaseConfig,
  sameDatabaseTarget,
} from '../src/db/databaseConnection.js';
import { createApiHandlers } from '../src/api/handlers.js';
import { LockService } from '../src/api/lockService.js';
import { AudioWorker } from '../src/services/audioWorker.js';
import { RegistrationFailureStore } from '../src/db/registrationFailureStore.js';
import { SoundRedis } from '../src/redis/soundRedis.js';
import { PlaylistArtService } from '../src/media/playlistArt.js';
import { MediaService } from '../src/media/mediaService.js';

const ENVIRONMENT = Object.freeze({
  host: 'soundowl-db',
  database: 'sound',
  user: 'root',
  password: 'sound',
  retry: { attempts: 3, delayMs: 1 },
});

/** mysql2 互換の fake driver。作った pool と接続確認の要求を記録する。 */
function fakeDriver({ reachableHosts = ['soundowl-db', 'db.lan'], missingDatabases = [] } = {}) {
  const pools = [];
  const connections = [];
  return {
    pools,
    connections,
    createPool(options) {
      const pool = {
        options,
        ended: false,
        queries: [],
        async query(...args) {
          pool.queries.push(args);
          return [[{ host: options.host }]];
        },
        async execute(...args) {
          pool.queries.push(args);
          return [[]];
        },
        async getConnection() {
          return { release() {} };
        },
        async end() {
          pool.ended = true;
        },
      };
      pools.push(pool);
      return pool;
    },
    async createConnection(options) {
      connections.push(options);
      if (!reachableHosts.includes(options.host)) {
        throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
      }
      if (options.database && missingDatabases.includes(options.database)) {
        throw Object.assign(new Error('Unknown database'), { code: 'ER_BAD_DB_ERROR' });
      }
      const queries = [];
      connections[connections.length - 1].queries = queries;
      return {
        async query(sql) {
          queries.push(sql);
          return [[]];
        },
        async end() {},
      };
    },
  };
}

/** settings.json の fake。書いた値を次の read で返す。 */
function memorySettingsStore(initial = {}) {
  let saved = { ...initial };
  const writes = [];
  return {
    writes,
    async read() {
      return { ...saved };
    },
    async write(values) {
      writes.push(values);
      saved = { ...values };
    },
  };
}

function handlersFor({ database, settingsStore, running = false, onDatabaseChanged, lockService = null }) {
  return createApiHandlers({
    repository: {},
    settingsStore,
    database,
    onDatabaseChanged,
    lockService: lockService || { status: async () => ({ regist_status: running }) },
    soundDirectoryOverride: null,
    defaultSoundDirectory: null,
  });
}

const FORM = Object.freeze({
  db_ip_address: 'db.lan',
  db_name: 'music',
  db_user: 'sound',
  db_pass: 'secret',
  sound_directory: '/music',
});

test('startup uses the environment until the DB fields are saved on the settings page', () => {
  // An existing Docker settings.json still holds the old, unused localhost values.
  assert.deepEqual(
    resolveDatabaseConfig(ENVIRONMENT, { db_ip_address: 'localhost', db_name: 'sound', db_user: 'sound', db_pass: 'sound' }),
    { config: ENVIRONMENT, source: 'environment' },
  );
  assert.deepEqual(resolveDatabaseConfig(ENVIRONMENT, {}), { config: ENVIRONMENT, source: 'environment' });
  assert.deepEqual(
    resolveDatabaseConfig(ENVIRONMENT, { db_ip_address: 'db.lan', db_name: 'music', db_user: 'sound', db_pass: '', db_source: 'settings' }),
    { config: { ...ENVIRONMENT, host: 'db.lan', database: 'music', user: 'sound', password: '' }, source: 'settings' },
  );
  // A saved setting without one of the fields keeps the environment value for that field.
  assert.equal(resolveDatabaseConfig(ENVIRONMENT, { db_ip_address: 'db.lan', db_source: 'settings' }).config.user, 'root');
});

test('form values are read on top of the current connection and validated', () => {
  assert.equal(databaseConfigFromForm({ sound_directory: '/music' }, ENVIRONMENT), null);
  assert.deepEqual(
    databaseConfigFromForm({ db_ip_address: ' db.lan ', db_pass: ' keep spaces ' }, ENVIRONMENT),
    { ...ENVIRONMENT, host: 'db.lan', password: ' keep spaces ' },
  );
  assert.equal(sameDatabaseTarget(ENVIRONMENT, { ...ENVIRONMENT, retry: {} }), true);
  assert.equal(sameDatabaseTarget(ENVIRONMENT, { ...ENVIRONMENT, password: 'other' }), false);
  assert.equal(invalidDatabaseConfig(ENVIRONMENT), null);
  assert.match(invalidDatabaseConfig({ ...ENVIRONMENT, host: '' }), /IP Address/);
  assert.match(invalidDatabaseConfig({ ...ENVIRONMENT, user: '' }), /User/);
  assert.match(invalidDatabaseConfig({ ...ENVIRONMENT, database: 'sound`; DROP' }), /DB Name/);
  assert.match(invalidDatabaseConfig({ ...ENVIRONMENT, database: '' }), /DB Name/);
});

test('get_setting shows the DB values the backend is actually using', async () => {
  const database = new DatabaseConnection({ config: ENVIRONMENT, source: 'environment', driver: fakeDriver() });
  const settingsStore = memorySettingsStore({ db_ip_address: 'localhost', db_name: 'sound', db_user: 'sound', db_pass: 'sound', sound_directory: '/music' });
  const body = (await handlersFor({ database, settingsStore }).getSetting()).body;
  assert.equal(body.db_ip_address, 'soundowl-db');
  assert.equal(body.db_user, 'root');
  assert.equal(body.db_pass, 'sound');
  assert.equal(body.db_source, 'environment');
  assert.equal(body.sound_directory, '/music');
});

test('saving new DB values checks the connection, saves them and switches the running pool', async () => {
  const driver = fakeDriver();
  const database = new DatabaseConnection({ config: ENVIRONMENT, source: 'environment', driver, retiredPoolCloseDelayMs: 0 });
  const settingsStore = memorySettingsStore();
  let maintained = 0;
  const handlers = handlersFor({ database, settingsStore, onDatabaseChanged: async () => { maintained += 1; } });

  const response = await handlers.updateSetting({ form: { ...FORM, db_source: 'environment' } });
  assert.equal(response.status, 200);
  assert.equal(response.body, '');
  assert.equal(driver.connections[0].host, 'db.lan');
  assert.equal(driver.connections[0].database, 'music');
  assert.deepEqual(settingsStore.writes[0], { ...FORM, db_source: 'settings' });
  assert.equal(maintained, 1);
  // Repositories hold database.pool, so the next query goes to the new DB without rebuilding them.
  assert.deepEqual(await database.pool.query('SELECT 1'), [[{ host: 'db.lan' }]]);
  assert.equal(driver.pools.length, 2);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(driver.pools[0].ended, true);
  assert.equal((await handlers.getSetting()).body.db_source, 'settings');

  // Saving the same DB values again (for example to change the Sound Directory) keeps the saved DB settings.
  await handlers.updateSetting({ form: { ...FORM, sound_directory: '/other' } });
  assert.deepEqual(settingsStore.writes[1], { ...FORM, sound_directory: '/other', db_source: 'settings' });
  assert.equal(driver.pools.length, 2);
  assert.equal(driver.connections.length, 1);
});

test('a DB that cannot be reached is not saved and the current connection stays', async () => {
  const driver = fakeDriver();
  const database = new DatabaseConnection({ config: ENVIRONMENT, source: 'environment', driver });
  const settingsStore = memorySettingsStore();
  const response = await handlersFor({ database, settingsStore }).updateSetting({ form: { ...FORM, db_ip_address: 'gone.lan' } });
  assert.equal(response.status, 400);
  assert.equal(response.body.status, 'error');
  assert.match(response.body.detail, /nothing was saved.*ECONNREFUSED/);
  assert.equal(settingsStore.writes.length, 0);
  assert.equal(driver.pools.length, 1);
  assert.equal(database.settings().db_ip_address, 'soundowl-db');
});

test('invalid values and a running registration are refused before connecting', async () => {
  const driver = fakeDriver();
  const database = new DatabaseConnection({ config: ENVIRONMENT, source: 'environment', driver });
  const settingsStore = memorySettingsStore();
  const invalid = await handlersFor({ database, settingsStore }).updateSetting({ form: { ...FORM, db_name: 'bad name' } });
  assert.equal(invalid.status, 400);
  const running = await handlersFor({ database, settingsStore, running: true }).updateSetting({ form: FORM });
  assert.equal(running.status, 409);
  assert.equal(driver.connections.length, 0);
  assert.equal(settingsStore.writes.length, 0);
});

test('values unchanged from the environment are saved without taking over the DB settings', async () => {
  const driver = fakeDriver();
  const database = new DatabaseConnection({ config: ENVIRONMENT, source: 'environment', driver });
  const settingsStore = memorySettingsStore();
  await handlersFor({ database, settingsStore }).updateSetting({
    form: { db_ip_address: 'soundowl-db', db_name: 'sound', db_user: 'root', db_pass: 'sound', db_source: 'settings', sound_directory: '/music' },
  });
  // db_source sent by a client is ignored, so the environment stays in charge until the DB values change.
  assert.deepEqual(settingsStore.writes[0], { db_ip_address: 'soundowl-db', db_name: 'sound', db_user: 'root', db_pass: 'sound', sound_directory: '/music' });
  assert.equal(driver.connections.length, 0);
});

test('a missing database is accepted before setup and created by ensureDatabaseExists', async () => {
  const driver = fakeDriver({ missingDatabases: ['music'] });
  const database = new DatabaseConnection({ config: ENVIRONMENT, source: 'environment', driver });
  assert.deepEqual(await database.verify({ ...ENVIRONMENT, host: 'db.lan', database: 'music' }), { databaseExists: false });
  const response = await handlersFor({ database, settingsStore: memorySettingsStore() }).updateSetting({ form: FORM });
  assert.equal(response.status, 200);
  await database.ensureDatabaseExists();
  const created = driver.connections.at(-1);
  assert.equal(created.database, undefined);
  assert.deepEqual(created.queries, ['CREATE DATABASE IF NOT EXISTS `music` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci']);
});

test('maintenance failure after switching does not undo the saved DB settings', async () => {
  const database = new DatabaseConnection({ config: ENVIRONMENT, source: 'environment', driver: fakeDriver() });
  const settingsStore = memorySettingsStore();
  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args);
  try {
    const response = await handlersFor({
      database,
      settingsStore,
      onDatabaseChanged: async () => { throw new Error('sound_play_history is missing'); },
    }).updateSetting({ form: FORM });
    assert.equal(response.status, 200);
  } finally {
    console.error = original;
  }
  assert.equal(database.settings().db_source, 'settings');
  assert.equal(errors.length, 1);
});

test('close ends the current pool and pools waiting to be closed', async () => {
  const driver = fakeDriver();
  const database = new DatabaseConnection({ config: ENVIRONMENT, source: 'environment', driver, retiredPoolCloseDelayMs: 60000 });
  database.switchTo({ ...ENVIRONMENT, host: 'db.lan' }, 'settings');
  await database.close();
  assert.deepEqual(driver.pools.map((pool) => pool.ended), [true, true]);
});

test('saving one unrelated field keeps all saved DB fields for the next restart', async () => {
  const database = new DatabaseConnection({
    config: { ...ENVIRONMENT, host: 'db.lan', database: 'music', user: 'sound', password: 'secret' },
    source: 'settings',
    driver: fakeDriver(),
  });
  const settingsStore = memorySettingsStore();
  await handlersFor({ database, settingsStore }).updateSetting({ form: { sound_directory: '/other' } });
  assert.deepEqual(settingsStore.writes[0], {
    sound_directory: '/other',
    db_ip_address: 'db.lan',
    db_name: 'music',
    db_user: 'sound',
    db_pass: 'secret',
    db_source: 'settings',
  });
  assert.deepEqual(resolveDatabaseConfig(ENVIRONMENT, settingsStore.writes[0]).config, database.config);
});

test('a DB switch waits for running DB work and keeps new registration and analysis out until it ends', async () => {
  const lockService = new LockService();
  const driver = fakeDriver();
  const database = new DatabaseConnection({ config: ENVIRONMENT, source: 'environment', driver, retiredPoolCloseDelayMs: 0 });
  const settingsStore = memorySettingsStore();
  const handlers = createApiHandlers({ repository: {}, settingsStore, database, lockService });
  let pops = 0;
  const worker = new AudioWorker({
    redis: { popAudioProcessing: async () => { pops += 1; return null; } },
    repository: {},
    analyzeLoudness: async () => ({}),
    lockService,
  });

  // An analysis job claimed before the switch keeps the switch waiting.
  const leaveRunningJob = lockService.enterDatabaseWork();
  const saving = handlers.updateSetting({ form: FORM });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(lockService.databaseSwitching, true);
  assert.equal(driver.connections.length, 0, 'the new DB is not even checked while the job still uses the old DB');

  // Nothing new starts during the switch.
  assert.equal((await handlers.soundRegist({ query: {} })).status, 409);
  assert.deepEqual(await worker.processOne(), { status: 'idle' });
  assert.equal(pops, 0);

  leaveRunningJob();
  assert.equal((await saving).status, 200);
  assert.equal(lockService.databaseSwitching, false);
  assert.equal(database.settings().db_ip_address, 'db.lan');
  assert.deepEqual(await worker.processOne(), { status: 'idle' });
  assert.equal(pops, 1);
  assert.equal(lockService.databaseWorkCount, 0);
});

test('a DB switch gives up when DB work does not finish in time', async () => {
  const lockService = new LockService();
  lockService.waitForDatabaseWork = async () => false;
  const driver = fakeDriver();
  const database = new DatabaseConnection({ config: ENVIRONMENT, source: 'environment', driver });
  const settingsStore = memorySettingsStore();
  const response = await createApiHandlers({ repository: {}, settingsStore, database, lockService }).updateSetting({ form: FORM });
  assert.equal(response.status, 409);
  assert.equal(driver.connections.length, 0);
  assert.equal(settingsStore.writes.length, 0);
  assert.equal(lockService.databaseSwitching, false);
});

test('a DB switch is refused while registration is running and ends the switch', async () => {
  const lockService = new LockService();
  const release = lockService.beginStep1();
  const database = new DatabaseConnection({ config: ENVIRONMENT, source: 'environment', driver: fakeDriver() });
  const response = await createApiHandlers({ repository: {}, settingsStore: memorySettingsStore(), database, lockService }).updateSetting({ form: FORM });
  release();
  assert.equal(response.status, 409);
  assert.equal(lockService.databaseSwitching, false);
});

test('lock service waits for DB work with a time limit', async () => {
  const lockService = new LockService();
  const leave = lockService.enterDatabaseWork();
  leave();
  leave();
  assert.equal(lockService.databaseWorkCount, 0);
  lockService.enterDatabaseWork();
  assert.equal(await lockService.waitForDatabaseWork({ timeoutMs: 20, intervalMs: 5 }), false);
  const endSwitch = lockService.beginDatabaseSwitch();
  assert.equal(lockService.beginDatabaseSwitch(), null);
  assert.equal(lockService.enterDatabaseWork(), null);
  endSwitch();
  assert.notEqual(lockService.enterDatabaseWork(), null);
});

test('failure history prepares its table again after a DB switch', async () => {
  const queries = [];
  const store = new RegistrationFailureStore({
    async query(sql) {
      queries.push(sql);
      if (sql.includes('information_schema') || sql.includes('INFORMATION_SCHEMA')) {
        return [[{ charsetName: 'utf8mb4' }, { charsetName: 'utf8mb4' }]];
      }
      return [[]];
    },
  });
  await store.ensureTable();
  await store.ensureTable();
  const prepared = queries.filter((sql) => sql.includes('CREATE TABLE')).length;
  store.reset();
  await store.ensureTable();
  assert.equal(queries.filter((sql) => sql.includes('CREATE TABLE')).length, prepared + 1);
});

test('setup checks and rebuilds one DB: it waits for a switch and a switch waits for it', async () => {
  const lockService = new LockService();
  const driver = fakeDriver();
  const database = new DatabaseConnection({ config: ENVIRONMENT, source: 'environment', driver, retiredPoolCloseDelayMs: 0 });
  let finishCreate;
  const created = [];
  const schemaService = {
    hasData: async () => false,
    create: () => new Promise((resolve) => {
      created.push(database.settings().db_ip_address);
      finishCreate = resolve;
    }),
  };
  const handlers = createApiHandlers({ repository: {}, settingsStore: memorySettingsStore(), database, lockService, schemaService });

  const setup = handlers.setupDatabaseTable({ method: 'POST', form: {} });
  await new Promise((resolve) => setTimeout(resolve, 5));
  const saving = handlers.updateSetting({ form: FORM });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(driver.connections.length, 0, 'the switch waits until setup has finished on the DB it checked');
  finishCreate();
  assert.deepEqual((await setup).body, { status: 'success' });
  assert.equal((await saving).status, 200);
  assert.deepEqual(created, ['soundowl-db']);

  const endSwitch = lockService.beginDatabaseSwitch();
  const refused = await handlers.setupDatabaseTable({ method: 'POST', form: { confirm_rebuild: '1' } });
  endSwitch();
  assert.equal(refused.status, 409);
  assert.deepEqual(created, ['soundowl-db']);
});

test('analysis jobs still queued for the current DB keep the DB from being switched', async () => {
  const lockService = new LockService();
  const driver = fakeDriver();
  const database = new DatabaseConnection({ config: ENVIRONMENT, source: 'environment', driver });
  const settingsStore = memorySettingsStore();
  const response = await createApiHandlers({
    repository: {},
    settingsStore,
    database,
    lockService,
    countPendingAnalysis: async () => 12,
  }).updateSetting({ form: FORM });
  assert.equal(response.status, 409);
  assert.match(response.body.detail, /12 sounds are still waiting for analysis/);
  assert.equal(driver.connections.length, 0);
  assert.equal(settingsStore.writes.length, 0);
  assert.equal(lockService.databaseSwitching, false);
});

test('a new user or password for the same DB is saved even while analysis jobs are queued', async () => {
  // A wrong password makes the worker requeue its jobs, so the queue cannot drain until the password is fixed.
  const lockService = new LockService();
  const driver = fakeDriver();
  const database = new DatabaseConnection({ config: ENVIRONMENT, source: 'environment', driver });
  const settingsStore = memorySettingsStore();
  let counted = 0;
  const response = await createApiHandlers({
    repository: {},
    settingsStore,
    database,
    lockService,
    countPendingAnalysis: async () => {
      counted += 1;
      return 3;
    },
  }).updateSetting({ form: { db_ip_address: 'soundowl-db', db_name: 'sound', db_user: 'sound', db_pass: 'fixed' } });
  assert.equal(response.status, 200);
  assert.equal(counted, 0);
  assert.equal(driver.connections.length, 1);
  assert.equal(database.config.user, 'sound');
  assert.equal(database.config.password, 'fixed');
  assert.equal(settingsStore.writes.at(-1).db_source, 'settings');
  assert.equal(lockService.databaseSwitching, false);
});

test('SoundRedis counts queued and claimed analysis jobs', async () => {
  const commands = [];
  const redis = new SoundRedis({
    async sendCommand(args) {
      commands.push(args);
      return args[1] === 'queue:audio-processing' ? 3 : 1;
    },
  });
  assert.equal(await redis.countAudioProcessing(), 4);
  assert.deepEqual(commands, [['LLEN', 'queue:audio-processing'], ['LLEN', 'queue:audio-processing:processing']]);
});

test('settings saves run one at a time, so an overlapping save cannot leave the old DB fields behind', async () => {
  const driver = fakeDriver();
  const database = new DatabaseConnection({ config: ENVIRONMENT, source: 'environment', driver, retiredPoolCloseDelayMs: 0 });
  let saved = {};
  const order = [];
  const settingsStore = {
    async read() { return { ...saved }; },
    async write(values) {
      order.push(values.db_ip_address);
      // The first write is slow, as a disk write can be.
      await new Promise((resolve) => setTimeout(resolve, order.length === 1 ? 30 : 0));
      saved = { ...values };
    },
  };
  const handlers = handlersFor({ database, settingsStore });
  const [switched, unrelated] = await Promise.all([
    handlers.updateSetting({ form: FORM }),
    // A page opened before the switch posts only an unrelated field.
    handlers.updateSetting({ form: { sound_directory: '/other' } }),
  ]);
  assert.equal(switched.status, 200);
  assert.equal(unrelated.status, 200);
  assert.deepEqual(order, ['db.lan', 'db.lan']);
  assert.deepEqual(resolveDatabaseConfig(ENVIRONMENT, saved).config, database.config);
  assert.equal(saved.sound_directory, '/other');

  // A failed save does not block the next one.
  const failing = handlersFor({ database, settingsStore: { read: async () => ({}), write: async () => { throw new Error('disk full'); } } });
  await assert.rejects(failing.updateSetting({ form: { sound_directory: '/x' } }), /disk full/);
  assert.equal((await failing.updateSetting({ form: { ...FORM, db_name: 'bad name' } })).status, 400);
});

test('album art cache keys are separated per DB target', async () => {
  const keys = [];
  const redis = new SoundRedis({
    async setEx(key) { keys.push(key); },
    async get(key) { keys.push(key); return null; },
  });
  await redis.cacheAlbum('album-1', {});
  assert.equal(keys[0], 'album-1');
  const first = databaseCacheNamespace(ENVIRONMENT);
  const other = databaseCacheNamespace({ ...ENVIRONMENT, host: 'db.lan' });
  assert.notEqual(first, other);
  assert.equal(databaseCacheNamespace({ ...ENVIRONMENT, user: 'sound', password: 'x' }), first);
  redis.setCacheNamespace(other);
  await redis.cacheAlbum('album-1', {});
  await redis.getCachedAlbum('album-1');
  assert.deepEqual(keys.slice(1), [`${other}:album-1`, `${other}:album-1`]);
});

test('playlist artwork is read, composed and saved on one DB', async () => {
  const lockService = new LockService();
  let finishCompose;
  const writes = [];
  const service = new PlaylistArtService({
    repository: {
      listPlaylistArtAlbumHashes: async () => [],
      findAlbumByHash: async () => null,
      updatePlaylistArt: async (name) => { writes.push(name); },
    },
    compose: () => new Promise((resolve) => { finishCompose = () => resolve(Buffer.from('png')); }),
    lockService,
  });
  const composing = service.refresh('Morning');
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(lockService.databaseWorkCount, 1, 'a switch waits for the artwork being made');
  finishCompose();
  assert.deepEqual(await composing, Buffer.from('png'));
  assert.equal(lockService.databaseWorkCount, 0);

  const endSwitch = lockService.beginDatabaseSwitch();
  await assert.rejects(service.refresh('Morning'), (error) => error.code === 'DB_SWITCHING');
  endSwitch();
  assert.deepEqual(writes, ['Morning']);
});

test('album art read during a DB switch is cached under the DB it was read from', async () => {
  const keys = [];
  const redis = new SoundRedis({
    async setEx(key) { keys.push(['set', key]); },
    async get(key) { keys.push(['get', key]); return null; },
    async configSet() {},
  });
  redis.configureImageCache = async () => {};
  redis.setCacheNamespace('db-old');
  const media = new MediaService({
    repository: {
      async findAlbumByHash() {
        // The DB is switched while this album is read from the old DB.
        redis.setCacheNamespace('db-new');
        return { album_art: Buffer.from('art'), art_mime: 'image/png' };
      },
    },
    redis,
    blankImagePath: '/dev/null',
  });
  const art = await media.getAlbumArt('album-1');
  assert.equal(art.status, 200);
  assert.deepEqual(keys, [['get', 'db-old:album-1'], ['set', 'db-old:album-1']]);
});

test('a rebuild confirmation only applies to the database it was asked for', async () => {
  const lockService = new LockService();
  const database = new DatabaseConnection({ config: ENVIRONMENT, source: 'environment', driver: fakeDriver(), retiredPoolCloseDelayMs: 0 });
  const created = [];
  const handlers = createApiHandlers({
    repository: {},
    settingsStore: memorySettingsStore(),
    database,
    lockService,
    schemaService: {
      hasData: async () => true,
      create: async () => { created.push(database.settings().db_ip_address); },
    },
  });
  const asked = (await handlers.setupDatabaseTable({ method: 'POST', form: {} })).body;
  assert.equal(asked.status, 'confirm_required');
  assert.equal(asked.database_id, databaseCacheNamespace(ENVIRONMENT));

  // Another tab switches the DB while the confirmation dialog is open.
  assert.equal((await handlers.updateSetting({ form: FORM })).status, 200);
  const stale = (await handlers.setupDatabaseTable({ method: 'POST', form: { confirm_rebuild: '1', confirm_database: asked.database_id } })).body;
  assert.equal(stale.status, 'confirm_required');
  assert.equal(stale.database_id, databaseCacheNamespace(database.config));
  assert.equal((await handlers.setupDatabaseTable({ method: 'POST', form: { confirm_rebuild: '1' } })).body.status, 'confirm_required');
  assert.deepEqual(created, []);

  const rebuilt = (await handlers.setupDatabaseTable({ method: 'POST', form: { confirm_rebuild: '1', confirm_database: stale.database_id } })).body;
  assert.deepEqual(rebuilt, { status: 'success' });
  assert.deepEqual(created, ['db.lan']);
});

test('album art lookups hold off a DB switch and skip the cache during one', async () => {
  const lockService = new LockService();
  const cacheCalls = [];
  let finishLookup;
  const media = new MediaService({
    repository: {
      findAlbumByHash: () => new Promise((resolve) => { finishLookup = () => resolve({ album_art: Buffer.from('art'), art_mime: 'image/png' }); }),
    },
    redis: {
      configureImageCache: async () => {},
      getCachedAlbum: async (key) => { cacheCalls.push(['get', key]); return null; },
      cacheAlbum: async (key) => { cacheCalls.push(['set', key]); },
    },
    blankImagePath: '/dev/null',
    lockService,
  });
  const lookup = media.getAlbumArt('album-1');
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(lockService.databaseWorkCount, 1);
  finishLookup();
  assert.equal((await lookup).status, 200);
  assert.equal(lockService.databaseWorkCount, 0);

  const endSwitch = lockService.beginDatabaseSwitch();
  const during = media.getAlbumArt('album-1');
  await new Promise((resolve) => setTimeout(resolve, 5));
  finishLookup();
  assert.equal((await during).cacheLoad, false);
  endSwitch();
  assert.deepEqual(cacheCalls, [['get', 'album-1'], ['set', 'album-1']]);
});
