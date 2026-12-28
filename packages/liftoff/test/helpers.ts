// Shared set-up for the tests against real databases. Each needs a variable, or is skipped:
//   LIFTOFF_TEST_PG        postgres://postgres:liftoff@localhost:55432 (databases shop_dev, shop_scratch, shop_test)
//   LIFTOFF_TEST_PGBOUNCER postgres://postgres:liftoff@localhost:56432 (PgBouncer, transaction pooling)
//   LIFTOFF_TEST_MSSQL     sqlserver://localhost:51433;encrypt=true;trustServerCertificate=true;user=sa;password=…
//   LIFTOFF_TEST_MYSQL     mysql://root:liftoff@localhost:53306 (no database: the tests add it)
//   LIFTOFF_TEST_ORACLE    oracle://system:liftoff@localhost:51621/FREEPDB1 (a user that may create users)

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Config, defaultSchemas, init, saveEnvironment, saveRules, type Environment, type Role } from '../src/core/config.ts'
import { dialect, engineForUrl, open, withConn } from '../src/core/db.ts'
import * as flyway from '../src/core/flyway.ts'
import { MigrationError } from '../src/core/errors.ts'
import * as checks from '../src/core/checks.ts'
import * as diff from '../src/core/diff.ts'
import * as model from '../src/core/model.ts'
import * as move from '../src/core/move.ts'
import { parseRules } from '../src/core/rules.ts'
import * as runner from '../src/core/runner.ts'

// Test environments stay out of this computer's keychain.
process.env.LIFTOFF_NO_KEYRING ??= '1'

export function project(engine: 'postgresql' | 'sqlserver' | 'mysql' | 'oracle' | 'sqlite', envs: [name: string, url: string, role: Role, extra?: Partial<Environment>][]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-it-'))
  init(dir, 'shop', engine)
  for (const [name, url, role, extra] of envs) {
    saveEnvironment(dir, name, { url, role, allow_clean: false, placeholders: {}, ...extra }, true, false)
  }
  const write = (file: string, sql: string) => fs.writeFileSync(path.join(dir, 'migrations', file), sql)
  const remove = (file: string) => fs.rmSync(path.join(dir, 'migrations', file))
  return { dir, cfg: () => Config.load(dir), write, remove }
}

/** Runs SQL on an environment directly, outside LiftOff's bookkeeping. */
export async function sql(cfg: Config, env: string, text: string): Promise<void> {
  const c = await open(env, cfg.env(env))
  try {
    await c.batch(text)
  } finally {
    await c.close()
  }
}

/** Whether a statement succeeds (SQL Server checks are written as `IF … THROW`). */
export async function succeeds(cfg: Config, env: string, text: string): Promise<boolean> {
  return sql(cfg, env, text).then(
    () => true,
    () => false,
  )
}

/** Drops the databases, then creates those in `create`, on SQL Server or Azure SQL (no SINGLE_USER, and CREATE DATABASE alone in its batch). */
export async function msDatabases(base: string, drop: string[], create = drop): Promise<void> {
  const master = await open('master', { url: `${base};databaseName=master`, role: 'prod', allow_clean: false, placeholders: {} })
  try {
    const azure = (await master.query("SELECT CAST(SERVERPROPERTY('EngineEdition') AS int)"))[0][0] === 5
    for (const db of drop) {
      if (!azure) await master.batch(`IF DB_ID('${db}') IS NOT NULL ALTER DATABASE [${db}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE`)
      await master.batch(`DROP DATABASE IF EXISTS [${db}]`)
    }
    for (const db of create) await master.batch(`CREATE DATABASE [${db}]`)
  } finally {
    await master.close()
  }
}

export const pgSchemaReset = 'DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;'

