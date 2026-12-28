// Running migrations: info (C03), migrate (C04), undo (C09), validate (C05), baseline (C06),
// repair (C07), clean (C08) and recording a script as applied. The same code serves PostgreSQL
// and SQL Server; the differences live behind `Conn` (db.ts). Each run that changes something is
// also written to the activity table (who, from where, what), failed or not.

import { randomUUID } from 'node:crypto'
import * as os from 'node:os'
import type { Config, Engine, Environment } from './config.ts'
import { BaselineDiffersError, configError, DbError, isTemporary, LiftoffError, MigrationError, notBaselinedError, requireError, validateError } from './errors.ts'
import { activityTable, dialect, open, type Conn, type EngineName, type Held, type HistoryRow, type NewRow, type LockOptions } from './db.ts'
import { run as git } from './git.ts'
import { applyPlaceholders, compareVersions, encodingNote, holds, isFor, misnamedNote, parseExpression, parseVersion, scan, scanCallbacks, versionKey, versionNote, type Callback, type Event, type Kind, type Script, type Version } from './migration.ts'
import { batchStatement, runBatches } from './batch.ts'
import { clientCommands, createdSchemas, ownTransaction, starts } from './sql.ts'

export type State =
  | 'pending'
  | 'applied'
  | 'failed'
  /** a repeatable whose file changed since it ran; migrate runs it again */
  | 'outdated'
  /** a versioned file older than the latest applied one (out of order); migrate refuses unless --out-of-order */
  | 'ignored'
  /** a versioned file at or below the baseline version; never runs */
  | 'below_baseline'
  /** in the history, file gone */
  | 'missing'
  | 'baseline'
  /** in the history, newer than any file here (another branch ran it) */
  | 'future'
  /** `-- liftoff:for` leaves this environment out; never runs here */
  | 'excluded'
  /** its `-- liftoff:require` did not hold and it says to skip; only `--only` runs it later */
  | 'skipped'
  /** a baseline script (only in `listed`): a database without history starts from it */
  | 'runs_first'
  /** a baseline script this database did not start from (only in `listed`) */
  | 'not_needed'

export type MigrationInfo = {
  kind: Kind
  version: string | null
  description: string
  script: string
  state: State
  installed_on: string | null
  execution_time_ms: number | null
  /** an applied versioned script whose file changed afterwards */
  checksum_mismatch: boolean
  /** failed, since the run ended in the middle of it (or is still busy with it) */
  unfinished?: true
  /** the script's `-- liftoff:for` expression */
  for?: string
  /** the script's `-- liftoff:topic` words */
  topics?: string[]
}

export type Level = 'info' | 'warn'

/** Progress messages: the CLI writes them to stderr, the desktop app and the extension show them. */
export type Log = (level: Level, message: string) => void

export const quiet: Log = () => {}

const ver = (r: HistoryRow) => (r.version === null ? undefined : parseVersion(r.version))

/** The execution time of a history row whose script has started and not ended. */
const UNFINISHED = -1
const timing = (r: HistoryRow | undefined): Pick<MigrationInfo, 'installed_on' | 'execution_time_ms' | 'unfinished'> => {
  const unfinished = !!r && !r.success && r.execution_time === UNFINISHED
  return { installed_on: r?.installed_on ?? null, execution_time_ms: !r || unfinished ? null : r.execution_time, ...(unfinished && { unfinished }) }
}

/** Where a script's `-- liftoff:for` is evaluated: an environment's name and role. */
export type Target = { name: string; role: string }

/** Each script's state, from the files and the history table; with `env`, scripts not for it are `excluded`. */
export function compute(scripts: Script[], allRows: HistoryRow[], env?: Target): MigrationInfo[] {
  // Rows before the latest numbering restart belong to the old numbering: kept for the record, not
  // compared. The restart row itself is the baseline the new numbering starts from.
  const restart = allRows.findLastIndex((r) => r.type === 'RESTART')
  const current = restart < 0 ? allRows : allRows.slice(restart).map((r, i) => (i === 0 ? { ...r, type: 'SQL_BASELINE' } : r))
  // Flyway's schema-creation marker is bookkeeping, not a migration.
  const rows = current.filter((r) => r.type !== 'SCHEMA')
  // One effective row per version, in rank order. A later DELETE row (repair forgot a missing
  // script) or UNDO_SQL row (undo ran) retires the version.
  const latest = new Map<string, HistoryRow>()
  for (const r of rows.filter((r) => r.type !== 'BASELINE' && r.type !== 'SQL_BASELINE')) {
    const v = ver(r)
    if (!v) continue
    latest.delete(versionKey(v))
    if (r.type !== 'DELETE' && r.type !== 'UNDO_SQL') latest.set(versionKey(v), r)
  }
  const applied = [...latest.values()]
  // BASELINE: `liftoff baseline` marked the database. SQL_BASELINE: a B script built it.
  const baselineRows = rows.filter((r) => r.type === 'BASELINE' || r.type === 'SQL_BASELINE')
  const max = (vs: (Version | undefined)[]) => vs.filter((v): v is Version => !!v).sort(compareVersions).at(-1)
  const baseline = max(baselineRows.map(ver))
  const maxApplied = max([...applied.filter((r) => r.success).map(ver), baseline])
  const maxFile = max(scripts.filter((s) => s.kind === 'versioned').map((s) => s.version))
  const baselineFile = max(scripts.filter((s) => s.kind === 'baseline').map((s) => s.version))

  const fromRow = (r: HistoryRow, kind: Kind, state: State): MigrationInfo => ({
    kind,
    version: r.version,
    description: r.description,
    script: r.script,
    state,
    ...timing(r),
    checksum_mismatch: false,
  })

  const versioned: [Version, MigrationInfo][] = []
  for (const s of scripts.filter((s) => s.kind === 'versioned')) {
    const v = s.version!
    const row = latest.get(versionKey(v))
    let state: State
    if (row) state = row.type === 'SKIPPED' ? 'skipped' : row.success ? 'applied' : 'failed'
    else if (baseline && compareVersions(v, baseline) <= 0) state = 'below_baseline'
    else if (env && !isFor(s, env)) state = 'excluded'
    else if (maxApplied && compareVersions(v, maxApplied) < 0) state = 'ignored'
    else state = 'pending'
    versioned.push([
      v,
      {
        kind: 'versioned',
        version: v.text,
        description: s.description,
        script: s.fileName,
        state,
        ...timing(row),
        checksum_mismatch: !!row && row.success && row.type !== 'SKIPPED' && row.checksum !== s.checksum,
        ...marksOf(s),
      },
    ])
  }
  for (const r of baselineRows) versioned.push([ver(r) ?? parseVersion('0')!, fromRow(r, 'baseline', 'baseline')])
  const files = new Set(scripts.filter((s) => s.kind === 'versioned').map((s) => versionKey(s.version!)))
  for (const r of [...applied].reverse()) {
    const v = ver(r)!
    if (files.has(versionKey(v))) continue
    // A baseline script at or above this version replaced its file (liftoff rebaseline): covered, not missing.
    const covered = !!baselineFile && compareVersions(v, baselineFile) <= 0
    const state: State = !r.success ? 'failed' : covered ? 'below_baseline' : !maxFile || compareVersions(v, maxFile) > 0 ? 'future' : 'missing'
    versioned.push([v, fromRow(r, 'versioned', state)])
  }
  versioned.sort((a, b) => compareVersions(a[0], b[0]))

  const out = versioned.map(([, i]) => i)
  const repeatableRows = rows.filter((r) => r.version === null)
  // The latest row per description; a DELETE row means repair forgot it.
  const last = new Map(repeatableRows.map((r) => [r.description, r]))
  const lastFor = (d: string) => {
    const r = last.get(d)
    return r && r.type !== 'DELETE' ? r : undefined
  }
  for (const s of scripts.filter((s) => s.kind === 'repeatable')) {
    const row = lastFor(s.description)
    const state: State = env && !isFor(s, env) ? 'excluded' : !row ? 'pending' : !row.success ? 'failed' : row.checksum === s.checksum ? 'applied' : 'outdated'
    out.push({
      kind: 'repeatable',
      version: null,
      description: s.description,
      script: s.fileName,
      state,
      ...timing(row),
      checksum_mismatch: false,
      ...marksOf(s),
    })
  }
  const repeatables = new Set(scripts.filter((s) => s.kind === 'repeatable').map((s) => s.description))
  // A forgotten (DELETE) repeatable stays out of the list.
  const gone = [...last.values()].filter((r) => r.type !== 'DELETE' && !repeatables.has(r.description))
  gone.sort((a, b) => (a.description < b.description ? -1 : a.description > b.description ? 1 : 0))
  out.push(...gone.map((r) => fromRow(r, 'repeatable', 'missing')))
  return out
}

