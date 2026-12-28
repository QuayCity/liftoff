// Commands that run scripts, and show what ran.

import * as activity from '../../core/activity.ts'
import { configError } from '../../core/errors.ts'
import * as runner from '../../core/runner.ts'
import { type Command, log, GROUP, str, flag, load } from '../command.ts'

function infoTable(infos: runner.MigrationInfo[]): string {
  if (!infos.length) return 'No migrations yet'
  const truncate = (s: string, n: number) => ([...s].length <= n ? s : [...s].slice(0, n - 1).join('') + '…')
  const row = (a: string, b: string, c: string, d: string, e: string) => `${a.padEnd(16)} ${b.padEnd(32)} ${c.padEnd(15)} ${d.padEnd(20)} ${e.padStart(8)}`
  const lines = [row('Version', 'Description', 'State', 'Ran on', 'Took')]
  for (const i of infos) {
    const state = (i.kind === 'baseline' && i.state !== 'baseline' ? i.state.replaceAll('_', ' ') : i.state.replaceAll('_', '')) + (i.checksum_mismatch ? ' (changed!)' : '')
    lines.push(row(i.version ?? '(repeatable)', truncate(i.description, 32), state, i.installed_on ?? '', i.execution_time_ms === null ? '' : `${i.execution_time_ms} ms`))
  }
  return lines.join('\n').trimEnd()
}

export const run: Record<string, Command> = {
  info: {
    help: 'List every migration and its state on the environment',
    options: GROUP,
    async run(ctx) {
      const infos = await runner.info(load(ctx), ctx.env, log)
      return [infos, infoTable(infos)]
    },
  },
  activity: {
    help: 'What ran where: each environment (all but scratch, or the one named with -e) with its version and pending scripts, then the latest runs (migrate, undo, repair, …) with who ran them, from where and what they changed',
    options: {
      limit: { type: 'string', default: '20', help: 'How many runs to show', value: 'N' },
    },
    async run(ctx, v) {
      const limit = Number(str(v, 'limit'))
      if (!Number.isInteger(limit) || limit < 1) throw configError('--limit must be a whole number above 0')
      const envs = await activity.overview(load(ctx), limit, ctx.env)
      const list = activity.runs(envs, limit)
      const result = { environments: envs.map(({ migrations: _, activity: __, ...e }) => e), runs: list }
      const status = envs.map((e) => `${e.name.padEnd(16)} ${e.role.padEnd(8)} ${e.error ? `cannot be read: ${e.error}` : `${(e.version ?? 'empty').padEnd(10)} ${e.pending} pending${e.failed ? `, ${e.failed} failed` : ''}`}`)
      const lines = list.map((r) => {
        const what = `${r.operation}${r.success ? '' : ' FAILED'}${r.scripts.length ? `: ${r.scripts.join(', ')}` : ''}`
        const who = `${r.installed_by} (${r.os_user}@${r.host})`
        return [`${r.started_on.slice(0, 19).replace('T', ' ')}  ${r.environment.padEnd(16)} ${what}`, `    by ${who}${r.pipeline ? ` in ${r.pipeline}` : ''}${r.git_commit ? ` at ${r.git_commit.slice(0, 10)}` : ''}  [${r.id}]`, ...(r.detail ? [`    ${r.detail.replaceAll('\n', '\n    ')}`] : [])].join('\n')
      })
      return [result, [...status, '', ...(lines.length ? lines : ['No runs recorded yet'])].join('\n')]
    },
  },
  migrate: {
    help: 'Run pending migrations',
    options: {
      ...GROUP,
      'out-of-order': { type: 'boolean', help: 'Also run scripts older than the latest applied version' },
      target: { type: 'string', help: 'Stop after this version' },
      'accept-differences': { type: 'boolean', help: 'A database with objects that differ from the baseline script: record the baseline anyway (the differences show up as drift)' },
      scratch: { type: 'string', help: 'Scratch environment to check a database with objects against the baseline script (default: the one with role "scratch")' },
      only: { type: 'string', multiple: true, help: "Run only this script and nothing else: a version (5, 1.2), a file name, or a repeatable script's name (repeatable). Older scripts may be picked", value: 'SCRIPT' },
      'dry-run': { type: 'boolean', help: 'Print the SQL that would run instead of running it' },
      'allow-non-empty': { type: 'boolean', help: 'Run every script on a database that has tables but no history (normally refused)' },
      'rerun-repeatables': { type: 'boolean', help: 'Also re-run repeatable scripts that have not changed' },
      topic: { type: 'string', help: "Run only the pending scripts whose -- liftoff:topic words match, e.g. 'JIRA-12' or 'billing and not experimental'", value: 'EXPRESSION' },
    },
    async run(ctx, v) {
      const cfg = load(ctx)
      const r = await runner.migrate(
        cfg,
        ctx.env,
        { outOfOrder: flag(v, 'out-of-order'), target: str(v, 'target'), dryRun: flag(v, 'dry-run'), allowNonEmpty: flag(v, 'allow-non-empty'), rerunRepeatables: flag(v, 'rerun-repeatables'), only: v.only as string[] | undefined, topic: str(v, 'topic'), acceptDifferences: flag(v, 'accept-differences'), scratch: str(v, 'scratch') },
        log,
      )
      return [r, r.dry_run_sql ?? `Applied ${r.applied.length} migration(s) to ${r.environment} in ${r.execution_time_ms} ms${r.deployment_id ? ` (deployment ${r.deployment_id})` : ''}`]
    },
  },
  undo: {
    help: 'Undo the latest applied migration with its U script',
    async run(ctx) {
      const cfg = load(ctx)
      return [await runner.undo(cfg, ctx.env, log), '']
    },
  },
}
