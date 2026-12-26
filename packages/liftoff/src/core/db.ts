// The runner's view of a database: one connection, whichever engine it is. Each engine
// (postgres.ts, sqlserver.ts, …) implements the same small set of operations, so the runner
// (runner.ts) has no engine-specific code. ENGINES lists them; engines.ts has their schema diffs.

import { exec } from 'node:child_process'
import type { Environment, LockMode } from './config.ts'
import { configError, connectError, LiftoffError, lockTimeoutError } from './errors.ts'
import { mysqlNeedsNoTransaction, needsNoTransaction, oracleNeedsNoTransaction, sqliteNeedsNoTransaction, tsqlNeedsNoTransaction } from './migration.ts'

/** As liftoff.toml names it (`engine = "postgresql"`). */
export type EngineId = 'postgresql' | 'sqlserver' | 'mysql' | 'oracle' | 'sqlite'
/** As people read it. */
export type EngineName = 'PostgreSQL' | 'SQL Server' | 'MySQL' | 'Oracle' | 'SQLite'

export type ServerInfo = { version: string; user: string; database: string; /** e.g. that the connection is not encrypted */ warning?: string }

/** One row of the history table, as the CLI prints it. */
export type HistoryRow = {
  installed_rank: number
  version: string | null
  description: string
  type: string
  script: string
  checksum: number | null
  installed_by: string
  installed_on: string
  execution_time: number
  success: boolean
}

export type NewRow = {
  version: string | null
  description: string
  type: string
  script: string
  checksum: number | null
  executionTime: number
  success: boolean
}

/**
 * One run against a database (migrate, undo, repair, …), in `<history table>_activity`: who ran
 * it, from where, and what it did. The history table stays as it is (one row per script).
 */
export type Activity = {
  /** the deployment id */
  id: string
  operation: string
  started_on: string
  execution_time: number
  success: boolean
  /** the database user */
  installed_by: string
  os_user: string
  host: string
  /** the CI run's page, when it ran in a pipeline */
  pipeline: string | null
  git_commit: string | null
  scripts: string[]
  /** the error, or what the run did besides scripts */
  detail: string | null
}

export type NewActivity = Omit<Activity, 'installed_by'>

/** The activity table that goes with a history table. */
export const activityTable = (history: string) => `${history}_activity`

/** LiftOff's own tables, left out of drift, compare and "does this database have objects". */
export const ownTables = (history: string) => [history, `${history}_lock`, activityTable(history)]

/** A row of `select id, operation, started_on (ISO), execution_time, success, installed_by, os_user, host, pipeline, git_commit, scripts, detail`. */
export function activityRow(r: unknown[]): Activity {
  return {
    id: r[0] as string,
    operation: r[1] as string,
    started_on: new Date(r[2] as string).toISOString(),
    execution_time: r[3] as number,
    success: r[4] === true || r[4] === 1,
    installed_by: r[5] as string,
    os_user: r[6] as string,
    host: r[7] as string,
    pipeline: (r[8] as string | null) ?? null,
    git_commit: (r[9] as string | null) ?? null,
    scripts: (r[10] as string).split('\n').filter(Boolean),
    detail: (r[11] as string | null) ?? null,
  }
}

/** A held run lock; give it back with `release`. */
export type Held = {
  release(): Promise<void>
  /** A lease (PostgreSQL with lock = "table", SQLite): fails when another run took it over. */
  check?(): Promise<void>
}

export type LockOptions = {
  mode: LockMode
  /** said once, with who holds the lock when the engine can tell */
  onWait: (who?: string) => void
  /** the lease could not be renewed */
  onTrouble: (message: string) => void
  /** seconds to wait before giving up; without it, as long as it takes */
  timeout?: number
  /** a second connection, where the lock needs one (a lease is renewed on it) */
  reopen?: () => Promise<Conn>
}