/** `compute`, for people: with the baseline scripts, which it leaves out as they are not run like the others. */
export function listed(scripts: Script[], rows: HistoryRow[], env?: Target): MigrationInfo[] {
  const out = compute(scripts, rows, env)
  const first = rows.length ? pendingRestart(scripts, rows) : baselineScript(scripts, undefined)
  for (const s of scripts) {
    if (s.kind !== 'baseline' || out.some((i) => i.kind === 'baseline' && i.script === s.fileName)) continue
    const at = out.findIndex((i) => i.version === null || compareVersions(parseVersion(i.version), s.version) >= 0)
    out.splice(at < 0 ? out.length : at, 0, { kind: 'baseline', version: s.version!.text, description: s.description, script: s.fileName, state: s === first ? 'runs_first' : 'not_needed', ...timing(undefined), checksum_mismatch: false })
  }
  return out
}

const marksOf = (s: Script): Pick<MigrationInfo, 'for' | 'topics'> => ({ ...(s.for !== undefined && { for: s.for }), ...(s.topics && { topics: s.topics }) })

/** The environment whose `-- liftoff:for` rules apply: `as` (a scratch rebuild for another environment), else itself. */
function targetOf(cfg: Config, name: string, env: Environment, as?: string): Target {
  return as ? { name: as, role: cfg.pick(as)[1].role } : { name, role: env.role }
}

/** Opens the environment, runs `work`, closes the connection. */
async function withEnv<T>(cfg: Config, envName: string | undefined, log: Log, work: (c: Conn, name: string, env: Environment) => Promise<T>): Promise<T> {
  const [name, env] = cfg.pick(envName)
  const c = await open(name, env)
  if (c.notice) log('warn', c.notice)
  try {
    return await work(c, name, env)
  } finally {
    await c.close()
  }
}

/** A warning about files not saved as plain UTF-8, unless the rule for it is off. */
export function encodingNoteFor(cfg: Config, scripts: Script[], callbacks: Callback[] = scanCallbacks(cfg.migrationsDir())): string | undefined {
  return cfg.rules.settings['file-encoding']?.severity === 'off' ? undefined : encodingNote([...scripts, ...callbacks])
}

export async function info(cfg: Config, envName: string | undefined, log: Log = quiet): Promise<MigrationInfo[]> {
  const scripts = scan(cfg.migrationsDir())
  for (const n of [misnamedNote(cfg.migrationsDir()), encodingNoteFor(cfg, scripts)]) if (n) log('warn', n)
  return withEnv(cfg, envName, log, async (c, name, env) => listed(scripts, await c.readHistory(cfg.historySchema(), cfg.project.history_table), targetOf(cfg, name, env)))
}

export type Applied = { script: string; version: string | null; execution_time_ms: number; transactional: boolean }

export type MigrateResult = {
  environment: string
  applied: Applied[]
  /** scripts whose `-- liftoff:require` did not hold and that say to skip */
  skipped?: string[]
  execution_time_ms: number
  /** with `dryRun`: everything that would be sent to the database; nothing ran */
  dry_run_sql: string | null
  /** with `only`: versioned scripts older than one that ran, still not run (a plain migrate now needs --out-of-order for them) */
  left_behind?: string[]
  /** a database with objects was checked against a baseline script instead of running it */
  baseline_check?: BaselineCheck
  /** the activity row of this run, when it ran any script */
  deployment_id?: string
}

export type BaselineCheck = {
  script: string
  /** objects the database lacked, now created */
  created: string[]
  /** objects that differ, kept as they are (--accept-differences) */
  accepted: string[]
  /** a numbering restart (liftoff rebaseline --restart), not a first baseline */
  restart: boolean
}

export type MigrateOptions = {
  /** also run versioned scripts older than the latest applied one */
  outOfOrder?: boolean
  /** stop after this version (repeatables still run) */
  target?: string
  /** write the SQL that would run instead of running it (C10); takes no lock and changes nothing */
  dryRun?: boolean
  /** run every script on a database that already has tables but no history (normally refused) */
  allowNonEmpty?: boolean
  /** also run repeatable scripts again that have not changed */
  rerunRepeatables?: boolean
  /** run versioned scripts only (squash builds its baseline without the repeatables) */
  skipRepeatables?: boolean
  /**
   * Run these scripts and nothing else (a cherry-pick): each a version (`5`, `1.2`), a file name,
   * or a repeatable script's name (`customer_totals`). Older versioned scripts may be picked.
   */
  only?: string[]
  /** a database with objects that differ from the baseline script: record the baseline anyway */
  acceptDifferences?: boolean
  /** the scratch environment to build a baseline script on, to check a database against it */
  scratch?: string
  /** adopt: the database must match the baseline exactly (nothing created, nothing accepted) */
  baselineMustMatch?: boolean
  /** run the pending scripts whose `-- liftoff:topic` words satisfy this expression, and nothing else */
  topic?: string
  /** decide `-- liftoff:for` as if this were that environment (a scratch database rebuilt to check it) */
  as?: string
  /** leave these scripts out (a scratch database rebuilt for an environment that skipped them) */
  without?: string[]
  /** a scratch database is being built: it has no data to judge by, so a `-- liftoff:require` must run but need not hold */
  build?: boolean
}

export const lockOptions = (cfg: Config, name: string, env: Environment, log: Log): LockOptions => ({
  mode: cfg.project.lock,
  timeout: cfg.lockTimeout,
  onWait: (who) => log('info', `Another run holds the lock on this database${who ? ` (${who})` : ''}; waiting${cfg.lockTimeout === undefined ? '' : ` at most ${cfg.lockTimeout} s`}`),
  onTrouble: (m) => log('warn', m),
  reopen: () => open(name, env),
})

/** What a run writes to the activity table. `scripts` is read when the run ends. */
type Audit = { id: string; operation: string; scripts: () => string[]; detail: string | null; options: string | null }

const audit = (operation: string, options: string | null = null): Audit => ({ id: randomUUID(), operation, scripts: () => [], detail: null, options })

