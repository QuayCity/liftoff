// Commands that write or renumber scripts and the schema model.

import * as fs from 'node:fs'
import { adopt } from '../../core/adopt.ts'
import { rebaseline } from '../../core/rebaseline.ts'
import { versionsAfter } from '../../core/renumber.ts'
import * as diff from '../../core/diff.ts'
import { configError } from '../../core/errors.ts'
import * as model from '../../core/model.ts'
import * as runner from '../../core/runner.ts'
import { type Command, log, str, flag, kindOf, load, UsageError } from '../command.ts'
import { compareFrom } from './compare.ts'

export const scripts: Record<string, Command> = {
  add: {
    help: 'Create the next migration file to write by hand',
    options: {
      description: { type: 'string', help: 'What the script does (required)' },
      repeatable: { type: 'boolean', help: 'A repeatable script (R__), run again whenever it changes' },
      'from-file': { type: 'string', help: 'Read the SQL from this file instead of starting empty', value: 'FILE' },
    },
    async run(ctx, v) {
      const description = str(v, 'description')
      if (description === undefined) throw configError('--description is required')
      const from = str(v, 'from-file')
      const written = diff.add(load(ctx), flag(v, 'repeatable'), description, from ? fs.readFileSync(from, 'utf8') : '')
      return [{ written }, `Created ${written}`]
    },
  },
  capture: {
    help: 'Write the whole schema of an existing database as the next migration',
    options: {
      description: { type: 'string', default: 'existing schema', help: 'Description in the file name' },
      'dry-run': { type: 'boolean', help: 'Print the script instead of writing it' },
      'as-baseline-script': { type: 'boolean', help: 'Write a baseline script (B…) that empty databases start from, instead of a V script' },
    },
    async run(ctx, v) {
      const cfg = load(ctx)
      const g = await diff.capture(cfg, ctx.env, str(v, 'description')!, flag(v, 'as-baseline-script'))
      if (flag(v, 'dry-run')) return [g, g.sql]
      const written = diff.save(cfg, g.file_name, g.sql)
      return [
        { written, version: g.version },
        `Wrote ${written}\nThe database it came from already has this schema: run \`liftoff baseline --version ${g.version}\` on it so the script never runs there.`,
      ]
    },
  },
  squash: {
    help: 'Squash the versioned scripts into one baseline script (B…) that empty databases start from',
    options: {
      'up-to': { type: 'string', help: 'Last version to include (default: all of them)' },
      description: { type: 'string', default: 'squashed', help: 'Description in the file name' },
      scratch: { type: 'string', help: 'Scratch environment to build in (default: the first with role "scratch")' },
      'dry-run': { type: 'boolean', help: 'Print the script instead of writing it' },
    },
    async run(ctx, v) {
      const cfg = load(ctx)
      const { generated: g, path: written } = await diff.squash(cfg, str(v, 'up-to'), str(v, 'description')!, str(v, 'scratch'), flag(v, 'dry-run'), log)
      if (!written) return [g, g.sql]
      return [{ written, version: g.version }, `Wrote ${written} and checked it builds the same schema.\nDatabases with history are not affected; empty ones now start from it.`]
    },
  },
  adopt: {
    help: 'Start from an existing database: capture its objects as B0001 and record that it has them (checked on the scratch database first). For a project without scripts',
    options: {
      description: { type: 'string', default: 'existing schema', help: 'Description in the file name' },
      scratch: { type: 'string', help: 'Scratch environment to check the capture on (default: the one with role "scratch")' },
    },
    async run(ctx, v) {
      const cfg = load(ctx)
      const r = await adopt(cfg, ctx.env, str(v, 'description'), str(v, 'scratch'), log)
      return [
        r,
        `Wrote ${r.baseline} from ${r.environment} and recorded it there.\nOther environments that already have these objects are checked against it on their next migrate; empty ones are built from it. New scripts start at the next number.`,
      ]
    },
  },
  rebaseline: {
    help: 'Replace the versioned scripts with one baseline script (checked to build the same schema), and take the old scripts out of the migrations folder',
    options: {
      'up-to': { type: 'string', help: 'Last version to fold in (default: all of them)' },
      description: { type: 'string', default: 'baseline', help: 'Description in the file name' },
      scratch: { type: 'string', help: 'Scratch environment to build and check it in (default: the first with role "scratch")' },
      archive: { type: 'string', help: 'Move the old scripts to this folder instead of deleting them (deleting needs them committed to git)', value: 'FOLDER' },
      restart: { type: 'boolean', help: 'Start the numbering again: B0001 replaces every script; databases that ran them are checked against it on their next migrate' },
    },
    async run(ctx, v) {
      const cfg = load(ctx)
      const r = await rebaseline(cfg, { upTo: str(v, 'up-to'), description: str(v, 'description'), scratch: str(v, 'scratch'), archive: str(v, 'archive'), restart: flag(v, 'restart') }, log)
      return [
        r,
        [
          `Wrote ${r.baseline} and checked it builds the same schema.`,
          r.archived_to ? `Moved ${r.removed.length} script(s) to ${r.archived_to}.` : `Deleted ${r.removed.length} script(s); git still has them. Commit the change.`,
          'Empty databases now start from the baseline; databases that already ran the old scripts show them as covered by it.',
        ].join('\n'),
      ]
    },
  },
  model: {
    help: 'Bring the schema-model folder up to date with dev: one file per object. With --check, build the folder on the scratch database instead',
    options: {
      source: { type: 'string', help: 'Dev environment (default: the first with role "dev")' },
      status: { type: 'boolean', help: 'List what differs instead of writing' },
      path: { type: 'string', multiple: true, help: 'Only this object file, e.g. tables/public.orders.sql (repeatable)', value: 'FILE' },
      check: { type: 'boolean', help: 'Check the schema model builds (on the scratch database); exits 12 naming each file that does not' },
      scratch: { type: 'string', help: 'Scratch environment for --check (default: the first with role "scratch")' },
    },
    async run(ctx, v) {
      const cfg = load(ctx)
      if (flag(v, 'check')) {
        const n = await model.check(cfg, str(v, 'scratch'), log)
        return [{ files: n }, `The schema model builds: ${n} object file(s)`]
      }
      const changes = model.pick(await model.status(cfg, str(v, 'source'), log), v.path as string[] | undefined)
      const list = changes.map((c) => `${kindOf(c)} ${c.path}`).join('\n')
      if (flag(v, 'status')) return [changes, list || 'The schema model is up to date']
      const n = model.save(cfg, changes)
      return [{ written: n }, n === 0 ? 'The schema model is up to date' : `${list}\nUpdated ${n} file(s) in ${model.FOLDER}`]
    },
  },
}

