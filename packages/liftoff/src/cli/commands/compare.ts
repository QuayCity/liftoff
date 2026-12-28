// Commands that compare databases, and the dev database with the scripts.

import * as fs from 'node:fs'
import * as path from 'node:path'
import type { Config } from '../../core/config.ts'
import * as compare from '../../core/compare.ts'
import { DataSession } from '../../core/datacompare.ts'
import * as diff from '../../core/diff.ts'
import * as model from '../../core/model.ts'
import { type Values, type Command, log, str, flag, kindOf, load, UsageError } from '../command.ts'

export const comparing: Record<string, Command> = {
  compare: {
    help: 'Compare the schema of any two sides; then save the differences as a script, write them as the next migration, or apply them. A side is an environment, a database URL, model, migrations, or a snapshot file (.json)',
    options: {
      source: { type: 'string', help: 'What it should look like (e.g. dev, model, snapshot:prod.json)', value: 'SIDE' },
      target: { type: 'string', help: 'What gets changed to look like the source (e.g. test, a URL, migrations)', value: 'SIDE' },
      scratch: { type: 'string', help: 'Scratch environment, when a side is model or migrations (default: the one with role "scratch")' },
      object: { type: 'string', multiple: true, help: 'Only this difference, by its id as listed (e.g. table:public.orders); repeatable', value: 'ID' },
      script: { type: 'string', help: 'Write a script that makes the target like the source to this file (- to print it)', value: 'FILE' },
      migration: { type: 'string', help: 'Write the differences as the next migration, with this description', value: 'DESCRIPTION' },
      undo: { type: 'boolean', help: 'With --migration: also write the undo script' },
      apply: { type: 'boolean', help: 'Run the differences on the target database now (outside its migration history)' },
      'confirm-production': { type: 'boolean', help: 'Needed with --apply when the target is a production environment' },
    },
    async run(ctx, v) {
      const cfg = load(ctx)
      const [src, tgt] = [str(v, 'source'), str(v, 'target')]
      if (!src || !tgt) throw new UsageError('compare needs --source and --target')
      const [source, target] = [compare.parseSide(src), compare.parseSide(tgt)]
      if (flag(v, 'apply') && compare.isProduction(cfg, target) && !flag(v, 'confirm-production')) {
        throw new UsageError(`${tgt} is a production environment; add --confirm-production to apply to it`)
      }
      const r = await compare.compare(cfg, source, target, str(v, 'scratch'), log)
      const chosen = compare.pick(r.changes, v.object as string[] | undefined)
      const lines = [`${r.target} -> ${r.source} (${r.engine}): ${r.changes.length} difference(s)`, ...r.changes.map((c) => `  ${kindOf(c)} ${c.id}${c.destructive ? '  (may lose data)' : ''}`), ...r.not_compared.map((n) => `  not compared: ${n}`)]
      const out: Record<string, unknown> = { ...r }
      if (chosen.length && str(v, 'script') === '-') {
        out.script_text = compare.syncScript(r, chosen)
        lines.push('', out.script_text as string)
      } else if (chosen.length && str(v, 'script')) {
        const file = path.resolve(ctx.root, str(v, 'script')!)
        fs.writeFileSync(file, compare.syncScript(r, chosen))
        out.script = file
        lines.push(`Wrote ${file}`)
      }
      if (chosen.length && str(v, 'migration')) {
        const g = diff.generate(cfg, chosen, str(v, 'migration')!, flag(v, 'undo'))
        out.migration = diff.save(cfg, g.file_name, g.sql)
        if (g.undo) out.undo = diff.save(cfg, g.undo.file_name, g.undo.sql)
        lines.push(`Wrote ${out.migration as string}${g.undo ? ` and ${out.undo as string}` : ''}`)
        // Dev may well have these changes already (it was the source): then it is recorded there.
        const recorded = await diff.recordWhereAlreadyThere(cfg, g.file_name, chosen.map((c) => c.id), {}, log)
        if (recorded.length) out.recorded_on_dev = recorded
      }
      if (chosen.length && flag(v, 'apply')) {
        const a = await compare.apply(cfg, target, compare.syncScript(r, chosen), log)
        out.applied = a
        lines.push(`Applied ${chosen.length} change(s) to ${a.target}. Its migration history was not changed, so it now differs from its scripts.`)
      }
      return [out, lines.join('\n')]
    },
  },
  'data-compare': {
    help: 'Compare the rows of the tables two databases share (by key), fast on big tables; then show the differing rows, write a sync script, or apply it',
    options: {
      source: { type: 'string', help: 'The database whose rows are right: an environment or a URL', value: 'SIDE' },
      target: { type: 'string', help: 'The database to compare (and change): an environment or a URL', value: 'SIDE' },
      table: { type: 'string', multiple: true, help: 'Only this table, as schema.name (repeatable)', value: 'TABLE' },
      rows: { type: 'string', help: 'Also show the differing rows of this table', value: 'TABLE' },
      kind: { type: 'string', default: 'different', help: 'With --rows: only_in_source, only_in_target or different' },
      offset: { type: 'string', default: '0', help: 'With --rows: skip this many' },
      limit: { type: 'string', default: '50', help: 'With --rows: show this many' },
      script: { type: 'string', help: 'Write the INSERT/UPDATE/DELETE statements that make the target match to this file (- to print them)', value: 'FILE' },
      apply: { type: 'boolean', help: 'Run those statements on the target, in one transaction' },
      'confirm-production': { type: 'boolean', help: 'Needed with --apply when the target is a production environment' },
      'no-insert': { type: 'boolean', help: 'Leave out rows only in the source' },
      'no-update': { type: 'boolean', help: 'Leave out rows that differ' },
      'no-delete': { type: 'boolean', help: 'Leave out rows only in the target' },
      'save-diff': { type: 'string', help: 'Also save the differing keys to this file, for --from-diff', value: 'FILE' },
      'from-diff': { type: 'string', help: 'Compare nothing: use the differences saved with --save-diff (for --rows, --script, --apply)', value: 'FILE' },
    },
    async run(ctx, v) {
      const cfg = load(ctx)
      const [src, tgt] = [str(v, 'source'), str(v, 'target')]
      if (!src || !tgt) throw new UsageError('data-compare needs --source and --target')
      const target = compare.parseSide(tgt)
      if (flag(v, 'apply') && compare.isProduction(cfg, target) && !flag(v, 'confirm-production')) {
        throw new UsageError(`${tgt} is a production environment; add --confirm-production to apply to it`)
      }
      const kind = str(v, 'kind')!
      if (!['only_in_source', 'only_in_target', 'different'].includes(kind)) throw new UsageError(`--kind must be only_in_source, only_in_target or different, not '${kind}'`)
      const tables = v.table as string[] | undefined
      const what = { insert: !flag(v, 'no-insert'), update: !flag(v, 'no-update'), delete: !flag(v, 'no-delete') }
      const from = str(v, 'from-diff')
      const s = from ? await DataSession.resume(cfg, compare.parseSide(src), target, path.resolve(ctx.root, from)) : await DataSession.open(cfg, compare.parseSide(src), target, tables, log)
      try {
        const r = s.result
        const out: Record<string, unknown> = { ...r }
        if (str(v, 'save-diff')) {
          out.diff_file = path.resolve(ctx.root, str(v, 'save-diff')!)
          s.save(out.diff_file as string)
        }
        const lines = [
          `${r.target} -> ${r.source} (${r.engine}), ${(r.ms / 1000).toFixed(1)} s`,
          ...r.tables.map((t) =>
            t.skipped
              ? `  ${t.table}: not compared, ${t.skipped}`
              : `  ${t.table}: ${t.only_in_source + t.only_in_target + t.different === 0 ? 'same' : `${t.only_in_source} only in the source, ${t.only_in_target} only in the target, ${t.different} different`} (${t.source_rows} / ${t.target_rows} rows)${t.whole_rows ? '; no key, whole rows compared' : ''}`,
          ),
        ]
        if (str(v, 'rows')) {
          const page = await s.page(str(v, 'rows')!, kind as 'different', Number(str(v, 'offset')), Number(str(v, 'limit')))
          out.rows = page
          lines.push('', `${str(v, 'rows')}, ${kind}: ${page.rows.length} of ${page.total}`)
          for (const [n, row] of page.rows.entries()) {
            // No key: the "key" is the row hash, which means nothing to a reader.
            lines.push(page.key.length ? `  key ${row.key.join(', ')}` : `  row ${Number(str(v, 'offset')) + n + 1}`)
            page.columns.forEach((c, i) => {
              const [a, b] = [row.source?.[i], row.target?.[i]]
              if (row.source && row.target && a === b) return
              lines.push(`    ${c}: ${row.source ? (a ?? 'NULL') : '-'}  |  ${row.target ? (b ?? 'NULL') : '-'}`)
            })
          }
        }
        const file = str(v, 'script')
        if (file === '-') {
          let text = ''
          for await (const chunk of s.script(tables, what)) text += chunk
          out.script_text = text
          lines.push('', text)
        } else if (file) {
          // Written as it is made: millions of rows never sit in memory.
          const path_ = path.resolve(ctx.root, file)
          const fd = fs.openSync(path_, 'w')
          try {
            for await (const chunk of s.script(tables, what)) fs.writeSync(fd, chunk)
          } finally {
            fs.closeSync(fd)
          }
          out.script = path_
          lines.push(`Wrote ${path_}`)
        }
        if (flag(v, 'apply')) {
          const a = await s.apply(tables, what, log)
          out.applied = a
          lines.push(`Applied ${a.statements} statement(s) to ${r.target}`)
        }
        return [out, lines.join('\n')]
      } finally {
        await s.close()
      }
    },
  },
}