/** The CI run's page, from the variables each CI service sets; null outside a pipeline. */
export function pipelineOf(e: Record<string, string | undefined>): string | null {
  if (e.GITHUB_ACTIONS === 'true' && e.GITHUB_RUN_ID) return `${e.GITHUB_SERVER_URL ?? 'https://github.com'}/${e.GITHUB_REPOSITORY}/actions/runs/${e.GITHUB_RUN_ID}`
  if (e.TF_BUILD && e.BUILD_BUILDID) return `${e.SYSTEM_COLLECTIONURI ?? e.SYSTEM_TEAMFOUNDATIONCOLLECTIONURI ?? ''}${encodeURIComponent(e.SYSTEM_TEAMPROJECT ?? '')}/_build/results?buildId=${e.BUILD_BUILDID}`
  if (e.GITLAB_CI && (e.CI_JOB_URL || e.CI_PIPELINE_URL)) return (e.CI_JOB_URL ?? e.CI_PIPELINE_URL)!
  if (e.JENKINS_URL && e.BUILD_URL) return e.BUILD_URL
  return null
}

function commitOf(root: string): string | null {
  try {
    return git(root, ['rev-parse', 'HEAD']).trim() || null
  } catch {
    return null
  }
}

function osUser(): string {
  try {
    return process.env.USERNAME ?? process.env.USER ?? os.userInfo().username
  } catch {
    return ''
  }
}

/**
 * Runs `work` and writes the run to the activity table, failed or not. A run that changed nothing
 * is not written. Writing never hides the run's own result or error: it only warns.
 */
async function audited<T>(c: Conn, cfg: Config, log: Log, a: Audit, work: () => Promise<T>): Promise<T> {
  const started = new Date()
  let error: { e: unknown } | undefined
  try {
    return await work()
  } catch (e) {
    error = { e }
    throw e
  } finally {
    const scripts = a.scripts()
    if (error || scripts.length || a.detail) {
      const schema = cfg.historySchema()
      const table = activityTable(cfg.project.history_table)
      try {
        await c.ensureActivity(schema, table)
        await c.insertActivity(schema, table, {
          id: a.id,
          operation: a.operation,
          started_on: started.toISOString(),
          execution_time: Date.now() - started.getTime(),
          success: !error,
          os_user: osUser().slice(0, 100),
          host: os.hostname().slice(0, 100),
          pipeline: pipelineOf(process.env)?.slice(0, 1000) ?? null,
          git_commit: commitOf(cfg.root),
          scripts,
          detail: [error ? failure(error.e) : a.detail, a.options].filter(Boolean).join('\n') || null,
        })
      } catch (e) {
        log('warn', `This run was not written to ${table}: ${failure(e)}`)
      }
    }
  }
}

/** How migrate was asked to run, for the activity table. */
function optionsText(o: MigrateOptions): string | null {
  const parts = [
    o.only && `--only ${o.only.join(', ')}`,
    o.topic !== undefined && `--topic ${o.topic}`,
    o.target !== undefined && `--target ${o.target}`,
    o.outOfOrder && '--out-of-order',
    o.allowNonEmpty && '--allow-non-empty',
    o.acceptDifferences && '--accept-differences',
    o.rerunRepeatables && '--rerun-repeatables',
  ].filter(Boolean)
  return parts.length ? parts.join(' ') : null
}

/** Validates, then applies pending versioned scripts in order, then new or changed repeatables. */
export async function migrate(cfg: Config, envName: string | undefined, opts: MigrateOptions = {}, log: Log = quiet): Promise<MigrateResult> {
  const started = Date.now()
  let target: Version | undefined
  if (opts.target !== undefined) {
    target = parseVersion(opts.target)
    if (!target) throw configError(`target '${opts.target}' must be numbers separated by . or _`)
  }
  if (opts.only && opts.target !== undefined) throw configError('use --only or --target, not both')
  if (opts.topic !== undefined && (opts.only || opts.target !== undefined)) throw configError('use --topic on its own, without --only or --target')
  if (opts.topic !== undefined) parseExpression(opts.topic, '--topic')
  const scripts = scan(cfg.migrationsDir()).filter((s) => !opts.without?.includes(s.fileName))
  const callbacks = scanCallbacks(cfg.migrationsDir())
  const note = versionNote(scripts)
  if (note) log('warn', note)
  // A check rebuilds the scratch database several times: said for the real environment only.
  if (cfg.pick(envName)[1].role !== 'scratch') for (const n of [misnamedNote(cfg.migrationsDir()), encodingNoteFor(cfg, scripts, callbacks)]) if (n) log('warn', n)
  // Placeholder values are checked before anything runs (an unset variable fails here).
  if (cfg.usesPlaceholders()) cfg.placeholders(cfg.pick(envName)[0])
  return withEnv(cfg, envName, log, async (c, name, env) => {
    const s = await c.serverInfo()
    log('info', `Connected to ${name} (${s.database} as ${s.user}, ${c.engine} ${s.version})`)
    if (!c.limit && (cfg.statementTimeout || scripts.some((x) => x.timeout))) log('warn', `${c.engine} cannot stop a statement, so the time limit is not used`)
    const [schema, table] = [cfg.historySchema(), cfg.project.history_table]
    const as = targetOf(cfg, name, env, opts.as)
    const on = (event: Event) => callbacks.filter((x) => x.event === event && isFor(x, as))
    if (opts.dryRun) {
      const result = await dryRun(cfg, c, name, as, scripts, on, await c.readHistory(schema, table), opts, target)
      result.execution_time_ms = Date.now() - started
      return result
    }
    refuseClientCommands(c.engine, callbacks)
    const held = await c.lock(schema, table, lockOptions(cfg, name, env, log))
    const result: MigrateResult = { environment: name, applied: [], execution_time_ms: 0, dry_run_sql: null }
    const a = { ...audit('migrate', optionsText(opts)), scripts: () => result.applied.map((x) => x.script) }
    const run = (event: Event) => runCallbacks(c, cfg, name, on(event), log)
    try {
      await audited(c, cfg, log, a, async () => {
        await run('before-migrate')
        try {
          await migrateLocked(c, held, cfg, name, as, scripts, run, { ...opts, build: opts.build || env.role === 'scratch' }, target, log, result)
          if (result.skipped) a.detail = `skipped ${result.skipped.join(', ')}`
        } catch (e) {
          // The run's own error is what the caller sees; a failing error callback only warns.
          await run('after-migrate-error').catch((x) => log('warn', failure(x)))
          throw e
        }
        await run('after-migrate')
      })
    } finally {
      // Released on failure too (a dropped connection or an expired lease would free it as well).
      await held.release()
    }
    if (result.applied.length) result.deployment_id = a.id
    result.execution_time_ms = Date.now() - started
    return result
  })
}

/** The scripts migrate would run, in order. */
function plan(infos: MigrationInfo[], opts: MigrateOptions, target: Version | undefined): MigrationInfo[] {
  if (opts.only) return picked(infos, opts.only)
  if (opts.topic !== undefined) {
    const e = parseExpression(opts.topic, '--topic')
    const runnable: State[] = ['pending', 'ignored', 'outdated']
    return infos.filter((i) => (i.kind === 'versioned' || i.kind === 'repeatable') && runnable.includes(i.state) && holds(e, new Set((i.topics ?? []).map((t) => t.toLowerCase()))))
  }
  return infos.filter((i) => {
    let runs = false
    if (i.kind === 'versioned') runs = i.state === 'pending' || (i.state === 'ignored' && !!opts.outOfOrder)
    else if (i.kind === 'repeatable' && !opts.skipRepeatables) runs = i.state === 'pending' || i.state === 'outdated' || (i.state === 'applied' && !!opts.rerunRepeatables)
    const v = i.version === null ? undefined : parseVersion(i.version)
    return runs && !(target && v && compareVersions(v, target) > 0)
  })
}

const notPickable: Partial<Record<State, string>> = {
  applied: 'has already run',
  failed: 'failed on a previous run; fix it and run `liftoff repair` first',
  below_baseline: 'is covered by the baseline of this database',
  missing: 'has run, but its file is missing',
  future: 'has run (a newer version than these files)',
  baseline: 'is the baseline marker',
}

