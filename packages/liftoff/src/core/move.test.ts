import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { Config } from './config.ts'
import { open } from './db.ts'
import { createProject, finish, prove, readOld, record, stage, startFrom, type Connection, type Move } from './move.ts'
import { info, migrate } from './runner.ts'

process.env.LIFTOFF_NO_KEYRING ??= '1'

const tmp = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'lo-move-')))
const make = (files: Record<string, string>) => {
  const dir = tmp()
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true })
    fs.writeFileSync(path.join(dir, f), text)
  }
  return dir
}
const all = (dir: string): Record<string, string> =>
  Object.fromEntries((fs.readdirSync(dir, { recursive: true, withFileTypes: true }) as fs.Dirent[]).filter((f) => f.isFile()).map((f) => path.join(f.parentPath, f.name)).sort().map((f) => [path.relative(dir, f).replaceAll('\\', '/'), fs.readFileSync(f, 'latin1')]))

async function database(statements: string): Promise<string> {
  const url = `sqlite:${tmp().replaceAll('\\', '/')}/shop.db`
  const c = await open('x', { url, role: 'test', allow_clean: false, placeholders: {} })
  await c.batch(statements)
  await c.close()
  return url
}
async function rows(url: string, sql: string): Promise<unknown[][]> {
  const c = await open('x', { url, role: 'test', allow_clean: false, placeholders: {} })
  try {
    return await c.query(sql)
  } finally {
    await c.close()
  }
}
const env = (name: string, url: string, role: Connection['role'] = 'test'): Connection => ({ name, url, role })
const CUSTOMERS = 'create table customers (id integer primary key);\n'
const ORDERS = 'create table orders (id integer primary key);\n'

const gomigrate = () => make({ 'm/1_customers.up.sql': CUSTOMERS, 'm/1_customers.down.sql': 'drop table customers;\n', 'm/2_orders.up.sql': ORDERS })

test('golang-migrate: scripts, the proof, and what ran on each database', async () => {
  const from = gomigrate()
  const before = all(from)
  const plan = readOld('golang-migrate', from, { engine: 'sqlite' })
  assert.deepEqual(plan.scripts.map((s) => [s.from, s.name, s.undo]), [['m/1_customers.up.sql', 'V1__customers.sql', 'drop table customers;\n'], ['m/2_orders.up.sql', 'V2__orders.sql', undefined]])
  const table = 'create table schema_migrations (version uint64, dirty bool);'
  const prod = await database(`${CUSTOMERS}${ORDERS}${table} insert into schema_migrations values (2, 0);`)
  const behind = await database(`${CUSTOMERS}${table} insert into schema_migrations values (1, 0);`)
  const scratch = await database('')
  const to = path.join(tmp(), 'new', 'shop')
  const move: Move = { tool: 'golang-migrate', from, to, name: 'shop', engine: 'sqlite', environments: [env('prod', prod, 'prod'), env('test', behind), env('scratch', scratch, 'scratch')], plan }

  const s = stage(move)
  try {
    const p = await prove(s.cfg, 'prod', {})
    assert.deepEqual([p.recorded, p.waiting, p.differences], [['V1__customers.sql', 'V2__orders.sql'], [], []])
    const t = await prove(s.cfg, 'test', {})
    assert.deepEqual([t.recorded, t.waiting, t.differences], [['V1__customers.sql'], ['V2__orders.sql'], []])
  } finally {
    s.remove()
  }
  assert.equal(fs.existsSync(s.cfg.root), false)
  assert.equal(fs.existsSync(to), false, 'nothing is written before the project is made')
  assert.deepEqual((await rows(prod, "select name from sqlite_master where type = 'table' order by 1")).flat(), ['customers', 'orders', 'schema_migrations'], 'the proof changes nothing in the database')

  createProject(move, false)
  assert.deepEqual(Object.keys(all(to)).filter((f) => f.startsWith('migrations/')), ['migrations/U1__customers.sql', 'migrations/V1__customers.sql', 'migrations/V2__orders.sql'])
  const cfg = Config.load(to)
  await record(cfg, 'prod', {})
  await record(cfg, 'test', {})
  assert.deepEqual((await info(cfg, 'test')).map((i) => i.state), ['applied', 'pending'])
  assert.deepEqual((await migrate(cfg, 'test')).applied.map((a) => a.script), ['V2__orders.sql'])
  assert.deepEqual((await migrate(cfg, 'prod')).applied, [])
  await assert.rejects(record(cfg, 'prod', {}), /already has/)
  assert.deepEqual(await rows(prod, 'select version, dirty from schema_migrations'), [[2, 0]], "the old tool's table stays as it was")
  assert.deepEqual(all(from), before, 'the old files stay as they were')
  finish(to)
  assert.equal(fs.existsSync(path.join(to, 'liftoff.move.json')), false)
  await assert.rejects(record(cfg, 'test', {}), /liftoff\.move\.json/)
})

