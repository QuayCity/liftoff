// The runner against a real SQL Server (ported from crates/core/tests/mssql.rs).
// Drops and recreates the databases shop_test and shop_dev on that server.

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { saveProject } from '../src/core/config.ts'
import { LiftoffError, MigrationError } from '../src/core/errors.ts'
import * as runner from '../src/core/runner.ts'
import { SqlServerConn } from '../src/core/sqlserver.ts'
import { batches, sizes, killedRun, limitsAndConditions, lostConnection, referenceRows, project, sql, succeeds, msDatabases, flywayHistory, movedSchemas } from './helpers.ts'

const base = process.env.LIFTOFF_TEST_MSSQL

test('the SQL Server sample project runs and undoes', { skip: !base && 'set LIFTOFF_TEST_MSSQL' }, async () => {
  const { createSample } = await import('../src/core/sample.ts')
  const { Config, saveEnvironment } = await import('../src/core/config.ts')
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  await msDatabases(base!, ['shop_sample'])
  const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lo-mssample-')), 'sample')
  createSample(root, 'sqlserver')
  saveEnvironment(root, 'test', { url: `${base};databaseName=shop_sample`, role: 'test', allow_clean: false, placeholders: {} }, true, false)
  const cfg = Config.load(root)
  const r = await runner.migrate(cfg, 'test')
  assert.deepEqual(r.applied.map((a) => a.script), ['V0001__customers.sql', 'V0002__orders.sql', 'V0003__orders_by_customer.sql', 'R__customer_totals.sql'])
  await runner.undo(cfg, 'test')
  assert.equal((await runner.info(cfg, 'test')).find((i) => i.script === 'V0003__orders_by_customer.sql')?.state, 'pending')
})

test('a batch with several SQL Server errors reports every one of them', { skip: !base && 'set LIFTOFF_TEST_MSSQL' }, async () => {
  const c = await SqlServerConn.open('master', { url: `${base};databaseName=master`, role: 'test', allow_clean: false, placeholders: {} })
  try {
    await assert.rejects(c.batch('SELECT 1 FROM no_such_table_a;\nSELEC 2;\nCREATE TABLE #t (id int);\nCREATE VIEW v AS SELECT 1 AS a;'), (e: unknown) => {
      const m = e instanceof Error ? e.message : ''
      assert.match(m, /must be the first statement in a query batch/, m)
      assert.match(m, /\(error 111, line 4\)/, m)
      return true
    })
  } finally {
    await c.close()
  }
})