/** `--only`: the scripts it names, in the usual order. Each must be one that can run now. */
function picked(infos: MigrationInfo[], only: string[]): MigrationInfo[] {
  const chosen = new Set<MigrationInfo>()
  const name = (s: string) => s.trim().toLowerCase().replace(/[_\s]+/g, ' ')
  for (const sel of only) {
    const v = parseVersion(sel.trim().replace(/^v/i, ''))
    const match = infos.find(
      (i) =>
        i.script.toLowerCase() === sel.trim().toLowerCase() ||
        (i.kind === 'versioned' && v && i.version !== null && compareVersions(parseVersion(i.version), v) === 0) ||
        (i.kind === 'repeatable' && name(i.description) === name(sel)),
    )
    if (!match || (match.kind !== 'versioned' && match.kind !== 'repeatable')) {
      throw configError(`--only ${sel}: no script with that version or name`)
    }
    const why = match.kind === 'versioned' && match.state === 'applied' ? notPickable.applied : match.kind === 'versioned' ? notPickable[match.state] : match.state === 'missing' ? notPickable.missing : undefined
    if (why) throw configError(`--only ${sel}: ${match.script} ${why}`)
    chosen.add(match)
  }
  return infos.filter((i) => chosen.has(i))
}

/** Versioned scripts older than the newest one that ran, still not run (after an --only run). */
function leftBehind(infos: MigrationInfo[], ran: MigrationInfo[]): string[] {
  const newest = ran.filter((i) => i.kind === 'versioned').map((i) => parseVersion(i.version!)).sort(compareVersions).at(-1)
  if (!newest) return []
  return infos
    .filter((i) => i.kind === 'versioned' && (i.state === 'pending' || i.state === 'ignored') && !ran.includes(i) && compareVersions(parseVersion(i.version!), newest) < 0)
    .map((i) => i.script)
}

/** The newest baseline script, when it restarts the numbering and this database (with history) has not been through it. */
function pendingRestart(scripts: Script[], rows: HistoryRow[]): Script | undefined {
  const b = scripts.filter((s) => s.kind === 'baseline').sort((x, y) => compareVersions(x.version, y.version)).at(-1)
  if (!b?.restart || !rows.length) return undefined
  return rows.some((r) => r.type === 'RESTART' && r.script === b.fileName && r.checksum === b.checksum) ? undefined : b
}

/**
 * Marks a database that already has objects with a baseline script, without running it: builds the
 * script on the scratch database, compares, creates what the database lacks, and stops on anything
 * that differs (unless accepted). The history row is written in the same transaction.
 */
async function smartBaseline(cfg: Config, c: Conn, name: string, b: Script, type: 'SQL_BASELINE' | 'RESTART', opts: MigrateOptions, log: Log): Promise<BaselineCheck> {
  // diff.ts uses this module too; loaded when needed.
  const d = await import('./diff.ts')
  let scratch: [string, Environment]
  try {
    scratch = d.scratchEnv(cfg, opts.scratch)
  } catch {
    throw configError(
      `'${name}' already has objects. To check them against ${b.fileName}, LiftOff builds that script on a scratch database: add an environment with role "scratch", ` +
        `or mark it without checking: liftoff -e ${name} baseline --version ${b.version!.text}`,
    )
  }
  if (scratch[0] === name) throw configError(`'${name}' cannot be its own scratch database`)
  log('info', `${name} already has objects: checking them against ${b.fileName} (built on '${scratch[0]}')`)
  const expected = await inTurn(async () => {
    const s = await d.rebuildScratch(cfg, scratch[0], scratch[1], b.version!.text, log)
    try {
      return await d.modelOf(cfg, s)
    } finally {
      await s.close()
    }
  })
  const changes = d.diffSchemas(expected, await d.modelOf(cfg, c))
  const brief = (x: { id: string; kind: string; destructive: boolean }) => ({ id: x.id, kind: x.kind, destructive: x.destructive })
  const missing = changes.filter((x) => x.kind === 'added')
  const differences = changes.filter((x) => x.kind !== 'added')
  if (opts.baselineMustMatch && changes.length) throw new BaselineDiffersError(name, b.fileName, changes.map(brief))
  if (differences.length && !opts.acceptDifferences) throw new BaselineDiffersError(name, b.fileName, differences.map(brief))
  for (const x of differences) log('warn', `${name}: ${x.id} differs from ${b.fileName}; kept as it is (it shows up as drift)`)
  const [schema, table] = [cfg.historySchema(), cfg.project.history_table]
  if (missing.length) {
    log('info', `${name}: creating what it lacks of ${b.fileName}: ${missing.map((x) => x.id).join(', ')}`)
    const sql = d.renderScript(`-- What '${name}' lacked of ${b.fileName}`, missing)
    try {
      await runScript(c, cfg, b, sql, modeOf(c.engine, sql), type)
    } catch (e) {
      throw new MigrationError(b.fileName, failure(e))
    }
  } else {
    await record(c, b, 0, true, schema, table, type)
  }
  log('info', type === 'RESTART' ? `${name}: the numbering starts again from ${b.fileName}` : `${name} is now at ${b.fileName}`)
  return { script: b.fileName, created: missing.map((x) => x.id), accepted: differences.map((x) => x.id), restart: type === 'RESTART' }
}

/** Runs that go on side by side (a group of environments) share the scratch database: one at a time. */
let scratchTurn: Promise<unknown> = Promise.resolve()
function inTurn<T>(work: () => Promise<T>): Promise<T> {
  const mine = scratchTurn.then(work)
  scratchTurn = mine.catch(() => {})
  return mine
}

/** The newest B script at or below `target`. */
function baselineScript(scripts: Script[], target: Version | undefined): Script | undefined {
  return scripts
    .filter((s) => s.kind === 'baseline' && (!target || (s.version && compareVersions(s.version, target) <= 0)))
    .sort((a, b) => compareVersions(a.version, b.version))
    .at(-1)
}

/** The schemas that the scripts of an empty database make themselves: a baseline script stands for the ones before it. */
export function madeByScripts(scripts: Script[], engine: Engine, target: Version | undefined, without: string[] = []): Set<string> {
  const b = baselineScript(scripts, target)
  const run = scripts.filter((s) => s === b || (s.kind === 'versioned' && !without.includes(s.fileName) && (!target || compareVersions(s.version, target) <= 0) && (!b || compareVersions(s.version, b.version) > 0)))
  return new Set(createdSchemas(run.map((s) => s.sql), engine))
}

/** The SQL that makes the project's schemas an empty database does not have, and no script makes. */
async function newSchemas(c: Conn, cfg: Config, scripts: Script[], target: Version | undefined): Promise<string[]> {
  const e = dialect[c.engine]
  const others = cfg.project.schemas.slice(1)
  if (!others.length || (e.id !== 'postgresql' && e.id !== 'sqlserver')) return []
  const there = new Set((await c.query(e.id === 'postgresql' ? 'SELECT nspname FROM pg_namespace' : 'SELECT name FROM sys.schemas')).map((r) => String(r[0])))
  const made = madeByScripts(scripts, e.id, target)
  return others.filter((s) => !there.has(s) && !made.has(s)).map((s) => `CREATE SCHEMA ${e.quote(s)}`)
}

/** The script's SQL with this environment's placeholder values. */
function sqlFor(cfg: Config, env: string, s: Pick<Script, 'sql' | 'fileName'>): string {
  return applyPlaceholders(s.sql, cfg.placeholders(env), cfg.usesPlaceholders(), s.fileName)
}