/** The same on every engine: a statement that takes too long is stopped, the limit ends with its script, and what a condition's answer means. */
export async function limitsAndConditions(p: ReturnType<typeof project>, sleep: (seconds: number) => string, yes: string[], no: string[]): Promise<void> {
  const cfg = p.cfg()
  const stops = async (script: string) => {
    const started = Date.now()
    await assert.rejects(runner.migrate(cfg, 'test'), (e: unknown) => e instanceof MigrationError && e.message.includes(script) && /time|cancel/i.test(e.message))
    assert.ok(Date.now() - started < 12_000, 'stopped, not waited out')
  }
  p.write('V1__slow.sql', `${sleep(20)}\n`)
  cfg.statementTimeout = 1
  await stops('V1__slow.sql')
  cfg.statementTimeout = undefined
  await runner.repair(cfg, 'test')
  // The script's own limit; the database can still be written to afterwards (the failure of a script with DDL).
  p.write('V1__slow.sql', `-- liftoff:timeout 1s\ncreate table slow_one (id int);\n${sleep(20)}\n`)
  await stops('V1__slow.sql')
  await runner.repair(cfg, 'test')
  await sql(cfg, 'test', 'drop table slow_one').catch(() => {}) // where DDL commits at once
  p.write('V1__slow.sql', '-- liftoff:timeout 1s\ncreate table slow_one (id int);\n')
  p.write('V2__patient.sql', `${sleep(2)}\n`)
  yes.forEach((q, i) => p.write(`V${10 + i}__yes.sql`, `-- liftoff:require ${q}\ncreate table yes_${i} (id int);\n`))
  no.forEach((q, i) => p.write(`V${20 + i}__no.sql`, `-- liftoff:require ${q}\n-- liftoff:require-fail skip\ncreate table no_${i} (id int);\n`))
  const r = await runner.migrate(cfg, 'test')
  assert.deepEqual(r.applied.map((a) => a.script), ['V1__slow.sql', 'V2__patient.sql', ...yes.map((_, i) => `V${10 + i}__yes.sql`)])
  assert.deepEqual(r.skipped, no.map((_, i) => `V${20 + i}__no.sql`))
}

/** The same on every engine: the server ends the connection during a script. The run fails and says so; the script is not recorded as done, and runs again. */
export async function lostConnection(p: ReturnType<typeof project>, sleep: string, kill: () => Promise<void>): Promise<void> {
  const cfg = p.cfg()
  p.write('V1__before.sql', 'create table before_it (id int);\n')
  p.write('V2__long.sql', `${sleep}\n`)
  p.write('V3__after.sql', 'create table after_it (id int);\n')
  let killed: Promise<void> | undefined
  const log: runner.Log = (_level, message) => {
    if (/Running V2/.test(message)) killed = new Promise<void>((r) => setTimeout(r, 700)).then(kill)
  }
  const run = runner.migrate(cfg, 'test', {}, log).then(() => 'finished', (e: Error) => e.message)
  const never = new Promise<string>((r) => setTimeout(() => r('no answer'), 15_000).unref())
  const said = await Promise.race([run, never])
  await killed
  assert.match(said, /V2__long\.sql.*(connection|terminat|closed|kill|session)/is)
  const state = async () => Object.fromEntries((await runner.info(cfg, 'test')).map((i) => [i.script, i.state]))
  const now = await state()
  assert.equal(now['V1__before.sql'], 'applied')
  assert.equal(now['V3__after.sql'], 'pending')
  assert.notEqual(now['V2__long.sql'], 'applied')
  if (now['V2__long.sql'] === 'failed') await runner.repair(cfg, 'test')
  p.write('V2__long.sql', 'create table during_it (id int);\n')
  assert.equal((await runner.migrate(cfg, 'test')).applied.length, 2)
}

/**
 * The same on every engine: the process is killed during a script that cannot be rolled back. The
 * script is not simply pending: LiftOff says it never finished, and `repair` lets it run again, also
 * when it was the first one on the database. `cut` creates a table `half`, then takes a while.
 */
