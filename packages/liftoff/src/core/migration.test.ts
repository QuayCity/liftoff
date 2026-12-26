import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import {
  applyPlaceholders,
  callbackEvent,
  holds,
  isFor,
  parseExpression,
  parseSeconds,
  checksum,
  encodingNote,
  compareVersions,
  misnamed,
  mysqlNeedsNoTransaction,
  needsNoTransaction,
  oracleNeedsNoTransaction,
  sqliteNeedsNoTransaction,
  tsqlNeedsNoTransaction,
  nextVersion,
  versionNote,
  parseName,
  parseVersion,
  scan,
  splitBatches,
  splitStatements,
  type Script,
} from './migration.ts'

test('file names', () => {
  assert.deepEqual(parseName('V1.2__add_orders.sql'), { kind: 'versioned', version: '1.2', description: 'add orders' })
  assert.deepEqual(parseName('R__views.sql'), { kind: 'repeatable', version: undefined, description: 'views' })
  assert.equal(parseName('U3__x.sql')?.kind, 'undo')
  assert.equal(parseName('R1__x.sql'), undefined)
  assert.equal(parseName('V__x.sql'), undefined)
  assert.equal(parseName('readme.md'), undefined)
})

test('callback file names', () => {
  assert.equal(callbackEvent('after-migrate.sql'), 'after-migrate')
  assert.equal(callbackEvent('after-migrate__grants.sql'), 'after-migrate')
  assert.equal(callbackEvent('afterMigrate.sql'), 'after-migrate', "Flyway's name")
  assert.equal(callbackEvent('beforeEachMigrate__log.sql'), 'before-each-script')
  assert.equal(callbackEvent('after-migrate-error.sql'), 'after-migrate-error')
  assert.equal(callbackEvent('after-migrate.txt'), undefined)
  assert.equal(callbackEvent('afterValidate.sql'), undefined, 'an event LiftOff does not have')
  assert.equal(callbackEvent('toString.sql'), undefined)
  assert.equal(callbackEvent('V1__after-migrate.sql'), undefined)
  assert.equal(parseName('after-migrate__grants.sql'), undefined, 'not a migration')
})

test('versions sort as numbers', () => {
  const v = (s: string) => parseVersion(s)!
  assert.ok(compareVersions(v('1.10'), v('1.9')) > 0)
  assert.ok(compareVersions(v('2'), v('1.99')) > 0)
  assert.equal(compareVersions(v('1.0'), v('1')), 0)
  assert.equal(compareVersions(v('1_2'), v('1.2')), 0)
  assert.equal(parseVersion('1.a'), undefined)
})

test('files with a byte order mark: UTF-8 and UTF-16 give the same SQL and checksum as without', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-bom-'))
  const sql = "insert into a values ('é');\n"
  const swapped = Buffer.from(sql, 'utf16le').swap16()
  fs.writeFileSync(path.join(dir, 'V1__plain.sql'), sql)
  fs.writeFileSync(path.join(dir, 'V2__utf8.sql'), `\ufeff${sql}`)
  fs.writeFileSync(path.join(dir, 'V3__utf16le.sql'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(sql, 'utf16le')]))
  fs.writeFileSync(path.join(dir, 'V4__utf16be.sql'), Buffer.concat([Buffer.from([0xfe, 0xff]), swapped]))
  const all = scan(dir)
  assert.deepEqual(all.map((s) => s.sql), [sql, sql, sql, sql])
  assert.equal(new Set(all.map((s) => s.checksum)).size, 1)
  assert.deepEqual(all.map((s) => s.encoding), [undefined, 'UTF-8 with a byte order mark', 'UTF-16', 'UTF-16'])
  assert.match(encodingNote(all)!, /V2__utf8\.sql, V3__utf16le\.sql \(UTF-16\), V4__utf16be\.sql \(UTF-16\)/)
  assert.equal(encodingNote([all[0], { ...all[1], sql: '-- liftoff:allow file-encoding: SSMS\n' }]), undefined)
  assert.match(encodingNote(Array.from({ length: 9 }, () => all[1]))!, /and 4 more/)
  fs.writeFileSync(path.join(dir, 'V5__old.sql'), Buffer.from(sql, 'latin1'))
  assert.throws(() => scan(dir), /V5__old.sql is not valid UTF-8; save it as UTF-8/)
})