export interface Conn {
  readonly engine: EngineName
  /** something about this connection to warn about: it is not encrypted */
  readonly notice?: string
  serverInfo(): Promise<ServerInfo>
  /** Waits (polling) until no other run holds the lock on this database. Also notes the session's settings, for `resetSession`. */
  lock(schema: string, table: string, o: LockOptions): Promise<Held>
  /**
   * Puts the session's settings back to what they were at `lock`, so that what one script sets
   * (a role, a search path, a database, a SET option) does not reach the next one or LiftOff's own
   * history row. Works inside a transaction and keeps the run lock.
   */
  resetSession(): Promise<void>
  /** A control statement or a whole batch as is: BEGIN, COMMIT, ROLLBACK, a script body. */
  batch(sql: string): Promise<void>
  /** The rows a query returns, as arrays of values. */
  query(sql: string): Promise<unknown[][]>
  /** A migration script: one batch (PostgreSQL), statement by statement outside a transaction, or GO batches (SQL Server). */
  script(sql: string, transactional: boolean): Promise<void>
  /** Runs one UPDATE or DELETE (no `;`) and returns how many rows it changed. */
  change(sql: string): Promise<number>
  /** Stops each statement that `script` runs after this many seconds; undefined: no limit. Missing where the engine cannot. */
  limit?(seconds: number | undefined): Promise<void>
  ensureHistory(schema: string, table: string): Promise<void>
  readHistory(schema: string, table: string): Promise<HistoryRow[]>
  /** Runs inside the caller's lock, so max()+1 cannot race. */
  insertHistory(schema: string, table: string, row: NewRow): Promise<void>
  ensureActivity(schema: string, table: string): Promise<void>
  insertActivity(schema: string, table: string, a: NewActivity): Promise<void>
  /** Newest first; none when the table does not exist yet. */
  readActivity(schema: string, table: string, limit: number): Promise<Activity[]>
  /** Objects in the managed schemas besides LiftOff's own: a database with any and no history needs a baseline. */
  userObjects(schemas: string[], table: string): Promise<number>
  /** Removes failed rows; returns their scripts. */
  deleteFailed(schema: string, table: string): Promise<string[]>
  realign(schema: string, table: string, rank: number, checksum: number, description: string): Promise<void>
  /** Erases every object in the schemas. */
  resetSchemas(schemas: string[]): Promise<void>
  close(): Promise<void>
}

export function isSqlServerUrl(url: string): boolean {
  return /^(jdbc:)?sqlserver:\/\//i.test(url.trim())
}

/** What the runner needs to know about an engine, and how to connect to it. */
export type EngineInfo = {
  id: EngineId
  name: EngineName
  /** its key in snapshot files */
  tag: string
  /** whether a connection URL is for this engine */
  matches: (url: string) => boolean
  /** a connection URL, for messages and examples */
  example: string
  // The bits of SQL the runner writes itself (dry runs, transactions).
  begin: string
  currentUser: string
  true: string
  needsNoTransaction: (sql: string) => boolean
  /** DDL commits at once (MySQL): a script with DDL never runs in a transaction, which is no cause for a warning */
  ddlCommits?: boolean
  quote: (name: string) => string
  /**
   * The schemas a new project manages. Empty: the schema the connection uses (the database in a
   * MySQL URL, the user's schema on Oracle); the schemas setting does not apply then.
   */
  schemas: string[]
  open: (envName: string, env: Environment) => Promise<Conn>
}

const RESERVED = new Set(
  (
    'all analyse analyze and any array as asc asymmetric authorization binary both case cast check collate collation column concurrently ' +
    'constraint create cross current_catalog current_date current_role current_schema current_time current_timestamp current_user default ' +
    'deferrable desc distinct do else end except false fetch for foreign freeze from full grant group having ilike in initially inner ' +
    'intersect into is isnull join lateral leading left like limit localtime localtimestamp natural not notnull null offset on only or ' +
    'order outer overlaps placing primary references returning right select session_user similar some symmetric system_user table ' +
    'tablesample then to trailing true union unique user using variadic verbose when where window with'
  ).split(' '),
)

/** PostgreSQL: bare when safe (lowercase, not reserved), double-quoted otherwise. */
export function quoteIdent(s: string): string {
  return /^[a-z_][a-z0-9_]*$/.test(s) && !RESERVED.has(s) ? s : `"${s.replaceAll('"', '""')}"`
}