export async function killedRun(p: ReturnType<typeof project>, cut: string): Promise<void> {
  const cfg = p.cfg()
  const kill = async (script: string) => {
    const cli = spawn(process.execPath, [path.join(import.meta.dirname, '../src/cli/main.ts'), '-C', p.dir, '-e', 'test', 'migrate'], { stdio: ['ignore', 'ignore', 'pipe'] })
    const gone = new Promise((r) => cli.once('exit', r))
    await new Promise<void>((resolve, reject) => {
      let said = ''
      cli.once('exit', () => reject(new Error(`it ended by itself: ${said}`)))
      cli.stderr.on('data', (d) => {
        said += d
        if (said.includes(`Running ${script}`)) setTimeout(resolve, 1200)
      })
    })
    cli.kill('SIGKILL')
    await gone
  }
  const state = async (script: string) => (await runner.info(cfg, 'test')).find((i) => i.script === script)!
  p.write('V1__cut.sql', cut)
  await kill('V1__cut.sql')
  const i = await state('V1__cut.sql')
  assert.deepEqual([i.state, i.unfinished, i.execution_time_ms], ['failed', true, null])
  await assert.rejects(runner.migrate(cfg, 'test'), /V1__cut\.sql was started and never finished.*repair/s)
  assert.deepEqual((await runner.repair(cfg, 'test')).removed_failed, ['V1__cut.sql'])
  assert.equal((await state('V1__cut.sql')).state, 'pending')
  // The table it made is still there: no "already has tables but no migration history".
  p.write('V1__cut.sql', 'create table other_half (id int);\n')
  assert.deepEqual((await runner.migrate(cfg, 'test')).applied.map((a) => a.script), ['V1__cut.sql'])
  p.write('V2__cut.sql', cut.replace('half', 'more'))
  await kill('V2__cut.sql')
  assert.equal((await state('V2__cut.sql')).state, 'failed')
  await runner.repair(cfg, 'test')
  assert.equal((await state('V2__cut.sql')).state, 'pending')
}

