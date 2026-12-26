// liftoff test: plain SQL on every engine, tSQLt, pgTAP, utPLSQL and .NET, against the real frameworks.
//   LIFTOFF_TEST_TSQLT     the folder with tSQLt.class.sql and PrepareServer.sql (with LIFTOFF_TEST_MSSQL)
//   LIFTOFF_TEST_PGTAP     a PostgreSQL server that has the pgtap extension
//   LIFTOFF_TEST_UTPLSQL   an Oracle server with utPLSQL, as LIFTOFF_TEST_ORACLE
//   LIFTOFF_TEST_DOTNET=1  the .NET SDK is here, and may get packages from nuget.org

import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { OracleConn } from '../src/core/oracle.ts'
import { Config, saveEnvironment } from '../src/core/config.ts'
import { createSample } from '../src/core/sample.ts'
import { splitBatches } from '../src/core/migration.ts'
import { MySqlConn } from '../src/core/mysql.ts'
import { PgConn } from '../src/core/postgres.ts'
import * as tests from '../src/core/tests.ts'
import * as diff from '../src/core/diff.ts'
import { msDatabases, project, sql } from './helpers.ts'

const { LIFTOFF_TEST_PG: pg, LIFTOFF_TEST_MSSQL: ms, LIFTOFF_TEST_MYSQL: my, LIFTOFF_TEST_ORACLE: ora, LIFTOFF_TEST_TSQLT: tsqlt, LIFTOFF_TEST_PGTAP: pgtap, LIFTOFF_TEST_UTPLSQL: ut, LIFTOFF_TEST_DOTNET: dotnet } = process.env
type P = ReturnType<typeof project>
const add = (p: P, file: string, text: string) => {
  const f = path.join(p.dir, 'tests', file)
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f, text)
}
const shown = (r: tests.TestReport) => r.tests.map((t) => `${t.class}/${t.test}: ${t.outcome}`)
/** Only nuget.org, whatever feeds this computer has. */
const nuget = (p: P) => fs.writeFileSync(path.join(p.dir, 'nuget.config'), '<configuration><packageSources><clear /><add key="nuget.org" value="https://api.nuget.org/v3/index.json" /></packageSources></configuration>')
const admin = { role: 'prod' as const, allow_clean: false, placeholders: {} }

/** The same plain SQL tests on every engine. `yes`: a query for a condition. */
async function plain(p: P, yes: (condition: string) => string, ddlCommits = false) {
  p.write('V1__orders.sql', 'create table orders (id int not null primary key, amount int not null);\n')
  add(p, 'orders/adds.sql', `insert into orders values (1, 5);\n-- liftoff:expect ${yes('(select count(*) from orders) = 1')}\n`)
  add(p, 'orders/empty.sql', `-- the rows of the test before this one are gone\n-- liftoff:expect ${yes('(select count(*) from orders) = 0')}\n`)
  add(p, 'orders/wrong.sql', `insert into orders values (1, 5);\n-- liftoff:expect ${yes('(select max(amount) from orders) = 5')}\n-- liftoff:expect ${yes('(select max(amount) from orders) = 6')};\n`)
  add(p, 'breaks.sql', 'insert into orders values (1, null);\n')
  if (ddlCommits) add(p, 'ddl.sql', 'create table extra (id int);\n')
  const r = await tests.run(p.cfg(), {})
  assert.deepEqual(shown(r), [
    ...(['tests/breaks: failed'].concat(ddlCommits ? ['tests/ddl: error'] : [])),
    'orders/adds: passed', 'orders/empty: passed', 'orders/wrong: failed',
  ])
  const wrong = r.tests.find((t) => t.test === 'wrong')!
  assert.match(wrong.message!, /expected: .*= 6/)
  assert.deepEqual([wrong.file, wrong.line], ['tests/orders/wrong.sql', 3])
  assert.deepEqual([r.passed, r.failed, r.errors], [2, 2, ddlCommits ? 1 : 0])
  assert.deepEqual(shown(await tests.run(p.cfg(), { class: 'orders', test: 'a*', rebuild: false })), ['orders/adds: passed'])
  assert.deepEqual(shown(await tests.run(p.cfg(), { path: 'orders/empty.sql' })), ['orders/empty: passed'])
}