/** These set up the session for the script that follows, so what they set stays until that has run. */
const SETS_UP: Event[] = ['before-each-script', 'before-undo']

/** Runs callbacks in order, each in a transaction of its own (unless its SQL cannot run in one); none goes in the history table. */
async function runCallbacks(c: Conn, cfg: Config, name: string, callbacks: Callback[], log: Log): Promise<void> {
  for (const cb of callbacks) {
    log('info', `Running ${cb.fileName} (${cb.event})`)
    const sql = sqlFor(cfg, name, cb)
    const mode = modeOf(c.engine, sql)
    if (cb.event === 'before-migrate' && setsSession(c.engine, sql)) {
      log('warn', `${cb.fileName} changes session settings, which hold for that file only; put them in before-each-script.sql to have them in every script`)
    }
    try {
      await transact(c, mode, () => execute(c, sql, mode, cb.timeout ?? cfg.statementTimeout), undefined, !SETS_UP.includes(cb.event))
    } catch (e) {
      throw new MigrationError(cb.fileName, failure(e))
    }
  }
}

/** Whether SQL has a statement that changes a setting of the session. */
function setsSession(engine: EngineName, sql: string): boolean {
  return starts(sql, dialect[engine].id).some(
    ([a, b = '']) => (a === 'SET' && !/^(LOCAL|TRANSACTION|CONSTRAINTS|NOCOUNT|XACT_ABORT|@.*)$/.test(b)) || (a === 'ALTER' && b === 'SESSION') || (a === 'PRAGMA' && b !== 'USER_VERSION') || a === 'USE' || (/^EXEC(UTE)?$/.test(a) && b === 'AS'),
  )
}

/** Whether a `-- liftoff:require` query holds: its first value is true, or a number other than 0. No row is no. */
/** A condition's answer: true, or a number other than 0, in what each driver makes of it. */
export function truthy(v: unknown): boolean {
  if (v instanceof Uint8Array) return v.some((b) => b !== 0)
  return typeof v === 'string' ? /^(t|true)$/i.test(v) || !!Number(v) : !!v
}

async function requirement(c: Conn, sql: string): Promise<boolean> {
  // In a transaction that is rolled back: a condition changes nothing.
  await c.batch(dialect[c.engine].begin)
  try {
    return truthy((await c.query(sql))[0]?.[0])
  } finally {
    await c.batch('ROLLBACK').catch(() => {})
  }
}

/** A script's conditions, with this environment's placeholder values. */
const requirements = (cfg: Config, env: string, s: Script) => (s.require ?? []).map((sql) => sqlFor(cfg, env, { sql, fileName: s.fileName }))

async function dryRun(cfg: Config, c: Conn, name: string, as: Target, scripts: Script[], on: (e: Event) => Callback[], rows: HistoryRow[], opts: MigrateOptions, target: Version | undefined): Promise<MigrateResult> {
  const d = dialect[c.engine]
  const q = d.quote
  let infos = compute(scripts, rows, as)
  validate(infos, { ...opts, outOfOrder: opts.outOfOrder || !!opts.only || opts.topic !== undefined })
  // An engine that uses the connection's own schema (no schemas set): the history table goes without one.
  const history = cfg.historySchema() ? `${q(cfg.historySchema())}.${q(cfg.project.history_table)}` : q(cfg.project.history_table)
  let sql = `-- Dry run for ${name}: nothing below has been executed.\n-- History table: ${history}\n`
  const callbacks = (event: Event) =>
    on(event)
      .map((cb) => {
        const body = sqlFor(cfg, name, cb).trimEnd()
        const tx = !d.needsNoTransaction(body)
        return `\n-- ${cb.fileName} (callback: ${event})${tx ? '' : ' (runs outside a transaction)'}\n${tx ? `${d.begin};\n${body}\nCOMMIT;\n` : `${body}\n`}`
      })
      .join('')
  if (!rows.length) for (const make of await newSchemas(c, cfg, scripts, target)) sql += `\n${make};\n`
  sql += callbacks('before-migrate')
  const result: MigrateResult = { environment: name, applied: [], execution_time_ms: 0, dry_run_sql: null }
  const b = rows.length === 0 && !opts.only && opts.topic === undefined ? baselineScript(scripts, target) : undefined
  if (b) {
    sql += `${callbacks('before-each-script')}\n-- ${b.fileName} (empty database: built from the baseline script)\n${d.begin};\n${sqlFor(cfg, name, b).trimEnd()}\nCOMMIT;\n${callbacks('after-each-script')}`
    result.applied.push({ script: b.fileName, version: b.version?.text ?? null, execution_time_ms: 0, transactional: true })
    // The V scripts it covers would then be below the baseline.
    infos = infos.filter((i) => i.kind !== 'versioned' || compareVersions(parseVersion(i.version!), b.version) > 0)
  }
  for (const i of plan(infos, opts, target)) {
    const s = scripts.find((s) => s.fileName === i.script)!
    const transactional = !d.needsNoTransaction(s.sql)
    const version = s.version ? `'${s.version.text}'` : 'NULL'
    const esc = (x: string) => x.replaceAll("'", "''")
    const record =
      `INSERT INTO ${history} (installed_rank, version, description, type, script, checksum, installed_by, execution_time, success)\n` +
      `  SELECT coalesce(max(installed_rank), 0) + 1, ${version}, '${esc(s.description)}', 'SQL', '${esc(s.fileName)}', ${s.checksum}, ${d.currentUser}, 0, ${d.true} FROM ${history};`
    const says = s.requireFail === 'skip' ? 'the script would be skipped' : 'the run would stop here'
    for (const q of requirements(cfg, name, s)) {
      const now = await requirement(c, q).then((ok) => (ok ? 'holds now' : `does not hold now: ${says}`), () => 'cannot tell before the scripts above have run')
      sql += `\n-- ${s.fileName} requires: ${q} (${now})`
    }
    if (s.require) sql += '\n'
    sql += callbacks('before-each-script')
    sql += `\n-- ${s.fileName}${transactional ? '' : ' (runs outside a transaction)'}\n`
    const body = sqlFor(cfg, name, s).trimEnd()
    sql += transactional ? `${d.begin};\n${body}\n${record}\nCOMMIT;\n` : `${body}\n${record}\n`
    sql += callbacks('after-each-script')
    result.applied.push({ script: s.fileName, version: s.version?.text ?? null, execution_time_ms: 0, transactional })
  }
  if (!result.applied.length) sql += '\n-- Nothing pending.\n'
  sql += callbacks('after-migrate')
  result.dry_run_sql = sql
  return result
}