/** The same on every engine: rows of reference tables in the schema model, generated migrations, their undo, and drift. `p` has empty dev, test and scratch databases. */
export async function referenceRows(p: ReturnType<typeof project>): Promise<void> {
  const file = path.join(p.dir, 'liftoff.toml')
  fs.appendFileSync(file, "\n[[reference_data]]\ntable = \"countries\"\n\n[[reference_data]]\ntable = \"cities\"\nwhere = \"id < 100\"\n")
  const cfg = p.cfg()
  const on = async (env: string, ...statements: string[]) => {
    for (const s of statements) await sql(cfg, env, s)
  }
  const rows = async (env: string, q: string) => {
    const c = await open(env, cfg.env(env))
    try {
      return (await c.query(q)).map((r) => r.map((v) => (v === null ? null : String(v).trim())))
    } finally {
      await c.close()
    }
  }
  const names = (changes: { id: string }[]) => changes.map((c) => c.id.toLowerCase().replace(/public\.|dbo\./, '')).sort()
  await on('dev',
    'create table countries (code varchar(2) not null primary key, name varchar(60) not null, note varchar(60))',
    'create table cities (id int not null primary key, country varchar(2) not null references countries (code), name varchar(60) not null)',
    "insert into countries values ('NL', 'Netherlands', 'it''s; fine')",
    "insert into countries values ('BE', 'Belgium', null)",
    "insert into cities values (2, 'NL', 'Utrecht')",
    "insert into cities values (10, 'BE', 'Gent')",
    "insert into cities values (200, 'BE', 'not reference data')")

  // New tables come with their rows, parents first; rows outside the filter stay out.
  const first = await diff.devVsMigrations(cfg, 'dev', 'scratch')
  assert.deepEqual(names(first.changes).filter((n) => n.startsWith('data:')), ['data:cities', 'data:countries'])
  const v1 = diff.generate(cfg, first.changes, 'first', false)
  assert.ok(!v1.sql.includes('not reference data'), v1.sql)
  diff.save(cfg, v1.file_name, v1.sql)
  await runner.migrate(cfg, 'test')
  assert.deepEqual(await rows('test', 'select code, name, note from countries order by code'), [['BE', 'Belgium', null], ['NL', 'Netherlands', "it's; fine"]])
  assert.deepEqual(await rows('test', 'select id, country from cities order by id'), [['2', 'NL'], ['10', 'BE']])
  assert.deepEqual((await diff.devVsMigrations(cfg, 'dev', 'scratch')).changes, [])

  // The schema model: one file per table, a line per row, in key order (2 before 10).
  const status = await model.status(cfg, 'dev')
  const cities = status.find((c) => /^data\/.*cities\.sql$/i.test(c.path))!
  assert.ok(cities.after!.indexOf('Utrecht') < cities.after!.indexOf('Gent') && cities.after!.split('\n').filter((l) => /^insert/i.test(l)).length === 2, cities.after!)
  model.save(cfg, status)
  assert.deepEqual((await model.versusMigrations(cfg, 'scratch')).changes, [])
  assert.deepEqual(await model.status(cfg, 'dev'), [])

  // Changed, removed, added, and a new column with values; the model check sees it, and the undo puts it back.
  await on('dev',
    "update countries set name = 'The Netherlands' where code = 'NL'",
    'delete from cities where id = 2',
    "insert into countries values ('LU', 'Luxembourg', null)",
    "insert into cities values (3, 'LU', 'Clervaux')",
    'alter table countries add iso varchar(3)',
    "update countries set iso = 'NLD' where code = 'NL'")
  model.save(cfg, await model.status(cfg, 'dev'))
  const next = await model.versusMigrations(cfg, 'scratch')
  assert.deepEqual(names(next.changes).filter((n) => n.startsWith('data:')), ['data:cities', 'data:countries'])
  assert.ok(next.changes.find((c) => /cities$/i.test(c.id))!.destructive, 'a removed row may lose data')
  const v2 = diff.generate(cfg, next.changes, 'second', true)
  diff.save(cfg, v2.file_name, v2.sql)
  diff.save(cfg, v2.undo!.file_name, v2.undo!.sql)
  assert.deepEqual((await model.versusMigrations(cfg, 'scratch')).changes, [])
  await runner.migrate(cfg, 'test')
  assert.deepEqual(await rows('test', 'select code, name, iso from countries order by code'), [['BE', 'Belgium', null], ['LU', 'Luxembourg', null], ['NL', 'The Netherlands', 'NLD']])
  assert.deepEqual(await rows('test', 'select id from cities order by id'), [['3'], ['10']])
  await runner.undo(cfg, 'test')
  assert.deepEqual(await rows('test', 'select code, name from countries order by code'), [['BE', 'Belgium'], ['NL', 'Netherlands']])
  assert.deepEqual(await rows('test', 'select id from cities order by id'), [['2'], ['10']])

  // Drift: a row changed by hand is found, and the revert script puts it back; other rows are nobody's business.
  await runner.migrate(cfg, 'test')
  await on('test', "update countries set note = 'by hand' where code = 'BE'", "insert into cities values (300, 'BE', 'an order, say')")
  const drift = async () => (await checks.check(cfg, 'test', 'scratch', { drift: true })).drift!
  const found = await drift()
  assert.deepEqual(names(found), ['data:countries'])
  const { revert } = diff.driftFix(cfg, 'test', found)
  const c = await open('test', cfg.env('test'))
  try {
    await c.script(revert.sql, false)
  } finally {
    await c.close()
  }
  assert.deepEqual(await drift(), [])

  // Not possible: a table without a key, or one that is nowhere.
  await on('dev', 'create table loose (id int)')
  const conf = fs.readFileSync(file, 'utf8')
  fs.writeFileSync(file, `${conf}\n[[reference_data]]\ntable = "loose"\n`)
  await assert.rejects(diff.devVsMigrations(p.cfg(), 'dev', 'scratch'), /loose.*key/i)
  fs.writeFileSync(file, `${conf}\n[[reference_data]]\ntable = "nowhere"\n`)
  assert.ok((await diff.devVsMigrations(p.cfg(), 'dev', 'scratch')).not_compared.some((n) => /nowhere/.test(n)))
}

/** check --rules says how many rows a table has, and min_rows leaves out small ones. */
export async function sizes(p: ReturnType<typeof project>, analyze: string): Promise<void> {
  p.write('V1__big.sql', `create table big (id int not null primary key);\n${Array.from({ length: 30 }, (_, i) => `insert into big values (${i});\n`).join('')}`)
  await runner.migrate(p.cfg(), 'test')
  if (analyze) await sql(p.cfg(), 'test', analyze)
  p.write('V2__drop.sql', 'drop table big;\n')
  const findings = async () => (await checks.check(p.cfg(), 'test', undefined, { rules: true })).rules!.findings.filter((f) => f.rule === 'drop-table')
  const [f] = await findings()
  assert.match(f.message, /\(it has about 30 rows\)/)
  const cfg = p.cfg()
  saveRules(cfg.root, parseRules({ 'drop-table': { min_rows: 31 } }))
  assert.deepEqual(await findings(), [])
}

