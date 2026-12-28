// Moving a project of another tool to LiftOff, in a new folder:
//   readOld        what its files give (oldtools.ts)
//   startFrom      instead of its scripts: one script with what a database has now
//   stage, prove   the scripts in a temporary folder, built on the scratch database and compared
//                  with a real database; writes nothing in the new folder or that database
//   createProject  the new project
//   record         per database, proved again: what ran there according to the old tool
//   finish         every database is done
// The old files and the old tool's tables are only read.

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { Config, defaultSchemas, initWith, interpolate, saveEnvironment, saveProject, serverOf, type Engine, type Environment, type Project } from './config.ts'
import { dialect, engineForUrl, withConn, type Conn, type HistoryRow } from './db.ts'
import { capture, diffSchemas, modelOf, rebuildScratch, scratchEnv, usedSchemas } from './diff.ts'
import { BaselineDiffersError, configError, LiftoffError, validateError } from './errors.ts'
import { translateRows } from './flyway.ts'
import type { SqliteConn } from './sqlite.ts'
import { checkFolder, MOVE_FILE } from './folder.ts'
import { scan, type Script } from './migration.ts'
import { matchDbUp, type Connection, type OldProject } from './oldtools.ts'
import type { Change } from './changes.ts'
import { compute, quiet, recordRows, type Log, type OldRow } from './runner.ts'
import { toolById, type ToolId } from './tools.ts'

export { readOld, type Connection, type OldProject } from './oldtools.ts'

export type Move = { tool: ToolId; from: string; to: string; name: string; engine: Engine; schemas?: string[]; environments: Connection[]; plan: OldProject }

/** What the new project remembers of the old tool, until `finish`: liftoff.move.json. No secrets. */
export type MoveFile = { tool: ToolId; table?: string; start?: boolean; /** the script, and what the old tool's table calls it */ scripts: Record<string, string> }

export function readMove(root: string): MoveFile | undefined {
  const file = path.join(root, MOVE_FILE)
  if (!fs.existsSync(file)) return undefined
  try {
    const m = JSON.parse(fs.readFileSync(file, 'utf8')) as MoveFile
    if (!toolById(m.tool) || typeof m.scripts !== 'object' || m.scripts === null) throw new Error('it does not name a tool and its scripts')
    return m
  } catch (e) {
    throw configError(`${MOVE_FILE}: ${e instanceof Error ? e.message : e}`)
  }
}

/* ---------- the files ---------- */

const envOf = (c: Connection): Environment => ({ url: c.url, user: c.user, password: c.password, role: c.role, allow_clean: c.allow_clean ?? c.role === 'scratch', placeholders: c.placeholders ?? {} })

const projectOf = (m: Move): Project => ({
  name: m.name, engine: m.engine, migrations: 'migrations', history_table: 'liftoff_schema_history', lock: 'advisory',
  schemas: m.schemas ?? (m.plan.schemas.length ? m.plan.schemas : defaultSchemas(m.engine)),
  placeholders: m.plan.placeholders,
  filters: m.plan.filters,
})

function writeScripts(root: string, m: Move): void {
  const dir = path.join(root, 'migrations')
  const names = new Map<string, string>()
  const put = (name: string, sql: string, from: string) => {
    const taken = names.get(name.toLowerCase())
    if (taken !== undefined) throw configError(`${taken} and ${from} both become ${name}; rename one of them in the old project`)
    names.set(name.toLowerCase(), from)
    fs.writeFileSync(path.join(dir, name), sql, { flag: 'wx' })
  }
  for (const s of m.plan.scripts) {
    put(s.name, s.sql, s.from)
    if (s.undo !== undefined) put(`U${s.name.slice(1)}`, s.undo, s.from)
  }
  scan(dir) // names, versions and marks that LiftOff would refuse later
  const file: MoveFile = { tool: m.tool, ...(m.plan.table && { table: m.plan.table }), ...(m.plan.start && { start: true }), scripts: Object.fromEntries(m.plan.scripts.map((s) => [s.name, s.id])) }
  fs.writeFileSync(path.join(root, MOVE_FILE), `${JSON.stringify(file, null, 2)}\n`, { flag: 'wx' })
}

