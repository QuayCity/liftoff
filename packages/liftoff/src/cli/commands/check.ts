// Commands that check: drift, rules, tests, validity.

import * as fs from 'node:fs'
import * as path from 'node:path'
import * as checks from '../../core/checks.ts'
import type { Config } from '../../core/config.ts'
import { engineById } from '../../core/db.ts'
import * as diff from '../../core/diff.ts'
import { driftError, undoError, LiftoffError, modelAheadError } from '../../core/errors.ts'
import * as model from '../../core/model.ts'
import * as rules from '../../core/rules.ts'
import { VERSION } from '../../core/version.ts'
import * as runner from '../../core/runner.ts'
import * as tests from '../../core/tests.ts'
import { type Command, log, GROUP, str, flag, kindOf, load, Reported, UsageError } from '../command.ts'

export const check: Record<string, Command> = {
  check: {
    help: 'Pre-deploy checks: drift, what the pending scripts change, the dry-run script, and the rules on the pending scripts. With no flags, runs all four. Exits 13 when drift is found, 15 when a rule at error severity fires, 18 when an undo script does not work (--undo).',
    options: {
      ...GROUP,
      drift: { type: 'boolean', help: 'Compare the environment with what its applied scripts build' },
      rules: { type: 'boolean', help: 'The rules (liftoff lint) on the scripts still pending on the environment' },
      changes: { type: 'boolean', help: 'What the pending scripts will change' },
      'dry-run': { type: 'boolean', help: 'The SQL that would run' },
      scratch: { type: 'string', help: 'Scratch environment rebuilt for the comparison (default: the first with role "scratch")' },
      report: { type: 'string', help: 'Also write a self-contained HTML report to this file', value: 'FILE' },
      sarif: { type: 'string', help: 'Also write the rule findings as SARIF to this file, for code scanning', value: 'FILE' },
      undo: { type: 'boolean', help: 'Try the undo scripts of the pending scripts on the scratch database: run each script, undo it, compare the schema with the one before, and run it again' },
      'fix-scripts': { type: 'string', help: 'When there is drift, write two scripts to this folder: one that reverts it, and a migration that keeps it', value: 'FOLDER' },
      keep: { type: 'boolean', help: 'When there is drift, make it part of the scripts: write the migration that keeps it, and record it as applied on this environment' },
      since: { type: 'string', help: 'With --undo: the scripts that are not on this git branch or commit yet (e.g. origin/main), instead of the pending ones; for pull requests', value: 'REF' },
      model: { type: 'boolean', help: 'Instead: fail (exit 14) when the schema model has changes no migration script makes; for pull requests' },
    },
    async run(ctx, v) {
      const cfg = load(ctx)
      if (flag(v, 'model')) {
        const cmp = await model.versusMigrations(cfg, str(v, 'scratch'), log)
        const text = cmp.changes.map((c) => `  ${kindOf(c)} ${c.name}${c.destructive ? '  (may lose data)' : ''}`).join('\n')
        if (!cmp.changes.length) return [cmp, 'The migration scripts cover the schema model']
        const err = modelAheadError(cmp.changes.map((c) => c.name))
        throw new Reported(err, cmp, `Not covered by a migration script:\n${text}`)
      }
      const all = !(flag(v, 'drift') || flag(v, 'changes') || flag(v, 'dry-run') || flag(v, 'rules') || flag(v, 'undo'))
      if ((str(v, 'fix-scripts') || flag(v, 'keep')) && !all && !flag(v, 'drift')) throw new UsageError('--fix-scripts and --keep go with --drift')
      if (str(v, 'since') && !flag(v, 'undo')) throw new UsageError('--since goes with --undo')
      const r = await checks.check(
        cfg,
        ctx.env,
        str(v, 'scratch'),
        { drift: all || flag(v, 'drift'), changes: all || flag(v, 'changes'), dryRun: all || flag(v, 'dry-run'), rules: all || flag(v, 'rules'), undo: flag(v, 'undo'), since: str(v, 'since') },
        log,
      )
      const report = str(v, 'report')
      if (report) {
        fs.writeFileSync(report, checks.reportHtml(r, cfg.project.name, new Date().toISOString()))
        log('info', `Report written to ${report}`)
      }
      if (r.rules) writeSarif(cfg, r.rules, str(v, 'sarif'))
      const text: string[] = []
      for (const [title, list] of [['Drift', r.drift], ['Pending changes', r.changes]] as const) {
        if (!list) continue
        text.push(`${title}: ${list.length || 'none'}`)
        text.push(...list.map((c) => `  ${kindOf(c)} ${c.name}${c.destructive ? '  (may lose data)' : ''}${title === 'Pending changes' && r.drift_changed.includes(c.name) ? '  (drifted!)' : ''}`))
      }
      const fixes = str(v, 'fix-scripts')
      let fix_scripts: { revert: string; keep: string } | undefined
      if (fixes && r.drift?.length) {
        const f = diff.driftFix(cfg, r.environment, r.drift)
        fs.mkdirSync(fixes, { recursive: true })
        fix_scripts = { revert: path.join(fixes, f.revert.file_name), keep: path.join(fixes, f.keep.file_name) }
        fs.writeFileSync(fix_scripts.revert, f.revert.sql)
        fs.writeFileSync(fix_scripts.keep, f.keep.sql)
        text.push(
          `To revert the drift: run ${fix_scripts.revert} on ${r.environment} (review it first).`,
          `To keep it: move ${fix_scripts.keep} to the migrations folder. ${r.environment} has the change already, so there ${diff.howToKeep(r.environment, f.keep)}.`,
        )
      }
      const kept = flag(v, 'keep') && r.drift?.length ? await diff.keepDrift(cfg, r.environment, r.drift, log) : undefined
      if (kept) text.push(`Kept in ${kept.file}${kept.recorded ? `, recorded as applied on ${r.environment}` : ''}. Commit it, so the other environments get the change too.`)
      const extra = { ...(fix_scripts && { fix_scripts }), ...(kept && { kept }) }
      if (r.drift_changed.length) text.push(`Drifted, and changed by the pending scripts: ${r.drift_changed.join(', ')}. The deploy may fail on them, or undo a change made by hand.`)
      if (r.rules) text.push(`Rules: ${r.rules.errors} error(s), ${r.rules.warnings} warning(s)`, ...r.rules.findings.map((f) => `  ${findingLine(f)}`))
      if (r.undo) {
        const bad = checks.badUndos(r).length
        text.push(`Undo scripts: ${r.undo.tested.length} tried, ${bad ? `${bad} with a problem` : 'all fine'}`)
        text.push(...r.undo.tested.map((t) => `  ${t.problem ? `FAILED ${t.problem}` : `ok     ${t.undo}`}`), ...r.undo.not_tested.map((x) => `  not tried: ${x}`), ...r.undo.without_undo.map((x) => `  no undo script: ${x}`))
      }
      if (r.dry_run_sql !== null) text.push(`Dry run:\n${r.dry_run_sql}`)
      const failure = checks.hasDrift(r) && !kept ? driftError(r.environment) : r.rules?.errors ? rules.rulesError(r.rules) : checks.badUndos(r).length ? undoError(checks.badUndos(r)) : undefined
      if (failure) {
        throw new Reported(failure, { ...r, ...extra }, text.join('\n'))
      }
      return [{ ...r, ...extra }, text.join('\n')]
    },
  },
  lint: {
    help: 'Check the SQL of the versioned and repeatable scripts against the rules in liftoff.toml ([rules]). Exits 15 when a rule at error severity fires that no -- liftoff:allow comment covers.',
    options: {
      script: { type: 'string', multiple: true, help: 'Only this script (file name; repeatable). Default: every versioned and repeatable script', value: 'FILE' },
      since: { type: 'string', help: 'Only the scripts that are not on this git branch or commit yet (e.g. origin/main); for pull requests', value: 'REF' },
      report: { type: 'string', help: 'Also write a self-contained HTML report to this file', value: 'FILE' },
      sarif: { type: 'string', help: 'Also write the findings as SARIF to this file, for code scanning (GitHub shows them on the pull request)', value: 'FILE' },
      list: { type: 'boolean', help: 'List the rules with the severity each runs at, and stop' },
    },
    async run(ctx, v) {
      const cfg = load(ctx)
      if (flag(v, 'list')) {
        const eff = rules.effective(cfg.rules)
        const list = [
          ...Object.entries(rules.RULES).map(([id, r]) => ({ id, severity: eff[id].severity, pattern: eff[id].pattern ?? null, engine: r.engine ?? null, help: r.help, custom: false })),
          ...cfg.rules.custom.map((c) => ({ id: c.id, severity: c.severity, pattern: c.pattern, engine: null, help: c.message, custom: true })),
        ]
        return [list, list.map((r) => `${r.id.padEnd(26)} ${r.severity.padEnd(5)}  ${r.help}${r.engine ? ` (${engineById(r.engine).name})` : ''}`).join('\n')]
      }
      const r = rules.lint(cfg, { scripts: v.script as string[] | undefined, since: str(v, 'since') })
      const report = str(v, 'report')
      if (report) {
        fs.writeFileSync(report, rules.lintReportHtml(r, cfg.project.name, new Date().toISOString()))
        log('info', `Report written to ${report}`)
      }
      writeSarif(cfg, r, str(v, 'sarif'))
      const text = [...r.findings.map(findingLine), `${r.scripts.length} script(s): ${r.errors} error(s), ${r.warnings} warning(s)`].join('\n')
      if (r.errors) throw new Reported(rules.rulesError(r), r, text)
      return [r, text]
    },
  },
  test: {
    help: 'Build the scratch database from the migrations and run the tests in the tests folder on it: tSQLt, pgTAP, utPLSQL, plain SQL and .NET. Exits 19 when a test fails, 20 when one could not run',
    options: {
      scratch: { type: 'string', help: 'Scratch environment to build and test on (default: the first with role "scratch"); never another role', value: 'ENV' },
      class: { type: 'string', help: 'Only the test classes with this name (* and ? may be in it)', value: 'NAME' },
      test: { type: 'string', help: 'Only the tests with this name (* and ? may be in it)', value: 'NAME' },
      path: { type: 'string', help: 'Only the tests in this file or folder', value: 'PATH' },
      'no-rebuild': { type: 'boolean', help: 'Use the scratch database as it is, without running the migrations again' },
      'no-dotnet': { type: 'boolean', help: 'Leave the .NET test projects out' },
      check: { type: 'boolean', help: 'Only check that the tests can run here (tSQLt, CLR, extensions, the .NET SDK), and stop' },
      list: { type: 'boolean', help: 'List the test files and the tests in them, and stop' },
      'require-tests': { type: 'boolean', help: 'Fail (exit 20) when there are no tests' },
      junit: { type: 'string', help: 'Also write the results as JUnit XML to this file, for CI servers', value: 'FILE' },
      report: { type: 'string', help: 'Also write a self-contained HTML report to this file', value: 'FILE' },
      new: { type: 'string', help: 'Write an example test to start from, and stop: sql, tsqlt, pgtap, utplsql or dotnet', value: 'KIND' },
      'prepare-server': { type: 'boolean', help: 'SQL Server: make the server of the scratch database ready for tSQLt, once (its PrepareServer.sql: CLR on, its key trusted; needs CONTROL SERVER), and stop' },
    },
    async run(ctx, v) {
      const cfg = load(ctx)
      const kind = str(v, 'new')
      if (kind) {
        const files = tests.newTest(cfg, kind)
        return [{ files }, `Wrote ${files.join(', ')}`]
      }
      if (flag(v, 'list')) {
        const files = tests.listTests(cfg)
        return [{ folder: cfg.test.folder, files }, files.map((f) => `${f.file}  (${tests.KIND_NAMES[f.kind]})${f.tests.map((t) => `\n  ${t.class} / ${t.test}`).join('')}`).join('\n') || `There are no tests in ${cfg.test.folder}`]
      }
      const opts: tests.TestOptions = { scratch: str(v, 'scratch') ?? ctx.env, class: str(v, 'class'), test: str(v, 'test'), path: str(v, 'path'), rebuild: !flag(v, 'no-rebuild'), ...(flag(v, 'no-dotnet') && { kinds: ['sql', 'tsqlt', 'pgtap', 'utplsql'] }) }
      if (flag(v, 'prepare-server')) {
        await tests.prepareServer(cfg, opts, log)
        return [null, 'The server is ready for tSQLt']
      }
      if (flag(v, 'check')) {
        const checks = await tests.check(cfg, opts)
        const text = tests.checkText(checks).join('\n') || 'The tests need nothing special'
        if (checks.some((c) => !c.ok)) throw new Reported(new LiftoffError('LIFTOFF_TEST_ERROR', 20, 'something the tests need is missing'), { checks }, text)
        return [{ checks }, text]
      }
      const r = await tests.run(cfg, opts, log)
      for (const [o, write] of [['junit', () => tests.junit(r)], ['report', () => tests.testsHtml(r, cfg.project.name, new Date().toISOString())]] as const) {
        const file = str(v, o)
        if (!file) continue
        fs.writeFileSync(file, write())
        log('info', `${o === 'junit' ? 'JUnit results' : 'Report'} written to ${file}`)
      }
      const error = tests.testsError(r, flag(v, 'require-tests') || !!(opts.class ?? opts.test ?? opts.path))
      const text = r.tests.length || r.blocked ? tests.testText(r) : r.environment ? 'No test matches' : `There are no tests in ${cfg.test.folder}`
      if (error) throw new Reported(error, r, text)
      return [r, text]
    },
  },
  validate: {
    help: 'Check applied scripts against the files: failures, edits, missing files, out-of-order scripts',
    options: GROUP,
    async run(ctx) {
      const infos = await runner.validateEnv(load(ctx), ctx.env, log)
      return [infos, `${infos.length} script(s) checked; no problems`]
    },
  },
}

/** `--sarif FILE`: the findings for code scanning, written before any exit code. */
function writeSarif(cfg: Config, r: rules.LintReport, file: string | undefined): void {
  if (!file) return
  fs.writeFileSync(file, rules.lintSarif(r, cfg, VERSION))
  log('info', `SARIF written to ${file}`)
}

/** `V0003__x.sql:12  warn   drop-table  drops table orders` */
const findingLine = (f: rules.Finding) =>
  `${`${f.script}:${f.line}`.padEnd(30)} ${(f.allowed !== undefined ? 'allowed' : f.severity).padEnd(7)} ${f.rule.padEnd(26)} ${f.message}${f.allowed ? `  (${f.allowed})` : ''}`