test('checksum ignores line endings and the BOM', () => {
  const enc = (s: string) => new TextEncoder().encode(s)
  const lf = checksum(enc('create table a();\nselect 1;\n'))
  assert.equal(checksum(enc('create table a();\r\nselect 1;\r\n')), lf)
  assert.equal(checksum(new Uint8Array([0xef, 0xbb, 0xbf, ...enc('create table a();\nselect 1;\n')])), lf)
  assert.notEqual(checksum(enc('create table b();\nselect 1;\n')), lf)
})

test('checksums equal what Flyway stores (black-box fixtures)', () => {
  const dir = path.join(import.meta.dirname, '../../test/fixtures/checksum')
  const wrong: string[] = []
  for (const line of fs.readFileSync(path.join(dir, 'expected.txt'), 'utf8').split(/\r?\n/)) {
    if (!line.trim() || line.startsWith('#')) continue
    const [file, sum] = line.split(' ')
    const ours = checksum(fs.readFileSync(path.join(dir, file)))
    if (ours !== Number(sum)) wrong.push(`${file}: flyway ${sum}, liftoff ${ours}`)
  }
  assert.deepEqual(wrong, [])
})

test('next versions', () => {
  const now = new Date(Date.UTC(2026, 9, 8, 11, 4))
  const mk = (v: string): Script => ({ kind: 'versioned', version: parseVersion(v), description: '', fileName: '', path: '', checksum: 0, sql: '' })
  assert.equal(nextVersion([], now), '0001', 'a new project counts V0001, V0002, V0003')
  assert.equal(nextVersion([mk('0001'), mk('0002')], now), '0003')
  assert.equal(nextVersion([mk('1'), mk('2'), mk('10')], now), '0011', 'unpadded counters continue with four digits')
  assert.equal(nextVersion([mk('9999')], now), '10000', 'past 9,999 it just keeps counting')
  assert.equal(nextVersion([mk('007')], now), '0008')
  assert.equal(nextVersion([mk('1.9')], now), '1.10')
  assert.equal(nextVersion([mk('20261001.0900')], now), '20261008.1104')
  assert.equal(nextVersion([mk('20261008.1104')], now), '20261008.1105', 'same minute as the latest: bump instead of colliding')
})

test('GO batches', () => {
  const sql = "create table a (id int)\nGO\ncreate proc p as select 'GO\ngo' /* \nGO\n */\n  go 2 -- twice\n\nGO\nselect 1\ngo;\n"
  const b = splitBatches(sql)
  assert.equal(b.length, 3, JSON.stringify(b))
  assert.deepEqual(b[0], { sql: 'create table a (id int)\n', times: 1 })
  assert.ok(b[1].sql.includes("'GO\ngo'") && b[1].sql.includes('/* \nGO\n */') && b[1].times === 2)
  assert.equal(b[2].sql, 'select 1\ngo;\n', '`go;` is not a separator')
  assert.deepEqual(splitBatches('select 1'), [{ sql: 'select 1', times: 1 }])
  assert.deepEqual(splitBatches('\nGO\n'), [])
})

test('placeholders', () => {
  const v = new Map([['app_user', 'svc_shop']])
  const sql = "grant select on orders to ${app_user}; select '${not a name}', $$x$$;"
  assert.equal(applyPlaceholders(sql, v, true, 'V1'), "grant select on orders to svc_shop; select '${not a name}', $$x$$;")
  assert.throws(() => applyPlaceholders('${who}', v, true, 'V1'), /V1 uses placeholders with no value: who/)
  assert.equal(applyPlaceholders('${who}', v, false, 'V1'), '${who}', 'projects without placeholders are untouched')
})

test('statements split on ; outside quotes, dollar quotes and comments', () => {
  const sql =
    "create table a(x text default 'a;b'); -- c;\n" +
    'create function f() returns int as $body$ select 1; $body$ language sql;\n' +
    '/* x; */ create index concurrently i on a(x);\n-- trailing comment'
  const s = splitStatements(sql)
  assert.equal(s.length, 3, JSON.stringify(s))
  assert.ok(s[1].includes('$body$ select 1; $body$'))
  assert.ok(needsNoTransaction(s[2]))
  assert.ok(!needsNoTransaction(s[0]))
})

test("BUG-010: names that do not fit the history table are refused before anything runs", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-long-'))
  fs.writeFileSync(path.join(dir, `V1__${'a'.repeat(201)}.sql`), 'select 1;\n')
  assert.throws(() => scan(dir), /the description is 201 characters; the history table holds 200/)
  fs.rmSync(dir, { recursive: true })
  fs.mkdirSync(dir)
  fs.writeFileSync(path.join(dir, `V${'1'.repeat(51)}__x.sql`), 'select 1;\n')
  assert.throws(() => scan(dir), /the version is 51 characters; the history table holds 50/)
})

