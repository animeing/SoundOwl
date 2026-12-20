import { createHash } from 'node:crypto';
import mysql from 'mysql2/promise';
import { mysqlPoolOptions, waitForMysql } from './mysql.js';

/** 設定画面の DB 欄と、接続設定の項目の対応。 */
const DATABASE_SETTING_KEYS = Object.freeze({
  host: 'db_ip_address',
  database: 'db_name',
  user: 'db_user',
  password: 'db_pass',
});

/** settings.json の DB 欄を接続に使うことを表す db_source の値。 */
const SETTINGS_SOURCE = 'settings';
/** 環境変数（未指定なら既定値）で接続していることを表す db_source の値。 */
const ENVIRONMENT_SOURCE = 'environment';

/** CREATE DATABASE と USE にそのまま埋め込むため、DB名は英数字・_・$・- だけを許す。 */
const DATABASE_NAME_PATTERN = /^[0-9A-Za-z_$-]{1,64}$/;

/**
 * @typedef {import('./mysql.js').MysqlConfig} MysqlConfig
 * @typedef {'settings'|'environment'} DatabaseSource
 */

/**
 * 起動時に使う DB 接続設定を決めます。
 * settings.json の db_source が settings のとき（設定画面の DB 欄を保存したとき）は、DB 欄の値を環境変数より優先します。
 * それ以外は従来どおり環境変数（未指定なら既定値）を使います。Docker の既存環境の settings.json には
 * 接続に使われていなかった localhost などの値が残っているため、保存の印が無い値では接続先を変えません。
 * @param {MysqlConfig} environmentConfig loadConfig が環境変数から作った DB 設定。
 * @param {Record<string, unknown>} [settings={}] settings.json の内容。
 * @returns {{config:MysqlConfig,source:DatabaseSource}} 接続に使う設定とその出どころ。
 */
function resolveDatabaseConfig(environmentConfig, settings = {}) {
  if (settings?.db_source !== SETTINGS_SOURCE) {
    return { config: { ...environmentConfig }, source: ENVIRONMENT_SOURCE };
  }
  const config = { ...environmentConfig };
  for (const [field, key] of Object.entries(DATABASE_SETTING_KEYS)) {
    if (Object.hasOwn(settings, key)) {
      config[field] = String(settings[key] ?? '');
    }
  }
  return { config, source: SETTINGS_SOURCE };
}

/**
 * 設定画面から送られた DB 欄を、現在の接続設定に重ねた接続設定にします。
 * @param {Record<string, unknown>} form update_setting に送られた値。
 * @param {MysqlConfig} current 現在の接続設定。送られなかった欄はこの値を使います。
 * @returns {MysqlConfig|null} DB 欄が1つも送られていなければ null。
 */
function databaseConfigFromForm(form, current) {
  const keys = Object.entries(DATABASE_SETTING_KEYS).filter(([, key]) => Object.hasOwn(form || {}, key));
  if (keys.length === 0) {
    return null;
  }
  const config = { ...current };
  for (const [field, key] of keys) {
    const value = form[key];
    config[field] = String(Array.isArray(value) ? value[0] ?? '' : value ?? '');
  }
  config.host = config.host.trim();
  config.database = config.database.trim();
  config.user = config.user.trim();
  return config;
}

/**
 * 接続設定のうち、設定画面で変えられる4項目が同じか比べます。
 * @param {MysqlConfig} a 比べる設定。
 * @param {MysqlConfig} b 比べる設定。
 * @returns {boolean} ホスト・DB名・ユーザー・パスワードがすべて同じなら true。
 */
function sameDatabaseTarget(a, b) {
  return Object.keys(DATABASE_SETTING_KEYS).every((field) => String(a[field] ?? '') === String(b[field] ?? ''));
}

/**
 * 設定画面の DB 欄の値として受け付けられるか確かめます。
 * @param {MysqlConfig} config 確かめる接続設定。
 * @returns {string|null} 受け付けられない理由。問題が無ければ null。
 */
function invalidDatabaseConfig(config) {
  if (!config.host) {
    return 'Enter the DB IP Address.';
  }
  if (!config.user) {
    return 'Enter the DB User.';
  }
  if (!DATABASE_NAME_PATTERN.test(config.database)) {
    return 'Use only letters, digits, _, $ and - in the DB Name.';
  }
  return null;
}

/**
 * 接続先 DB ごとに Redis の cache を分けるための接頭辞を作ります。
 * データは DB サーバーと DB 名で決まるため、ユーザーとパスワードは含めません。
 * @param {MysqlConfig} config 接続設定。
 * @returns {string} 接続先 DB を表す短い接頭辞。
 */
function databaseCacheNamespace(config) {
  const digest = createHash('sha256').update(`${config.host}\n${config.database}`).digest('hex').slice(0, 16);
  return `db-${digest}`;
}

/**
 * DB の接続先を実行中に差し替えられる接続管理です。
 * repository などには pool を渡します。pool は呼ばれた時点の接続先へ処理を回すため、
 * 設定画面で接続先を変えても、各部品を作り直さずに新しい DB を使えます。
 */