test('the runner on SQL Server', { skip: !base && 'set LIFTOFF_TEST_MSSQL' }, async () => {
  await msDatabases(base!, ['shop_test', 'shop_dev'])
  const p = project('sqlserver', [
    ['test', `${base};databaseName=shop_test`, 'test'],
    ['dev', `${base};databaseName=shop_dev`, 'dev', { allow_clean: true }],
  ])
  const first = p.cfg()
  assert.equal(first.project.engine, 'sqlserver')
  assert.deepEqual(first.project.schemas, ['dbo'])
  saveProject(p.dir, { ...first.project, placeholders: { app_role: 'shop_app' } })
  const cfg = p.cfg()
  const state = async (env: string, script: string) => (await runner.info(cfg, env)).find((i) => i.script === script)?.state

  // 1. GO batches, a procedure, a repeated batch, a placeholder, a repeatable; three runs at once.
  p.write(
    'V0001__orders.sql',
    'CREATE ROLE ${app_role};\nGO\nCREATE TABLE dbo.orders (id int IDENTITY PRIMARY KEY, note nvarchar(100) NOT NULL);\nGO\n' +
      'CREATE PROCEDURE dbo.add_order @note nvarchar(100) AS\nBEGIN\n  INSERT INTO dbo.orders (note) VALUES (@note);\nEND\nGO\n' +
      "EXEC dbo.add_order N'GO on its own line inside a string\nGO\nstill one string';\nGO 2\n",
  )
  p.write('R__order_view.sql', 'CREATE OR ALTER VIEW dbo.order_notes AS SELECT id, note FROM dbo.orders;\n')
  const runs = await Promise.all([runner.migrate(cfg, 'test'), runner.migrate(cfg, 'test'), runner.migrate(cfg, 'test')])
  assert.equal(runs.reduce((n, r) => n + r.applied.length, 0), 2, 'the application lock let each script run once')
  assert.equal((await runner.migrate(cfg, 'test')).applied.length, 0)
  assert.ok((await runner.info(cfg, 'test')).every((i) => i.state === 'applied'))
  assert.ok(await succeeds(cfg, 'test', "IF (SELECT COUNT(*) FROM dbo.orders) <> 2 THROW 50000, 'GO 2 should insert twice', 1;"))
  assert.ok(await succeeds(cfg, 'test', "IF DATABASE_PRINCIPAL_ID('shop_app') IS NULL THROW 50000, 'placeholder not replaced', 1;"))

  // 2. A failing script rolls back completely (XACT_ABORT) and leaves no history row.
  p.write('V2__broken.sql', 'CREATE TABLE dbo.half_done (id int);\nGO\nINSERT INTO dbo.no_such_table VALUES (1);\n')
  await assert.rejects(runner.migrate(cfg, 'test'), (e: unknown) => e instanceof MigrationError && /no_such_table/.test(e.message) && /error 208/.test(e.message))
  assert.ok(await succeeds(cfg, 'test', "IF OBJECT_ID(N'dbo.half_done') IS NOT NULL THROW 50000, 'not rolled back', 1;"))
  assert.equal(await state('test', 'V2__broken.sql'), 'pending')

  // 3. Fixed, plus a script that cannot run in a transaction.
  p.write('V2__broken.sql', 'CREATE TABLE dbo.half_done (id int);\n')
  p.write('V3__statistics.sql', 'ALTER DATABASE CURRENT SET AUTO_UPDATE_STATISTICS ON;\n')
  const r3 = await runner.migrate(cfg, 'test')
  assert.deepEqual(r3.applied.map((a) => [a.script, a.transactional]), [['V2__broken.sql', true], ['V3__statistics.sql', false]])

  // 4. An edited script is caught and repair realigns it; undo runs the U script.
  p.write('V2__broken.sql', 'CREATE TABLE dbo.half_done (id int, x int);\n')
  await assert.rejects(runner.migrate(cfg, 'test'), /V2__broken.sql changed after it was applied/)
  assert.deepEqual((await runner.repair(cfg, 'test')).realigned, ['V2__broken.sql'])
  await runner.validateEnv(cfg, 'test')
  p.write('V4__total.sql', 'ALTER TABLE dbo.orders ADD total decimal(10, 2) NULL;\n')
  p.write('U4__total.sql', 'ALTER TABLE dbo.orders DROP COLUMN total;\n')
  await runner.migrate(cfg, 'test')
  assert.equal((await runner.undo(cfg, 'test')).script, 'U4__total.sql')
  assert.ok(await succeeds(cfg, 'test', "IF COL_LENGTH('dbo.orders', 'total') IS NOT NULL THROW 50000, 'undo did not run', 1;"))
  assert.equal(await state('test', 'V4__total.sql'), 'pending')

  // 5. The dry run speaks T-SQL.
  const dry = (await runner.migrate(cfg, 'test', { dryRun: true })).dry_run_sql!
  assert.ok(dry.includes('BEGIN TRANSACTION;') && dry.includes('SUSER_SNAME()') && dry.includes('[dbo].[liftoff_schema_history]'), dry)

  // 6. Tables but no history: a baseline is needed first; then only later scripts run.
  await sql(cfg, 'dev', 'CREATE TABLE dbo.legacy (id int PRIMARY KEY); CREATE TABLE dbo.orders (id int IDENTITY PRIMARY KEY, note nvarchar(100) NOT NULL);')
  await assert.rejects(runner.migrate(cfg, 'dev'), (e: unknown) => e instanceof LiftoffError && e.code === 'LIFTOFF_NOT_BASELINED')
  await runner.baseline(cfg, 'dev', '3', 'existing')
  assert.deepEqual((await runner.migrate(cfg, 'dev')).applied.map((a) => a.script), ['V4__total.sql', 'R__order_view.sql'])

  // 7. Clean removes everything, whatever depends on what; the schema stays. Only the activity table
  //    is there again, with the clean in it.
  await sql(
    cfg,
    'dev',
    'CREATE TABLE dbo.customers (id int PRIMARY KEY); ALTER TABLE dbo.legacy ADD customer_id int REFERENCES dbo.customers (id); ' +
      'CREATE TYPE dbo.money_amount FROM decimal(12, 2); CREATE SEQUENCE dbo.invoice_no START WITH 1;',
  )
  await sql(cfg, 'dev', 'CREATE VIEW dbo.legacy_ids WITH SCHEMABINDING AS SELECT id FROM dbo.legacy;')
  await sql(cfg, 'dev', 'CREATE FUNCTION dbo.legacy_count() RETURNS int AS BEGIN RETURN (SELECT COUNT(*) FROM dbo.legacy_ids) END;')
  await assert.rejects(runner.clean(cfg, 'test'), /allow_clean/)
  await runner.clean(cfg, 'dev')
  assert.ok(
    await succeeds(
      cfg,
      'dev',
      "IF EXISTS (SELECT 1 FROM sys.objects WHERE schema_id = SCHEMA_ID('dbo') AND is_ms_shipped = 0 AND parent_object_id = 0 AND name <> 'liftoff_schema_history_activity') " +
        "OR EXISTS (SELECT 1 FROM sys.types WHERE is_user_defined = 1 AND schema_id = SCHEMA_ID('dbo')) THROW 50000, 'clean left objects behind', 1;",
    ),
  )
  assert.equal((await runner.migrate(cfg, 'dev')).applied.length, 5, 'a cleaned database takes every script again')

  // A COMMIT of its own ends LiftOff's transaction: fine when the script works, failed when it does not.
  p.write('V90__own.sql', 'CREATE TABLE dbo.own_a (id int);\nCOMMIT;\nCREATE TABLE dbo.own_b (id int);\n')
  await runner.migrate(cfg, 'test')
  assert.equal(await state('test', 'V90__own.sql'), 'applied')
  p.write('V91__half.sql', 'CREATE TABLE dbo.own_c (id int);\nCOMMIT;\nINSERT INTO dbo.no_such_table VALUES (1);\n')
  await assert.rejects(runner.migrate(cfg, 'test'), /no_such_table/)
  assert.equal(await state('test', 'V91__half.sql'), 'failed')
  assert.ok(await succeeds(cfg, 'test', "IF OBJECT_ID(N'dbo.own_c') IS NULL THROW 50000, 'gone', 1;"))
  await runner.repair(cfg, 'test')
  p.remove('V91__half.sql')
  // One left open outside LiftOff's transaction is rolled back, and the failure recorded.
  p.write('V91__open.sql', 'ALTER DATABASE CURRENT SET AUTO_UPDATE_STATISTICS ON;\nGO\nBEGIN TRAN;\nCREATE TABLE dbo.own_d (id int);\nGO\nINSERT INTO dbo.no_such_table VALUES (1);\n')
  await assert.rejects(runner.migrate(cfg, 'test'), /no_such_table/)
  assert.equal(await state('test', 'V91__open.sql'), 'failed')
  assert.ok(await succeeds(cfg, 'test', "IF OBJECT_ID(N'dbo.own_d') IS NOT NULL THROW 50000, 'kept', 1;"))
  await runner.repair(cfg, 'test')
  p.remove('V91__open.sql')
})

