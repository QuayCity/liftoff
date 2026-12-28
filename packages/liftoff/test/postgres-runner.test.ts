// The runner against a real PostgreSQL (ported from crates/core/tests/postgres.rs and fixes.rs).

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { open } from '../src/core/db.ts'
import { LiftoffError, MigrationError } from '../src/core/errors.ts'
import * as runner from '../src/core/runner.ts'
import { batches, sizes, killedRun, limitsAndConditions, lostConnection, referenceRows, pgSchemaReset, project, sql, movedSchemas } from './helpers.ts'

const base = process.env.LIFTOFF_TEST_PG

test('the runner on PostgreSQL', { skip: !base && 'set LIFTOFF_TEST_PG' }, async () => {
  const p = project('postgresql', [
    ['dev', `${base}/shop_dev`, 'dev'],
    ['scratch', `${base}/shop_scratch`, 'scratch'],
    ['test', `${base}/shop_test`, 'test'],
  ])
  let cfg = p.cfg()
  for (const e of ['dev', 'scratch', 'test']) await sql(cfg, e, pgSchemaReset)
  const state = async (env: string, script: string) => (await runner.info(cfg, env)).find((i) => i.script === script)?.state

  // 1. Versioned and repeatable apply in order; a second run is a no-op.
  p.write('V1__orders.sql', 'create table orders (id serial, note text);\n')
  p.write('R__order_view.sql', 'create or replace view order_ids as select id from orders;\n')
  const r = await runner.migrate(cfg, 'test')
  assert.deepEqual(r.applied.map((a) => a.script), ['V1__orders.sql', 'R__order_view.sql'])
  assert.equal((await runner.migrate(cfg, 'test')).applied.length, 0)
  assert.ok((await runner.info(cfg, 'test')).every((i) => i.state === 'applied'))

  // 2. A failing transactional script rolls back completely and leaves no history row.
  p.write('V2__broken.sql', 'create table half_done (id int);\nselect * from no_such_table;\n')
  await assert.rejects(runner.migrate(cfg, 'test'), (e: unknown) => e instanceof MigrationError && /no_such_table/.test(e.message))
  const c = await open('test', cfg.env('test'))
  assert.equal(((await (c as import('../src/core/postgres.ts').PgConn).row("select to_regclass('public.half_done') is not null"))[0]), false, 'rolled back')
  await c.close()
  assert.equal(await state('test', 'V2__broken.sql'), 'pending')
  p.remove('V2__broken.sql')

  // 3. Statements that cannot run in a transaction run one by one.
  p.write('V2__index.sql', 'create index concurrently orders_note_idx on orders (note);\n')
  const idx = await runner.migrate(cfg, 'test')
  assert.deepEqual(idx.applied.map((a) => [a.script, a.transactional]), [['V2__index.sql', false]])

  // 4. Editing an applied script blocks migrate.
  p.write('V1__orders.sql', 'create table orders (id serial, note text, extra int);\n')
  await assert.rejects(runner.migrate(cfg, 'test'), (e: unknown) => e instanceof LiftoffError && e.code === 'LIFTOFF_VALIDATE' && /checksum/.test(e.message))
  p.write('V1__orders.sql', 'create table orders (id serial, note text);\n')

  // 5. Two runs at once on a fresh database: the lock lets each script run exactly once.
  await sql(cfg, 'test', pgSchemaReset)
  const [a, b] = await Promise.all([runner.migrate(cfg, 'test'), runner.migrate(cfg, 'test')])
  assert.equal(a.applied.length + b.applied.length, 3)

  // 6. Repair: a failed non-transactional script, an edited file and a deleted file.
  p.write('V900__bad_index.sql', 'create index concurrently bad_idx on no_such_table (x);\n')
  await assert.rejects(runner.migrate(cfg, 'test'))
  assert.equal(await state('test', 'V900__bad_index.sql'), 'failed')
  p.remove('V900__bad_index.sql')
  p.write('V1__orders.sql', '-- reformatted after it ran\ncreate table orders (id serial, note text);\n')
  p.remove('V2__index.sql')
  // A later script exists, so V2 is missing rather than "from another branch" (future).
  p.write('V50__later.sql', 'select 1;\n')
  await assert.rejects(runner.validateEnv(cfg, 'test'), (e: Error) => {
    assert.match(e.message, /V900__bad_index.sql failed/)
    assert.match(e.message, /V1__orders.sql changed/)
    assert.match(e.message, /V2__index.sql was applied/)
    return true
  })
  const rep = await runner.repair(cfg, 'test')
  assert.deepEqual([rep.removed_failed, rep.realigned, rep.forgotten], [['V900__bad_index.sql'], ['V1__orders.sql'], ['V2__index.sql']])
  await runner.validateEnv(cfg, 'test')
  p.remove('V50__later.sql')

  // 7. Clean is refused on a test database and allowed on scratch; baseline skips older scripts.
  await assert.rejects(runner.clean(cfg, 'test'), /allow_clean/)
  await runner.clean(cfg, 'scratch')
  await sql(cfg, 'scratch', 'create table orders (id serial, note text);')
  await assert.rejects(runner.migrate(cfg, 'scratch'), (e: unknown) => e instanceof LiftoffError && e.code === 'LIFTOFF_NOT_BASELINED')
  await runner.baseline(cfg, 'scratch', '1', 'existing schema')
  await assert.rejects(runner.baseline(cfg, 'scratch', '1', 'again'), /already has migration history/)
  const rb = await runner.migrate(cfg, 'scratch')
  assert.ok(rb.applied.every((x) => x.script !== 'V1__orders.sql'))
  assert.equal(await state('scratch', 'V1__orders.sql'), 'below_baseline')

  // 8. Undo runs the U script; the version is pending again. Mark-applied records without running.
  p.write('V3__total.sql', 'alter table orders add column total numeric;\n')
  p.write('U3__total.sql', 'alter table orders drop column total;\n')
  await runner.migrate(cfg, 'test')
  assert.equal((await runner.undo(cfg, 'test')).script, 'U3__total.sql')
  assert.equal(await state('test', 'V3__total.sql'), 'pending')
  await runner.markApplied(cfg, 'test', 'V3__total.sql')
  assert.equal(await state('test', 'V3__total.sql'), 'applied')
  await assert.rejects(runner.markApplied(cfg, 'test', 'V3__total.sql'), /only pending scripts/)

  // 9. Dry run: the SQL and history inserts, nothing executed.
  p.write('V4__more.sql', 'alter table orders add column paid boolean;\n')
  const dry = (await runner.migrate(cfg, 'test', { dryRun: true })).dry_run_sql!
  assert.ok(dry.includes('V4__more.sql') && dry.includes('BEGIN;') && dry.includes('INSERT INTO public.liftoff_schema_history'), dry)
  assert.equal(await state('test', 'V4__more.sql'), 'pending', 'a dry run changes nothing')

  // 10. A B script builds an empty database, then only later V scripts run.
  p.write('B3__start.sql', 'create table orders (id serial, note text, total numeric);\ncreate or replace view order_ids as select id from orders;\n')
  await sql(cfg, 'dev', pgSchemaReset)
  const fromB = await runner.migrate(cfg, 'dev')
  assert.deepEqual(fromB.applied.map((x) => x.script), ['B3__start.sql', 'V4__more.sql', 'R__order_view.sql'])
  assert.ok((await runner.info(cfg, 'dev')).some((i) => i.state === 'baseline' && i.script === 'B3__start.sql'))
  p.remove('B3__start.sql')

  // 11. Placeholders per environment, and re-running unchanged repeatables.
  p.write('V5__note.sql', "comment on table orders is 'for ${app_note} in ${flyway:defaultSchema}';\n")
  const toml = (await import('node:fs')).readFileSync(`${p.dir}/liftoff.toml`, 'utf8')
  ;(await import('node:fs')).writeFileSync(`${p.dir}/liftoff.toml`, toml.replace('[environments.test]', '[environments.test.placeholders]\napp_note = "test_app"\n\n[environments.test]'))
  cfg = p.cfg()
  await runner.migrate(cfg, 'test')
  const tc = (await open('test', cfg.env('test'))) as import('../src/core/postgres.ts').PgConn
  assert.equal((await tc.row("select obj_description('public.orders'::regclass)"))[0], 'for test_app in public')
  await tc.close()
  p.write('V6__oops.sql', "select '${nobody}';\n")
  await assert.rejects(runner.migrate(cfg, 'test'), /V6__oops.sql uses placeholders with no value: nobody/)
  p.remove('V6__oops.sql')
  assert.equal((await runner.migrate(cfg, 'test')).applied.length, 0)
  assert.deepEqual((await runner.migrate(cfg, 'test', { rerunRepeatables: true })).applied.map((x) => x.script), ['R__order_view.sql'])
})