/** The project as it will be, in a temporary folder, for `prove`. No passwords are written. */
export function stage(m: Move): { cfg: Config; remove: () => void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'liftoff-move-'))
  const remove = () => fs.rmSync(root, { recursive: true, force: true })
  try {
    fs.mkdirSync(path.join(root, 'migrations'))
    writeScripts(root, m)
    return { cfg: new Config(root, projectOf(m), new Map(m.environments.map((c) => [c.name, envOf(c)]))), remove }
  } catch (e) {
    remove()
    throw e
  }
}

/** A schema that the old tool made for itself: Atlas' own, and pgroll's with a view of the tables per version. */
const ofTool = (tool: ToolId, schema: string, all: string[]): boolean =>
  schema === toolById(tool)?.table || (tool === 'pgroll' && (schema === 'pgroll' || all.some((s) => schema.startsWith(`${s}_`))))

/** The new start: the plan with one baseline script that has everything `envName` has now. */
export async function startFrom(m: Move, envName: string): Promise<OldProject> {
  const c = m.environments.find((e) => e.name === envName)
  if (!c) throw configError(`there is no environment '${envName}'`)
  const used = await withConn(envName, envOf({ ...c, url: interpolate(c.url) }), usedSchemas)
  const has = new Set(m.plan.schemas.map((s) => s.toLowerCase()))
  const schemas = [...m.plan.schemas, ...used.filter((s) => !has.has(s.toLowerCase()) && !ofTool(m.tool, s, used))]
  const plan: OldProject = { ...m.plan, schemas, scripts: [], not_carried: [], contexts: [], variables: [], placeholders: {}, start: true }
  const s = stage({ ...m, plan })
  try {
    const g = await capture(s.cfg, envName, 'existing schema', true)
    return { ...plan, scripts: [{ id: '', name: g.file_name, sql: g.sql, from: envName, before: '' }] }
  } finally {
    s.remove()
  }
}

/**
 * Makes the project in its new folder. The folder is looked at again first; one that is in use
 * needs `accept`. Nothing there is replaced, and what was written is taken away again when
 * something goes wrong.
 */
export function createProject(m: Move, accept: boolean): void {
  const check = checkFolder(m.to, m.tool === 'none' ? undefined : m.from)
  const said = check.findings.map((f) => f.message).join(' ')
  if (check.state === 'stop') throw configError(`${m.to}: ${said}`)
  if (check.state === 'warn' && !accept) throw new LiftoffError('LIFTOFF_FOLDER_IN_USE', 2, `${m.to}: ${said}${check.suggestion ? ` A free folder: ${check.suggestion}` : ''}`)
  const to = check.path
  const made = fs.mkdirSync(to, { recursive: true })
  const before = new Set(fs.readdirSync(to))
  const ignore = path.join(to, '.gitignore')
  const ignored = before.has('.gitignore') ? fs.readFileSync(ignore) : undefined
  try {
    const project = projectOf(m)
    initWith(to, m.name, m.engine, 'migrations', project.schemas)
    saveProject(to, project)
    writeScripts(to, m)
    // A scratch database is one person's own too: in the file that is not shared.
    for (const c of m.environments) saveEnvironment(to, c.name, envOf(c), c.role !== 'scratch' && !c.personal)
  } catch (e) {
    if (made) fs.rmSync(made, { recursive: true, force: true })
    else {
      for (const n of fs.readdirSync(to)) if (!before.has(n)) fs.rmSync(path.join(to, n), { recursive: true, force: true })
      if (ignored) fs.writeFileSync(ignore, ignored)
    }
    throw e
  }
}

/* ---------- the databases ---------- */

export type Proof = {
  environment: string
  /** the rows that `record` writes, by script */
  recorded: string[]
  /** scripts that run at the next migrate */
  waiting: string[]
  /** not run, and older than one that did: only with --out-of-order */
  skipped: string[]
  /** in the old tool's table, without a script */
  unknown: string[]
  /** Flyway: scripts that changed after they ran */
  edited: string[]
  /** what the database has and the scripts do not build (removed), the other way round (added), and what is not the same (changed) */
  differences: Change[]
}

export type ProveOptions = {
  scratch?: string
  /** refuse a scratch database that has something in it */
  keepScratch?: boolean
}

type Proved = Proof & { rows: OldRow[] }

/** Compares a database with what the scripts it ran build on the scratch database. Changes only the scratch database. */
export async function prove(cfg: Config, envName: string, o: ProveOptions, log: Log = quiet): Promise<Proof> {
  const { rows: _, ...proof } = await proved(cfg, envName, o, log)
  return proof
}