test('a database that differs is not recorded, unless that is accepted', async () => {
  const from = gomigrate()
  const url = await database(`${CUSTOMERS} create table extra (id integer); create table schema_migrations (version uint64, dirty bool); insert into schema_migrations values (1, 0);`)
  const move: Move = { tool: 'golang-migrate', from, to: path.join(tmp(), 'shop'), name: 'shop', engine: 'sqlite', environments: [env('prod', url, 'prod'), env('scratch', await database(''), 'scratch')], plan: readOld('golang-migrate', from, { engine: 'sqlite' }) }
  createProject(move, false)
  const cfg = Config.load(move.to)
  await assert.rejects(record(cfg, 'prod', {}), (e: { code?: string; message: string }) => e.code === 'LIFTOFF_BASELINE_DIFFERS' && e.message.includes('extra'))
  assert.equal((await rows(url, "select count(*) from sqlite_master where name like 'liftoff%'"))[0][0], 0, 'nothing was written')
  assert.deepEqual((await record(cfg, 'prod', { acceptDifferences: true })).differences.map((d) => d.name), ['extra'])
})

test('stops: a dirty database, a scratch database that is in use or is the database itself', async () => {
  const from = gomigrate()
  const plan = readOld('golang-migrate', from, { engine: 'sqlite' })
  const dirty = await database(`${CUSTOMERS} create table schema_migrations (version uint64, dirty bool); insert into schema_migrations values (1, 1);`)
  const used = await database('create table mine (id integer);')
  const at = (environments: Connection[]) => stage({ tool: 'golang-migrate', from, to: 'x', name: 'shop', engine: 'sqlite', environments, plan })
  await assert.rejects(prove(at([env('a', dirty), env('scratch', await database(''), 'scratch')]).cfg, 'a', {}), /dirty/)
  const clean = await database(`${CUSTOMERS} create table schema_migrations (version uint64, dirty bool); insert into schema_migrations values (1, 0);`)
  await assert.rejects(prove(at([env('a', clean), env('scratch', used, 'scratch')]).cfg, 'a', { keepScratch: true }), /mine|has objects|not empty/)
  assert.equal((await rows(used, 'select count(*) from mine'))[0][0], 0, 'and it is not erased')
  await assert.rejects(prove(at([env('a', clean), env('scratch', clean, 'scratch')]).cfg, 'a', {}), /same database/)
  // The same file, written another way.
  const again = clean.replace('/shop.db', '/../') + path.basename(path.dirname(clean)) + '/shop.db'
  await assert.rejects(prove(at([env('a', clean), env('scratch', again, 'scratch')]).cfg, 'a', {}), /same database/)
  assert.equal((await rows(clean, 'select count(*) from customers'))[0][0], 0)
  const never = await database(CUSTOMERS)
  await assert.rejects(prove(at([env('a', never), env('scratch', await database(''), 'scratch')]).cfg, 'a', {}), /schema_migrations/)
})