test('plain SQL tests on SQLite, and only on a scratch database', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-tests-'))
  const p = project('sqlite', [['scratch', `sqlite:${dir}/s.db`, 'scratch'], ['live', `sqlite:${dir}/l.db`, 'prod', { allow_clean: true }]])
  assert.deepEqual((await tests.run(p.cfg(), {})).tests, [], 'no tests is no failure')
  await plain(p, (c) => `select ${c}`)
  await assert.rejects(tests.run(p.cfg(), { scratch: 'live' }), /scratch/)
  assert.ok(!fs.existsSync(`${dir}/l.db`))
})

test('plain SQL tests on PostgreSQL', { skip: !pg && 'set LIFTOFF_TEST_PG' }, () => plain(project('postgresql', [['scratch', `${pg}/shop_scratch`, 'scratch']]), (c) => `select ${c}`))

test('plain SQL tests on MySQL', { skip: !my && 'set LIFTOFF_TEST_MYSQL' }, async () => {
  const c = await MySqlConn.open('admin', { url: `${my}/mysql`, ...admin })
  await c.batch('DROP DATABASE IF EXISTS lo_tests; CREATE DATABASE lo_tests')
  await c.close()
  await plain(project('mysql', [['scratch', `${my}/lo_tests`, 'scratch']]), (x) => `select ${x}`, true)
})

const oracleUser = async (server: string, user: string, grants = '') => {
  const c = await OracleConn.open('admin', { url: server, ...admin })
  await c.batch(`BEGIN EXECUTE IMMEDIATE 'DROP USER ${user} CASCADE'; EXCEPTION WHEN OTHERS THEN IF SQLCODE != -1918 THEN RAISE; END IF; END;\n/\nCREATE USER ${user} IDENTIFIED BY Liftoff_2026 QUOTA UNLIMITED ON users; GRANT CREATE SESSION, CREATE TABLE, CREATE VIEW, CREATE PROCEDURE${grants} TO ${user};`)
  await c.close()
  return project('oracle', [['scratch', server.replace(/\/\/[^@/]*@/, '//'), 'scratch', { user, password: 'Liftoff_2026' }]])
}

test('plain SQL tests on Oracle', { skip: !ora && 'set LIFTOFF_TEST_ORACLE' }, async () => plain(await oracleUser(ora!, 'lo_tests'), (c) => `select case when ${c} then 1 else 0 end from dual`, true))

test('plain SQL tests on SQL Server', { skip: !ms && 'set LIFTOFF_TEST_MSSQL' }, async () => {
  await msDatabases(ms!, ['lo_tests'])
  await plain(project('sqlserver', [['scratch', `${ms};databaseName=lo_tests`, 'scratch']]), (c) => `select case when ${c} then 1 else 0 end`)
})