test('PostgreSQL: a script with its own COMMIT, and one that leaves a transaction open', { skip: !base && 'set LIFTOFF_TEST_PG' }, async () => {
  const p = project('postgresql', [['test', `${base}/shop_test`, 'test']])
  const cfg = p.cfg()
  await sql(cfg, 'test', pgSchemaReset)
  const state = async (script: string) => (await runner.info(cfg, 'test')).find((i) => i.script === script)?.state
  p.write('V1__own.sql', 'create table a (id int);\ncommit;\ncreate table b (id int);\n')
  await runner.migrate(cfg, 'test')
  assert.equal(await state('V1__own.sql'), 'applied')
  p.write('V2__half.sql', 'create table c (id int);\ncommit;\nselect * from no_such_table;\n')
  await assert.rejects(runner.migrate(cfg, 'test'), /no_such_table/)
  assert.equal(await state('V2__half.sql'), 'failed')
  await sql(cfg, 'test', 'select 1 from c')
  await runner.repair(cfg, 'test')
  p.remove('V2__half.sql')
  p.write('V2__open.sql', 'create index concurrently a_idx on a (id);\nbegin;\ncreate table d (id int);\nselect * from no_such_table;\n')
  await assert.rejects(runner.migrate(cfg, 'test'), /no_such_table/, "the script's own error")
  assert.equal(await state('V2__open.sql'), 'failed')
  await runner.repair(cfg, 'test')
  p.write('V2__open.sql', 'create index concurrently a_idx2 on a (id);\nbegin;\ncreate table d (id int);\n')
  await runner.migrate(cfg, 'test')
  assert.equal(await state('V2__open.sql'), 'applied')
  await sql(cfg, 'test', 'select 1 from d')
})