async function migrateLocked(
  c: Conn,
  held: Held,
  cfg: Config,
  name: string,
  as: Target,
  scripts: Script[],
  run: (event: Event) => Promise<void>,
  opts: MigrateOptions,
  target: Version | undefined,
  log: Log,
  result: MigrateResult,
): Promise<void> {
  const [schema, table] = [cfg.historySchema(), cfg.project.history_table]
  await c.ensureHistory(schema, table)
  let rows = await c.readHistory(schema, table)
  // The scripts may count on the schemas in liftoff.toml: on the scratch database they are always there.
  if (!rows.length) for (const make of await newSchemas(c, cfg, scripts, target)) await c.batch(make).catch((e) => log('warn', `${make}: ${failure(e)}`))

  // Scripts that create what already exists fail half-way; ask for a baseline instead.
  // (--only never builds from a B script: it runs what it names.)
  const useBaseline = !opts.only && opts.topic === undefined
  if (!rows.length && !opts.allowNonEmpty && !(useBaseline && baselineScript(scripts, target)) && (await c.userObjects(cfg.project.schemas, table)) > 0) {
    throw notBaselinedError(name)
  }

  // A database whose history is from before a numbering restart goes through the restart first.
  const restart = useBaseline ? pendingRestart(scripts, rows) : undefined
  // A database without any history starts from the latest B script, when there is one. One that
  // already has objects is checked against it instead (missing objects created, differences listed).
  const b = restart ?? (rows.length === 0 && useBaseline ? baselineScript(scripts, target) : undefined)
  if (b) refuseClientCommands(c.engine, [b])
  if (b && (restart || (!opts.allowNonEmpty && (await c.userObjects(cfg.project.schemas, table)) > 0))) {
    const t = Date.now()
    result.baseline_check = await smartBaseline(cfg, c, name, b, restart ? 'RESTART' : 'SQL_BASELINE', opts, log)
    result.applied.push({ script: b.fileName, version: b.version?.text ?? null, execution_time_ms: Date.now() - t, transactional: true })
    rows = await c.readHistory(schema, table)
  } else if (b) {
    log('info', `Empty database: building it from ${b.fileName}`)
    await run('before-each-script')
    const t = Date.now()
    try {
      await runScript(c, cfg, b, sqlFor(cfg, name, b), modeOf(c.engine, b.sql), 'SQL_BASELINE')
    } catch (e) {
      throw new MigrationError(b.fileName, failure(e))
    }
    result.applied.push({ script: b.fileName, version: b.version?.text ?? null, execution_time_ms: Date.now() - t, transactional: true })
    await run('after-each-script')
    rows = await c.readHistory(schema, table)
  }
  const infos = compute(scripts, rows, as)
  // Being older than what ran stops a plain migrate; with --only or --topic, only the picked scripts run.
  validate(infos, { ...opts, outOfOrder: opts.outOfOrder || !!opts.only || opts.topic !== undefined })

  const todo = plan(infos, opts, target)
  if (opts.topic !== undefined && !todo.length) log('info', `No pending script on ${name} has a topic matching '${opts.topic}'`)
  if (opts.only || opts.topic !== undefined) {
    result.left_behind = leftBehind(infos, todo)
    if (result.left_behind.length) {
      log('warn', `Not run, and older than what ran: ${result.left_behind.join(', ')}. A plain migrate now needs --out-of-order to run them.`)
    }
  }
  if (!todo.length && !result.applied.length) log('info', `${name} is up to date`)
  refuseClientCommands(c.engine, todo.map((i) => scripts.find((s) => s.fileName === i.script)!))
  const unsafe = todo.flatMap((i) => {
    const s = scripts.find((s) => s.fileName === i.script)!
    const why = s.batch && batchStatement(sqlFor(cfg, name, s), dialect[c.engine].id)
    return typeof why === 'string' ? [`${s.fileName} cannot run in batches (-- liftoff:batch): ${why}`] : []
  })
  if (unsafe.length) throw validateError(unsafe.join('\n'))
  let ddlNoted = false
  for (const i of todo) {
    const s = scripts.find((s) => s.fileName === i.script)!
    await held.check?.().catch((e) => {
      throw e instanceof LiftoffError ? new LiftoffError(e.code, e.exitCode, `stopped before ${s.fileName}: ${e.message}`) : e
    })
    let unmet: string | undefined
    for (const q of requirements(cfg, name, s)) {
      const ok = await requirement(c, q).catch((e) => {
        throw new MigrationError(s.fileName, `its condition cannot be checked (${q}): ${failure(e)}`)
      })
      if (!ok && !opts.build) unmet ??= q
    }
    if (unmet !== undefined) {
      if (s.requireFail !== 'skip') throw requireError(s.fileName, unmet)
      log('warn', `Skipped ${s.fileName}: ${unmet} does not hold${s.version ? `; liftoff migrate --only ${s.version.text} runs it later` : ''}`)
      // A repeatable is not recorded: it is tried again on the next run.
      if (s.version) await record(c, s, 0, true, schema, table, 'SKIPPED')
      ;(result.skipped ??= []).push(s.fileName)
      continue
    }
    const mode = modeOf(c.engine, s.sql)
    const { transactional, own } = mode
    if (own) log('warn', `${s.fileName} has transaction statements of its own (COMMIT, ROLLBACK); if it fails, what it committed stays`)
    if (!transactional && dialect[c.engine].ddlCommits) {
      // Said once: on such an engine nearly every script has DDL.
      if (!ddlNoted) log('info', `${c.engine} commits DDL at once: if a script with DDL fails part-way, what ran stays (repair, then fix the script)`)
      ddlNoted = true
    } else if (!transactional) log('warn', `${s.fileName} runs outside a transaction; if it fails part-way it cannot be rolled back`)
    await run('before-each-script')
    const sql = sqlFor(cfg, name, s)
    // Part of it may stay when it fails, or when this process is killed: it is in the history as
    // failed before it starts, so `repair` is required, and gets its real result at the end.
    const rank = !transactional || own ? await startRow(c, s, schema, table) : undefined
    log('info', `Running ${s.fileName}`)
    const t = Date.now()
    let took = ''
    try {
      if (s.batch) {
        const statement = batchStatement(sql, dialect[c.engine].id) as Exclude<ReturnType<typeof batchStatement>, string>
        const done = await runBatches(c, statement, s.batch, s.timeout ?? cfg.statementTimeout, async () => held.check?.(), (m) => log('info', `${s.fileName}: ${m}`))
        await c.resetSession()
        await record(c, s, Date.now() - t, true, schema, table, 'SQL')
        took = `: ${done.rows.toLocaleString('en')} row(s) in ${done.batches} batch(es)`
      } else await runScript(c, cfg, s, sql, mode, 'SQL', rank)
    } catch (e) {
      // The script's own error is what the caller sees, also when this cannot be written (a dropped connection).
      if (rank !== undefined) await endRow(c, rank, Date.now() - t, false, schema, table).catch(() => {})
      log('warn', `${s.fileName} failed${own ? '; what it committed itself stays' : s.batch ? '; it is still pending' : transactional ? '; rolled back' : ''}`)
      const passing = rank === undefined && e instanceof DbError && isTemporary(dialect[c.engine].id, e.dbCode)
      throw new MigrationError(s.fileName, `${failure(e)}${passing ? `. The server says this is temporary, and ${s.batch ? 'the script goes on where it was' : 'the script was rolled back'}: run migrate again` : ''}`)
    }
    const ms = Date.now() - t
    log('info', `Applied ${s.fileName} in ${ms} ms${took}`)
    result.applied.push({ script: s.fileName, version: s.version?.text ?? null, execution_time_ms: ms, transactional: transactional && !own })
    await run('after-each-script')
  }
}

/** A failed script's message, in the database's own words. */
function failure(e: unknown): string {
  if (e instanceof DbError) return e.detail
  return e instanceof Error ? e.message : String(e)
}

/**
 * How a script runs. `transactional`: in a transaction LiftOff opens. `own`: in one, but the
 * script ends it by itself (a COMMIT of its own), so a failure may leave part of it behind.
 */
type Mode = { transactional: boolean; own: boolean }

function modeOf(engine: EngineName, sql: string): Mode {
  const d = dialect[engine]
  const transactional = !d.needsNoTransaction(sql)
  const words = transactional ? ownTransaction(sql, d.id) : []
  // SQL Server: a ROLLBACK (usually in a CATCH block) undoes LiftOff's transaction too, so nothing stays.
  return { transactional, own: d.id === 'sqlserver' ? words.some((w) => w.word === 'COMMIT') : words.length > 0 }
}