test('tSQLt: checks, install, classes over more files, run one, and nothing of it in a comparison', { skip: !(ms && tsqlt) && 'set LIFTOFF_TEST_MSSQL and LIFTOFF_TEST_TSQLT' }, async () => {
  await msDatabases(ms!, ['lo_tsqlt', 'lo_tsqlt_dev'])
  const p = project('sqlserver', [['scratch', `${ms};databaseName=lo_tsqlt`, 'scratch'], ['dev', `${ms};databaseName=lo_tsqlt_dev`, 'dev']])
  p.write('V1__orders.sql', `create table dbo.orders (id int not null primary key, amount int not null);
GO
create function dbo.total() returns int as begin return (select sum(amount) from dbo.orders) end
GO
`)
  add(p, 'orders/class.sql', `EXEC tSQLt.NewTestClass 'Orders';
GO
CREATE PROCEDURE Orders.SetUp AS EXEC tSQLt.FakeTable 'dbo.orders';
GO
CREATE PROCEDURE Orders.[test total adds up]
AS
BEGIN
  INSERT INTO dbo.orders (amount) VALUES (2), (3);
  DECLARE @t int = dbo.total();
  EXEC tSQLt.AssertEquals 5, @t;
END;
GO
`)
  // As SQL Prompt and others save them: a file per test, without the class.
  add(p, 'orders/one more.sql', "CREATE PROCEDURE [Orders].[test wrong's total]\nAS\n  EXEC tSQLt.AssertEquals 1, 2;\nGO\n")
  add(p, 'Lines/lines.sql', "CREATE PROCEDURE Lines.[test skipped] AS EXEC tSQLt.Fail 'no';\nGO\n--[@tSQLt:SkipTest]('later')\nCREATE OR ALTER PROCEDURE Lines.[test left out] AS EXEC tSQLt.Fail 'no';\nGO\nCREATE PROCEDURE Lines.[test breaks] AS SELECT 1/0;\nGO\n")

  let c = await tests.check(p.cfg(), {})
  assert.match(c.find((x) => !x.ok)!.fix!, /\[test\]\ntsqlt = /, 'where its install script is')
  let r = await tests.run(p.cfg(), {})
  assert.ok(r.blocked && r.tests.length === 0)

  fs.appendFileSync(path.join(p.dir, 'liftoff.toml'), `\n[test]\ntsqlt = '${path.join(tsqlt!, 'tSQLt.class.sql')}'\n`)
  c = await tests.check(p.cfg(), {})
  if (c.some((x) => !x.ok)) {
    assert.match(c.find((x) => !x.ok)!.fix!, /--prepare-server/)
    await tests.prepareServer(p.cfg(), {})
    c = await tests.check(p.cfg(), {})
  }
  assert.deepEqual(c.filter((x) => !x.ok), [])

  r = await tests.run(p.cfg(), {})
  assert.deepEqual(shown(r).sort(), ['Lines/test breaks: error', 'Lines/test left out: skipped', 'Lines/test skipped: failed', "Orders/test total adds up: passed", "Orders/test wrong's total: failed"])
  const wrong = r.tests.find((t) => t.test === "test wrong's total")!
  assert.match(wrong.message!, /Expected: <1> but was: <2>/)
  assert.deepEqual([wrong.file, wrong.line], ['tests/orders/one more.sql', 1])
  assert.equal(r.tests.find((t) => t.test === 'test total adds up')!.line, 5)

  assert.deepEqual(shown(await tests.run(p.cfg(), { rebuild: false, test: 'test wrong*' })), ["Orders/test wrong's total: failed"])
  assert.deepEqual(shown(await tests.run(p.cfg(), { rebuild: false, path: 'orders/class.sql' })), ['Orders/test total adds up: passed'])
  assert.equal((await tests.run(p.cfg(), { rebuild: false, class: 'lines' })).tests.length, 3)

  // The framework and the tests are not part of the schema.
  for (const s of splitBatches(fs.readFileSync(path.join(p.dir, 'migrations/V1__orders.sql'), 'utf8'))) await sql(p.cfg(), 'dev', s.sql)
  assert.deepEqual((await diff.devVsMigrations(p.cfg(), 'dev', 'scratch')).changes.filter((x) => /tSQLt|Lines|test /i.test(x.name)), [])

  // Made twice, the second removes the tests of the first.
  add(p, 'orders/twice.sql', "EXEC tSQLt.NewTestClass 'Orders';\nGO\n")
  c = await tests.check(p.cfg(), {})
  assert.match(c.find((x) => !x.ok)!.message, /Orders.*class\.sql.*twice\.sql/)
  fs.rmSync(path.join(p.dir, 'tests/orders/twice.sql'))
  // A file that does not run is an error, and the others go on.
  add(p, 'bad.sql', 'CREATE PROCEDURE Lines.[test bad] AS SELEC 1 FROM tSQLt.x;\nGO\n')
  r = await tests.run(p.cfg(), { rebuild: false })
  assert.equal(r.tests.length, 6)
  assert.match(r.tests.find((t) => t.file === 'tests/bad.sql')!.message!, /syntax/i)
})