test('PostgreSQL: SET ROLE and search_path do not reach the next script or the history; the lock wait ends', { skip: !base && 'set LIFTOFF_TEST_PG' }, async () => {
  const p = project('postgresql', [['test', `${base}/shop_test`, 'test']])
  const cfg = p.cfg()
  await sql(cfg, 'test', `${pgSchemaReset} do $$ begin create role lo_limited; exception when duplicate_object then null; end $$; grant create, usage on schema public to lo_limited; drop schema if exists other cascade; create schema other;`)
  p.write('V1__set.sql', "create table a (id int);\nset search_path = other;\nset statement_timeout = '5s';\nset role lo_limited;\n")
  p.write('V2__next.sql', "create table b (id int);\ndo $$ begin if current_user = 'lo_limited' or current_setting('statement_timeout') <> '0' then raise 'carried over'; end if; end $$;\n")
  assert.equal((await runner.migrate(cfg, 'test')).applied.length, 2)
  await sql(cfg, 'test', 'select 1 from public.b')

  // Settings before-migrate makes hold for that file only, and it says so.
  p.write('before-migrate.sql', 'set role lo_limited;\n')
  p.write('V3__owner.sql', "create table c (id int);\ndo $$ begin if current_user = 'lo_limited' then raise 'carried over'; end if; end $$;\n")
  const said: string[] = []
  await runner.migrate(cfg, 'test', {}, (_l, m) => said.push(m))
  assert.ok(said.some((m) => /before-migrate\.sql.*before-each-script/.test(m)), said.join('\n'))
  p.remove('before-migrate.sql')

  // Another run holds the lock: who, and an end to the wait.
  const c = await open('test', cfg.env('test'))
  const held = await c.lock('public', 'liftoff_schema_history', { mode: 'advisory', onWait: () => {}, onTrouble: () => {} })
  try {
    cfg.lockTimeout = 1
    await assert.rejects(runner.repair(cfg, 'test'), (e: unknown) => e instanceof LiftoffError && e.code === 'LIFTOFF_LOCK_TIMEOUT' && /postgres/.test(e.message))
  } finally {
    await held.release()
    await c.close()
  }

  // The lease (lock = "table"): taken over during a script, so the run stops before the next one.
  cfg.project.lock = 'table'
  p.write('V4__steal.sql', "update liftoff_schema_history_lock set holder = 'someone@else pid 1 1', expires_at = now() - interval '1 hour';\n")
  p.write('V5__never.sql', 'create table never (id int);\n')
  await assert.rejects(runner.migrate(cfg, 'test'), (e: unknown) => e instanceof LiftoffError && e.code === 'LIFTOFF_LOCK_LOST')
  await assert.rejects(sql(cfg, 'test', 'select 1 from never'))
})