test('from V9990 on, a note says to rebaseline with a restart', () => {
  const mk = (kind: 'versioned' | 'baseline', v: string): Script => ({ kind, version: parseVersion(v), description: '', fileName: '', path: '', checksum: 0, sql: '' })
  assert.equal(versionNote([mk('versioned', '9989')]), undefined)
  assert.match(versionNote([mk('versioned', '0005'), mk('versioned', '9990')]) ?? '', /rebaseline --restart/)
  assert.match(versionNote([mk('baseline', '9995')]) ?? '', /9995/)
  assert.equal(versionNote([mk('versioned', '20261008.1104')]), undefined, 'timestamps have no limit')
  assert.equal(versionNote([]), undefined)
})

test('for and topic expressions: not, and, or (or a comma), parentheses; no case', () => {
  const t = (expr: string, ...words: string[]) => holds(parseExpression(expr, 'x'), new Set(words))
  assert.equal(t('prod', 'prod'), true)
  assert.equal(t('PROD', 'prod'), true)
  assert.equal(t('not prod', 'test'), true)
  assert.equal(t('dev, test', 'test'), true)
  assert.equal(t('test or dev and eu', 'test'), true, 'and binds tighter than or')
  assert.equal(t('(test or dev) and eu', 'test'), false)
  assert.equal(t('!prod and not scratch', 'dev'), true)
  for (const bad of ['', 'prod and', '(prod', 'prod)', 'and', 'prod test']) assert.throws(() => parseExpression(bad, 'V1__x.sql: liftoff:for'), /V1__x\.sql: liftoff:for/)
})

test('scripts carry their -- liftoff:for and -- liftoff:topic lines', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-for-'))
  fs.writeFileSync(path.join(dir, 'V1__seed.sql'), '-- liftoff:for dev or test\n-- liftoff:topic JIRA-12, billing\ninsert into t values (1);\n')
  fs.writeFileSync(path.join(dir, 'V2__plain.sql'), 'select 1;\n')
  const [seed, plain] = scan(dir)
  assert.deepEqual([seed.for, seed.topics], ['dev or test', ['JIRA-12', 'billing']])
  assert.deepEqual([plain.for, plain.topics], [undefined, undefined])
  assert.equal(isFor(seed, { name: 'qa', role: 'test' }), true, 'by role')
  assert.equal(isFor(seed, { name: 'live', role: 'prod' }), false)
  assert.equal(isFor(plain, { name: 'live', role: 'prod' }), true)
  fs.writeFileSync(path.join(dir, 'V3__twice.sql'), '-- liftoff:for dev\n-- liftoff:for test\n')
  assert.throws(() => scan(dir), /one -- liftoff:for line per script/)
  fs.writeFileSync(path.join(dir, 'V3__twice.sql'), '-- liftoff:for dev and\n')
  assert.throws(() => scan(dir), /V3__twice.sql: liftoff:for 'dev and': it ends too early/)
  fs.writeFileSync(path.join(dir, 'V3__twice.sql'), '-- liftoff:topic not\n')
  assert.throws(() => scan(dir), /'not' cannot be a topic/)
})

test('SQL files whose name is neither a script nor a callback are listed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-names-'))
  fs.mkdirSync(path.join(dir, 'sub'))
  for (const f of ['V1__ok.sql', 'R__view.sql', 'after-migrate__a.sql', 'beforeMigrate.sql', 'V3_typo.sql', 'v4__lower.sql', 'notes.md', 'sub/helper.sql']) fs.writeFileSync(path.join(dir, f), 'select 1;')
  assert.deepEqual(misnamed(dir), ['V3_typo.sql', 'sub/helper.sql', 'v4__lower.sql'])
  assert.deepEqual(misnamed(path.join(dir, 'nowhere')), [])
})

