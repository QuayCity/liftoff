// Pre-deploy checks: drift (C16), the changes report (C15) and the dry run (C10), from one
// scratch rebuild, and the rules on the pending scripts.

import type { Config } from './config.ts'
import type { Change } from './changes.ts'
import { open, type EngineName } from './db.ts'
import { diffSchemas, modelOf, notComparedBetween, rebuildScratch, scratchEnv } from './diff.ts'
import { configError, LiftoffError } from './errors.ts'
import { compareVersions, parseVersion, sameVersion, scan } from './migration.ts'
import { addedSince, FINDINGS_CSS, findingsHtml, lint, sizeOf, type LintReport, type RowsOf } from './rules.ts'
import * as runner from './runner.ts'

export type CheckOptions = { drift?: boolean; changes?: boolean; dryRun?: boolean; rules?: boolean; undo?: boolean; /** with `undo`: the scripts not on this git branch or commit, instead of the pending ones */ since?: string }

/** What migrating, undoing and migrating again on the scratch database showed. */
export type UndoReport = {
  tested: {
    script: string
    undo: string
    /** what the undo left behind or took too much of: from the schema before the script to the one after its undo */
    differences: Change[]
    /** the undo script fails, leaves something, or the script cannot run a second time */
    problem?: string
  }[]
  /** versioned scripts that have no undo script */
  without_undo: string[]
  /** the scripts after one that failed */
  not_tested: string[]
}

export type CheckReport = {
  environment: string
  /** the latest version applied on the environment (what drift is measured against) */
  applied_up_to: string | null
  /** what the environment has that its applied scripts did not create (changed by hand) */
  drift: Change[] | null
  /** what the pending scripts will change on the environment */
  changes: Change[] | null
  /** objects that drifted and that the pending scripts change too: where a deploy fails or overwrites a hand-made change */
  drift_changed: string[]
  dry_run_sql: string | null
  /** the rules on the scripts still pending on the environment */
  rules: LintReport | null
  /** the undo scripts, tried on the scratch database */
  undo: UndoReport | null
  /** objects that exist but were not compared (row-level security, rules, …) */
  not_compared: string[]
}

/** The scripts whose undo does not work. */
export const badUndos = (r: CheckReport) => (r.undo?.tested ?? []).filter((t) => t.problem).map((t) => t.script)

export const hasDrift = (r: CheckReport) => !!r.drift?.length

/**
 * The drifted objects the pending scripts change too, by object.
 * ponytail: matched by object id, so a drifted index and a script that alters its table are not paired.
 */
export function driftChanged(r: Pick<CheckReport, 'drift' | 'changes'>): string[] {
  const changed = new Set((r.changes ?? []).map((c) => c.id))
  return (r.drift ?? []).filter((d) => changed.has(d.id)).map((d) => d.name)
}

/**
 * ponytail: the expected state is rebuilt by running every script up to the environment's latest
 * applied version; scripts the environment skipped (out of order) and outdated repeatables are not
 * modelled, so they can show up as drift.
 */
export async function check(cfg: Config, envName: string | undefined, scratch: string | undefined, opts: CheckOptions, log: runner.Log = runner.quiet): Promise<CheckReport> {
  const [name, env] = cfg.pick(envName)
  const report: CheckReport = { environment: name, applied_up_to: null, drift: null, changes: null, drift_changed: [], dry_run_sql: null, rules: null, undo: null, not_compared: [] }

  if (opts.drift || opts.changes) {
    const [scratchName, scratchEnvironment] = scratchEnv(cfg, scratch)
    if (scratchName === name) throw configError('the scratch database cannot be the environment being checked')
    const infos = await runner.info(cfg, name)
    const applied = infos
      .filter((i) => i.state === 'applied' || i.state === 'baseline')
      .map((i) => i.version)
      .filter((v): v is string => v !== null)
      .sort((a, b) => compareVersions(parseVersion(a), parseVersion(b)))
      .at(-1)
    report.applied_up_to = applied ?? null
    // "0" builds nothing: an environment without history should match an empty database.
    // Repeatables only when the environment ran some: they may need tables from later versions.
    const ranRepeatables = infos.some((i) => i.kind === 'repeatable' && i.state !== 'pending')
    // Built as `name` would run them, so scripts meant for other environments, and those it skipped, do not count.
    const without = infos.filter((i) => i.state === 'skipped').map((i) => i.script)
    const s = await rebuildScratch(cfg, scratchName, scratchEnvironment, applied ?? '0', log, !ranRepeatables, name, without)
    try {
      const expected = await modelOf(cfg, s)
      if (opts.drift) {
        log('info', `Comparing ${name} with what its applied scripts build`)
        const c = await open(name, env)
        try {
          const actual = await modelOf(cfg, c)
          report.drift = diffSchemas(actual, expected)
          report.not_compared = notComparedBetween(actual, expected, name, 'its scripts')
        } finally {
          await c.close()
        }
        log('info', report.drift.length ? `${report.drift.length} object(s) on ${name} differ from the scripts` : `No drift on ${name}`)
      }
      if (opts.changes) {
        log('info', 'Running the pending scripts on the scratch database')
        await runner.migrate(cfg, scratchName, { outOfOrder: true, as: name, without, build: true }, log)
        const after = await modelOf(cfg, s)
        report.changes = diffSchemas(after, expected)
        if (!report.not_compared.length) report.not_compared = notComparedBetween(after, expected, 'after the scripts', 'now')
        log('info', `The pending scripts change ${report.changes.length} object(s)`)
      }
      report.drift_changed = driftChanged(report)
      for (const n of report.drift_changed) log('warn', `${n} differs on ${name} from what its scripts built, and the pending scripts change it`)
    } finally {
      await s.close()
    }
  }
  if (opts.rules) {
    const pending = (await runner.info(cfg, name)).filter((i) => i.state === 'pending' || i.state === 'outdated').map((i) => i.script)
    report.rules = pending.length ? lint(cfg, { scripts: pending, rowsOf: await tableSizes(cfg, name, log) }) : { scripts: [], findings: [], errors: 0, warnings: 0 }
    log('info', `Rules: ${report.rules.errors} error(s), ${report.rules.warnings} warning(s) in ${report.rules.scripts.length} pending script(s)`)
  }
  if (opts.undo) report.undo = await checkUndo(cfg, name, scratch, opts.since, log)
  if (opts.dryRun) report.dry_run_sql = (await runner.migrate(cfg, name, { dryRun: true }, log)).dry_run_sql
  return report
}