/** Runs SQL with a time limit (seconds) on each statement, when there is one. */
async function execute(c: Conn, sql: string, mode: Mode, limit: number | undefined): Promise<void> {
  if (!limit || !c.limit) return c.script(sql, mode.transactional)
  await c.limit(limit)
  try {
    await c.script(sql, mode.transactional)
  } finally {
    // Inside a failed PostgreSQL transaction this fails too; its ROLLBACK takes the limit away.
    await c.limit(undefined).catch(() => {})
  }
}

async function runScript(c: Conn, cfg: Config, s: Script, sql: string, mode: Mode, type: string, rank?: number): Promise<void> {
  const [schema, table] = [cfg.historySchema(), cfg.project.history_table]
  const t = Date.now()
  // One transaction for the script and its history row: both land or neither does.
  await transact(
    c,
    mode,
    () => execute(c, sql, mode, s.timeout ?? cfg.statementTimeout),
    () => (rank === undefined ? record(c, s, Date.now() - t, true, schema, table, type) : endRow(c, rank, Date.now() - t, true, schema, table)),
  )
}

/**
 * Runs a script and then `after` (its history row) in one transaction, rolled back when either
 * fails. Outside a transaction, one the script itself left open is ended before anything else is
 * written on the connection: committed after a success, rolled back after a failure. The row would
 * otherwise be written inside it, and lost with it. With `reset`, what the script set on the session
 * is put back, also before the history row: in the same transaction, so that it reaches the right
 * server connection behind PgBouncer.
 */
async function transact(c: Conn, mode: Mode, script: () => Promise<void>, after: () => Promise<void> = async () => {}, reset = true): Promise<void> {
  if (mode.transactional) await c.batch(dialect[c.engine].begin)
  try {
    await script()
    if (!mode.transactional) await commit(c, true)
    if (reset) await c.resetSession()
    await after()
    if (mode.transactional) await commit(c, mode.own)
  } catch (e) {
    // There may be nothing to roll back: on SQL Server XACT_ABORT did it already.
    await c.batch('ROLLBACK').catch(() => {})
    await c.resetSession().catch(() => {})
    throw e
  }
}

/** COMMIT; with `mayBeEnded`, SQLite's and SQL Server's error that no transaction is open is not one. */
async function commit(c: Conn, mayBeEnded: boolean): Promise<void> {
  await c.batch('COMMIT').catch((e) => {
    if (!mayBeEnded || !(e instanceof DbError && (e.dbCode === '3902' || /no transaction is active/.test(e.detail)))) throw e
  })
}

function record(c: Conn, s: Script, ms: number, success: boolean, schema: string, table: string, type: string): Promise<void> {
  return c.insertHistory(schema, table, { version: s.version?.text ?? null, description: s.description, type, script: s.fileName, checksum: s.checksum, executionTime: ms, success })
}

const historyName = (c: Conn, schema: string, table: string) => [schema, table].filter(Boolean).map(dialect[c.engine].quote).join('.')

/** Writes a script's row as failed and unfinished; returns its rank. Nobody else writes rows while this run holds the lock. */
async function startRow(c: Conn, s: Script, schema: string, table: string): Promise<number> {
  await record(c, s, UNFINISHED, false, schema, table, 'SQL')
  return Number((await c.query(`SELECT MAX(installed_rank) FROM ${historyName(c, schema, table)}`))[0][0])
}

async function endRow(c: Conn, rank: number, ms: number, success: boolean, schema: string, table: string): Promise<void> {
  const d = dialect[c.engine]
  await c.batch(`UPDATE ${historyName(c, schema, table)} SET execution_time = ${ms}${success ? `, success = ${d.true}` : ''} WHERE installed_rank = ${rank}`)
}

/** Stops before any of these files runs when one has lines meant for a client program (psql, sqlcmd, SQL*Plus). */
function refuseClientCommands(engine: EngineName, files: Pick<Script, 'fileName' | 'sql'>[]): void {
  const lines = files.flatMap((f) => clientCommands(f.sql, dialect[engine].id).map((x) => `${f.fileName}:${x.line}: ${x.command} is a command of ${x.tool}, not SQL; ${x.hint}`))
  if (lines.length) throw validateError(`not run, since ${engine} does not understand these lines:\n${lines.join('\n')}`)
}

/** Runs the U script of the latest applied version and records it; that version is pending again. */
export async function undo(cfg: Config, envName: string | undefined, log: Log = quiet): Promise<Applied> {
  return withSession(cfg, envName, log, 'undo', async (s) => {
    const infos = compute(s.scripts, s.rows, s.target)
    validate(infos, {})
    const latest = infos
      .filter((i) => i.kind === 'versioned' && i.state === 'applied')
      .sort((a, b) => compareVersions(parseVersion(a.version!), parseVersion(b.version!)))
      .at(-1)
    if (!latest) throw validateError(`nothing to undo on ${s.name}`)
    const v = parseVersion(latest.version!)
    const u = s.scripts.find((x) => x.kind === 'undo' && compareVersions(x.version, v) === 0)
    if (!u) throw validateError(`${latest.script} has no undo script (U${latest.version}__….sql)`)
    refuseClientCommands(s.c.engine, [u])
    const mode = modeOf(s.c.engine, u.sql)
    await s.callbacks('before-undo')
    log('info', `Undoing ${latest.script} with ${u.fileName}`)
    s.audit.scripts = () => [u.fileName]
    const t = Date.now()
    try {
      await runScript(s.c, cfg, u, sqlFor(cfg, s.name, u), mode, 'UNDO_SQL')
    } catch (e) {
      throw new MigrationError(u.fileName, failure(e))
    }
    const ms = Date.now() - t
    await s.callbacks('after-undo')
    log('info', `Undid ${latest.script} in ${ms} ms; it is pending again`)
    return { script: u.fileName, version: latest.version, execution_time_ms: ms, transactional: mode.transactional && !mode.own }
  })
}

/** What `migrate` refuses to run on (also the core of `validate`, C05). */
export function validate(infos: MigrationInfo[], opts: MigrateOptions): void {
  const problems: string[] = []
  for (const i of infos) {
    if (i.unfinished) problems.push(`${i.script} was started and never finished: the run was stopped in the middle of it, or is still busy. See what it did to the database, then run \`liftoff repair\``)
    else if (i.state === 'failed') problems.push(`${i.script} failed on a previous run; fix it and run \`liftoff repair\``)
    if (i.state === 'missing' && i.kind === 'versioned') problems.push(`${i.script} was applied but the file is missing`)
    if (i.state === 'ignored' && !opts.outOfOrder) problems.push(`${i.script} is older than the latest applied version; use --out-of-order to run it`)
    if (i.checksum_mismatch) problems.push(`${i.script} changed after it was applied (checksum mismatch)`)
  }
  if (problems.length) throw validateError(problems.join('\n'))
}

export async function validateEnv(cfg: Config, envName: string | undefined, log: Log = quiet): Promise<MigrationInfo[]> {
  const infos = await info(cfg, envName, log)
  validate(infos, {})
  return infos
}

/** A locked connection with the history table in place; `audit` is what the activity table gets; `callbacks` runs an event's callbacks. */
type Session = { c: Conn; name: string; target: Target; schema: string; table: string; scripts: Script[]; rows: HistoryRow[]; audit: Audit; callbacks: (event: Event) => Promise<void> }

/** The callbacks of the migrations folder, as a runner for one environment's events. */
function callbacksFor(cfg: Config, c: Conn, name: string, env: Environment, log: Log): (event: Event) => Promise<void> {
  const all = scanCallbacks(cfg.migrationsDir())
  const target = targetOf(cfg, name, env)
  return (event) => runCallbacks(c, cfg, name, all.filter((x) => x.event === event && isFor(x, target)), log)
}

