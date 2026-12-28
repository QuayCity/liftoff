import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import { convertChangeSets, readChangelog } from './liquibase.ts'

const make = (files: Record<string, string>) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-lb-'))
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true })
    fs.writeFileSync(path.join(dir, f), text)
  }
  return dir
}

test('changesets in order, with rollback, comment and attributes', () => {
  const dir = make({
    'changelog.sql': `--liquibase formatted sql

--changeset ann:1
--comment: The customers
CREATE TABLE customers (id int);
--rollback DROP TABLE customers;

--changeset "Bob B":two runOnChange:true splitStatements:false labels:"shop, eu"
CREATE VIEW v AS
SELECT 1 AS one; -- changeset is a word
/* liquibase rollback
DROP VIEW v;
*/
--changeset ann:3 dbms:oracle
SELECT 1 FROM dual;
--changeset ann:4 ignore:true
SELECT 4;
`,
  })
  const log = readChangelog(dir)
  assert.deepEqual(log.root, 'changelog.sql')
  const r = convertChangeSets(log, { engine: 'postgresql', contexts: {} })
  assert.deepEqual(
    r.scripts.map((s) => [s.id, s.name, s.sql.trim(), s.undo?.trim()]),
    [
      ['1::ann::changelog.sql', 'V0001__The_customers.sql', 'CREATE TABLE customers (id int);', 'DROP TABLE customers;'],
      ['two::Bob B::changelog.sql', 'R__two.sql', '-- liftoff:topic shop, eu\nCREATE VIEW v AS\nSELECT 1 AS one; -- changeset is a word', undefined],
    ],
  )
  const said = r.not_carried.map((n) => `${n.what}: ${n.why}`).join('\n')
  assert.match(said, /ann:3.*oracle/)
  assert.match(said, /ann:4.*ignore/)
  assert.match(said, /two.*rollback/i, 'a repeatable script has no undo: said, not lost in silence')
})

test('a changelog in XML or YAML that includes SQL files', () => {
  const sql = (id: string) => `--liquibase formatted sql\n--changeset a:${id}\nCREATE TABLE t${id} (id int);\n`
  const xml = make({
    'liquibase.properties': 'changelogFile=db/root.xml\nurl=jdbc:postgresql://db/shop\n',
    'db/root.xml': `<databaseChangeLog>
      <!-- <include file="no.sql"/> -->
      <property name="owner" value="shop &amp; co"/>
      <include file="b/2.sql" relativeToChangelogFile="true"/>
      <includeAll path="db/a"/>
    </databaseChangeLog>`,
    'db/b/2.sql': sql('2'), 'db/a/1.sql': sql('1'), 'db/a/3.sql': 'CREATE TABLE raw (id int);',
  })
  const x = readChangelog(xml)
  assert.equal(x.root, 'db/root.xml')
  assert.deepEqual(x.changeSets.map((c) => c.id), ['2', '1', 'raw'])
  assert.deepEqual(x.properties, { owner: 'shop & co' })
  const yaml = make({
    'root.yaml': 'databaseChangeLog:\n  - include:\n      file: sql/1.sql\n      relativeToChangelogFile: true\n  - includeAll:\n      path: more/\n',
    'sql/1.sql': sql('1'), 'more/9.sql': sql('9'),
  })
  assert.deepEqual(readChangelog(yaml).changeSets.map((c) => c.id), ['1', '9'])
  const json = make({ 'root.json': '{"databaseChangeLog":[{"include":{"file":"1.sql"}}]}', '1.sql': sql('1') })
  assert.deepEqual(readChangelog(json).changeSets.map((c) => c.id), ['1'])
})

test('changesets that are not SQL are refused, not left out', () => {
  const dir = make({ 'root.xml': '<databaseChangeLog><changeSet id="1" author="a"><createTable tableName="t"/></changeSet></databaseChangeLog>' })
  assert.deepEqual(readChangelog(dir).unsupported, ['root.xml'])
  const missing = make({ 'root.xml': '<databaseChangeLog><include file="gone.sql"/></databaseChangeLog>' })
  assert.throws(() => readChangelog(missing), /gone\.sql/)
  const out = make({ 'root.xml': '<databaseChangeLog><include file="../../secret.sql"/></databaseChangeLog>' })
  assert.throws(() => readChangelog(out), /not in the project/)
})