test('SQL Server: SET options, USE and EXECUTE AS do not reach the next script; the lock wait ends', { skip: !base && 'set LIFTOFF_TEST_MSSQL' }, async () => {
  const p = project('sqlserver', [['test', `${base};databaseName=shop_test`, 'test', { allow_clean: true }]])
  const cfg = p.cfg()
  await runner.clean(cfg, 'test')
  // Azure SQL has no USE of another database.
  const other = (await succeeds(cfg, 'test', 'USE master')) ? 'USE master;\n' : ''
  p.write('V1__set.sql', "CREATE TABLE dbo.a (id int);\nGO\nSET XACT_ABORT OFF; SET ANSI_NULLS OFF; SET DATEFORMAT dmy; SET LANGUAGE French; SET LOCK_TIMEOUT 5; SET TRANSACTION ISOLATION LEVEL SERIALIZABLE;\nGO\nIF USER_ID('lo_limited') IS NULL CREATE USER lo_limited WITHOUT LOGIN;\nGO\nEXECUTE AS USER = 'lo_limited';\n")
  p.write(
    'V2__next.sql',
    "IF USER_NAME() = 'lo_limited' OR @@LANGUAGE <> 'us_english' OR @@LOCK_TIMEOUT <> -1 OR (@@OPTIONS & 16384) = 0 OR (@@OPTIONS & 32) = 0 THROW 50000, 'carried over', 1;\nGO\nIF CAST('02/01/2026' AS date) <> '2026-02-01' THROW 50000, 'date format', 1;\nIF (SELECT transaction_isolation_level FROM sys.dm_exec_sessions WHERE session_id = @@SPID) <> 2 THROW 50000, 'isolation', 1;\nGO\n" + other,
  )
  p.write('V3__database.sql', "IF DB_NAME() <> 'shop_test' THROW 50000, 'another database', 1;\n")
  assert.deepEqual((await runner.migrate(cfg, 'test')).applied.map((a) => a.script), ['V1__set.sql', 'V2__next.sql', 'V3__database.sql'])
  const c = await SqlServerConn.open('test', cfg.env('test'))
  const held = await c.lock('dbo', 'liftoff_schema_history', { mode: 'advisory', onWait: () => {}, onTrouble: () => {} })
  try {
    cfg.lockTimeout = 1
    await assert.rejects(runner.repair(cfg, 'test'), (e: unknown) => e instanceof LiftoffError && e.code === 'LIFTOFF_LOCK_TIMEOUT' && /held by sa/.test(e.message))
  } finally {
    await held.release()
    await c.close()
  }
})