test('dbmate: both directions in one file, and a script that was skipped', async () => {
  const from = make({
    '.env': 'DATABASE_URL="sqlite:db/shop.db"\n',
    'db/migrations/1_a.sql': `-- migrate:up\n${CUSTOMERS}\n-- migrate:down\ndrop table customers;\n`,
    'db/migrations/2_b.sql': `-- migrate:up transaction:false\n${ORDERS}-- migrate:down\n`,
    'db/migrations/3_c.sql': `-- migrate:up\ncreate table c (id integer);\n-- migrate:down\ndrop table c;\n-- migrate:up\ncreate table d (id integer);\n`,
  })
  const plan = readOld('dbmate', from)
  assert.equal(plan.engine, 'sqlite')
  assert.equal(plan.connections[0].url, `sqlite:${from.replaceAll('\\', '/')}/db/shop.db`, 'a file is found from the old folder')
  assert.deepEqual(plan.scripts.map((s) => [s.name, s.sql, s.undo]), [
    ['V1__a.sql', CUSTOMERS, 'drop table customers;\n'],
    ['V2__b.sql', ORDERS, undefined],
    ['V3__c.sql', 'create table c (id integer);\ncreate table d (id integer);\n', 'drop table c;\n'],
  ])
  const url = await database(`${CUSTOMERS} create table c (id integer); create table d (id integer); create table schema_migrations (version varchar(128) primary key); insert into schema_migrations values ('1'), ('3'), ('9');`)
  const s = stage({ tool: 'dbmate', from, to: 'x', name: 'shop', engine: 'sqlite', environments: [env('a', url), env('scratch', await database(''), 'scratch')], plan })
  const p = await prove(s.cfg, 'a', {})
  assert.deepEqual([p.recorded, p.skipped, p.unknown, p.differences], [['V1__a.sql', 'V3__c.sql'], ['V2__b.sql'], ['9'], []])
})

test('Atlas: names, a file without one, a baseline, and a revision that is half done', async () => {
  const from = make({ 'atlas.sum': 'h1:x', '1_a.sql': CUSTOMERS, '2.sql': `-- atlas:txmode none\n${ORDERS}`, '3_c.sql': 'create table c (id integer);\n', 'sub/not-one.sql': 'select 1;', '9_check.sql': '-- atlas:checkpoint\n\ncreate table all_of_it (id integer);' })
  const plan = readOld('atlas', from, { engine: 'sqlite' })
  assert.deepEqual(plan.scripts.map((s) => s.name), ['V1__a.sql', 'V2__migration.sql', 'V3__c.sql'])
  assert.match(plan.not_carried.map((n) => n.what + n.why).join('\n'), /9_check\.sql.*checkpoint/)
  const table = 'create table atlas_schema_revisions (version text, description text, type integer, applied integer, total integer, executed_at datetime, error text);'
  const url = await database(`${CUSTOMERS}${ORDERS} create table c (id integer); ${table} insert into atlas_schema_revisions values ('.atlas_cloud_identifier','x',2,0,0,'2026-01-01',''),('2','',1,0,0,'2026-11-02 10:00:00+00:00',null),('3','c',2,1,1,'2026-11-03 10:00:00+00:00','');`)
  const s = stage({ tool: 'atlas', from, to: 'x', name: 'shop', engine: 'sqlite', environments: [env('a', url), env('scratch', await database(''), 'scratch')], plan })
  const p = await prove(s.cfg, 'a', {})
  assert.deepEqual([p.recorded, p.waiting, p.unknown, p.differences], [['<< baseline >>', 'V3__c.sql'], [], [], []])
  const half = await database(`${table} insert into atlas_schema_revisions values ('1','a',2,0,1,'2026-11-03','boom');`)
  const h = stage({ tool: 'atlas', from, to: 'x', name: 'shop', engine: 'sqlite', environments: [env('a', half), env('scratch', await database(''), 'scratch')], plan })
  await assert.rejects(prove(h.cfg, 'a', {}), /1.*(half|not finished)/)
})