export const differences: Record<string, Command> = {
  snapshot: {
    help: 'Save the schema of a side to a file, to compare with later without a connection (liftoff compare --source snapshot:FILE …)',
    options: {
      of: { type: 'string', help: 'What to save: an environment, a database URL, model or migrations', value: 'SIDE' },
      out: { type: 'string', help: 'The file to write (default: snapshots/<side>-<date>.json)', value: 'FILE' },
      scratch: { type: 'string', help: 'Scratch environment, for model or migrations' },
    },
    async run(ctx, v) {
      const cfg = load(ctx)
      const of = str(v, 'of')
      if (!of) throw new UsageError('snapshot needs --of')
      const side = compare.parseSide(of)
      const name = compare.sideLabel(side).replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-|-$/g, '')
      const file = str(v, 'out') ?? path.join('snapshots', `${name}-${new Date().toISOString().slice(0, 10)}.json`)
      const r = await compare.snapshot(cfg, side, file, str(v, 'scratch'), log)
      return [r, `Saved ${r.objects} object(s) of ${compare.sideLabel(side)} to ${r.file}`]
    },
  },
  diff: {
    help: 'Compare the dev database (or the schema model) with what the migrations build',
    options: {
      from: { type: 'string', default: 'dev', help: 'dev (the dev database) or model (the schema-model folder; no dev database needed)' },
      source: { type: 'string', help: 'Dev environment (default: the first with role "dev")' },
      scratch: { type: 'string', help: 'Scratch environment rebuilt for the comparison (default: the first with role "scratch")' },
    },
    async run(ctx, v) {
      const cfg = load(ctx)
      const cmp = await compareFrom(cfg, v)
      const text = cmp.changes.map((c) => `${kindOf(c)} ${c.name}${c.destructive ? '  (may lose data)' : ''}`).join('\n')
      return [cmp, text || 'No differences']
    },
  },
}

/** The changes from the dev database or from the schema model (--from), against the migrations. */
export function compareFrom(cfg: Config, v: Values): Promise<diff.Comparison> {
  const from = str(v, 'from') ?? 'dev'
  if (from === 'model') return model.versusMigrations(cfg, str(v, 'scratch'), log)
  if (from !== 'dev') throw new UsageError(`--from must be dev or model, not '${from}'`)
  return diff.devVsMigrations(cfg, str(v, 'source'), str(v, 'scratch'), log)
}