export const renumber: Command = {
  help: "Move the migration scripts this branch adds after everything on another branch (e.g. origin/main), with their undo scripts; with --check, only say which are not",
  options: {
    after: { type: 'string', help: 'The branch the new scripts must come after, e.g. origin/main', value: 'REF' },
    check: { type: 'boolean', help: 'Change nothing; fail (exit 12) when a new script is not numbered after REF' },
  },
  async run(ctx, v) {
    const cfg = load(ctx)
    const after = str(v, 'after')
    if (!after) throw new UsageError('renumber needs --after, e.g. --after origin/main')
    const r = versionsAfter(cfg, after, !flag(v, 'check'))
    const lines = flag(v, 'check')
      ? [`${r.added.length} new script(s), all numbered after ${after}${r.latest ? ` (its newest is ${r.latest})` : ''}`]
      : r.renamed.length
        ? [...r.renamed.map((x) => `${x.from} -> ${x.to}`), 'If one of these already ran on a database (e.g. recorded on dev), run `liftoff repair` there and record the new name with `liftoff mark-applied`.']
        : [`Nothing to renumber: the new scripts come after ${after}`]
    return [r, lines.join('\n')]
  },
}

export const generate: Command = {
  help: 'Write the next migration from the differences',
  options: {
    description: { type: 'string', help: 'What the migration does (required)' },
    from: { type: 'string', default: 'dev', help: 'dev (the dev database) or model (the schema-model folder; no dev database needed)' },
    source: { type: 'string', help: 'Dev environment (default: the first with role "dev")' },
    scratch: { type: 'string', help: 'Scratch environment (default: the first with role "scratch")' },
    'skip-destructive': { type: 'boolean', help: 'Leave out changes that may lose data (dropped tables or columns, type changes)' },
    'dry-run': { type: 'boolean', help: 'Print the script instead of writing it' },
    'record-on-dev': { type: 'boolean', help: 'Also record the new script as applied on the dev database, which has the change (from model: when dev has it, checked)' },
    undo: { type: 'boolean', help: 'Also write the matching undo script (U…)' },
  },
  async run(ctx, v) {
    const cfg = load(ctx)
    const description = str(v, 'description')
    if (description === undefined) throw configError('--description is required')
    let changes = (await compareFrom(cfg, v)).changes
    if (flag(v, 'skip-destructive')) changes = changes.filter((c) => !c.destructive)
    else if (changes.some((c) => c.destructive)) log('warn', 'the script includes changes that may lose data; review it before running, or use --skip-destructive')
    if (!changes.length) return [{ written: null }, 'No differences; nothing written']
    const g = diff.generate(cfg, changes, description, flag(v, 'undo'))
    if (flag(v, 'dry-run')) return [g, g.sql]
    const written = diff.save(cfg, g.file_name, g.sql)
    if (g.undo) diff.save(cfg, g.undo.file_name, g.undo.sql)
    if (flag(v, 'record-on-dev') && str(v, 'from') === 'model') {
      // Written from the model: dev has the change only if the model was pulled from it. Checked.
      await diff.recordWhereAlreadyThere(cfg, g.file_name, changes.map((c) => c.id), { dev: str(v, 'source'), scratch: str(v, 'scratch') }, log)
    } else if (flag(v, 'record-on-dev')) {
      const [dev] = cfg.pickRole(str(v, 'source'), 'dev')
      await runner.markApplied(cfg, dev, g.file_name, log)
    }
    return [{ written, version: g.version, changes: changes.length }, `Wrote ${written}`]
  },
}