test('only statements that cannot run in a transaction make a script run outside one', () => {
  const outside = (f: (sql: string) => boolean, yes: string[], no: string[]) => {
    for (const sql of yes) assert.equal(f(sql), true, sql)
    for (const sql of no) assert.equal(f(sql), false, sql)
  }
  outside(
    needsNoTransaction,
    ['create unique index concurrently i on t (a);', 'select 1; VACUUM t;', 'drop index concurrently i;', 'reindex table concurrently t;', 'alter table p detach partition p1 concurrently;', 'create database x;', 'alter system set a = 1;', 'alter database x set tablespace y;'],
    ['-- vacuum later\ncreate table t (id int);', 'alter table t add column vacuumed_at date;', "insert into t values ('create database x; vacuum');", 'create table t (vacuum int);', 'refresh materialized view concurrently m;', "create function f() returns void as $$ begin raise 'vacuum;'; end $$ language plpgsql;"],
  )
  outside(
    tsqlNeedsNoTransaction,
    ['ALTER DATABASE CURRENT SET RECOVERY SIMPLE', 'SELECT 1\nBACKUP DATABASE x TO DISK = N\'x\'', 'RESTORE LOG x', 'EXEC sp_configure a, 1; RECONFIGURE', 'CREATE FULLTEXT CATALOG c', "EXEC('ALTER DATABASE x SET ONLINE')", "EXEC sp_executesql N'BACKUP DATABASE x TO y'"],
    ["PRINT 'backup done'", '-- restore the old rows\nUPDATE t SET a = 1 WHERE b = 2', 'GRANT CREATE DATABASE TO app', 'ALTER TABLE t ADD [backup ] int', 'CREATE PROCEDURE p AS\nBACKUP DATABASE x TO y'],
  )
  outside(
    mysqlNeedsNoTransaction,
    ['create table t (id int);', 'insert into t values (1);\ntruncate t;', 'DELIMITER //\nCREATE PROCEDURE p() BEGIN END//', 'lock tables t write;', "prepare s from 'drop table t';"],
    ["insert into t values ('drop table x');", 'update t set `create` = 1 where a = 2;', "select 1 where note like '%alter%'; -- drop it"],
  )
  outside(
    oracleNeedsNoTransaction,
    ['create table t (id number);', "begin execute immediate 'create table x (id number)'; end;\n/", 'comment on table t is \'x\';'],
    ["insert into t values ('truncate');", 'update t set audit_note = 1; -- drop'],
  )
  outside(sqliteNeedsNoTransaction, ['vacuum;', 'PRAGMA foreign_keys = off;'], ["insert into t values ('vacuum');", 'create table vacuum_log (id integer);', 'pragma user_version = 3;'])
})

test('statements stay whole: escaped quotes, nested comments, BEGIN ATOMIC bodies, rules', () => {
  const whole = [
    "insert into t values (E'it\\'s; ok')",
    'select 1 /* a /* b */ ; c */ + 1',
    'create function f(a int) returns int language sql begin atomic select case when a = 1 then 2 end; select 3; end',
    'create rule r as on insert to t do also (insert into a values (1); insert into b values (1))',
    'do $x$ begin perform 1; end $x$',
  ]
  assert.deepEqual(splitStatements(whole.join(';\n') + ';\n-- the end\n'), whole)
})

test('conditions and a time limit in a script', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-marks-'))
  const one = (name: string, sql: string) => {
    fs.rmSync(dir, { recursive: true })
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(dir, name), sql)
    return scan(dir)[0]
  }
  const s = one('V1__a.sql', '-- liftoff:require select 1;\n-- liftoff:require select 2\n-- liftoff:timeout 10m\nselect 3;\n')
  assert.deepEqual([s.require, s.requireFail, s.timeout], [['select 1', 'select 2'], 'stop', 600])
  assert.equal(one('V1__a.sql', '-- liftoff:require select 1\n-- liftoff:require-fail skip\n').requireFail, 'skip')
  assert.throws(() => one('V1__a.sql', '-- liftoff:require select 1\n-- liftoff:require-fail maybe\n'), /stop or skip/)
  assert.throws(() => one('V1__a.sql', '-- liftoff:require-fail skip\n'), /no -- liftoff:require/)
  assert.throws(() => one('U1__a.sql', '-- liftoff:require select 1\n'), /versioned and repeatable/)
  assert.throws(() => one('V1__a.sql', '-- liftoff:timeout soon\n'), /10m/)
  assert.deepEqual(['90', '90s', '2m', '1h', '0', '1.5'].map(parseSeconds), [90, 90, 120, 3600, undefined, undefined])
})

test('GO after a name with an apostrophe or a quote in it', () => {
  const sql = "CREATE PROCEDURE a.[test it's ]] so] AS SELECT 1\nGO\nCREATE TABLE \"o'x\" (id int) -- isn't [this\nGO\nSELECT '[', '\"'\nGO\n"
  assert.equal(splitBatches(sql).length, 3)
})