test('contexts become the environments they were used on', () => {
  const dir = make({
    'c.sql': `--liquibase formatted sql
--changeset a:1 context:"test and !faker"
SELECT 1;
--changeset a:2 contextFilter:prod,test
SELECT 2;
--changeset a:3 context:faker
SELECT 3;
--changeset a:4
SELECT 4;
`,
  })
  const log = readChangelog(dir)
  assert.deepEqual(log.contexts, ['faker', 'prod', 'test'])
  const r = convertChangeSets(log, { engine: 'postgresql', contexts: { acc: ['test'], live: ['prod'], dev: [] } })
  const fors = Object.fromEntries(r.scripts.map((s) => [s.id.split('::')[0], /liftoff:for (.*)/.exec(s.sql)?.[1]]))
  // An update without contexts runs every changeset.
  assert.deepEqual(fors, { 1: 'acc or dev', 2: undefined, 3: 'dev', 4: undefined })
  const none = convertChangeSets(log, { engine: 'postgresql', contexts: { acc: ['test'] } })
  assert.equal(none.scripts.some((s) => s.id.startsWith('3::')), false)
  assert.match(none.not_carried.map((n) => n.what + n.why).join(), /a:3.*faker/)
})

test('preconditions, delimiters and always-running changesets', () => {
  const dir = make({
    'c.sql': `--liquibase formatted sql
--changeset a:1
--preconditions onFail:MARK_RAN onError:HALT
--precondition-sql-check expectedResult:0 SELECT COUNT(*) FROM t;
INSERT INTO t VALUES (1);
--changeset a:2
--preconditions onFail:HALT
--precondition-table-exists table:t
SELECT 2;
--changeset a:3 endDelimiter:/
CREATE FUNCTION f() RETURNS int AS $$ BEGIN RETURN 1; END; $$ LANGUAGE plpgsql
/
SELECT 3
/
--changeset a:4 runAlways:true
SELECT 4;
`,
  })
  const pg = convertChangeSets(readChangelog(dir), { engine: 'postgresql', contexts: {} })
  assert.match(pg.scripts[0].sql, /^-- liftoff:require SELECT CASE WHEN \(SELECT COUNT\(\*\) FROM t\) = 0 THEN 1 ELSE 0 END\n-- liftoff:require-fail skip\nINSERT/)
  assert.match(pg.not_carried.map((n) => n.what + ' ' + n.why).join('\n'), /a:2.*table-exists/)
  assert.match(pg.scripts[2].sql, /plpgsql;\nSELECT 3;\s*$/)
  assert.equal(pg.scripts[3].name, 'R__select_4.sql'.replace('select_4', 'changeset_4'))
  assert.match(pg.not_carried.map((n) => n.what + ' ' + n.why).join('\n'), /a:4.*every time/)
  assert.match(convertChangeSets(readChangelog(dir), { engine: 'sqlserver', contexts: {} }).scripts[2].sql, /plpgsql\nGO\nSELECT 3\nGO/)
  assert.match(convertChangeSets(readChangelog(dir), { engine: 'mysql', contexts: {} }).scripts[2].sql, /^DELIMITER \/\n[\s\S]*\nDELIMITER ;\n$/)
})

test('more than one changelog: all in order, or the one that is chosen', () => {
  const sql = (id: string) => `--liquibase formatted sql\n--changeset a:${id}\nSELECT ${id};\n`
  const dir = make({ 'a.sql': sql('1'), 'b.sql': sql('2') })
  const both = readChangelog(dir)
  assert.deepEqual([both.roots, both.changeSets.map((c) => c.id)], [['a.sql', 'b.sql'], ['1', '2']])
  assert.deepEqual(readChangelog(dir, 'b.sql').changeSets.map((c) => c.id), ['2'])
})
