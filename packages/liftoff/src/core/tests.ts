// Unit tests for a database (liftoff test): the files of the tests/ folder, run on a scratch
// database that the migrations just built, never on another one. Five kinds, told apart by what is
// in a file, with one kind of result:
//   sql      any engine: a file that runs in a transaction that is rolled back, with `-- liftoff:expect` queries
//   tsqlt    SQL Server: tSQLt, installed from the script that [test] tsqlt names
//   pgtap    PostgreSQL: the pgtap extension, in a schema of its own while the tests run
//   utplsql  Oracle: utPLSQL, which the server has
//   dotnet   a .NET test project: `dotnet test`, with the scratch database's connection string
// A test that cannot run is an error, never left out in silence.

import { spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { glob, splitPassword, type Config, type Environment } from './config.ts'
import { splitUrl } from './connection.ts'
import { engineById, engineForUrl, open, passwordOf, type Conn } from './db.ts'
import { esc } from './checks.ts'
import { rebuildScratch } from './diff.ts'
import { configError, LiftoffError } from './errors.ts'
import { applyPlaceholders, decode, splitStatements } from './migration.ts'
import { lockOptions, quiet, truthy, type Log } from './runner.ts'
import { mask, ownTransaction } from './sql.ts'
import { msLit as lit, msQuote as quote } from './names.ts'
import type { SqlServerConn } from './sqlserver.ts'

export type Kind = 'sql' | 'tsqlt' | 'pgtap' | 'utplsql' | 'dotnet'
export const KIND_NAMES: Record<Kind, string> = { sql: 'SQL', tsqlt: 'tSQLt', pgtap: 'pgTAP', utplsql: 'utPLSQL', dotnet: '.NET' }
/** `failed`: it says something is wrong. `error`: it could not run, or not to its end. */
export type Outcome = 'passed' | 'failed' | 'skipped' | 'error'
export type TestCase = {
  kind: Kind
  class: string
  test: string
  outcome: Outcome
  message?: string
  duration_ms: number
  /** from the project folder, with `/` */
  file?: string
  line?: number
}
/** Whether something a kind of test needs is there, and what to do when it is not. */
export type TestCheck = { kind: Kind; ok: boolean; message: string; fix?: string }
export type TestReport = {
  environment: string
  checks: TestCheck[]
  /** a check failed, so nothing ran */
  blocked: boolean
  tests: TestCase[]
  passed: number
  failed: number
  skipped: number
  errors: number
}
export type TestOptions = {
  scratch?: string
  /** globs on the class and the test; case does not matter */
  class?: string
  test?: string
  /** a file or folder, from the tests folder or the project folder */
  path?: string
  /** false: on the scratch database as it is now */
  rebuild?: boolean
  /** only these kinds */
  kinds?: Kind[]
}

/** A test file, or a .NET project (`sql` is then its project file). */
type TestFile = { kind: Kind; file: string; name: string; path: string; sql: string; problem?: string }
type Results = Omit<TestCase, 'kind'>[]

const slashes = (p: string) => p.replaceAll('\\', '/')
const text = (e: unknown) => (e instanceof Error ? e.message : String(e))
const lineAt = (s: string, at: number) => s.slice(0, at).split('\n').length
const matches = (pattern: string | undefined, name: string) => pattern === undefined || glob(pattern.toLowerCase(), name.toLowerCase())

// --- The files ---

const NAME = String.raw`(?:\[(?:[^\]]|\]\])+\]|"[^"]+"|[\w@#$]+)`
const bare = (s: string) => (s.startsWith('[') ? s.slice(1, -1).replaceAll(']]', ']') : s.replaceAll('"', ''))
const PROCEDURE = new RegExp(String.raw`^[ \t]*CREATE\s+(?:OR\s+ALTER\s+)?PROC(?:EDURE)?\s+(${NAME})\s*\.\s*(${NAME})`, 'gim')

function kindOf(engine: string, sql: string): Kind {
  if (engine === 'sqlserver' && (/\[?tSQLt\]?\s*\.|@tSQLt:/i.test(sql) || [...sql.matchAll(PROCEDURE)].some((m) => /^test/i.test(bare(m[2]))))) return 'tsqlt'
  if (engine === 'postgresql' && /\b(no_plan|plan|finish|runtests|do_tap)\s*\(/i.test(sql)) return 'pgtap'
  if (engine === 'oracle' && /--\s*%(suite|test)\b|\but3?\s*\.\s*(expect|fail)\b/i.test(sql)) return 'utplsql'
  return 'sql'
}

/** The tests of the project, by path. A folder with a .NET project is one test file: what is in it belongs to that. */
export function scanTests(cfg: Config): TestFile[] {
  const root = path.join(cfg.root, cfg.test.folder)
  const out: TestFile[] = []
  const walk = (dir: string) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))
    const projects = entries.filter((e) => e.isFile() && /\.(cs|fs|vb)proj$/i.test(e.name))
    for (const e of projects.length ? projects : entries) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) {
        if (!/^(\.|bin$|obj$|node_modules$)/.test(e.name)) walk(full)
        continue
      }
      if (!projects.length && !/\.(sql|pks|pkb|pck)$/i.test(e.name)) continue
      const f = { file: slashes(path.relative(cfg.root, full)), name: slashes(path.relative(root, full)).replace(/\.[^./]+$/, ''), path: full }
      try {
        const { sql } = decode(fs.readFileSync(full), f.file)
        out.push({ ...f, kind: projects.length ? 'dotnet' : kindOf(cfg.project.engine, sql), sql })
      } catch (err) {
        out.push({ ...f, kind: 'sql', sql: '', problem: text(err) })
      }
    }
  }
  if (fs.existsSync(root)) walk(root)
  return out
}

/** The class of a plain SQL file: its folder in the tests folder. */
const sqlClass = (cfg: Config, f: TestFile) => (path.posix.dirname(f.name) === '.' ? path.basename(cfg.test.folder) : path.posix.dirname(f.name))

export type ListedFile = { file: string; kind: Kind; /** those that can be told from the file; the other kinds say so when they run */ tests: { class: string; test: string; line: number }[] }
/** The test files and the tests in them, without running anything. */
export const listTests = (cfg: Config): ListedFile[] =>
  scanTests(cfg).map((f) => ({
    file: f.file,
    kind: f.kind,
    tests:
      f.kind === 'sql' ? [{ class: sqlClass(cfg, f), test: path.posix.basename(f.name), line: 1 }]
      : f.kind === 'tsqlt' ? procedures(f).filter((p) => /^test/i.test(p.name)).map((p) => ({ class: p.class, test: p.name, line: p.line }))
      : [],
  }))

export const testKinds = (cfg: Config): Kind[] => [...new Set(scanTests(cfg).map((f) => f.kind))]

/** What --path may mean: from the project folder, or from the tests folder. */
function placesOf(cfg: Config, wanted: string): string[] {
  const p = slashes(path.isAbsolute(wanted) ? path.relative(cfg.root, wanted) : path.normalize(wanted)).replace(/\/$/, '')
  return [p, `${slashes(cfg.test.folder)}/${p}`]
}

