import assert from 'node:assert/strict'
import { test } from 'node:test'
import { clientCommands, copyBlocks, mask } from './sql.ts'
import { needsNoTransaction, oracleNeedsNoTransaction, splitStatements } from './migration.ts'

const found = (sql: string, engine: Parameters<typeof clientCommands>[1]) => clientCommands(sql, engine).map((c) => [c.line, c.command, c.tool])

test('lines only psql, sqlcmd, the mysql client or the sqlite shell understands are named', () => {
  assert.deepEqual(found("\\set x 1\nselect 1;\n  \\i other.sql\nselect E'a\n\\b';\n/*\n\\c nope */", 'postgresql'), [[1, '\\set', 'psql'], [3, '\\i', 'psql']])
  assert.deepEqual(found('\\restrict abc\nselect 1;\n\\unrestrict abc\n', 'postgresql'), [], 'pg_dump writes these')
  assert.deepEqual(found(":setvar db shop\n:r .\\x.sql\n!!dir\nselect ':r x' as a\ngo\n", 'sqlserver'), [[1, ':setvar', 'sqlcmd'], [2, ':r', 'sqlcmd'], [3, '!!', 'sqlcmd']])
  assert.deepEqual(found('source x.sql\n\\. y.sql\nselect 1;\ntee out.txt\n', 'mysql'), [[1, 'source', 'the mysql client'], [2, '\\.', 'the mysql client'], [4, 'tee', 'the mysql client']])
  assert.deepEqual(found('update t set a = 1,\n system = 2;\nselect prompt from t;', 'mysql'), [])
  assert.deepEqual(found('.mode csv\n.import a.csv t\nselect t\n.a from t;', 'sqlite'), [[1, '.mode', 'the sqlite3 shell'], [2, '.import', 'the sqlite3 shell']])
  assert.match(clientCommands(':setvar db shop', 'sqlserver')[0].hint, /placeholder/)
})

test('SQL*Plus: what only formats output is skipped, what does something is named', () => {
  const harmless = "SET DEFINE OFF\nSET SERVEROUTPUT ON SIZE UNLIMITED;\nPROMPT Don't panic\nREM it's fine\nWHENEVER SQLERROR EXIT SQL.SQLCODE\nCREATE TABLE a (id NUMBER);\nSHOW ERRORS\nSPOOL OFF\nEXIT;\n"
  assert.deepEqual(found(harmless, 'oracle'), [])
  assert.match(mask(harmless, 'oracle').text, /CREATE TABLE a/, "an apostrophe in a PROMPT opens no string")
  assert.ok(oracleNeedsNoTransaction(harmless))
  assert.deepEqual(
    found("@tables.sql\nDEFINE owner = shop\nEXEC pkg.run\nCREATE TABLE a (id NUMBER);\nWHENEVER SQLERROR CONTINUE\nBEGIN\n  exit;\nEND;\n/\nCONNECT x/y\n", 'oracle').map((x) => x.slice(0, 2)),
    [[1, '@tables'], [2, 'DEFINE'], [3, 'EXEC'], [5, 'WHENEVER'], [10, 'CONNECT']],
  )
  const plain = 'SET TRANSACTION READ WRITE;\nUPDATE t\nSET define = 1\nWHERE id = 2;\nDECLARE\n  prompt NUMBER;\nBEGIN\n  prompt := 1;\n  EXECUTE IMMEDIATE \'x\';\nEND;\n/\n'
  assert.deepEqual(found(plain, 'oracle'), [])
  assert.ok(mask(plain, 'oracle').text.includes('SET define = 1') && mask(plain, 'oracle').text.includes('prompt := 1'))
})

test('COPY … FROM stdin: the rows are not SQL', () => {
  const sql = "create table t (id int, s text);\nCOPY public.t (id, s) FROM stdin;\n1\tit's; vacuum;\n2\t\\N\n\\.\n\nselect 1;\n"
  const [b, ...more] = copyBlocks(sql)
  assert.equal(more.length, 0)
  assert.equal(sql.slice(b.from, b.semi).trim(), 'COPY public.t (id, s) FROM stdin')
  assert.equal(sql.slice(b.data, b.dataEnd), "1\tit's; vacuum;\n2\t\\N\n")
  assert.equal(sql.slice(b.end).trim(), 'select 1;')
  assert.equal(needsNoTransaction(sql), false)
  assert.deepEqual(clientCommands(sql, 'postgresql'), [])
  assert.equal(splitStatements(sql).length, 3)
  assert.deepEqual(copyBlocks("copy t from '/tmp/x.csv'; select 'copy t from stdin;';"), [])
  // No end marker: the rest of the file.
  assert.equal(copyBlocks('copy t from stdin;\r\n1\r\n2\r\n')[0].dataEnd, 26)
})