test('PostgreSQL: time limits and conditions', { skip: !base && 'set LIFTOFF_TEST_PG' }, async () => {
  const p = project('postgresql', [['test', `${base}/shop_test`, 'test']])
  await sql(p.cfg(), 'test', pgSchemaReset)
  await limitsAndConditions(p, (s) => `select pg_sleep(${s});`, ['select true', 'select count(*) from generate_series(1, 3)'], ['select false', 'select count(*) from slow_one', 'select 1 where false', 'select null'])
})

test('PostgreSQL: reference data', { skip: !base && 'set LIFTOFF_TEST_PG' }, async () => {
  const p = project('postgresql', [['dev', `${base}/shop_dev`, 'dev'], ['test', `${base}/shop_test`, 'test'], ['scratch', `${base}/shop_scratch`, 'scratch']])
  for (const e of ['dev', 'test', 'scratch']) await sql(p.cfg(), e, pgSchemaReset)
  await referenceRows(p)
})

test('PostgreSQL: the connection is lost during a script', { skip: !base && 'set LIFTOFF_TEST_PG' }, async () => {
  const p = project('postgresql', [['test', `${base}/shop_test`, 'test'], ['admin', `${base}/postgres`, 'dev']])
  await sql(p.cfg(), 'test', pgSchemaReset)
  await lostConnection(p, 'select pg_sleep(20);', () => sql(p.cfg(), 'admin', "select pg_terminate_backend(pid) from pg_stat_activity where datname = 'shop_test'"))
})

test('PostgreSQL: a user with rights on the schema only, not on the database', { skip: !base && 'set LIFTOFF_TEST_PG' }, async () => {
  const p = project('postgresql', [['test', `${base}/shop_test`, 'test'], ['deploy', `${base!.replace(/\/\/[^@]*@/, '//shop_deploy:Liftoff_2026@')}/shop_test`, 'test']])
  const cfg = p.cfg()
  await sql(cfg, 'test', `${pgSchemaReset} drop role if exists shop_deploy; create role shop_deploy login password 'Liftoff_2026'; grant usage, create on schema public to shop_deploy;`)
  p.write('V1__a.sql', 'create table a (id int);\n')
  try {
    for (const lock of ['advisory', 'table'] as const) {
      cfg.project.lock = lock
      assert.equal((await runner.migrate(cfg, 'deploy')).applied.length, lock === 'advisory' ? 1 : 0)
    }
  } finally {
    await sql(cfg, 'test', 'drop owned by shop_deploy; drop role shop_deploy')
  }
})