/** Whether `file` is what --path names, or in it. */
const within = (cfg: Config, wanted: string | undefined, file: string | undefined): boolean =>
  wanted === undefined || (!!file && placesOf(cfg, wanted).some((x) => x === '.' || file === x || file.startsWith(`${x}/`)))

/** The SQL to run, or why it cannot. USE would take the tests to another database. */
function sqlOf(cfg: Config, scratch: string, f: TestFile): string {
  if (f.problem) throw configError(f.problem)
  const use = /(?:^|;)[ \t]*USE\s+(?!HINT\b|PLAN\b)\S/im.exec(mask(f.sql, cfg.project.engine as never).text)
  if (use && /sqlserver|mysql/.test(cfg.project.engine)) throw configError(`it has a USE statement on line ${lineAt(f.sql, use.index + use[0].length - 1)}; take it out, since tests run on the scratch database`)
  return applyPlaceholders(f.sql, cfg.placeholders(scratch), cfg.usesPlaceholders(), f.file)
}

// --- Plain SQL ---

const EXPECT = /^[ \t]*--[ \t]*liftoff:expect[ \t]+(.+?)[ \t;]*\r?$/gm

async function runSql(cfg: Config, scratch: string, c: Conn, f: TestFile): Promise<Results> {
  const started = Date.now()
  const one = (outcome: Outcome, message?: string, line?: number): Results => [
    { class: sqlClass(cfg, f), test: path.posix.basename(f.name), outcome, message, duration_ms: Date.now() - started, file: f.file, line: line ?? 1 },
  ]
  let sql: string
  try {
    sql = sqlOf(cfg, scratch, f)
  } catch (e) {
    return one('error', text(e))
  }
  const d = engineForUrl(cfg.env(scratch).url)
  const own = ownTransaction(sql, cfg.project.engine as never)[0]
  if (own) return one('error', `it has ${own.word} on line ${own.line}; a test runs in a transaction that is rolled back, and starts or ends none itself`)
  if (d.needsNoTransaction(sql)) return one('error', `it has a statement that ${d.ddlCommits ? 'commits at once' : 'cannot run in a transaction'}, so the next test would find what it leaves behind; put it in a migration, or in a test of another kind`)
  await c.batch(d.begin)
  try {
    let at = 0
    for (const m of [...sql.matchAll(EXPECT), undefined]) {
      const part = sql.slice(at, m?.index)
      if (part.trim()) await c.script(part, true)
      if (!m) break
      at = m.index + m[0].length
      const line = lineAt(sql, m.index)
      let v: unknown
      try {
        v = (await c.query(m[1]))[0]?.[0]
      } catch (e) {
        return one('error', `${m[1]}\n${text(e)}`, line)
      }
      if (!truthy(v)) return one('failed', `expected: ${m[1]}`, line)
    }
    return one('passed')
  } catch (e) {
    return one('failed', text(e))
  } finally {
    await c.batch('ROLLBACK').catch(() => {})
  }
}

// --- tSQLt ---

const NEW_CLASS = /\bNewTestClass\]?\s+(?:@ClassName\s*=\s*)?N?'((?:[^']|'')+)'/gi
const classesMade = (f: TestFile) => [...f.sql.matchAll(NEW_CLASS)].map((m) => bare(m[1].replaceAll("''", "'")))
const procedures = (f: TestFile) => [...f.sql.matchAll(PROCEDURE)].map((m) => ({ class: bare(m[1]), name: bare(m[2]), file: f.file, line: lineAt(f.sql, m.index) }))
/** The last version of tSQLt that Azure SQL Database can install (it has no CREATE ASSEMBLY for signed ones). */
const LAST_ON_AZURE = 5873

type Tsqlt = { path?: string; sql?: string; version?: string; build: number }
function tsqltScript(cfg: Config): Tsqlt {
  if (!cfg.test.tsqlt) return { build: 0 }
  const file = path.resolve(cfg.root, cfg.test.tsqlt)
  if (!fs.existsSync(file)) return { path: file, build: 0 }
  const { sql } = decode(fs.readFileSync(file), file)
  const version = /\bVersion\s*=\s*'(\d+\.\d+\.(\d+)\.\d+)'/i.exec(sql)
  return { path: file, sql, version: version?.[1], build: Number(version?.[2] ?? 0) }
}

const hasTsqlt = async (c: Conn) => (await c.query("SELECT OBJECT_ID(N'tSQLt.Run')"))[0][0] != null

async function checkTsqlt(cfg: Config, c: Conn, files: TestFile[]): Promise<TestCheck[]> {
  const out: TestCheck[] = []
  const say = (ok: boolean, message: string, fix?: string) => void out.push({ kind: 'tsqlt', ok, message, ...(!ok && fix && { fix }) })
  const made = new Map<string, string[]>()
  for (const f of files) for (const n of classesMade(f)) made.set(n.toLowerCase(), [...(made.get(n.toLowerCase()) ?? []), f.file])
  for (const f of files) {
    for (const n of classesMade(f)) {
      const by = made.get(n.toLowerCase())
      if (!by || by.length < 2) continue
      made.delete(n.toLowerCase())
      say(false, `the test class ${n} is made in ${by.join(' and ')}; making it again removes its tests`, 'Keep one NewTestClass for a class. A file without one adds its tests to the class')
    }
  }
  const s = tsqltScript(cfg)
  const [[edition, major, clr, trustworthy, seesLogins, key, assembly]] = await c.query(`
    SELECT CAST(SERVERPROPERTY('EngineEdition') AS int), CAST(PARSENAME(CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(128)), 4) AS int),
      (SELECT CAST(value_in_use AS int) FROM sys.configurations WHERE name = N'clr enabled'),
      (SELECT CAST(is_trustworthy_on AS int) FROM sys.databases WHERE database_id = DB_ID()),
      HAS_PERMS_BY_NAME(NULL, NULL, 'VIEW ANY DEFINITION'), SUSER_ID(N'tSQLtAssemblyKey'), HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'CREATE ASSEMBLY')`)
  if (await hasTsqlt(c)) say(true, 'tSQLt is installed on the scratch database')
  else if (!s.path) say(false, 'the install script of tSQLt is not set', 'Download tSQLt from tsqlt.org, and name its tSQLt.class.sql in liftoff.toml:\n[test]\ntsqlt = "tools/tSQLt/tSQLt.class.sql"')
  if (s.path && !s.sql) say(false, `the install script of tSQLt is not at ${s.path}`, 'Correct [test] tsqlt in liftoff.toml')
  else if (s.sql && !s.version) say(false, `${s.path} is not the install script of tSQLt`, '[test] tsqlt names the file tSQLt.class.sql')
  else if (s.sql) say(true, `tSQLt ${s.version} to install, from ${cfg.test.tsqlt}`)
  if (!s.version) return out
  const prepare = 'Run `liftoff test --prepare-server` once, with a login that has CONTROL SERVER: it switches CLR on and has the server trust the key tSQLt is signed with'
  if (edition === 5) {
    if (s.build > LAST_ON_AZURE) say(false, `tSQLt ${s.version} does not install on Azure SQL Database`, `Use tSQLt 1.0.${LAST_ON_AZURE}.27393, or a scratch database on SQL Server`)
  } else {
    say(clr === 1, clr === 1 ? 'CLR is on' : 'CLR is off on this server, and tSQLt needs it', prepare)
    if (Number(major) >= 14 && seesLogins === 1 && trustworthy !== 1 && s.build > LAST_ON_AZURE) say(key != null, key != null ? 'the server trusts tSQLt' : 'this server does not trust the key tSQLt is signed with', prepare)
  }
  if (assembly !== 1) say(false, 'the login may not install tSQLt on the scratch database', 'It needs db_owner there, or CREATE ASSEMBLY and rights to create a schema and a user')
  return out
}