export const ENGINES: EngineInfo[] = [
  {
    id: 'postgresql', name: 'PostgreSQL', tag: 'pg', matches: (u) => /^postgres(ql)?:\/\//i.test(u.trim()), example: 'postgres://localhost:5432/shop',
    begin: 'BEGIN', currentUser: 'current_user', true: 'true', needsNoTransaction, quote: quoteIdent, schemas: ['public'],
    open: async (n, e) => (await import('./postgres.ts')).PgConn.open(n, e),
  },
  {
    id: 'sqlserver', name: 'SQL Server', tag: 'ms', matches: isSqlServerUrl, example: 'sqlserver://localhost:1433;databaseName=shop;encrypt=true',
    begin: 'BEGIN TRANSACTION', currentUser: 'SUSER_SNAME()', true: '1', needsNoTransaction: tsqlNeedsNoTransaction, quote: (s) => `[${s.replaceAll(']', ']]')}]`, schemas: ['dbo'],
    open: async (n, e) => (await import('./sqlserver.ts')).SqlServerConn.open(n, e),
  },
  {
    id: 'mysql', name: 'MySQL', tag: 'my', matches: (u) => /^(jdbc:)?mysql:\/\//i.test(u.trim()), example: 'mysql://localhost:3306/shop',
    begin: 'START TRANSACTION', currentUser: "SUBSTRING_INDEX(CURRENT_USER(), '@', 1)", true: '1', needsNoTransaction: mysqlNeedsNoTransaction, ddlCommits: true,
    quote: (s) => `\`${s.replaceAll('`', '``')}\``, schemas: [],
    open: async (n, e) => (await import('./mysql.ts')).MySqlConn.open(n, e),
  },
  {
    id: 'oracle', name: 'Oracle', tag: 'ora', matches: (u) => /^(oracle:\/\/|jdbc:oracle:)/i.test(u.trim()), example: 'oracle://localhost:1521/FREEPDB1',
    // Oracle starts a transaction by itself; SET TRANSACTION marks where the runner's begins.
    begin: 'SET TRANSACTION READ WRITE', currentUser: 'USER', true: '1', needsNoTransaction: oracleNeedsNoTransaction, ddlCommits: true,
    // Only LiftOff's own (lower-case) table names are written by the runner: always quoted.
    quote: (s) => `"${s.replaceAll('"', '""')}"`, schemas: [],
    open: async (n, e) => (await import('./oracle.ts')).OracleConn.open(n, e),
  },
  {
    id: 'sqlite', name: 'SQLite', tag: 'lite', matches: (u) => /^(jdbc:)?sqlite:/i.test(u.trim()), example: 'sqlite:data/shop.db',
    begin: 'BEGIN', currentUser: "'liftoff'", true: '1', needsNoTransaction: sqliteNeedsNoTransaction,
    quote: (s) => `"${s.replaceAll('"', '""')}"`, schemas: [],
    open: async (n, e) => (await import('./sqlite.ts')).SqliteConn.open(n, e),
  },
]

/** The engine a liftoff.toml names. */
export function engineById(id: string): EngineInfo {
  const e = ENGINES.find((x) => x.id === id)
  if (!e) throw configError(`engine '${id}' is not supported; use ${ENGINES.map((x) => x.id).join(', ')}`)
  return e
}

/** The engine a connection URL is for; PostgreSQL when it names none (the driver then says what is wrong). */
export function engineForUrl(url: string): EngineInfo {
  return ENGINES.find((e) => e.matches(url)) ?? ENGINES[0]
}

export function engineOf(url: string): EngineName {
  return engineForUrl(url).name
}

/** The per-engine bits of SQL the runner writes itself, by a connection's `engine`. */
export const dialect = Object.fromEntries(ENGINES.map((e) => [e.name, e])) as Record<EngineName, EngineInfo>

/** `${env.X}` left in a URL, user or password means a variable is not set; say which. */
export function checkVars(envName: string, env: Environment): void {
  for (const v of [env.url, env.user, env.password]) {
    const i = v?.indexOf('${env.') ?? -1
    if (v && i >= 0) throw connectError(envName, `environment variable ${v.slice(i + 6).split('}')[0]} is not set`)
  }
}

/** How long `open` keeps trying a server that is not ready yet (--connect-timeout), and who hears about it. */
export const connecting = { seconds: 60, say: (_message: string): void => {} }

/** Tries again while the server says it cannot answer yet. Only opening a connection is ever repeated, never a script. */
async function patiently(connect: () => Promise<Conn>): Promise<Conn> {
  const end = Date.now() + connecting.seconds * 1000
  for (let n = 1; ; n++) {
    try {
      return await connect()
    } catch (e) {
      const wait = Math.min(n * 1000, 5000)
      if (!(e instanceof LiftoffError && e.temporary) || Date.now() + wait > end) throw e
      connecting.say(`${e.message}; trying again, for ${Math.round((end - Date.now()) / 1000)} s more`)
      await sleep(wait)
    }
  }
}

/** Passwords a `password_command` printed, for a few minutes: a run opens several connections. */
const printed = new Map<string, { password: string; until: number }>()