/** Schema, table and about how many rows, as the catalog has them: nothing is counted. SQLite has no such thing. */
const SIZES: Partial<Record<EngineName, string>> = {
  PostgreSQL: "SELECT n.nspname, c.relname, c.reltuples::bigint FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r', 'p') AND c.reltuples >= 0 AND n.nspname NOT IN ('pg_catalog', 'information_schema')",
  'SQL Server': 'SELECT s.name, t.name, SUM(p.rows) FROM sys.tables t JOIN sys.schemas s ON s.schema_id = t.schema_id JOIN sys.partitions p ON p.object_id = t.object_id AND p.index_id IN (0, 1) GROUP BY s.name, t.name',
  MySQL: "SELECT table_schema, table_name, table_rows FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' AND table_rows IS NOT NULL",
  Oracle: 'SELECT USER, table_name, num_rows FROM user_tables WHERE num_rows IS NOT NULL',
}

/** How big the tables are, for the rules; a login that cannot see it gets the rules without sizes. */
async function tableSizes(cfg: Config, name: string, log: runner.Log): Promise<RowsOf | undefined> {
  const c = await open(name, cfg.env(name))
  try {
    const rows = SIZES[c.engine] ? await c.query(SIZES[c.engine]!) : []
    return sizeOf(rows.map((r) => ({ schema: String(r[0]), table: String(r[1]), rows: Number(r[2]) })), cfg.historySchema())
  } catch (e) {
    log('warn', `the size of the tables could not be read: ${e instanceof Error ? e.message : e}`)
    return undefined
  } finally {
    await c.close()
  }
}

/**
 * Proves the undo scripts of the scripts pending on an environment (or added since a git ref): builds
 * the scratch database up to the first of them, then runs each one, undoes it, compares the schema
 * with the one before it, and runs it again. Stops at a script that leaves the database unusable for the rest.
 */