test('pgTAP: plans, diagnostics, skip and runtests; gone afterwards', { skip: !pgtap && 'set LIFTOFF_TEST_PGTAP' }, async () => {
  const c = await PgConn.open('admin', { url: `${pgtap}/postgres`, ...admin })
  await c.batch('DROP DATABASE IF EXISTS lo_pgtap')
  await c.batch('CREATE DATABASE lo_pgtap')
  await c.close()
  const p = project('postgresql', [['scratch', `${pgtap}/lo_pgtap`, 'scratch']])
  p.write('V1__orders.sql', 'create table orders (id int primary key);\n')
  add(p, 'orders.sql', `\\unset ECHO
\\set QUIET 1
\\pset format unaligned
BEGIN;
SELECT plan(4);
SELECT has_table('orders');
SELECT is(1, 2, 'one is two');
SELECT skip('not now', 1);
SELECT ok(true);
SELECT * FROM finish();
ROLLBACK;
`)
  add(p, 'short.sql', "SELECT plan(3);\nSELECT ok(true, 'only one');\n")
  add(p, 'functions.sql', "CREATE SCHEMA t;\nCREATE FUNCTION t.test_a() RETURNS SETOF text LANGUAGE sql AS $$ SELECT public_ok FROM (SELECT ok(true, 'inner') AS public_ok) x $$;\nSELECT * FROM runtests('t'::name);\n")
  const r = await tests.run(p.cfg(), {})
  assert.deepEqual(r.checks.filter((x) => !x.ok), [])
  assert.deepEqual(shown(r), ['functions/t.test_a: passed', 'orders/Table orders should exist: passed', 'orders/one is two: failed', 'orders/not now: skipped', 'orders/test 4: passed', 'short/only one: passed', 'short/plan: error'])
  assert.match(r.tests.find((t) => t.outcome === 'failed')!.message!, /have: 1[\s\S]*want: 2/)
  const left = await PgConn.open('x', { url: `${pgtap}/lo_pgtap`, ...admin })
  assert.deepEqual(await left.query("select 1 from pg_extension where extname = 'pgtap'"), [])
  await left.close()
})

test('utPLSQL: suites from their package, results from its reporter', { skip: !ut && 'set LIFTOFF_TEST_UTPLSQL' }, async () => {
  const p = await oracleUser(ut!, 'lo_ut')
  p.write('V1__orders.sql', 'create table orders (id number primary key);\n')
  add(p, 'orders.sql', `create or replace package test_orders as
  --%suite(Orders)

  --%test(is empty)
  procedure is_empty;
  --%test(goes wrong)
  procedure goes_wrong;
end;
/
create or replace package body test_orders as
  procedure is_empty is n number; begin select count(*) into n from orders; ut.expect(n).to_equal(0); end;
  procedure goes_wrong is begin ut.expect(1).to_equal(2); end;
end;
/
`)
  const r = await tests.run(p.cfg(), {})
  assert.deepEqual(r.checks.filter((x) => !x.ok), [])
  assert.deepEqual(shown(r), ['test_orders/is empty: passed', 'test_orders/goes wrong: failed'])
  assert.match(r.tests[1].message!, /Actual: 1.*expected to equal: 2/s)
  add(p, 'orders.sql', 'create or replace package test_orders as\n  --%suite\n  --%test\n  procedure a;\nend;\n/\ncreate or replace package body test_orders as procedure a is begin null; end; end;\n/\n')
  assert.match((await tests.run(p.cfg(), { rebuild: false })).tests[0].message!, /empty line after --%suite/)
})

test('.NET: a test project gets the scratch database', { skip: !dotnet && 'set LIFTOFF_TEST_DOTNET=1' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-dotnet-'))
  const p = project('sqlite', [['scratch', `sqlite:${dir}/s.db`, 'scratch']])
  p.write('V1__orders.sql', 'create table orders (id integer primary key);\n')
  nuget(p)
  add(p, 'Shop.Tests/Shop.Tests.csproj', '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net9.0</TargetFramework><IsPackable>false</IsPackable></PropertyGroup><ItemGroup><PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.11.1" /><PackageReference Include="xunit" Version="2.9.2" /><PackageReference Include="xunit.runner.visualstudio" Version="2.8.2" /></ItemGroup></Project>')
  add(p, 'Shop.Tests/OrderTests.cs', `using System;
using Xunit;
namespace Shop.Tests;
public class OrderTests
{
    [Fact] public void Gets_the_connection() => Assert.Equal("sqlite", Environment.GetEnvironmentVariable("LIFTOFF_TEST_ENGINE"));
    [Fact] public void Gets_the_file() => Assert.EndsWith("s.db", Environment.GetEnvironmentVariable("LIFTOFF_TEST_CONNECTION"));
    [Fact] public void Fails() => Assert.Equal(1, 2);
    [Fact(Skip = "later")] public void Left_out() { }
}
`)
  add(p, 'Shop.Tests/not_a_test.sql', 'this is a file of the project')
  let r = await tests.run(p.cfg(), {})
  assert.deepEqual(r.checks.filter((x) => !x.ok), [])
  assert.deepEqual(shown(r).sort(), ['Shop.Tests.OrderTests/Fails: failed', 'Shop.Tests.OrderTests/Gets_the_connection: passed', 'Shop.Tests.OrderTests/Gets_the_file: passed', 'Shop.Tests.OrderTests/Left_out: skipped'], r.tests[0]?.message)
  const f = r.tests.find((t) => t.outcome === 'failed')!
  assert.match(f.message!, /Expected: 1[\s\S]*Actual: +2/)
  assert.deepEqual([f.file, f.line], ['tests/Shop.Tests/OrderTests.cs', 8])
  // One that does not build could not run: not a pass.
  add(p, 'Shop.Tests/Bad.cs', 'nonsense')
  r = await tests.run(p.cfg(), { rebuild: false })
  assert.equal(r.tests[0].outcome, 'error')
  assert.match(r.tests[0].message!, /CS\d+/)
  assert.deepEqual((await tests.run(p.cfg(), { kinds: ['sql'], rebuild: false })).tests, [])
})