test('PostgreSQL: the process is killed during a script outside a transaction', { skip: !base && 'set LIFTOFF_TEST_PG' }, async () => {
  const p = project('postgresql', [['test', `${base}/shop_test`, 'test']])
  await sql(p.cfg(), 'test', pgSchemaReset)
  await killedRun(p, 'create table half (id int);\nvacuum half;\nselect pg_sleep(6);\n')
})

test('PostgreSQL: a pg_dump file with COPY data, and psql commands', { skip: !base && 'set LIFTOFF_TEST_PG' }, async () => {
  const p = project('postgresql', [['test', `${base}/shop_test`, 'test']])
  const cfg = p.cfg()
  await sql(cfg, 'test', pgSchemaReset)
  const dump = (t: string) => `\\restrict abc\ncreate table public.${t} (id int, note text);\nCOPY public.${t} (id, note) FROM stdin;\n1\tit's; here\n2\t\\N\n3\tlast\n\\.\n\nCOPY public.${t} (id, note) FROM stdin;\n\\.\n\nalter table public.${t} add primary key (id);\n\\unrestrict abc\n`
  p.write('V1__dump.sql', dump('a'))
  p.write('V2__outside.sql', `${dump('b')}vacuum b;\n`)
  const said: string[] = []
  await runner.migrate(cfg, 'test', {}, (_l, m) => said.push(m))
  for (const t of ['a', 'b']) await sql(cfg, 'test', `do $$ begin if (select count(*) || ',' || count(note) || ',' || max(note) from ${t}) <> '3,2,last' then raise 'wrong rows'; end if; end $$`)
  // Bad rows fail the script, and nothing of it stays.
  p.write('V3__bad.sql', 'create table c (id int);\ncopy c from stdin;\n1\nx\n\\.\n')
  await assert.rejects(runner.migrate(cfg, 'test'), (e: unknown) => e instanceof MigrationError && /invalid input syntax/.test(e.message))
  await assert.rejects(sql(cfg, 'test', 'select 1 from c'))
  p.write('V3__bad.sql', 'create table c (id int);\n')
  p.write('V4__psql.sql', 'select 1;\n\\i other.sql\n')
  await assert.rejects(runner.migrate(cfg, 'test'), /V4__psql\.sql:2.*\\i.*psql/s)
  // A callback is looked at before the first callback runs.
  p.write('before-migrate.sql', 'create table by_callback (id int);\n\\i other.sql\n')
  await assert.rejects(runner.migrate(cfg, 'test'), /before-migrate\.sql:2: \\i is a command of psql/)
  p.remove('before-migrate.sql')
  assert.equal((await runner.info(cfg, 'test')).find((i) => i.script === 'V3__bad.sql')!.state, 'pending', 'said before anything runs')
})

test('PostgreSQL: rules know how big a table is', { skip: !base && 'set LIFTOFF_TEST_PG' }, async () => {
  const p = project('postgresql', [['test', `${base}/shop_test`, 'test']])
  await sql(p.cfg(), 'test', pgSchemaReset)
  await sizes(p, 'analyze big')
})

test('PostgreSQL: a data change in batches', { skip: !base && 'set LIFTOFF_TEST_PG' }, async () => {
  const p = project('postgresql', [['test', `${base}/shop_test`, 'test']])
  await sql(p.cfg(), 'test', pgSchemaReset)
  await batches(p, (set, where) => `update jobs set ${set} where id in (select id from jobs where ${where} limit 10)`, 'delete from jobs where id in (select id from jobs limit 10)')
})

test('PostgreSQL: a moved project whose scripts make a schema', { skip: !base && 'set LIFTOFF_TEST_PG' }, async () => {
  const c = await open('postgres', { url: `${base}/postgres`, role: 'prod', allow_clean: false, placeholders: {} })
  for (const db of ['shop_mv', 'shop_mv_scratch']) {
    await c.batch(`drop database if exists ${db} with (force)`)
    await c.batch(`create database ${db}`)
  }
  await c.close()
  await movedSchemas('postgresql', `${base}/shop_mv`, `${base}/shop_mv_scratch`)
})