async function proved(cfg: Config, envName: string, o: ProveOptions, log: Log): Promise<Proved> {
  const m = readMove(cfg.root)
  if (!m) throw configError(`there is no ${MOVE_FILE} in ${cfg.root}: this project was not moved from another tool, or every database is done`)
  const [name, env] = cfg.pick(envName)
  const [scratch, scratchE] = scratchEnv(cfg, o.scratch)
  if (scratch === name) throw configError(`'${name}' cannot be its own scratch database`)
  const [schema, table] = [cfg.historySchema(), cfg.project.history_table]
  const scripts = scan(cfg.migrationsDir())
  const [old, actual, here] = await withConn(name, env, async (c) => {
    if ((await c.readHistory(schema, table)).length) throw validateError(`'${name}' already has LiftOff history; what the old tool ran is recorded only once`)
    return [await oldRows(c, cfg, m, scripts, name), await modelOf(cfg, c), await identity(c, env)] as const
  })
  await withConn(scratch, scratchE, async (c) => {
    // It gets erased: never the database itself, also when it is written another way.
    if ((await identity(c, scratchE)) === here) throw configError(`'${scratch}' and '${name}' are the same database; the scratch database gets erased, so it must be another one`)
    const has = o.keepScratch ? await c.userObjects(cfg.project.schemas, table) : 0
    if (has) throw configError(`the scratch database '${scratch}' has objects (${has}), and it gets erased. Choose an empty database, or say that this one may be erased`)
  })
  const infos = compute(scripts, old.rows.map((r, i): HistoryRow => ({ installed_rank: i + 1, version: r.version, description: r.description, type: r.type, script: r.script, checksum: r.checksum, installed_by: '', installed_on: '', execution_time: 0, success: r.success })), { name, role: env.role })
  const built = new Set(['applied', 'below_baseline', 'baseline'])
  const without = infos.filter((i) => !built.has(i.state)).map((i) => i.script)
  const s = await rebuildScratch(cfg, scratch, scratchE, undefined, log, false, name, without)
  try {
    log('info', `Comparing ${name} with what its scripts build`)
    return {
      environment: name,
      recorded: old.rows.map((r) => r.script),
      waiting: infos.filter((i) => i.state === 'pending' || i.state === 'outdated').map((i) => i.script),
      skipped: infos.filter((i) => i.state === 'ignored').map((i) => i.script),
      unknown: old.unknown,
      edited: old.edited,
      differences: diffSchemas(await modelOf(cfg, s), actual),
      rows: old.rows,
    }
  } finally {
    await s.close()
  }
}

/** Records on a database what the old tool ran there, after proving it. Runs none of the scripts. */
export async function record(cfg: Config, envName: string, o: ProveOptions & { acceptDifferences?: boolean }, log: Log = quiet): Promise<Proof> {
  const { rows, ...proof } = await proved(cfg, envName, o, log)
  if (proof.differences.length && !o.acceptDifferences) {
    throw new BaselineDiffersError(proof.environment, 'what its scripts build', proof.differences.map((d) => ({ id: d.id, kind: d.kind, destructive: d.destructive })))
  }
  await recordRows(cfg, envName, rows, `from ${toolById(readMove(cfg.root)!.tool)!.name}`, log)
  return proof
}

/** Every database is recorded: the project no longer needs to know about the old tool. */
export function finish(root: string): void {
  fs.rmSync(path.join(root, MOVE_FILE), { force: true })
}

/** Which database this is, however its address is written. */
async function identity(c: Conn, env: Environment): Promise<string> {
  const ask: Partial<Record<Conn['engine'], string>> = {
    PostgreSQL: 'SELECT pg_postmaster_start_time()::text, current_database()',
    'SQL Server': "SELECT CAST(SERVERPROPERTY('ServerName') AS nvarchar(256)), DB_NAME()",
    MySQL: 'SELECT @@server_uuid, DATABASE()',
    Oracle: "SELECT SYS_CONTEXT('USERENV', 'DB_UNIQUE_NAME') || '/' || SYS_CONTEXT('USERENV', 'CON_NAME'), USER FROM dual",
  }
  const q = ask[c.engine]
  if (q) return (await c.query(q))[0].join('\n')
  const { file } = c as SqliteConn
  try {
    return fs.realpathSync.native(file)
  } catch {
    return serverOf(env.url)
  }
}