/** Puts tSQLt on the scratch database, unless this version is there. */
async function installTsqlt(cfg: Config, c: Conn, log: Log): Promise<void> {
  const s = tsqltScript(cfg)
  if (!s.sql) return
  if (await hasTsqlt(c)) {
    const now = await c.query('SELECT Version FROM tSQLt.Info()').then((r) => String(r[0][0]), () => undefined)
    if (now === s.version) return
    await dropClasses(c)
    await c.batch('EXEC tSQLt.Uninstall')
  }
  log('info', `Installing tSQLt ${s.version} on the scratch database`)
  await c.script(s.sql, false)
}

/** Test classes hold on to tables of the project (a view with SCHEMABINDING, a foreign key), so they go before a rebuild. */
async function dropClasses(c: Conn, only?: string): Promise<void> {
  if (!(await hasTsqlt(c))) return
  for (const [name] of await c.query('SELECT Name FROM tSQLt.TestClasses')) {
    if (only === undefined || String(name).toLowerCase() === only.toLowerCase()) await c.batch(`EXEC tSQLt.DropClass ${lit(String(name))}`)
  }
}

async function runTsqlt(cfg: Config, scratch: string, c: Conn, files: TestFile[], opts: TestOptions, log: Log): Promise<Results> {
  const out: Results = []
  const broken = (f: TestFile, e: unknown): void => void out.push({ class: procedures(f)[0]?.class ?? classesMade(f)[0] ?? 'tSQLt', test: path.posix.basename(f.file), outcome: 'error', message: text(e), duration_ms: 0, file: f.file, line: 1 })
  // tSQLt goes on after an error in a test; with XACT_ABORT on, it could not.
  await c.batch('SET XACT_ABORT OFF')
  try {
    await installTsqlt(cfg, c, log)
  } catch (e) {
    return [{ class: 'tSQLt', test: 'install', outcome: 'error', message: `tSQLt could not be installed: ${text(e)}`, duration_ms: 0 }]
  }
  const making = files.filter((f) => classesMade(f).length)
  const made = new Set(making.flatMap(classesMade).map((n) => n.toLowerCase()))
  const procs = files.flatMap(procedures)
  // A file that has only the procedure, as many tools save them: its class is made here.
  for (const name of new Map(procs.filter((p) => !made.has(p.class.toLowerCase())).map((p) => [p.class.toLowerCase(), p.class])).values()) {
    await dropClasses(c, name)
    if ((await c.query(`SELECT SCHEMA_ID(${lit(name)})`))[0][0] == null) await c.batch(`EXEC tSQLt.NewTestClass ${lit(name)}`)
  }
  for (const f of [...making, ...files.filter((x) => !making.includes(x))]) {
    try {
      await c.script(sqlOf(cfg, scratch, f), false)
    } catch (e) {
      await c.batch('IF @@TRANCOUNT > 0 ROLLBACK')
      broken(f, e)
    }
  }
  const classes = new Set((await c.query('SELECT Name FROM tSQLt.TestClasses')).map(([n]) => String(n).toLowerCase()))
  const where = new Map(procs.map((p) => [`${p.class}.${p.name}`.toLowerCase(), p]))
  for (const p of procs) {
    if (/^test/i.test(p.name) && !classes.has(p.class.toLowerCase())) out.push({ ...p, test: p.name, outcome: 'error', message: `the schema ${p.class} is not a test class, so tSQLt does not run this; make it with EXEC tSQLt.NewTestClass '${p.class}'`, duration_ms: 0 })
  }
  const ours = new Set([...made, ...procs.map((p) => p.class.toLowerCase())])
  const all = (await c.query("SELECT s.name, p.name FROM sys.procedures p JOIN sys.schemas s ON s.schema_id = p.schema_id JOIN tSQLt.TestClasses t ON t.SchemaId = s.schema_id WHERE LOWER(p.name) LIKE N'test%' ORDER BY 1, 2"))
    .map(([cls, name]) => ({ class: String(cls), test: String(name) }))
    .filter((t) => ours.has(t.class.toLowerCase()))
  const place = (t: { class: string; test: string }) => where.get(`${t.class}.${t.test}`.toLowerCase())
  const chosen = (t: { class: string; test: string }) => matches(opts.class, t.class) && matches(opts.test, t.test) && within(cfg, opts.path, place(t)?.file)
  for (const cls of new Set(all.map((t) => t.class))) {
    const tests = all.filter((t) => t.class === cls)
    const wanted = tests.filter(chosen)
    // With --statement-timeout each test has that time, so each runs by itself.
    const together = wanted.length === tests.length && !cfg.statementTimeout
    for (const group of together ? [wanted] : wanted.map((t) => [t])) {
      const target = together ? quote(cls) : `${quote(cls)}.${quote(group[0].test)}`
      // Its own summary is an error when a test fails; the results are in the table.
      const said = await c.batch(`EXEC tSQLt.Run ${lit(target)}, N'tSQLt.NullTestResultFormatter'`).then(() => undefined, text)
      await c.batch('IF @@TRANCOUNT > 0 ROLLBACK')
      const rows = await c.query('SELECT Class, TestCase, Result, Msg, DATEDIFF(millisecond, TestStartTime, ISNULL(TestEndTime, SYSDATETIME())), TestEndTime FROM tSQLt.TestResult ORDER BY Id')
      const found = new Map(rows.map((r) => [String(r[1]).toLowerCase(), r]))
      for (const t of group) {
        const r = found.get(t.test.toLowerCase())
        const outcome = ({ Success: 'passed', Failure: 'failed', Skipped: 'skipped' } as Record<string, Outcome>)[r?.[5] == null ? '' : String(r[2])] ?? 'error'
        const p = place(t)
        out.push({ ...t, outcome, message: outcome === 'passed' ? undefined : (r?.[5] != null && String(r[3] ?? '').trim()) || said || 'it did not run to its end', duration_ms: Number(r?.[4] ?? 0), file: p?.file, line: p?.line })
      }
    }
  }
  return out
}

// --- pgTAP ---

const TAP_SCHEMA = 'liftoff_pgtap'