// The examples of `liftoff test --new` run as they are written.
for (const [kind, engine, url, on] of [
  ['tsqlt', 'sqlserver', `${ms};databaseName=lo_examples`, ms && tsqlt],
  ['pgtap', 'postgresql', `${pgtap}/lo_examples`, pgtap],
  ['utplsql', 'oracle', ut!, ut],
  ['dotnet', 'sqlserver', `${ms};databaseName=lo_examples_net`, dotnet && ms],
  ['dotnet', 'postgresql', `${pg}/lo_examples`, dotnet && pg],
  ['dotnet', 'mysql', `${my}/lo_examples`, dotnet && my],
  ['dotnet', 'oracle', ora!, dotnet && ora],
  ['dotnet', 'sqlite', 'sqlite:example.db', dotnet],
] as const) {
  test(`the example of a ${kind} test on ${engine}`, { skip: !on && 'its server or tool is not set' }, async () => {
    let p = project(engine, [['scratch', url, 'scratch']])
    if (engine === 'sqlserver') await msDatabases(ms!, [url.split('=').at(-1)!])
    if (engine === 'postgresql' || engine === 'mysql') {
      const server = url.replace(/lo_examples$/, engine === 'mysql' ? 'mysql' : 'postgres')
      const c = await (engine === 'mysql' ? MySqlConn : PgConn).open('admin', { url: server, ...admin })
      await c.batch('DROP DATABASE IF EXISTS lo_examples')
      await c.batch('CREATE DATABASE lo_examples')
      await c.close()
    }
    if (engine === 'oracle') p = await oracleUser(url, `lo_example_${kind}`)
    if (kind === 'tsqlt') fs.appendFileSync(path.join(p.dir, 'liftoff.toml'), `\n[test]\ntsqlt = '${path.join(tsqlt!, 'tSQLt.class.sql')}'\n`)
    p.write('V1__a.sql', 'create table a (id int not null primary key);\n')
    nuget(p)
    tests.newTest(p.cfg(), kind)
    const r = await tests.run(p.cfg(), {})
    assert.deepEqual([r.passed, r.failed, r.errors, r.blocked], [1, 0, 0, false], JSON.stringify(r))
  })
}

// The unit test in the sample project (init --sample) passes on every engine.
for (const [engine, url, on] of [['sqlite', 'sqlite:sample.db', true], ['postgresql', `${pg}/shop_scratch`, pg], ['sqlserver', `${ms};databaseName=lo_sample`, ms], ['mysql', `${my}/lo_sample`, my], ['oracle', ora!, ora]] as const) {
  test(`the unit test of the sample project on ${engine}`, { skip: !on && 'its server is not set' }, async () => {
    if (engine === 'sqlserver') await msDatabases(ms!, ['lo_sample'])
    if (engine === 'mysql') {
      const c = await MySqlConn.open('admin', { url: `${my}/mysql`, ...admin })
      await c.batch('DROP DATABASE IF EXISTS lo_sample; CREATE DATABASE lo_sample')
      await c.close()
    }
    const env = engine === 'oracle' ? (await oracleUser(url, 'lo_sample', ', CREATE SEQUENCE')).cfg().env('scratch') : { url, role: 'scratch' as const, allow_clean: false, placeholders: {} }
    const root = createSample(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lo-sample-')), 'shop'), engine)
    saveEnvironment(root, 'scratch', env, true, false)
    const r = await tests.run(Config.load(root), {})
    assert.deepEqual([shown(r), r.failed + r.errors], [['tests/customer_totals: passed'], 0], JSON.stringify(r.tests))
  })
}