test('DbUp: numbers in the order the scripts ran, variables, and C# scripts', async () => {
  const from = make({
    'Db/Db.csproj': '<PackageReference Include="dbup-sqlite" />',
    'Db/Scripts/Script10.sql': 'create table $pre$_ten (id integer);\n',
    'Db/Scripts/Script2 - b.sql': ORDERS,
    'Db/Scripts/Code.cs': 'public class Code : IScript {}',
  })
  const byName = readOld('dbup', from, { engine: 'sqlite' })
  assert.deepEqual(byName.scripts.map((s) => s.name), ['V0001__Script10.sql', 'V0002__Script2_b.sql'])
  assert.deepEqual(byName.variables, ['pre'])
  assert.match(byName.not_carried.map((n) => n.what + n.why).join(), /Code\.cs/)
  const url = await database(`${ORDERS} create table shop_ten (id integer); create table SchemaVersions (SchemaVersionID integer primary key, ScriptName text, Applied datetime); insert into SchemaVersions values (1,'Db.Scripts.Script2 - b.sql','2026-11-01 10:00:00'),(2,'Db.Scripts.Script10.sql','2026-11-02 10:00:00');`)
  const plan = readOld('dbup', from, { engine: 'sqlite', variables: { pre: 'shop' }, ran: ['Db.Scripts.Script2 - b.sql', 'Db.Scripts.Script10.sql'] })
  assert.deepEqual(plan.scripts.map((s) => s.name), ['V0001__Script2_b.sql', 'V0002__Script10.sql'])
  assert.equal(plan.scripts[1].sql, 'create table ${pre}_ten (id integer);\n')
  const move: Move = { tool: 'dbup', from, to: path.join(tmp(), 'shop'), name: 'shop', engine: 'sqlite', environments: [env('a', url), env('scratch', await database(''), 'scratch')], plan }
  createProject(move, false)
  const r = await record(Config.load(move.to), 'a', {})
  assert.deepEqual([r.recorded, r.differences], [['V0001__Script2_b.sql', 'V0002__Script10.sql'], []])
  assert.match(String((await rows(url, 'select installed_on from liftoff_schema_history order by installed_rank'))[0][0]), new RegExp(new Date('2026-11-01 10:00:00').toISOString().slice(0, 19)), 'the date it ran is kept')
})

test('Liquibase: what ran is matched on id, author and file', async () => {
  const from = make({ 'liquibase.properties': 'changelogFile=c.sql\nurl=jdbc:sqlite:shop.db\n', 'c.sql': `--liquibase formatted sql\n--changeset ann:1\n${CUSTOMERS}--changeset ann:2\n${ORDERS}--changeset ann:v runOnChange:true\ncreate view v as select 1 as one;\n` })
  const plan = readOld('liquibase', from)
  const url = await database(`${CUSTOMERS} create view v as select 1 as one; create table DATABASECHANGELOGLOCK (id int); create table DATABASECHANGELOG (ID text, AUTHOR text, FILENAME text, DATEEXECUTED text, ORDEREXECUTED int, EXECTYPE text); insert into DATABASECHANGELOG values ('1','ann','db/c.sql','2026-11-01T10:00:00',1,'EXECUTED'),('2','ann','c.sql','2026-11-01T10:00:00',2,'MARK_RAN'),('v','ann','c.sql','2026-11-01T10:00:00',3,'RERAN');`)
  const move: Move = { tool: 'liquibase', from, to: path.join(tmp(), 'shop'), name: 'shop', engine: 'sqlite', environments: [env('a', url), env('scratch', await database(''), 'scratch')], plan }
  createProject(move, false)
  const cfg = Config.load(move.to)
  const r = await record(cfg, 'a', {})
  assert.deepEqual([r.recorded, r.unknown, r.differences], [['V0001__create_customers.sql', 'V0002__create_orders.sql', 'R__v.sql'], [], []])
  assert.deepEqual((await info(cfg, 'a')).map((i) => i.state), ['applied', 'skipped', 'applied'])
})

