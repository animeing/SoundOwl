import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSchema, databaseHasData, splitMariaDbSql } from '../src/db/schema.js';

/**
 * getConnection を持つ pool の代わり。pool と借りた接続のそれぞれに流れた SQL と、接続を捨てた回数を記録する。
 * @param {(sql:string)=>void} [onConnectionQuery] 借りた接続で SQL を受けたときに呼ぶ（例外で失敗を作る）。
 */
function poolWithDedicatedConnection(onConnectionQuery = () => {}) {
  const record = { poolCalls: [], connectionCalls: [], borrowed: 0, destroyed: 0 };
  const pool = {
    query: async (sql) => record.poolCalls.push(sql),
    getConnection: async () => {
      record.borrowed += 1;
      return {
        query: async (sql) => {
          record.connectionCalls.push(sql);
          onConnectionQuery(sql);
        },
        destroy: () => { record.destroyed += 1; },
      };
    },
  };
  return { pool, record };
}

test('splitMariaDbSql handles semicolon statements and custom delimiter blocks', () => {
  const statements = splitMariaDbSql(`
-- ignored
CREATE TABLE one (id int);
DELIMITER //
CREATE TRIGGER trg BEFORE DELETE ON one
FOR EACH ROW
BEGIN
  SELECT 1;
END //
DELIMITER ;
/*!50001 CREATE VIEW v AS SELECT * FROM one */;
`);
  assert.equal(statements.length, 3);
  assert.match(statements[1], /CREATE TRIGGER/);
  assert.match(statements[2], /CREATE VIEW/);
});

test('createSchema creates database, uses it, and executes parsed statements in order', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'soundowl-schema-'));
  const schemaPath = path.join(dir, 'schema.sql');
  await fs.writeFile(schemaPath, 'CREATE TABLE t (id int);');
  const { pool, record } = poolWithDedicatedConnection();

  await createSchema(pool, { schemaPath, databaseName: 'sound' });

  assert.deepEqual(record.connectionCalls, [
    'CREATE DATABASE IF NOT EXISTS `sound` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci',
    'USE `sound`',
    'CREATE TABLE t (id int)',
  ]);
});


test('createSchema runs several schema files in the given order, including the retention event file', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'soundowl-schema-'));
  const tables = path.join(dir, 'tables.sql');
  const retention = path.join(dir, 'retention.sql');
  await fs.writeFile(tables, 'CREATE TABLE t (id int);');
  await fs.writeFile(retention, 'DROP PROCEDURE IF EXISTS p;\nDELIMITER //\nCREATE PROCEDURE p()\nBEGIN\n  SELECT 1;\nEND //\nDELIMITER ;\nCREATE EVENT e ON SCHEDULE EVERY 1 DAY DO CALL p();\n');
  const { pool, record } = poolWithDedicatedConnection();
  await createSchema(pool, { schemaPath: [tables, retention], databaseName: 'sound' });
  assert.deepEqual(record.connectionCalls.slice(2), [
    'CREATE TABLE t (id int)',
    'DROP PROCEDURE IF EXISTS p',
    'CREATE PROCEDURE p()\nBEGIN\n  SELECT 1;\nEND',
    'CREATE EVENT e ON SCHEDULE EVERY 1 DAY DO CALL p()',
  ]);
});

test('the shipped retention SQL splits into the expected statements', async () => {
  const sql = await fs.readFile(new URL('../../parts/setup/db/play_history_retention.sql', import.meta.url), 'utf8');
  const statements = splitMariaDbSql(sql);
  assert.deepEqual(statements.map((statement) => statement.split('\n')[0]), [
    'DROP EVENT IF EXISTS manage_partitions_event',
    'DROP PROCEDURE IF EXISTS manage_partitions_and_compact_ids',
    'CREATE OR REPLACE PROCEDURE delete_expired_play_history()',
    'CREATE OR REPLACE EVENT delete_expired_play_history_event',
  ]);
  assert.match(statements[2], /DELETE FROM sound_play_history WHERE play_date < v_cutoff;/);
  assert.ok(statements.every((statement) => !/TRUNCATE/i.test(statement)));
  // DROP してから作ると、作る権限が無いときに動いていた定義だけが消えるため、入れ替えは CREATE OR REPLACE で行う。
  assert.ok(statements.every((statement) => !/^DROP (PROCEDURE|EVENT) IF EXISTS delete_expired_play_history/.test(statement)));
});