class DatabaseConnection {
  /**
   * @param {{config:MysqlConfig,source:DatabaseSource,driver?:{createPool:Function,createConnection:Function},retiredPoolCloseDelayMs?:number,verifyTimeoutMs?:number}} options
   * 接続設定、その出どころ、テスト用の mysql2 互換 driver、差し替え前の pool を閉じるまでの待ち時間、接続確認の待ち時間。
   */
  constructor({ config, source, driver = mysql, retiredPoolCloseDelayMs = 60000, verifyTimeoutMs = 5000 }) {
    this.driver = driver;
    this.config = { ...config };
    this.source = source;
    this.retiredPoolCloseDelayMs = retiredPoolCloseDelayMs;
    this.verifyTimeoutMs = verifyTimeoutMs;
    this.current = driver.createPool(mysqlPoolOptions(this.config));
    this.retiredPools = new Set();
    /** 呼ばれた時点の接続先の pool へ処理を回す、mysql2 Pool 互換の入口。 */
    this.pool = {
      query: (...args) => this.current.query(...args),
      execute: (...args) => this.current.execute(...args),
      getConnection: () => this.current.getConnection(),
    };
  }

  /**
   * 設定画面に表示する、実際に使っている接続先。
   * @returns {{db_ip_address:string,db_name:string,db_user:string,db_pass:string,db_source:DatabaseSource}} get_setting に重ねる値。
   */
  settings() {
    return {
      db_ip_address: String(this.config.host ?? ''),
      db_name: String(this.config.database ?? ''),
      db_user: String(this.config.user ?? ''),
      db_pass: String(this.config.password ?? ''),
      db_source: this.source,
    };
  }

  /**
   * 起動直後の DB 待ち。retry の回数だけ接続を試します。
   * @param {{attempts?:number,delayMs?:number}} [retry] 試行回数と間隔。
   * @returns {Promise<void>} 接続できたら解決し、できなければ最後のエラーで reject します。
   */
  waitUntilReady(retry) {
    return waitForMysql(this.current, retry);
  }

  /**
   * 新しい接続設定で1回だけ接続できるか確かめます。今の接続は変えません。
   * DB がまだ無い場合（初回のセットアップ前）は、サーバーへは接続できたので受け付けます。
   * @param {MysqlConfig} config 確かめる接続設定。
   * @returns {Promise<{databaseExists:boolean}>} DB が既にあれば true。
   * @throws {Error} サーバーへ接続できない、認証に失敗したなどの接続エラー。
   */
  async verify(config) {
    let connection = null;
    try {
      connection = await this.driver.createConnection({
        ...mysqlPoolOptions(config),
        connectTimeout: this.verifyTimeoutMs,
      });
      await connection.query('SELECT 1');
      return { databaseExists: true };
    } catch (error) {
      if (error?.code === 'ER_BAD_DB_ERROR') {
        return { databaseExists: false };
      }
      throw error;
    } finally {
      await connection?.end().catch(() => {});
    }
  }

  /**
   * 以後の処理を新しい接続先へ切り替えます。
   * 切替前の pool は、使用中の処理が終わる時間を置いてから閉じます。
   * @param {MysqlConfig} config 新しい接続設定。
   * @param {DatabaseSource} source 新しい接続設定の出どころ。
   * @returns {void}
   */
  switchTo(config, source) {
    const previous = this.current;
    this.current = this.driver.createPool(mysqlPoolOptions(config));
    this.config = { ...config };
    this.source = source;
    this.retiredPools.add(previous);
    const timer = setTimeout(() => {
      this.retiredPools.delete(previous);
      previous.end().catch((error) => console.error('Closing the previous DB pool failed:', error));
    }, this.retiredPoolCloseDelayMs);
    timer.unref?.();
  }

  /**
   * 接続先の DB が無ければ作ります。セットアップでテーブルを作る前に呼びます。
   * DB が無いと pool の接続自体が失敗するため、DB 名を指定しない接続で作ります。
   * @returns {Promise<void>} DB があるか作れたら解決します。
   */
  async ensureDatabaseExists() {
    if (!DATABASE_NAME_PATTERN.test(this.config.database)) {
      throw new Error('The configured DB Name is not usable.');
    }
    const { database: _database, ...serverOptions } = mysqlPoolOptions(this.config);
    const connection = await this.driver.createConnection({ ...serverOptions, connectTimeout: this.verifyTimeoutMs });
    try {
      await connection.query(`CREATE DATABASE IF NOT EXISTS \`${this.config.database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci`);
    } finally {
      await connection.end().catch(() => {});
    }
  }

  /**
   * 使用中と切替待ちの pool をすべて閉じます。
   * @returns {Promise<void>} すべて閉じたら解決します。
   */
  async close() {
    const pools = [this.current, ...this.retiredPools];
    this.retiredPools.clear();
    await Promise.all(pools.map((pool) => pool.end().catch(() => {})));
  }
}

export {
  DATABASE_SETTING_KEYS,
  DatabaseConnection,
  ENVIRONMENT_SOURCE,
  SETTINGS_SOURCE,
  databaseCacheNamespace,
  databaseConfigFromForm,
  invalidDatabaseConfig,
  resolveDatabaseConfig,
  sameDatabaseTarget,
};