test('SQL Server: time limits and conditions', { skip: !base && 'set LIFTOFF_TEST_MSSQL' }, async () => {
  const p = project('sqlserver', [['test', `${base};databaseName=shop_test`, 'test', { allow_clean: true }]])
  await runner.clean(p.cfg(), 'test')
  await limitsAndConditions(p, (s) => `waitfor delay '00:00:${String(s).padStart(2, '0')}'`, ['select cast(1 as bit)', 'select count(*) from sys.objects'], ['select cast(0 as bit)', 'select count(*) from dbo.slow_one', 'select 1 where 1 = 0', 'select null'])
})

test('SQL Server: reference data', { skip: !base && 'set LIFTOFF_TEST_MSSQL' }, async () => {
  await msDatabases(base!, ['ref_dev', 'ref_test', 'ref_scratch'])
  await referenceRows(project('sqlserver', [['dev', `${base};databaseName=ref_dev`, 'dev'], ['test', `${base};databaseName=ref_test`, 'test'], ['scratch', `${base};databaseName=ref_scratch`, 'scratch']]))
})

test('SQL Server: the connection is lost during a script; a file with a byte order mark', { skip: !base && 'set LIFTOFF_TEST_MSSQL' }, async () => {
  await msDatabases(base!, ['lost_test'])
  const p = project('sqlserver', [['test', `${base};databaseName=lost_test`, 'test']])
  await lostConnection(p, "waitfor delay '00:00:20';", () =>
    sql(p.cfg(), 'test', "declare @s varchar(max) = ''; select @s += 'kill ' + cast(session_id as varchar) + ';' from sys.dm_exec_sessions where database_id = db_id() and session_id <> @@spid; exec(@s)"))
  p.write('V4__bom.sql', '\ufeffcreate table bom (id int);\n')
  assert.equal((await runner.migrate(p.cfg(), 'test')).applied.length, 1)
})

test('SQL Server: the process is killed after a script committed by itself', { skip: !base && 'set LIFTOFF_TEST_MSSQL' }, async () => {
  await msDatabases(base!, ['lost_test'])
  await killedRun(project('sqlserver', [['test', `${base};databaseName=lost_test`, 'test']]), "create table half (id int);\ncommit;\nwaitfor delay '00:00:20';\n")
})

test('SQL Server: rules know how big a table is', { skip: !base && 'set LIFTOFF_TEST_MSSQL' }, async () => {
  await msDatabases(base!, ['lost_test'])
  await sizes(project('sqlserver', [['test', `${base};databaseName=lost_test`, 'test']]), '')
})

test('SQL Server: a data change in batches', { skip: !base && 'set LIFTOFF_TEST_MSSQL' }, async () => {
  await msDatabases(base!, ['lost_test'])
  await batches(project('sqlserver', [['test', `${base};databaseName=lost_test`, 'test']]), (set, where) => `update top (10) j set ${set} from dbo.jobs as j where ${where}`, 'delete top (10) from jobs where id >= 0')
})

test('SQL Server: Flyway history', { skip: !base && 'set LIFTOFF_TEST_MSSQL' }, async () => {
  await msDatabases(base!, ['shop_fw'])
  await flywayHistory(project('sqlserver', [['test', `${base};databaseName=shop_fw`, 'test']]))
})

test('SQL Server: a moved project whose scripts make a schema', { skip: !base && 'set LIFTOFF_TEST_MSSQL' }, async () => {
  await msDatabases(base!, ['shop_mv', 'shop_mv_scratch'])
  await movedSchemas('sqlserver', `${base};databaseName=shop_mv`, `${base};databaseName=shop_mv_scratch`)
})