test('databaseHasData ignores empty and missing tables and reports the first table with rows', async () => {
  const missing = Object.assign(new Error('missing'), { errno: 1146 });
  const queried = [];
  const db = {
    query: async (sql) => {
      queried.push(sql);
      if (sql.includes('`album`')) throw missing;
      if (sql.includes('`playlist`')) return [[{ 1: 1 }]];
      return [[]];
    },
  };
  assert.equal(await databaseHasData(db), true);
  assert.match(queried.at(-1), /`playlist`/);

  const empty = { query: async (sql) => (sql.includes('`artist`') ? Promise.reject(missing) : [[]]) };
  assert.equal(await databaseHasData(empty), false);

  // 曲を1件も保存できなかった初回登録でも、失敗の履歴はセットアップで消えるので確認の対象にする。
  const failuresOnly = { query: async (sql) => (sql.includes('`registration_failures`') ? [[{ 1: 1 }]] : [[]]) };
  assert.equal(await databaseHasData(failuresOnly), true);

  const broken = { query: async () => Promise.reject(Object.assign(new Error('down'), { errno: 2002 })) };
  await assert.rejects(databaseHasData(broken), /down/);
});

test('createSchema runs every statement on one borrowed connection and discards it afterwards (#583)', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'soundowl-schema-'));
  const schemaPath = path.join(dir, 'schema.sql');
  await fs.writeFile(schemaPath, 'SET FOREIGN_KEY_CHECKS=0;\nCREATE TABLE t (id int);\nSET FOREIGN_KEY_CHECKS=1;');
  const { pool, record } = poolWithDedicatedConnection();

  await createSchema(pool, { schemaPath, databaseName: 'sound' });

  assert.deepEqual(record.poolCalls, []);
  assert.deepEqual(record.connectionCalls, [
    'CREATE DATABASE IF NOT EXISTS `sound` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci',
    'USE `sound`',
    'SET FOREIGN_KEY_CHECKS=0',
    'CREATE TABLE t (id int)',
    'SET FOREIGN_KEY_CHECKS=1',
  ]);
  assert.equal(record.borrowed, 1);
  assert.equal(record.destroyed, 1);
});

test('createSchema discards the borrowed connection when a statement fails midway, so its changed settings never return to the pool (#583)', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'soundowl-schema-'));
  const schemaPath = path.join(dir, 'schema.sql');
  await fs.writeFile(schemaPath, 'SET FOREIGN_KEY_CHECKS=0;\nCREATE VIEW broken AS SELECT 1;\nSET FOREIGN_KEY_CHECKS=1;');
  const denied = Object.assign(new Error('Access denied'), { errno: 1227 });
  const { pool, record } = poolWithDedicatedConnection((sql) => {
    if (sql.startsWith('CREATE VIEW')) {
      throw denied;
    }
  });

  await assert.rejects(createSchema(pool, { schemaPath, databaseName: 'sound' }), denied);

  assert.equal(record.connectionCalls.at(-1), 'CREATE VIEW broken AS SELECT 1');
  assert.ok(!record.connectionCalls.includes('SET FOREIGN_KEY_CHECKS=1'));
  assert.deepEqual(record.poolCalls, []);
  assert.equal(record.destroyed, 1);
});

test('the shipped initial SQL needs only rights on its own database: no account statements and no fixed view definer (#582)', async () => {
  const sql = await fs.readFile(new URL('../../parts/setup/db/soundowl_table_mysql.sql', import.meta.url), 'utf8');
  const statements = splitMariaDbSql(sql);
  assert.ok(statements.every((statement) => !/^\s*(GRANT|REVOKE|FLUSH\s+PRIVILEGES|CREATE\s+USER|ALTER\s+USER|SET\s+PASSWORD)\b/i.test(statement)));
  assert.ok(statements.every((statement) => !/DEFINER\s*=/i.test(statement)));
  assert.ok(statements.some((statement) => /VIEW `v_playlist` AS/.test(statement)));
});

test('splitMariaDbSql skips an empty statement and keeps a last statement without a delimiter', () => {
  assert.deepEqual(splitMariaDbSql('SELECT 1;\n;\nSELECT 2'), ['SELECT 1', 'SELECT 2']);
});