async function checkUndo(cfg: Config, name: string, scratch: string | undefined, since: string | undefined, log: runner.Log): Promise<UndoReport> {
  const [scratchName, scratchEnvironment] = scratchEnv(cfg, scratch)
  const all = scan(cfg.migrationsDir())
  const versioned = all.filter((s) => s.kind === 'versioned')
  let picked: Set<string>
  if (since) picked = new Set(addedSince(cfg, versioned, since).map((s) => s.fileName))
  else {
    if (scratchName === name) throw configError('the scratch database cannot be the environment being checked')
    picked = new Set((await runner.info(cfg, name)).filter((i) => i.kind === 'versioned' && i.state === 'pending').map((i) => i.script))
  }
  const report: UndoReport = { tested: [], without_undo: [], not_tested: [] }
  const undoOf = new Map(versioned.map((s) => [s.fileName, all.find((u) => u.kind === 'undo' && sameVersion(u.version, s.version))]))
  report.without_undo = [...picked].filter((f) => !undoOf.get(f))
  const todo = versioned.filter((s) => picked.has(s.fileName) && undoOf.get(s.fileName))
  if (!todo.length) {
    log('info', 'No undo scripts to try')
    return report
  }
  const first = versioned.indexOf(todo[0])
  // Without the repeatables: they may need tables from later versions.
  const s = await rebuildScratch(cfg, scratchName, scratchEnvironment, versioned[first - 1]?.version!.text ?? '0', log, true, since ? undefined : name)
  const said = (e: unknown) => (e instanceof LiftoffError ? e.message : String(e))
  const run = (script: string) => runner.migrate(cfg, scratchName, { only: [script], allowNonEmpty: true, build: true, as: since ? undefined : name }, runner.quiet)
  try {
    for (const [n, script] of versioned.slice(first).entries()) {
      const f = script.fileName
      const undo = picked.has(f) ? undoOf.get(f) : undefined
      if (!undo) {
        await run(f)
        continue
      }
      const before = await modelOf(cfg, s)
      await run(f)
      const t: UndoReport['tested'][number] = { script: f, undo: undo.fileName, differences: [] }
      report.tested.push(t)
      let usable = true
      try {
        await runner.undo(cfg, scratchName, runner.quiet)
        t.differences = diffSchemas(await modelOf(cfg, s), before)
        if (t.differences.length) t.problem = `after ${undo.fileName} the schema is not what it was before ${f}: ${t.differences.map((d) => d.name).join(', ')}`
      } catch (e) {
        t.problem = `${undo.fileName} failed: ${said(e)}`
        usable = false
      }
      if (usable) {
        await run(f).catch((e) => {
          t.problem = `${t.problem ? `${t.problem}. ` : ''}${f} cannot run again after its undo: ${said(e)}`
          usable = false
        })
      }
      log(t.problem ? 'warn' : 'info', t.problem ?? `${undo.fileName} takes back what ${f} did`)
      if (!usable) {
        report.not_tested = versioned.slice(first + n + 1).filter((x) => todo.includes(x)).map((x) => x.fileName)
        break
      }
    }
  } finally {
    await s.close()
  }
  return report
}

export const esc = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')

/** A self-contained HTML record of a check (no scripts, no external files), for audits and reviews. */
export function reportHtml(r: CheckReport, project: string, generatedAt: string): string {
  const section = (title: string, changes: Change[] | null, none: string) => {
    if (!changes) return ''
    let h = `<h2>${esc(title)} (${changes.length})</h2>`
    if (!changes.length) h += `<p class=ok>${esc(none)}</p>`
    for (const c of changes) {
      h +=
        `<details><summary><b>${esc(c.kind)}</b> ${esc(c.name)} ${c.destructive ? '<span class=warn>may lose data</span>' : ''}</summary>` +
        `<div class=cols><div><h3>Before</h3><pre>${esc(c.before ?? '(does not exist)')}</pre></div><div><h3>After</h3><pre>${esc(c.after ?? '(does not exist)')}</pre></div></div>` +
        `<h3>SQL</h3><pre>${esc(c.sql)}</pre></details>`
    }
    return h
  }
  let body = `<h1>Checks for ${esc(r.environment)}</h1><p>Project ${esc(project)} &middot; generated ${esc(generatedAt)} &middot; applied up to ${esc(r.applied_up_to ?? 'nothing')}</p>`
  if (r.drift_changed.length) {
    body += `<h2>Drifted, and changed by the pending scripts (${r.drift_changed.length})</h2><p class=warn>These differ from what the scripts built, and the deploy changes them: it may fail, or undo a change made by hand.</p><ul>${r.drift_changed.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>`
  }
  if (r.not_compared.length) body += `<h2>Not compared</h2><ul>${r.not_compared.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>`
  body += section('Drift', r.drift, 'No drift: the database matches its applied scripts.')
  body += section('Pending changes', r.changes, 'The pending scripts change nothing.')
  if (r.undo) {
    body += `<h2>Undo scripts (${r.undo.tested.length} tried)</h2><ul>${r.undo.tested.map((t) => (t.problem ? `<li class=warn>${esc(t.problem)}</li>` : `<li class=ok>${esc(t.undo)} takes back what ${esc(t.script)} did</li>`)).join('')}${r.undo.not_tested.map((x) => `<li>${esc(x)}: not tried, since one before it failed</li>`).join('')}${r.undo.without_undo.map((x) => `<li>${esc(x)} has no undo script</li>`).join('')}</ul>`
  }
  if (r.rules) body += findingsHtml(r.rules)
  if (r.dry_run_sql !== null) body += `<h2>Dry-run script</h2><pre>${esc(r.dry_run_sql)}</pre>`
  return (
    `<!doctype html><html lang=en><head><meta charset=utf-8><title>Checks for ${esc(r.environment)}</title><style>` +
    'body{font:14px system-ui,sans-serif;margin:2rem;max-width:72rem;color:#15181c}' +
    'pre{background:#eef0f3;padding:.75rem;overflow:auto;white-space:pre-wrap}' +
    '.cols{display:grid;grid-template-columns:1fr 1fr;gap:1rem}.ok{color:#17734a}.warn{color:#b42d25;margin-left:.5rem}' +
    `summary{cursor:pointer;padding:.25rem 0}${FINDINGS_CSS}</style></head><body>${body}</body></html>`
  )
}