/** -- liftoff:batch on a table with 25 rows. `update` and `remove` limit themselves to 10 rows: `set` and `where` go in the UPDATE. */
export async function batches(p: ReturnType<typeof project>, update: (set: string, where: string) => string, remove: string): Promise<void> {
  const cfg = p.cfg()
  const said: string[] = []
  const migrate = () => runner.migrate(cfg, 'test', {}, (_l, m) => said.push(m))
  const state = async (script: string) => (await runner.info(cfg, 'test')).find((i) => i.script === script)?.state
  const numbers = async (q: string) => {
    const c = await open('test', cfg.env('test'))
    try {
      return (await c.query(q)).flat().map(Number)
    } finally {
      await c.close()
    }
  }
  p.write('V1__jobs.sql', `create table jobs (id int not null primary key, done int not null, n int not null);\n${Array.from({ length: 25 }, (_, i) => `insert into jobs values (${i}, 0, 0);\n`).join('')}`)
  p.write('V2__done.sql', `-- liftoff:batch 10 pause 1s\n${update('done = 1, n = n + 1', 'done = 0')};\n`)
  const t = Date.now()
  await migrate()
  assert.ok(Date.now() - t >= 3000, 'waits between batches')
  assert.deepEqual(await numbers('select sum(done), sum(n), max(n) from jobs'), [25, 25, 1])
  assert.ok(said.some((m) => /25 row\(s\) in 3 batch\(es\)/.test(m)), said.join('\n'))
  assert.equal(await state('V2__done.sql'), 'applied')

  // The same rows again and again: stopped, and the script stays pending.
  p.write('V3__again.sql', `-- liftoff:batch 10\n${update('done = 1, n = n + 1', 'done = 1')};\n`)
  await assert.rejects(migrate(), /keeps changing the same rows/)
  assert.equal(await state('V3__again.sql'), 'pending')
  // More rows than it says: rolled back.
  p.write('V3__again.sql', `-- liftoff:batch 5\n${update('done = 2', 'done = 1')};\n`)
  await assert.rejects(migrate(), /changes 10 rows, more than the 5/)
  assert.deepEqual(await numbers('select max(done) from jobs'), [1])
  // Not safe to repeat: said before anything runs.
  p.write('V3__again.sql', 'create table not_made (id int);\n')
  p.write('V4__unsafe.sql', `-- liftoff:batch 10\n${update('n = n + 1', 'n < 100')};\n`)
  await assert.rejects(migrate(), /V4__unsafe\.sql.*leave out the rows that are done/s)
  assert.equal(await state('V3__again.sql'), 'pending')

  p.remove('V4__unsafe.sql')
  p.write('V3__again.sql', `-- liftoff:batch 10\n${remove};\n`)
  await migrate()
  assert.deepEqual(await numbers('select count(*) from jobs'), [0])
}

/** Empty Oracle users with the password Liftoff_2026. A session of a test that was cut off can take a moment to end; until then the user cannot be dropped. */
export async function freshOracleUsers(admin: string, ...users: string[]): Promise<void> {
  const a = await open('admin', { url: admin, role: 'prod', allow_clean: false, placeholders: {} })
  try {
    for (const u of users) {
      for (const until = Date.now() + 30_000; ; await new Promise((r) => setTimeout(r, 250))) {
        try {
          await a.batch(`BEGIN EXECUTE IMMEDIATE 'DROP USER ${u} CASCADE'; EXCEPTION WHEN OTHERS THEN IF SQLCODE != -1918 THEN RAISE; END IF; END;\n/`)
          break
        } catch (e) {
          if (!/ORA-01940/.test(String(e)) || Date.now() > until) throw e
        }
      }
      await a.batch(`CREATE USER ${u} IDENTIFIED BY Liftoff_2026 QUOTA UNLIMITED ON users;
GRANT CREATE SESSION, CREATE TABLE, CREATE VIEW, CREATE SEQUENCE, CREATE PROCEDURE, CREATE TRIGGER, CREATE TYPE, CREATE SYNONYM TO ${u};`)
    }
  } finally {
    await a.close() // an open connection keeps the test run from ending
  }
}