/** The environment's password: as it is, or what its `password_command` prints. The output is never shown, also not when it fails. */
export async function passwordOf(envName: string, env: Environment): Promise<string | undefined> {
  const command = env.password_command
  if (command === undefined || env.password !== undefined) return env.password
  const known = printed.get(command)
  if (known && known.until > Date.now()) return known.password
  const failed = (why: string) => connectError(envName, `its password_command ${why}`)
  const password = await new Promise<string>((resolve, reject) => {
    const child = exec(command, { timeout: 30_000, windowsHide: true }, (e, stdout, stderr) => {
      const said = stderr.trim().slice(0, 1000)
      if (e) reject(failed(`${e.killed ? 'gave no answer in 30 seconds' : `failed (exit code ${e.code})`}${said ? `: ${said}` : ''}`))
      else resolve(stdout.replace(/\r?\n$/, ''))
    })
    child.stdin?.end() // a question it asks fails at once
  })
  if (!password) throw failed('printed nothing')
  if (/[\r\n]/.test(password)) throw failed('printed more than one line; it must print the password only')
  printed.set(command, { password, until: Date.now() + 5 * 60_000 })
  return password
}

/** Opens a connection to an environment, on the engine its URL names. */
export async function open(envName: string, env: Environment): Promise<Conn> {
  checkVars(envName, env)
  if (env.password_command !== undefined) env = { ...env, password: await passwordOf(envName, env) }
  try {
    return await patiently(() => engineForUrl(env.url).open(envName, env))
  } catch (e) {
    if (env.password_command !== undefined) printed.delete(env.password_command) // it may have been changed
    if (env.savedFor === undefined || !(e instanceof LiftoffError) || e.code !== 'LIFTOFF_CONNECT') throw e
    throw new LiftoffError(e.code, e.exitCode, `${e.message}\nThe saved password is for ${env.savedFor}, so it was not used: enter it again for this server in the desktop app, the VS Code settings or liftoff.user.toml`)
  }
}

/** Runs `work` on a fresh connection and always closes it. */
export async function withConn<T>(envName: string, env: Environment, work: (c: Conn) => Promise<T>): Promise<T> {
  const c = await open(envName, env)
  try {
    return await work(c)
  } finally {
    await c.close()
  }
}

/** Who holds a lease: user, machine, process and a timestamp, so every run is distinct. */
export function holderName(): string {
  const user = process.env.USERNAME ?? process.env.USER ?? ''
  const host = process.env.COMPUTERNAME ?? process.env.HOSTNAME ?? ''
  return `${user}@${host} pid ${process.pid} ${process.hrtime.bigint()}`
}

/** A lease's holder as people read it: without the timestamp. */
export const holderText = (holder: unknown) => (typeof holder === 'string' ? holder.replace(/ \d+$/, '') : undefined)

/** Tries every half second until `attempt` has the lock, or the time is up. */
export async function acquire(attempt: () => Promise<boolean>, holder: () => Promise<string | undefined>, o: LockOptions): Promise<void> {
  const who = () => holder().catch(() => undefined)
  const started = Date.now()
  for (let waited = false; !(await attempt()); await sleep(500)) {
    if (!waited) o.onWait(await who())
    waited = true
    if (o.timeout !== undefined && Date.now() - started >= o.timeout * 1000) throw lockTimeoutError(o.timeout, await who())
  }
}

/** Renews a lease every 30 s (`renew`: false when another run has it), and says once when that fails. Returns the stop. */
export function keepRenewing(renew: () => Promise<boolean>, onTrouble: (message: string) => void): () => void {
  let over = false
  let said = false
  const say = (m: string) => {
    if (!over && !said) onTrouble(m)
    said = true
  }
  const timer = setInterval(() => {
    renew().then(
      (ours) => (ours ? (said = false) : say('Another run took over the lock on this database; this run stops before its next script')),
      (e) => say(`The lock on this database could not be renewed (${e instanceof Error ? e.message : e}); it lasts 2 minutes`),
    )
  }, 30_000)
  return () => {
    over = true
    clearInterval(timer)
  }
}

/** What to say about a connection that is not encrypted though nobody asked for that; nothing on this computer. */
export function plainNotice(host: string): string | undefined {
  if (/^(localhost|127(\.\d+){3}|::1|\/.*)$/i.test(host)) return undefined
  return `The connection to ${host} is not encrypted: the server offers no TLS. Set sslmode=require in the URL to refuse that, or sslmode=disable if it is meant to be so`
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