/** A table by its name in any case, with its columns as they are written. */
async function findTable(c: Conn, table: string, schemas: string[]): Promise<{ sql: string; schema: string; columns: string[] } | undefined> {
  const t = `'${table.replaceAll("'", "''").toLowerCase()}'`
  const list =
    c.engine === 'SQLite' ? `SELECT '', name FROM sqlite_master WHERE type = 'table' AND LOWER(name) = ${t}`
    : c.engine === 'Oracle' ? `SELECT owner, table_name FROM all_tables WHERE LOWER(table_name) = ${t} AND owner = USER`
    : `SELECT table_schema, table_name FROM information_schema.tables WHERE LOWER(table_name) = ${t}${c.engine === 'MySQL' ? ` AND table_schema IN (DATABASE(), ${t})` : ''}`
  const place = (s: string) => {
    const i = schemas.indexOf(s)
    return i < 0 ? schemas.length : i
  }
  const [found] = ((await c.query(list)) as [string, string][]).sort((a, b) => place(a[0]) - place(b[0]))
  if (!found) return undefined
  const [schema, name] = found
  const [s, n] = [schema, name].map((x) => `'${x.replaceAll("'", "''")}'`)
  const columns = (await c.query(
    c.engine === 'SQLite' ? `SELECT name FROM pragma_table_info(${n})`
    : c.engine === 'Oracle' ? `SELECT column_name FROM all_tab_columns WHERE owner = ${s} AND table_name = ${n} ORDER BY column_id`
    : `SELECT column_name FROM information_schema.columns WHERE table_schema = ${s} AND table_name = ${n} ORDER BY ordinal_position`,
  )).map((r) => String(r[0]))
  const q = dialect[c.engine].quote
  return { sql: [schema, name].filter(Boolean).map(q).join('.'), schema, columns }
}

