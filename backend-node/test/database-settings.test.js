import assert from 'node:assert/strict';
import {
  DatabaseConnection,
  databaseConfigFromForm,
  invalidDatabaseConfig,
  resolveDatabaseConfig,
  sameDatabaseTarget,
} from '../src/db/databaseConnection.js';
import { createApiHandlers } from '../src/api/handlers.js';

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

function handlersFor({ database, settingsStore, running = false, onDatabaseChanged }) {
  return createApiHandlers({
    repository: {},
    settingsStore,
    database,
    onDatabaseChanged,
    lockService: { status: async () => ({ regist_status: running }) },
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