async function withSession<T>(cfg: Config, envName: string | undefined, log: Log, operation: string, work: (s: Session) => Promise<T>): Promise<T> {
  const scripts = scan(cfg.migrationsDir())
  return withEnv(cfg, envName, log, async (c, name, env) => {
    const [schema, table] = [cfg.historySchema(), cfg.project.history_table]
    const callbacks = callbacksFor(cfg, c, name, env, log)
    const held = await c.lock(schema, table, lockOptions(cfg, name, env, log))
    const a = audit(operation)
    try {
      return await audited(c, cfg, log, a, async () => {
        await c.ensureHistory(schema, table)
        return work({ c, name, target: targetOf(cfg, name, env), schema, table, scripts, rows: await c.readHistory(schema, table), audit: a, callbacks })
      })
    } finally {
      await held.release()
    }
  })
}

/** Marks an existing database as being at `version`, so scripts up to it never run there. */
export async function baseline(cfg: Config, envName: string | undefined, version: string, description: string, log: Log = quiet): Promise<void> {
  if (!parseVersion(version)) throw configError(`baseline version '${version}' must be numbers separated by . or _`)
  await withSession(cfg, envName, log, 'baseline', async (s) => {
    if (s.rows.length) throw validateError(`${s.name} already has migration history; baseline only applies to a database without any`)
    s.audit.detail = `baseline at version ${version}`
    await s.c.insertHistory(s.schema, s.table, { version, description, type: 'BASELINE', script: '<< baseline >>', checksum: null, executionTime: 0, success: true })
    log('info', `${s.name} is now at baseline ${version}`)
  })
}

export type RepairReport = {
  /** failed rows removed so the scripts can run again */
  removed_failed: string[]
  /** applied scripts whose stored checksum now matches the edited file */
  realigned: string[]
  /** applied scripts whose files are gone, marked as forgotten */
  forgotten: string[]
}

/** Removes failed runs, accepts edited scripts, forgets scripts whose files were deleted. */
export async function repair(cfg: Config, envName: string | undefined, log: Log = quiet): Promise<RepairReport> {
  return withSession(cfg, envName, log, 'repair', async (s) => {
    const report: RepairReport = { removed_failed: await s.c.deleteFailed(s.schema, s.table), realigned: [], forgotten: [] }
    let rows = await s.c.readHistory(s.schema, s.table)
    if (report.removed_failed.length && !rows.length) {
      // What the first script left behind is ours: without any row, migrate would ask for a baseline.
      const first = s.rows.find((r) => !r.success)!
      await s.c.insertHistory(s.schema, s.table, { version: first.version, description: first.description, type: 'DELETE', script: first.script, checksum: null, executionTime: 0, success: true })
      rows = await s.c.readHistory(s.schema, s.table)
    }
    for (const i of compute(s.scripts, rows)) {
      if (i.checksum_mismatch) {
        const file = s.scripts.find((x) => x.fileName === i.script)!
        const v = parseVersion(i.version!)
        const row = rows.findLast((r) => r.success && r.type === 'SQL' && compareVersions(ver(r), v) === 0)
        if (row) {
          await s.c.realign(s.schema, s.table, row.installed_rank, file.checksum, file.description)
          report.realigned.push(i.script)
        }
      }
      if (i.state === 'missing') {
        await s.c.insertHistory(s.schema, s.table, { version: i.version, description: i.description, type: 'DELETE', script: i.script, checksum: null, executionTime: 0, success: true })
        report.forgotten.push(i.script)
      }
    }
    const done = `${report.removed_failed.length} failed row(s) removed, ${report.realigned.length} checksum(s) updated, ${report.forgotten.length} missing script(s) forgotten`
    log('info', `Repair: ${done}`)
    s.audit.scripts = () => [...report.removed_failed, ...report.realigned, ...report.forgotten]
    return report
  })
}

/** Erases every object in the project's schemas. Refused unless the environment is a scratch database or allows it. */
export async function clean(cfg: Config, envName: string | undefined, log: Log = quiet): Promise<string[]> {
  const [name, env] = cfg.pick(envName)
  if (env.role !== 'scratch' && !env.allow_clean) {
    throw configError(`clean is turned off for '${name}'; set allow_clean = true for it in liftoff.toml if it really may be erased`)
  }
  await withEnv(cfg, name, log, async (c) => {
    const callbacks = callbacksFor(cfg, c, name, env, log)
    const held = await c.lock(cfg.historySchema(), cfg.project.history_table, lockOptions(cfg, name, env, log))
    try {
      // The activity table goes too; the clean is its first row again.
      await audited(c, cfg, log, { ...audit('clean'), detail: `erased ${cfg.project.schemas.join(', ')}` }, async () => {
        await callbacks('before-clean')
        await c.resetSchemas(cfg.project.schemas)
        await callbacks('after-clean')
      })
    } finally {
      await held.release()
    }
  })
  log('info', `Cleaned ${name}: ${cfg.project.schemas.join(', ')}`)
  return cfg.project.schemas
}

/**
 * Records a pending script as applied without running it: for the dev database a migration was
 * generated from, which already has the change.
 */
export async function markApplied(cfg: Config, envName: string | undefined, script: string, log: Log = quiet): Promise<void> {
  await withSession(cfg, envName, log, 'mark-applied', async (s) => {
    const i = compute(s.scripts, s.rows, s.target).find((i) => i.script === script)
    if (!i) throw configError(`no script named ${script} in the migrations folder`)
    if (i.state !== 'pending' && i.state !== 'outdated' && i.state !== 'skipped') throw validateError(`${script} is ${i.state.replaceAll('_', '')} on ${s.name}; only pending scripts can be recorded`)
    await record(s.c, s.scripts.find((x) => x.fileName === script)!, 0, true, s.schema, s.table, 'SQL')
    s.audit.scripts = () => [script]
    log('info', `Recorded ${script} as applied on ${s.name} without running it`)
  })
}


/** A row for something another tool ran, with when and by whom, as far as that is known. */
export type OldRow = NewRow & { on: string | null; by?: string }

/** Records what another tool ran, on a database without LiftOff history. Runs nothing. */
export async function recordRows(cfg: Config, envName: string | undefined, rows: OldRow[], detail: string, log: Log = quiet): Promise<void> {
  await withSession(cfg, envName, log, 'import-history', async (s) => {
    if (s.rows.length) throw validateError(`${s.name} already has migration history; what another tool ran is recorded only once`)
    s.audit.detail = detail
    s.audit.scripts = () => rows.map((r) => r.script)
    const t = historyName(s.c, s.schema, s.table)
    const text = (v: string) => `'${(s.c.engine === 'MySQL' ? v.replaceAll('\\', '\\\\') : v).replaceAll("'", "''")}'`
    await transact(s.c, { transactional: true, own: false }, async () => {
      for (const [i, r] of rows.entries()) {
        await s.c.insertHistory(s.schema, s.table, r)
        const iso = r.on && !Number.isNaN(Date.parse(r.on)) ? new Date(r.on).toISOString().slice(0, 19) : undefined
        const when = iso && (s.c.engine === 'SQLite' ? `'${iso}Z'` : s.c.engine === 'Oracle' ? `TIMESTAMP '${iso.replace('T', ' ')}'` : `'${iso}'`)
        const set = [when && `installed_on = ${when}`, r.by && `installed_by = ${text(r.by.slice(0, 100))}`].filter(Boolean)
        if (set.length) await s.c.batch(`UPDATE ${t} SET ${set.join(', ')} WHERE installed_rank = ${i + 1}`)
      }
    })
    log('info', `Recorded ${rows.length} script(s) on ${s.name} without running them`)
  })
}