/** Dates as drivers give them. ponytail: a date without a time zone is read as this computer's own (Liquibase writes local time). */
function when(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null
  const d = v instanceof Date ? v : new Date(String(v))
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

type Old = { rows: OldRow[]; unknown: string[]; edited: string[] }

/** What the old tool ran on this database, in its order, as LiftOff history. */
async function oldRows(c: Conn, cfg: Config, m: MoveFile, scripts: Script[], envName: string): Promise<Old> {
  const row = (s: Script, on: unknown = null, type = 'SQL'): OldRow => ({ version: s.version?.text ?? null, description: s.description, type, script: s.fileName, checksum: s.checksum, executionTime: 0, success: true, on: when(on) })
  if (m.start) {
    const b = scripts.find((s) => s.fileName in m.scripts && s.kind === 'baseline')
    if (!b) throw configError(`the baseline script of ${MOVE_FILE} is not in ${cfg.project.migrations}`)
    return { rows: [row(b, null, 'SQL_BASELINE')], unknown: [], edited: [] }
  }
  const out: Old = { rows: [], unknown: [], edited: [] }
  const mine = scripts.filter((s) => (s.kind === 'versioned' || s.kind === 'repeatable') && s.fileName in m.scripts)
  const t = await findTable(c, m.table ?? '', cfg.project.schemas)
  if (!t) throw configError(`'${envName}' has no table ${m.table}, so nothing tells what ran there. Is it the right database? One the old tool never used gets its scripts with migrate`)
  const select = async (columns: string[], order: string[]): Promise<unknown[][]> => {
    const col = (n: string) => {
      const has = t.columns.find((x) => x.toLowerCase() === n.toLowerCase())
      if (has === undefined) throw configError(`${m.table} on '${envName}' has no column ${n}, so it is not the table of ${toolById(m.tool)!.name}`)
      return dialect[c.engine].quote(has)
    }
    return c.query(`SELECT ${columns.map(col).join(', ')} FROM ${t.sql}${order.length ? ` ORDER BY ${order.map(col).join(', ')}` : ''}`)
  }
  const byId = (id: string) => mine.find((s) => m.scripts[s.fileName] === id)

  if (m.tool === 'flyway') {
    const rows = await c.readHistory(t.schema, m.table!)
    const failed = rows.find((r) => !r.success)
    if (failed) throw validateError(`${failed.script} failed on '${envName}'; repair that with Flyway first`)
    const r = translateRows(rows, scripts, true)
    return { rows: r.rows, unknown: r.unknown, edited: r.edited }
  }
  if (m.tool === 'golang-migrate') {
    const [at] = await select(['version', 'dirty'], [])
    if (!at) return out
    if (at[1] === true || Number(at[1]) === 1) throw validateError(`'${envName}' is dirty at version ${at[0]}: a migration stopped halfway. Repair that with golang-migrate first`)
    const v = BigInt(String(at[0]))
    if (v < 0n) return out
    out.rows = mine.filter((s) => BigInt(m.scripts[s.fileName]) <= v).map((s) => row(s))
    if (!mine.some((s) => BigInt(m.scripts[s.fileName]) === v)) out.unknown.push(String(v))
    return out
  }
  if (m.tool === 'dbmate') {
    for (const [v] of await select(['version'], ['version'])) add(byId(String(v)), String(v))
    return out
  }
  if (m.tool === 'atlas') {
    for (const [version, type, applied, total, error, on] of await select(['version', 'type', 'applied', 'total', 'error', 'executed_at'], ['executed_at', 'version'])) {
      const v = String(version)
      if (v.startsWith('.')) continue // Atlas' own notes
      if (error || Number(applied) < Number(total)) throw validateError(`${v} is only half done on '${envName}' (${applied} of ${total} statements). Finish it with Atlas first`)
      const s = byId(v)
      // 1: recorded as the start, with everything before it.
      if (Number(type) & 1 && s?.version) out.rows.push({ ...row(s, on, 'BASELINE'), description: 'from Atlas', script: '<< baseline >>', checksum: null })
      else add(s, v, on)
    }
    return out
  }
  if (m.tool === 'dbup') {
    const id = t.columns.find((x) => !/^(scriptname|applied)$/i.test(x))
    const left = mine.map((s) => m.scripts[s.fileName])
    for (const [n, on] of await select(['ScriptName', 'Applied'], [...(id ? [id] : ['Applied'])])) {
      const known = left.includes(String(n)) ? String(n) : matchDbUp(String(n), left)
      if (known !== undefined) left.splice(left.indexOf(known), 1)
      add(known === undefined ? undefined : byId(known), String(n), on)
    }
    return out
  }
  if (m.tool === 'liquibase') {
    const file = (f: string) => f.replaceAll('\\', '/').replace(/^classpath\*?:/, '').replace(/^(\.?\/)+/, '')
    const parts = mine.map((s) => ({ s, key: m.scripts[s.fileName].split('::') }))
    for (const [id, author, name, on, how] of await select(['ID', 'AUTHOR', 'FILENAME', 'DATEEXECUTED', 'EXECTYPE'], ['DATEEXECUTED', 'ORDEREXECUTED'])) {
      const f = file(String(name))
      const same = parts.filter((p) => p.key[0] === String(id) && p.key[1] === String(author))
      const near = (a: string, b: string) => a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`)
      const hit = same.filter((p) => file(p.key[2]) === f)[0] ?? same.filter((p) => near(file(p.key[2]), f))[0]
      if (/^FAILED$/i.test(String(how))) throw validateError(`the changeset ${author}:${id} failed on '${envName}'; repair that with Liquibase first`)
      add(hit?.s, `${author}:${id} (${name})`, on, /^MARK_RAN$/i.test(String(how)) ? 'SKIPPED' : 'SQL')
    }
    return out
  }
  throw configError(`the scripts of ${toolById(m.tool)!.name} cannot be recorded`)

  function add(s: Script | undefined, what: string, on: unknown = null, type = 'SQL'): void {
    if (s) out.rows.push(row(s, on, type))
    else out.unknown.push(what)
  }
}

/** DbUp: the names in its table on this database, in the order they ran, to number the scripts by. */
export async function ranByDbUp(c: Connection, table: string, schemas: string[]): Promise<string[]> {
  return withConn(c.name, envOf(c), async (conn) => {
    const t = await findTable(conn, table, schemas.length ? schemas : [...engineForUrl(c.url).schemas])
    if (!t) return []
    const q = dialect[conn.engine].quote
    const name = t.columns.find((x) => /^scriptname$/i.test(x))
    const id = t.columns.find((x) => !/^(scriptname|applied)$/i.test(x))
    return name === undefined ? [] : (await conn.query(`SELECT ${q(name)} FROM ${t.sql}${id ? ` ORDER BY ${q(id)}` : ''}`)).map((r) => String(r[0]))
  })
}