/** Flyway's own history table on any engine: imported once, with its dates and names, and nothing runs again. The database starts empty. `asFlyway`: what Flyway's own table has differently on this engine. */
export async function flywayHistory(p: ReturnType<typeof project>, asFlyway = ''): Promise<void> {
  const cfg = p.cfg()
  p.write('V1__a.sql', 'create table fw_a (id int);\n')
  p.write('V2__b.sql', 'create table fw_b (id int);\n')
  const old = 'flyway_schema_history'
  const fw = new Config(cfg.root, { ...cfg.project, history_table: old, filters: [] }, cfg.environments)
  await runner.migrate(fw, 'test', { target: '1' })
  const q = dialect[engineForUrl(cfg.env('test').url).name].quote
  if (asFlyway) await sql(cfg, 'test', asFlyway)
  await sql(cfg, 'test', `UPDATE ${q(old)} SET ${asFlyway ? '"installed_by"' : 'installed_by'} = 'O''Brien'`)
  const read = (table: string) => withConn('test', cfg.env('test'), (c) => c.readHistory(cfg.historySchema(), table))
  const before = await read(old)
  const r = await flyway.importHistory(cfg, 'test', old, false)
  assert.equal(r.imported, before.length)
  assert.deepEqual(await read(cfg.project.history_table), before, 'the same rows, dates and names')
  assert.deepEqual(await read(old), before, "Flyway's table stays as it was")
  assert.deepEqual((await runner.migrate(cfg, 'test')).applied.map((a) => a.script), ['V2__b.sql'])
  await assert.rejects(flyway.importHistory(cfg, 'test', old, false), /only runs once/)
}

/** A moved project whose scripts make a schema: it is managed too, and the scratch database can be rebuilt again and again. */
export async function movedSchemas(engine: 'postgresql' | 'sqlserver', url: string, scratch: string): Promise<void> {
  const from = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-mvs-'))
  const go = engine === 'sqlserver' ? 'GO\n' : ''
  const q = engine === 'sqlserver' ? '[Sales Data]' : '"Sales Data"'
  fs.mkdirSync(path.join(from, 'sql'))
  fs.writeFileSync(path.join(from, 'flyway.toml'), `databaseType = "${engine === 'sqlserver' ? 'SqlServer' : 'PostgreSql'}"\n[flyway]\nlocations = ["filesystem:sql"]\n`)
  fs.writeFileSync(path.join(from, 'sql', 'V001_20250101__first.sql'), `-- CREATE SCHEMA not_this;\nCREATE SCHEMA ${q};\n${go}CREATE TABLE ${q}.orders (id int);\n`)
  fs.writeFileSync(path.join(from, 'sql', 'V002_20250102__116 - more.sql'), `CREATE TABLE ${q}.lines (id int);\n`)
  const env = (role: Role, u: string): Environment => ({ url: u, role, allow_clean: role === 'scratch', placeholders: {} })
  const main = defaultSchemas(engine)
  await runner.migrate(new Config(from, { name: 'old', engine, migrations: 'sql', schemas: main, history_table: 'flyway_schema_history', filters: [], lock: 'advisory', placeholders: {} }, new Map([['test', env('test', url)]])), 'test')
  // LiftOff played Flyway here; Flyway keeps no activity.
  await sql(new Config(from, { name: 'old', engine, migrations: 'sql', schemas: main, history_table: 'h', filters: [], lock: 'advisory', placeholders: {} }, new Map([['test', env('test', url)]])), 'test', `DROP TABLE ${main[0]}.flyway_schema_history_activity`)
  const plan = move.readOld('flyway', from)
  assert.deepEqual(plan.schemas, [...main, 'Sales Data'])
  const to = path.join(from, '..', `${path.basename(from)}-new`)
  move.createProject({ tool: 'flyway', from, to, name: 'new', engine, plan, environments: [{ name: 'test', url, role: 'test' }, { name: 'scratch', url: scratch, role: 'scratch' }] }, false)
  const cfg = Config.load(to)
  for (const time of ['first', 'second']) assert.deepEqual((await move.prove(cfg, 'test', {})).differences, [], `the ${time} time`)
  await sql(cfg, 'test', `CREATE TABLE ${q}.by_hand (id int)`)
  assert.deepEqual((await move.prove(cfg, 'test', {})).differences.map((d) => d.id), ['table:Sales Data.by_hand'])
  await sql(cfg, 'test', `DROP TABLE ${q}.by_hand`)
  assert.equal((await move.record(cfg, 'test', {})).recorded.length, 2)
}