async function checkPgtap(c: Conn): Promise<TestCheck[]> {
  const [[there, version, may]] = await c.query(`SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pgtap'), (SELECT default_version FROM pg_available_extensions WHERE name = 'pgtap'),
    has_database_privilege(current_database(), 'CREATE')`)
  if (truthy(there)) return [{ kind: 'pgtap', ok: true, message: 'pgTAP is installed on the scratch database' }]
  if (version == null) return [{ kind: 'pgtap', ok: false, message: 'this PostgreSQL server does not have the pgTAP extension', fix: 'Install it on the server (Debian and Ubuntu: postgresql-<version>-pgtap), or use an image that has it' }]
  if (!truthy(may)) return [{ kind: 'pgtap', ok: false, message: 'the user may not create an extension on the scratch database', fix: 'Make it the owner of the scratch database, or give it CREATE there' }]
  return [{ kind: 'pgtap', ok: true, message: `pgTAP ${version} to create, in a schema of its own while the tests run` }]
}

/** The results in TAP lines. Indented lines are a subtest: its diagnostics go with the result it leads to. */
export function parseTap(lines: string[]): { name: string; outcome: Outcome; message?: string }[] {
  const out: { name: string; outcome: Outcome; message?: string }[] = []
  let planned: number | undefined
  let inner: string[] = []
  for (const l of lines) {
    const plan = /^1\.\.(\d+)/.exec(l)
    const r = /^(not )?ok\b\s*(\d+)?\s*(?:-\s*)?(.*?)\s*(?:#\s*(SKIP|TODO)\b\S*\s*(.*))?$/i.exec(l)
    if (plan) planned = Number(plan[1])
    else if (r) {
      const directive = r[4]?.toUpperCase()
      const outcome: Outcome = directive === 'SKIP' || (directive === 'TODO' && r[1]) ? 'skipped' : r[1] ? 'failed' : 'passed'
      const why = outcome === 'skipped' ? r[5] : outcome === 'failed' ? inner.join('\n') : ''
      out.push({ name: r[3] || (directive === 'SKIP' && r[5]) || `test ${r[2] ?? out.length + 1}`, outcome, ...(why && { message: why }) })
      inner = []
    } else if (/^\s+(#|not ok\b)/.test(l)) inner.push(l.trim().replace(/^#\s?/, ''))
    else if (/^#/.test(l) && !/^# *Looks like/.test(l)) {
      const last = out.at(-1)
      if (last?.outcome === 'failed') last.message = [last.message, l.replace(/^#\s?/, '')].filter(Boolean).join('\n')
    }
  }
  if (planned !== undefined && planned !== out.length) out.push({ name: 'plan', outcome: 'error', message: `it planned ${planned} test(s) and ran ${out.length}` })
  if (planned === undefined && !out.length) out.push({ name: 'plan', outcome: 'error', message: 'it ran no test' })
  return out
}

async function runPgtap(cfg: Config, scratch: string, c: Conn, files: TestFile[]): Promise<Results> {
  const out: Results = []
  const [[there, search]] = await c.query("SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pgtap'), current_setting('search_path')")
  // One of ours, left by a run that was stopped, counts as not there.
  const ours = !truthy(there) || (await c.query(`SELECT 1 FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'pgtap' AND n.nspname = '${TAP_SCHEMA}'`)).length > 0
  if (ours) {
    try {
      await c.batch(`DROP SCHEMA IF EXISTS ${TAP_SCHEMA} CASCADE; CREATE SCHEMA ${TAP_SCHEMA}; CREATE EXTENSION pgtap SCHEMA ${TAP_SCHEMA}`)
    } catch (e) {
      return [{ class: 'pgTAP', test: 'install', outcome: 'error', message: `pgTAP could not be created: ${text(e)}`, duration_ms: 0 }]
    }
  }
  try {
    for (const f of files) {
      const lines: string[] = []
      let failed: string | undefined
      const started = Date.now()
      try {
        // psql's settings mean nothing here; a file it includes would be missed.
        const sql = sqlOf(cfg, scratch, f).replace(/^[ \t]*\\(\w+|!|\?)?.*$/gm, (_line, command: string) => {
          if (/^(i|ir|include|include_relative|copy|gexec|!)$/.test(command ?? '')) throw configError(`it has \\${command}, a command of psql that LiftOff does not have`)
          return ''
        })
        await c.batch('BEGIN')
        if (ours) await c.query(`SELECT set_config('search_path', '${String(search).replaceAll("'", "''")}, ${TAP_SCHEMA}', true)`)
        for (const s of splitStatements(sql)) {
          // Its own transaction is this one.
          if (/^(BEGIN|START\s+TRANSACTION|ROLLBACK|COMMIT|END)\b[^;]*$/i.test(s.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, '').trim())) continue
          for (const row of await c.query(s)) for (const v of row) if (typeof v === 'string') lines.push(...v.split(/\r?\n/))
        }
      } catch (e) {
        failed = text(e)
      } finally {
        await c.batch('ROLLBACK').catch(() => {})
      }
      const results = failed === undefined || lines.some((l) => /^(not )?ok\b/.test(l)) ? parseTap(lines).filter((r) => failed === undefined || r.name !== 'plan') : []
      if (failed !== undefined) results.push({ name: 'script', outcome: 'error', message: failed })
      const each = Math.round((Date.now() - started) / (results.length || 1))
      out.push(...results.map((r) => ({ class: f.name, test: r.name, outcome: r.outcome, message: r.message, duration_ms: each, file: f.file, line: Math.max(1, lineAt(f.sql, Math.max(0, f.sql.indexOf(r.name)))) })))
    }
  } finally {
    if (ours) await c.batch(`DROP SCHEMA IF EXISTS ${TAP_SCHEMA} CASCADE`)
  }
  return out
}

// --- utPLSQL ---

const checkUtplsql = (c: Conn): Promise<TestCheck[]> =>
  c.query('SELECT ut.version() FROM dual').then(
    ([[v]]) => [{ kind: 'utplsql', ok: true, message: `utPLSQL ${v} on the server` }],
    () => [{ kind: 'utplsql', ok: false, message: 'utPLSQL is not on this server, or this user may not use it', fix: 'A DBA installs it once (utplsql.org, install_headless.sql) and grants it to the scratch user' }],
  )

async function runUtplsql(cfg: Config, scratch: string, c: Conn, files: TestFile[], opts: TestOptions): Promise<Results> {
  const out: Results = []
  // A body needs its package first.
  const spec = (f: TestFile) => /^\s*CREATE\s+(OR\s+REPLACE\s+)?((NON)?EDITIONABLE\s+)?PACKAGE\s+(?!BODY\b)/im.test(f.sql)
  const packages = new Map<string, { file: string; sql: string }>()
  try {
    for (const f of [...files.filter(spec), ...files.filter((x) => !spec(x))]) {
      for (const m of f.sql.matchAll(/^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:(?:NON)?EDITIONABLE\s+)?PACKAGE\s+(?!BODY\b)(?:"?\w+"?\s*\.\s*)?"?([\w$#]+)"?/gim)) packages.set(m[1].toLowerCase(), { file: f.file, sql: f.sql })
      try {
        await c.script(sqlOf(cfg, scratch, f), false)
      } catch (e) {
        out.push({ class: f.name, test: path.posix.basename(f.file), outcome: 'error', message: text(e), duration_ms: 0, file: f.file, line: 1 })
      }
    }
    for (const [name, p] of packages) {
      if (!/--\s*%suite\b/i.test(p.sql) || !matches(opts.class, name) || !within(cfg, opts.path, p.file)) continue
      try {
        const rows = await c.query(`SELECT * FROM TABLE(ut.run(USER || '.${name}', ut_junit_reporter()))`)
        const cases = [...all(xml(rows.map((r) => String(r[0] ?? '')).join('\n')), 'testcase')]
        if (!cases.length) out.push({ class: name, test: 'suite', outcome: 'error', message: 'it ran no test', duration_ms: 0, file: p.file, line: 1 })
        for (const t of cases) {
          const bad = t.children.find((x) => /^(failure|error|skipped)$/.test(x.name))
          const test = t.attrs.name
          if (!matches(opts.test, test)) continue
          out.push({
            class: name,
            test,
            outcome: !bad ? 'passed' : bad.name === 'failure' ? 'failed' : bad.name === 'error' ? 'error' : 'skipped',
            message: bad ? bad.text.trim() || bad.attrs.message : undefined,
            duration_ms: Math.round(Number(t.attrs.time ?? 0) * 1000),
            file: p.file,
            line: lineAt(p.sql, Math.max(0, p.sql.indexOf(test))),
          })
        }
      } catch (e) {
        const hint = /ORA-20204/.test(text(e)) ? '\nutPLSQL sees no suite in it: it needs an empty line after --%suite, before the first --%test' : ''
        out.push({ class: name, test: 'suite', outcome: 'error', message: text(e) + hint, duration_ms: 0, file: p.file, line: 1 })
      }
    }
  } finally {
    // The tests are in the schema that is compared, so they do not stay.
    for (const name of packages.keys()) await c.batch(`DROP PACKAGE ${name}`).catch(() => {})
  }
  return out
}

// --- .NET ---

/** Runs `dotnet` and returns all it wrote. */
function dotnet(args: string[], env: Record<string, string> = {}): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('dotnet', args, { env: { ...process.env, DOTNET_NOLOGO: '1', DOTNET_CLI_TELEMETRY_OPTOUT: '1', ...env }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    for (const s of [child.stdout, child.stderr]) s.setEncoding('utf8').on('data', (d: string) => (output = (output + d).slice(-200_000)))
    child.on('error', reject)
    child.on('close', (code) => resolve({ code, output }))
  })
}

async function checkDotnet(files: TestFile[]): Promise<TestCheck[]> {
  const sdks = await dotnet(['--list-sdks']).then((r) => [...r.output.matchAll(/^(\d+)\.\S+/gm)].map((m) => Number(m[1])), () => [])
  if (!sdks.length) return [{ kind: 'dotnet', ok: false, message: 'the .NET SDK is not on this computer', fix: 'Install the .NET SDK (dotnet.microsoft.com); `dotnet --list-sdks` shows what is there' }]
  const newest = Math.max(...sdks)
  return files.map((f) => {
    const needs = Math.max(0, ...[...f.sql.matchAll(/<TargetFrameworks?>([^<]*)</gi)].flatMap((m) => [...m[1].matchAll(/\bnet(\d+)\.\d/g)].map((x) => Number(x[1]))))
    return needs > newest
      ? { kind: 'dotnet', ok: false, message: `${f.file} is for .NET ${needs}, and the newest SDK here is ${newest}`, fix: `Install the .NET ${needs} SDK` }
      : { kind: 'dotnet', ok: true, message: `${f.file}: .NET SDK ${newest}` }
  })
}

const MODES: Record<string, Record<string, string>> = {
  postgresql: { disable: 'Disable', prefer: 'Prefer', require: 'Require', 'verify-ca': 'VerifyCA', 'verify-full': 'VerifyFull' },
  mysql: { disable: 'None', prefer: 'Preferred', require: 'Required', 'verify-ca': 'VerifyCA', 'verify-full': 'VerifyFull' },
}

/** An environment's connection string for .NET: SqlClient, Npgsql, MySqlConnector, ODP.NET or Microsoft.Data.Sqlite. */
export function connectionString(engine: string, url: string, user?: string, password?: string): string {
  const apart = splitPassword(url)
  const f = splitUrl(engine, apart.url)
  if (!f) throw configError('no connection string for .NET can be made from this connection; write it as a URL')
  password ??= apart.password
  user ??= f.user
  const value = (v: string) => (/[;="']|^\s|\s$/.test(v) ? `"${v.replaceAll('"', '""')}"` : v)
  const join = (parts: [string, string | undefined | false][]) => parts.filter((p): p is [string, string] => !!p[1]).map(([k, v]) => `${k}=${value(v)}`).join(';')
  if (engine === 'sqlite') return join([['Data Source', f.database]])
  if (engine === 'sqlserver') {
    const auth = f.authentication.toLowerCase() === 'sqlpassword' ? undefined : f.authentication.replace(/MSI$/i, 'ManagedIdentity').replace(/([a-z])(?=[A-Z])/g, '$1 ')
    return join([['Server', `${f.server}${f.instance && `\\${f.instance}`}${f.port && `,${f.port}`}`], ['Database', f.database], ['Authentication', auth], ['User ID', user], ['Password', password], ['Encrypt', String(f.encrypt)], ['TrustServerCertificate', String(f.trustServerCertificate)]])
  }
  if (engine === 'oracle') return join([['User Id', user], ['Password', password], ['Data Source', `${f.sslmode === 'require' ? 'tcps://' : ''}${f.server}:${f.port || 1521}/${f.database}`]])
  const pg = engine === 'postgresql'
  return join([[pg ? 'Host' : 'Server', f.server], ['Port', f.port], ['Database', f.database], [pg ? 'Username' : 'User ID', user], ['Password', password], ['SSL Mode', MODES[engine]?.[f.sslmode]]])
}

async function runDotnet(cfg: Config, env: Environment, scratch: string, f: TestFile, opts: TestOptions): Promise<Results> {
  const dir = path.dirname(f.path)
  const results = fs.mkdtempSync(path.join(os.tmpdir(), 'liftoff-test-'))
  const project = path.posix.basename(f.name)
  const failed = (message: string): Results => [{ class: project, test: 'dotnet test', outcome: 'error', message, duration_ms: 0, file: f.file, line: 1 }]
  try {
    const plain = [opts.class, opts.test].filter((x): x is string => !!x && /^[\w.]+$/.test(x))
    const r = await dotnet(['test', f.path, '--nologo', '--logger', 'trx', '--results-directory', results, ...(plain.length ? ['--filter', plain.map((x) => `FullyQualifiedName~${x}`).join('&')] : [])], {
      LIFTOFF_TEST_ENGINE: cfg.project.engine,
      LIFTOFF_TEST_CONNECTION: connectionString(cfg.project.engine, env.url, env.user, await passwordOf(scratch, env)),
    })
    const trx = fs.readdirSync(results).filter((x) => x.endsWith('.trx'))
    if (!trx.length) {
      const errors = [...new Set(r.output.split(/\r?\n/).filter((l) => /\berror\b/i.test(l)).map((l) => l.trim()))]
      if (r.code === 0 && (opts.class || opts.test)) return [] // none with that name in this project
      return failed((errors.length ? errors.slice(0, 20) : r.output.trim().split(/\r?\n/).slice(-20)).join('\n') || `dotnet test stopped with exit code ${r.code}`)
    }
    const sources = fs.readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile() && /\.(cs|fs|vb)$/i.test(e.name) && !/^(bin|obj)([\\/]|$)/.test(path.relative(dir, e.parentPath)))
      .map((e) => path.join(e.parentPath, e.name))
      .map((p) => ({ file: slashes(path.relative(cfg.root, p)), sql: fs.readFileSync(p, 'utf8') }))
    const out: Results = []
    for (const file of trx) {
      const doc = xml(fs.readFileSync(path.join(results, file), 'utf8'))
      const methods = new Map([...all(doc, 'UnitTest')].map((t) => [t.attrs.id, [...all(t, 'TestMethod')][0]?.attrs]))
      for (const t of all(doc, 'UnitTestResult')) {
        const m = methods.get(t.attrs.testId)
        const cls = (m?.className ?? project).split(',')[0]
        const test = t.attrs.testName.startsWith(`${cls}.`) ? t.attrs.testName.slice(cls.length + 1) : t.attrs.testName
        const message = [...all(t, 'Message')].map((x) => x.text).join('\n').trim()
        const trace = [...all(t, 'StackTrace')].map((x) => x.text).join('\n')
        const outcome: Outcome = t.attrs.outcome === 'Passed' ? 'passed' : t.attrs.outcome === 'Failed' ? 'failed' : t.attrs.outcome === 'NotExecuted' ? 'skipped' : 'error'
        // Where it failed, when that is in the project; or else where the test is.
        const at = [...trace.matchAll(/ in (.+):line (\d+)/g)].map((x) => ({ file: slashes(path.relative(cfg.root, x[1])), line: Number(x[2]) })).find((x) => !x.file.startsWith('..'))
        const name = (m?.name ?? test).replace(/\(.*$/s, '').split('.').at(-1)!
        const own = sources.filter((s) => new RegExp(`\\b${cls.split(/[.+]/).at(-1)}\\b`).test(s.sql)).map((s) => ({ file: s.file, at: s.sql.search(new RegExp(`\\b${name.replace(/[^\w]/g, '.')}\\s*(<[^>]*>)?\\(`)), sql: s.sql })).find((s) => s.at >= 0)
        const d = /^(\d+):(\d+):([\d.]+)$/.exec(t.attrs.duration ?? '')
        const place = own ? { file: own.file, line: lineAt(own.sql, own.at) } : {}
        out.push({ class: cls, test, outcome, message: outcome === 'passed' ? undefined : message || undefined, duration_ms: d ? Math.round((Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3])) * 1000) : 0, ...place, ...(outcome === 'failed' && at) })
      }
    }
    if (!out.length && !opts.class && !opts.test) return failed('it has no tests')
    return out.filter((t) => matches(opts.class, t.class) && matches(opts.test, t.test) && (within(cfg, opts.path, f.file) || within(cfg, opts.path, t.file)))
  } finally {
    fs.rmSync(results, { recursive: true, force: true })
  }
}

// --- XML, as test results use it ---

type Node = { name: string; attrs: Record<string, string>; children: Node[]; text: string }
const entities = (s: string) => s.replace(/&(?:#x([\da-f]+)|#(\d+)|(lt|gt|amp|quot|apos));/gi, (_, h, d, n) => (h ? String.fromCodePoint(parseInt(h, 16)) : d ? String.fromCodePoint(Number(d)) : { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" }[String(n).toLowerCase()]!))

export function xml(source: string): Node {
  const root: Node = { name: '', attrs: {}, children: [], text: '' }
  const stack = [root]
  for (const m of source.matchAll(/<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<[?!][^>]*>|<\/[^>]*>|<([\w:.-]+)((?:\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g)) {
    const top = stack.at(-1)!
    if (m[1] !== undefined) top.text += m[1]
    else if (m[5] !== undefined) top.text += entities(m[5])
    else if (m[2]) {
      const n: Node = { name: m[2], attrs: Object.fromEntries([...m[3].matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map((a) => [a[1], entities(a[2] ?? a[3])])), children: [], text: '' }
      top.children.push(n)
      if (!m[4]) stack.push(n)
    } else if (m[0].startsWith('</') && stack.length > 1) stack.pop()
  }
  return root
}

function* all(n: Node, name: string): Generator<Node> {
  for (const c of n.children) {
    if (c.name === name) yield c
    yield* all(c, name)
  }
}

// --- Checking and running ---

/** The scratch environment: tests change what is in a database, so allow_clean is not enough. */
function scratchFor(cfg: Config, name: string | undefined): [string, Environment] {
  const [n, env] = cfg.pickRole(name, 'scratch')
  if (env.role !== 'scratch') throw configError(`tests run on a scratch database only, and '${n}' has the role ${env.role}`)
  return [n, env]
}

async function checksOf(cfg: Config, c: Conn, files: TestFile[]): Promise<TestCheck[]> {
  const of = (k: Kind) => files.filter((f) => f.kind === k)
  return [
    ...(of('tsqlt').length ? await checkTsqlt(cfg, c, of('tsqlt')) : []),
    ...(of('pgtap').length ? await checkPgtap(c) : []),
    ...(of('utplsql').length ? await checkUtplsql(c) : []),
    ...(of('dotnet').length ? await checkDotnet(of('dotnet')) : []),
  ]
}

const filesFor = (cfg: Config, opts: TestOptions) => scanTests(cfg).filter((f) => !opts.kinds || opts.kinds.includes(f.kind))

/** Whether the tests can run here: what each kind needs, on the scratch database and this computer. Changes nothing. */
export async function check(cfg: Config, opts: TestOptions): Promise<TestCheck[]> {
  const files = filesFor(cfg, opts)
  if (!files.length) return []
  const [name, env] = scratchFor(cfg, opts.scratch)
  const c = await open(name, env)
  try {
    return await checksOf(cfg, c, files)
  } finally {
    await c.close()
  }
}

/** Makes the server of the scratch database ready for tSQLt: its own PrepareServer.sql, or only CLR for a version without one. */
export async function prepareServer(cfg: Config, opts: TestOptions, log: Log = quiet): Promise<void> {
  const [name, env] = scratchFor(cfg, opts.scratch)
  if (cfg.project.engine !== 'sqlserver') throw configError('--prepare-server is for tSQLt on SQL Server')
  const s = tsqltScript(cfg)
  if (!s.sql) throw configError('set [test] tsqlt in liftoff.toml to the tSQLt.class.sql of tSQLt first')
  const file = path.join(path.dirname(s.path!), 'PrepareServer.sql')
  const c = (await open(name, env)) as SqlServerConn
  try {
    if ((await c.query("SELECT HAS_PERMS_BY_NAME(NULL, NULL, 'CONTROL SERVER')"))[0][0] !== 1) throw configError(`the login of '${name}' does not have CONTROL SERVER; have someone who does run ${file} on this server`)
    if (fs.existsSync(file)) {
      log('info', `Running ${file} on the server of '${name}'`)
      await c.script(decode(fs.readFileSync(file), file).sql)
    } else if (s.build > LAST_ON_AZURE) throw configError(`PrepareServer.sql is not next to ${s.path}; both are in the download of tSQLt`)
    else await c.script("EXEC sys.sp_configure N'clr enabled', 1;\nRECONFIGURE;")
  } finally {
    await c.close()
  }
}

const summed = (environment: string, checks: TestCheck[], tests: TestCase[], blocked = false): TestReport => {
  const n = (o: Outcome) => tests.filter((t) => t.outcome === o).length
  return { environment, checks, blocked, tests, passed: n('passed'), failed: n('failed'), skipped: n('skipped'), errors: n('error') }
}

/** Builds the scratch database from the migrations, and runs the tests on it. */
export async function run(cfg: Config, opts: TestOptions, log: Log = quiet): Promise<TestReport> {
  const files = filesFor(cfg, opts)
  const [name, env] = files.length ? scratchFor(cfg, opts.scratch) : ['', undefined]
  if (!env) return summed('', [], [])
  let c = await open(name, env)
  try {
    const checks = await checksOf(cfg, c, files)
    if (checks.some((x) => !x.ok)) return summed(name, checks, [], true)
    if (opts.rebuild !== false) {
      if (c.engine === 'SQL Server') await dropClasses(c)
      await c.close()
      c = await rebuildScratch(cfg, name, env, undefined, log)
    }
    const held = await c.lock(cfg.historySchema(), cfg.project.history_table, lockOptions(cfg, name, env, log))
    const tests: TestCase[] = []
    const took = async (kind: Kind, what: string, work: () => Promise<Results>) => {
      log('info', `Running ${what}`)
      let r: Results
      try {
        r = await work()
      } catch (e) {
        // The rest cannot run without a connection, and what did not run is no pass.
        r = [{ class: KIND_NAMES[kind], test: what, outcome: 'error', message: text(e), duration_ms: 0 }]
      }
      tests.push(...r.map((t) => ({ kind, ...t })))
      await c.resetSession().catch(() => {})
    }
    try {
      await c.limit?.(cfg.statementTimeout)
      const of = (k: Kind) => files.filter((f) => f.kind === k)
      for (const f of of('sql').filter((x) => within(cfg, opts.path, x.file))) {
        if (matches(opts.class, sqlClass(cfg, f)) && matches(opts.test, path.posix.basename(f.name))) await took('sql', f.file, () => runSql(cfg, name, c, f))
      }
      if (of('tsqlt').length) await took('tsqlt', 'the tSQLt tests', () => runTsqlt(cfg, name, c, of('tsqlt'), opts, log))
      const tap = of('pgtap').filter((f) => within(cfg, opts.path, f.file) && matches(opts.class, f.name))
      if (tap.length) await took('pgtap', 'the pgTAP tests', async () => (await runPgtap(cfg, name, c, tap)).filter((t) => t.outcome === 'error' || matches(opts.test, t.test)))
      if (of('utplsql').length) await took('utplsql', 'the utPLSQL tests', () => runUtplsql(cfg, name, c, of('utplsql'), opts))
      await c.limit?.(undefined)
      for (const f of of('dotnet')) {
        // --path may name the project, a folder around it, or a source file in it.
        const folder = path.posix.dirname(f.file)
        const inside = opts.path !== undefined && placesOf(cfg, opts.path).some((p) => p.startsWith(`${folder}/`))
        if (within(cfg, opts.path, f.file) || inside) await took('dotnet', `dotnet test ${f.file}`, () => runDotnet(cfg, env, name, f, opts))
      }
    } finally {
      await held.release().catch(() => {})
    }
    return summed(name, checks, tests)
  } finally {
    await c.close().catch(() => {})
  }
}

const testsFailed = (r: TestReport) => new LiftoffError('LIFTOFF_TEST_FAILED', 19, `${r.failed} of ${r.tests.length} test(s) failed`)
/** What a run ends with: 20 when a test could not run or none did, 19 when one failed. */
export function testsError(r: TestReport, required: boolean): LiftoffError | undefined {
  if (r.blocked || r.errors) return testsNotRun(r)
  if (r.failed) return testsFailed(r)
  return required && !r.tests.length ? new LiftoffError('LIFTOFF_TEST_ERROR', 20, 'no test ran') : undefined
}
const testsNotRun = (r: TestReport) =>
  new LiftoffError('LIFTOFF_TEST_ERROR', 20, r.blocked ? 'the tests did not run, since something they need is missing' : `${r.errors} test(s) could not run${r.failed ? `, and ${r.failed} failed` : ''}`)

// --- Reports ---

const seconds = (ms: number) => (ms / 1000).toFixed(3)
// XML 1.0 has no control characters, not even escaped.
const attr = (s: string) => esc(s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')).replace(/\r?\n/g, '&#10;')

/** The results as JUnit XML, which every CI server reads. */
export function junit(r: TestReport): string {
  const failures = [...r.checks.filter((c) => !c.ok).map((c): TestCase => ({ kind: c.kind, class: KIND_NAMES[c.kind], test: 'can run', outcome: 'error', message: [c.message, c.fix].filter(Boolean).join('\n'), duration_ms: 0 })), ...r.tests]
  const n = (list: TestCase[], o: Outcome) => list.filter((t) => t.outcome === o).length
  const counts = (list: TestCase[]) => `tests="${list.length}" failures="${n(list, 'failed')}" errors="${n(list, 'error')}" skipped="${n(list, 'skipped')}" time="${seconds(list.reduce((s, t) => s + t.duration_ms, 0))}"`
  const one = (t: TestCase) => {
    const head = `    <testcase classname="${attr(t.class)}" name="${attr(t.test)}" time="${seconds(t.duration_ms)}"${t.file ? ` file="${attr(t.file)}" line="${t.line ?? 1}"` : ''}`
    if (t.outcome === 'passed') return `${head} />\n`
    const tag = { failed: 'failure', error: 'error', skipped: 'skipped' }[t.outcome]
    return `${head}>\n      <${tag} message="${attr(t.message ?? '')}" />\n    </testcase>\n`
  }
  const classes = [...new Set(failures.map((t) => t.class))]
  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites ${counts(failures)}>\n` +
    classes.map((c) => failures.filter((t) => t.class === c)).map((list) => `  <testsuite name="${attr(list[0].class)}" ${counts(list)}>\n${list.map(one).join('')}  </testsuite>\n`).join('') +
    '</testsuites>\n'
  )
}

const summary = (r: TestReport) => [`${r.passed} passed`, `${r.failed} failed`, ...(r.errors ? [`${r.errors} could not run`] : []), ...(r.skipped ? [`${r.skipped} skipped`] : [])].join(', ')

export function testText(r: TestReport): string {
  const word = { passed: 'ok     ', failed: 'FAILED ', skipped: 'skipped', error: 'ERROR  ' }
  return [
    ...checkText(r.checks.filter((c) => !c.ok)),
    ...r.tests.map((t) => `${word[t.outcome]} ${t.class} / ${t.test}${t.file && t.outcome !== 'passed' ? `  (${t.file}:${t.line ?? 1})` : ''}${t.message ? `\n${t.message.replace(/^/gm, '          ')}` : ''}`),
    r.blocked ? 'No test ran' : summary(r),
  ].join('\n')
}

export const checkText = (checks: TestCheck[]) => checks.map((c) => `${c.ok ? 'ok     ' : 'MISSING'} ${KIND_NAMES[c.kind]}: ${c.message}${c.fix ? `\n${c.fix.replace(/^/gm, '          ')}` : ''}`)

export function testsHtml(r: TestReport, project: string, generatedAt: string): string {
  const rows = r.tests.map((t) => `<tr class=${t.outcome}><td>${t.outcome}<td>${esc(t.class)}<td>${esc(t.test)}${t.message ? `<pre>${esc(t.message)}</pre>` : ''}<td>${esc(t.file ?? '')}${t.line ? `:${t.line}` : ''}<td>${t.duration_ms} ms`)
  const missing = r.checks.filter((c) => !c.ok).map((c) => `<li>${esc(KIND_NAMES[c.kind])}: ${esc(c.message)}<br>${esc(c.fix ?? '')}`)
  return (
    `<!doctype html><html lang=en><head><meta charset=utf-8><title>Tests of ${esc(project)}</title><style>body{font:14px system-ui,sans-serif;margin:2rem;max-width:72rem;color:#15181c}` +
    'table{border-collapse:collapse;width:100%}td,th{text-align:left;vertical-align:top;padding:.35rem .75rem .35rem 0;border-bottom:1px solid #d9dde2}pre{background:#eef0f3;padding:.5rem;white-space:pre-wrap}.passed td:first-child{color:#17734a}.failed td:first-child,.error td:first-child{color:#b42d25;font-weight:600}</style></head>' +
    `<body><h1>Tests of ${esc(project)}</h1><p>${r.blocked ? 'No test ran' : summary(r)} &middot; on ${esc(r.environment)} &middot; generated ${esc(generatedAt)}</p>` +
    `${missing.length ? `<h2>Missing</h2><ul>${missing.join('')}</ul>` : ''}<table><thead><tr><th>Result<th>Class<th>Test<th>File<th>Time</thead><tbody>${rows.join('')}</tbody></table></body></html>\n`
  )
}

// --- An example to start from ---

const DRIVERS: Record<string, [name: string, version: string]> = {
  sqlserver: ['Microsoft.Data.SqlClient', '5.2.2'], postgresql: ['Npgsql', '8.0.5'], mysql: ['MySqlConnector', '2.3.7'], oracle: ['Oracle.ManagedDataAccess.Core', '23.5.1'], sqlite: ['Microsoft.Data.Sqlite', '8.0.10'],
}
const CONNECTIONS: Record<string, string> = { sqlserver: 'SqlConnection', postgresql: 'NpgsqlConnection', mysql: 'MySqlConnection', oracle: 'OracleConnection', sqlite: 'SqliteConnection' }
const ENGINE_OF: Partial<Record<Kind, string>> = { tsqlt: 'sqlserver', pgtap: 'postgresql', utplsql: 'oracle' }

function example(engine: string, kind: Kind): Record<string, string> {
  const from = engine === 'oracle' ? ' from dual' : ''
  switch (kind) {
    case 'sql':
      return { 'example.sql': `-- A test: it runs in a transaction that is rolled back. Put rows in, change them, and say what
-- must be true with a query on one line that gives 1 (or true).
-- insert into orders (id, amount) values (1, 5);

-- liftoff:expect select 1${from}
` }
    case 'tsqlt':
      return { 'Example/Example.sql': `EXEC tSQLt.NewTestClass 'Example';
GO
CREATE PROCEDURE Example.[test that two and two are four]
AS
BEGIN
  -- Arrange: EXEC tSQLt.FakeTable 'dbo.Orders'; and the rows the test needs
  DECLARE @actual int = 2 + 2;

  EXEC tSQLt.AssertEquals @Expected = 4, @Actual = @actual;
END;
GO
` }
    case 'pgtap':
      return { 'example.sql': "SELECT plan(1);\n\nSELECT is(2 + 2, 4, 'two and two are four');\n-- SELECT has_table('orders');\n\nSELECT * FROM finish();\n" }
    case 'utplsql':
      return { 'test_example.sql': `create or replace package test_example as
  --%suite(Example)

  --%test(two and two are four)
  procedure adds_up;
end;
/
create or replace package body test_example as
  procedure adds_up is
  begin
    ut.expect(2 + 2).to_equal(4);
  end;
end;
/
` }
    case 'dotnet': {
      const [driver, version] = DRIVERS[engine]
      return {
        'Database.Tests/Database.Tests.csproj': `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net8.0</TargetFramework>
    <RollForward>Major</RollForward>
    <ImplicitUsings>enable</ImplicitUsings>
    <IsPackable>false</IsPackable>
  </PropertyGroup>
  <ItemGroup>
    <PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.11.1" />
    <PackageReference Include="xunit" Version="2.9.2" />
    <PackageReference Include="xunit.runner.visualstudio" Version="2.8.2" />
    <PackageReference Include="${driver}" Version="${version}" />
  </ItemGroup>
</Project>
`,
        'Database.Tests/ExampleTests.cs': `using ${engine === 'oracle' ? 'Oracle.ManagedDataAccess.Client' : driver};
using Xunit;

public class ExampleTests
{
    // LiftOff gives the scratch database it just built.
    private static readonly string Database = Environment.GetEnvironmentVariable("LIFTOFF_TEST_CONNECTION")!;

    [Fact]
    public void Answers()
    {
        using var connection = new ${CONNECTIONS[engine]}(Database);
        connection.Open();
        using var command = connection.CreateCommand();
        command.CommandText = "select 1${from}";
        Assert.Equal(1, Convert.ToInt32(command.ExecuteScalar()));
    }
}
`,
        'Database.Tests/.gitignore': 'bin/\nobj/\n',
      }
    }
  }
}

export const kindsFor = (engine: string) => (Object.keys(KIND_NAMES) as Kind[]).filter((k) => !ENGINE_OF[k] || ENGINE_OF[k] === engine)

/** Writes an example of a kind of test to the tests folder, never over a file; returns what it wrote. */
export function newTest(cfg: Config, kind: string): string[] {
  const engine = cfg.project.engine
  const kinds = kindsFor(engine)
  if (!kinds.includes(kind as Kind)) throw configError(`the kinds of tests for ${engineById(engine).name} are ${kinds.join(', ')}, not '${kind}'`)
  const files = Object.entries(example(engine, kind as Kind)).map(([f, s]) => [path.join(cfg.root, cfg.test.folder, f), s])
  for (const [f] of files) if (fs.existsSync(f)) throw configError(`${f} is there already`)
  for (const [f, s] of files) {
    fs.mkdirSync(path.dirname(f), { recursive: true })
    fs.writeFileSync(f, s)
  }
  return files.map(([f]) => slashes(path.relative(cfg.root, f)))
}