test('Flyway: other names, more folders, its settings, and its own history', async () => {
  const from = make({
    'flyway.toml': '[environments.production]\nurl = "jdbc:sqlite:prod.db"\n[flyway]\nlocations = ["filesystem:a", "filesystem:b"]\nsqlMigrationPrefix = "M"\n[flyway.placeholders]\nowner = "me"\n',
    'a/M1__customers.sql': CUSTOMERS, 'b/x/M2__orders.sql': ORDERS, 'b/afterMigrate.sql': 'select 1;', 'b/M3__java.java': '',
  })
  const plan = readOld('flyway', from)
  assert.deepEqual(plan.scripts.map((s) => [s.from, s.name]), [['a/M1__customers.sql', 'V1__customers.sql'], ['b/afterMigrate.sql', 'afterMigrate.sql'], ['b/x/M2__orders.sql', 'V2__orders.sql']])
  assert.deepEqual(plan.placeholders, { owner: 'me' })
  assert.match(plan.not_carried.map((n) => n.what + n.why).join('\n'), /M3__java\.java/)
  const url = plan.connections[0].url
  const c = await open('x', { url, role: 'test', allow_clean: false, placeholders: {} })
  await c.batch(`${CUSTOMERS}${ORDERS}`)
  await c.ensureHistory('', 'flyway_schema_history')
  await c.insertHistory('', 'flyway_schema_history', { version: '1', description: 'customers', type: 'SQL', script: 'M1__customers.sql', checksum: 5, executionTime: 7, success: true })
  await c.insertHistory('', 'flyway_schema_history', { version: '2', description: 'orders', type: 'SQL', script: 'x/M2__orders.sql', checksum: null, executionTime: 7, success: true })
  await c.close()
  const move: Move = { tool: 'flyway', from, to: path.join(tmp(), 'shop'), name: 'shop', engine: 'sqlite', environments: [...plan.connections, env('scratch', await database(''), 'scratch')], plan }
  createProject(move, false)
  const r = await record(Config.load(move.to), 'production', {})
  assert.deepEqual([r.recorded, r.edited.length, r.differences], [['V1__customers.sql', 'V2__orders.sql'], 2, []])
})

test('a new start, for every tool', async () => {
  const url = await database(`${CUSTOMERS} create table alembic_version (version_num text);`)
  const other = await database(`${CUSTOMERS}`)
  const from = make({ 'alembic.ini': `[alembic]\nsqlalchemy.url = ${url.replace('sqlite:', 'sqlite:///')}\n` })
  const plan = readOld('alembic', from)
  assert.deepEqual([plan.keep, plan.connections[0].url], [false, url])
  const move: Move = { tool: 'alembic', from, to: path.join(tmp(), 'shop'), name: 'shop', engine: 'sqlite', environments: [env('prod', url, 'prod'), env('test', other), env('scratch', await database(''), 'scratch')], plan }
  move.plan = await startFrom(move, 'prod')
  assert.equal(move.plan.scripts[0].name, 'B0001__existing_schema.sql')
  assert.doesNotMatch(move.plan.scripts[0].sql, /alembic_version/)
  const s = stage(move)
  assert.deepEqual((await prove(s.cfg, 'test', {})).differences, [])
  createProject(move, false)
  const cfg = Config.load(move.to)
  for (const e of ['prod', 'test']) assert.deepEqual((await record(cfg, e, {})).recorded, ['B0001__existing_schema.sql'])
  assert.deepEqual((await migrate(cfg, 'prod')).applied, [])
})

test('the new folder: asked again when it is in use, and nothing there is replaced', () => {
  const from = gomigrate()
  const plan = readOld('golang-migrate', from, { engine: 'sqlite' })
  const move = (to: string): Move => ({ tool: 'golang-migrate', from, to, name: 'shop', engine: 'sqlite', environments: [], plan })
  const used = make({ 'package.json': '{}' })
  assert.throws(() => createProject(move(used), false), (e: { code?: string }) => e.code === 'LIFTOFF_FOLDER_IN_USE')
  assert.deepEqual(Object.keys(all(used)), ['package.json'])
  createProject(move(used), true)
  assert.equal(all(used)['package.json'], '{}')
  for (const files of [{ 'liftoff.toml': 'mine' }, { 'migrations/1_customers.up.sql': 'mine' }, { 'liftoff.move.json': 'mine' }] as Record<string, string>[]) {
    const dir = make(files)
    assert.throws(() => createProject(move(dir), true))
    assert.deepEqual(all(dir), files)
  }
  // Something that goes wrong halfway leaves the folder as it was.
  const half = path.join(tmp(), 'shop')
  assert.throws(() => createProject({ ...move(half), environments: [env('not a name', 'sqlite:x.db')] }, false), /names/)
  assert.equal(fs.existsSync(half), false)
})
