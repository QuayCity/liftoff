#!/usr/bin/env node
// The `liftoff` command line: a thin layer over the core. The CI contract (architecture.md): with
// --output-type json, one JSON object per command on stdout; progress on stderr; stable exit
// codes; never prompts.

import { AsyncLocalStorage } from 'node:async_hooks'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { parseArgs, type ParseArgsConfig } from 'node:util'
import * as activity from '../core/activity.ts'
import * as checks from '../core/checks.ts'
import * as ci from '../core/ci.ts'
import { Config, defaultSchemas, init, PROJECT_FILE, readSettings, redactUrl, saveSettings, splitPassword, type Environment, type Role, type SettingsChange } from '../core/config.ts'
import { connecting, ENGINES, engineById, engineForUrl, engineOf, open } from '../core/db.ts'
import * as compare from '../core/compare.ts'
import { DataSession } from '../core/datacompare.ts'
import { adopt } from '../core/adopt.ts'
import { misnamedNote, parseSeconds, scan, versionNote } from '../core/migration.ts'
import { rebaseline } from '../core/rebaseline.ts'
import { versionsAfter } from '../core/renumber.ts'
import * as diff from '../core/diff.ts'
import { asLiftoffError, configError, driftError, undoError, LiftoffError, modelAheadError } from '../core/errors.ts'
import * as flyway from '../core/flyway.ts'
import { checkFolder } from '../core/folder.ts'
import * as mv from '../core/move.ts'
import { shown } from '../core/oldtools.ts'
import { recognise, toolById, TOOLS } from '../core/tools.ts'
import * as model from '../core/model.ts'
import * as rules from '../core/rules.ts'
import { VERSION } from '../core/version.ts'
import * as runner from '../core/runner.ts'
import { createSample } from '../core/sample.ts'
import { serveMcp } from './mcp.ts'
import * as tests from '../core/tests.ts'
import { FlywayArgError, translate, type Adhoc } from './flyway-args.ts'
import { serve } from '../host/serve.ts'


type OptionSpec = { type: 'string' | 'boolean'; short?: string; multiple?: boolean; default?: string; help: string; value?: string }
type Values = Record<string, string | boolean | string[] | undefined>

type Ctx = {
  root: string
  /** the environment named on the command line (or "default" with -url) */
  env: string | undefined
  json: boolean
  placeholders: [string, string][]
  lockTimeout?: number
  statementTimeout?: number
  adhoc: Adhoc
}

/** What a command returns: the JSON result and the text shown without --output-type json. */
type Answer = [result: unknown, text: string]

type Command = {
  help: string
  aliases?: string[]
  options?: Record<string, OptionSpec>
  positional?: { name: string; help: string }
  run(ctx: Ctx, v: Values, positional: string | undefined): Promise<Answer>
}

const GLOBAL: Record<string, OptionSpec> = {
  'project-dir': { type: 'string', short: 'C', default: '.', help: 'Project folder (holds liftoff.toml)', value: 'DIR' },
  environment: { type: 'string', short: 'e', help: 'Environment from liftoff.toml to work on', value: 'NAME' },
  'output-type': { type: 'string', default: 'text', help: 'text or json', value: 'TYPE' },
  placeholder: { type: 'string', multiple: true, help: 'Value for a ${NAME} placeholder in the scripts, for this run (wins over liftoff.toml); repeatable', value: 'NAME=VALUE' },
  'lock-timeout': { type: 'string', help: 'Give up (exit 16) when another run still holds the lock on the database after this many seconds; without it, wait', value: 'SECONDS' },
  'connect-timeout': { type: 'string', help: 'Keep trying to connect for this many seconds when the server is not ready yet (an Azure SQL database that wakes up, a failover); 0: try once [default: 60]', value: 'SECONDS' },
  'statement-timeout': { type: 'string', help: "Stop a script's statement that runs longer than this (90s, 10m, 2h); a script's own -- liftoff:timeout wins. Not on SQLite", value: 'TIME' },
  help: { type: 'boolean', short: 'h', help: 'Show help' },
  version: { type: 'boolean', short: 'V', help: 'Show the version' },
}

/** The environment a line is about, when a group runs. */
const current = new AsyncLocalStorage<string>()
const log: runner.Log = (level, msg) => {
  const of = current.getStore()
  process.stderr.write(`${of ? `[${of}] ` : ''}${level === 'warn' ? 'warning: ' : ''}${msg}\n`)
}

/** Commands that also take a group (`[groups.<name>]`) after -e. */
const GROUP: Record<string, OptionSpec> = {
  parallel: { type: 'string', help: 'With a group of environments: how many at the same time [default: 1]', value: 'N' },
  'continue-on-error': { type: 'boolean', help: 'With a group of environments: go on with the others when one fails' },
}

const str = (v: Values, k: string) => v[k] as string | undefined
const flag = (v: Values, k: string) => v[k] === true

const kindOf = (c: { kind: string }) => c.kind.padEnd(8)

function infoTable(infos: runner.MigrationInfo[]): string {
  if (!infos.length) return 'No migrations yet'
  const truncate = (s: string, n: number) => ([...s].length <= n ? s : [...s].slice(0, n - 1).join('') + '…')
  const row = (a: string, b: string, c: string, d: string, e: string) => `${a.padEnd(16)} ${b.padEnd(32)} ${c.padEnd(15)} ${d.padEnd(20)} ${e.padStart(8)}`
  const lines = [row('Version', 'Description', 'State', 'Ran on', 'Took')]
  for (const i of infos) {
    const state = i.state.replaceAll('_', '') + (i.checksum_mismatch ? ' (changed!)' : '')
    lines.push(row(i.version ?? '(repeatable)', truncate(i.description, 32), state, i.installed_on ?? '', i.execution_time_ms === null ? '' : `${i.execution_time_ms} ms`))
  }
  return lines.join('\n').trimEnd()
}

/** liftoff.toml with Flyway-style overrides. With `-url` and no liftoff.toml, a project is made up on the spot, as the Flyway CLI works without a config file. */
function load(ctx: Ctx): Config {
  const a = ctx.adhoc
  let url: string | undefined
  if (a.url !== undefined) {
    url = flyway.jdbcToUrl(a.url) ?? (ENGINES.some((e) => e.matches(a.url!)) ? a.url : undefined)
    if (url === undefined) throw configError(`-url=${a.url}: LiftOff supports ${ENGINES.map((e) => e.name).join(', ')}`)
  }
  let cfg: Config
  if (url !== undefined && !fs.existsSync(path.join(ctx.root, PROJECT_FILE))) {
    cfg = Config.adhoc(ctx.root, a.locations ?? 'sql')
    const engine = engineForUrl(url)
    cfg.project.engine = engine.id
    cfg.project.schemas = [...engine.schemas]
  } else {
    cfg = Config.load(ctx.root)
  }
  cfg.lockTimeout = ctx.lockTimeout
  cfg.statementTimeout = ctx.statementTimeout
  if (a.locations !== undefined) cfg.project.migrations = a.locations
  if (a.schemas !== undefined) cfg.project.schemas = a.schemas
  if (a.defaultSchema !== undefined) cfg.project.schemas = [a.defaultSchema, ...cfg.project.schemas.filter((s) => s !== a.defaultSchema)]
  if (!cfg.project.schemas.length) cfg.project.schemas.push(...defaultSchemas(cfg.project.engine))
  if (a.table !== undefined) {
    if (a.table.toLowerCase().includes('flyway')) {
      throw configError(`-table=${a.table} is Flyway's history table; LiftOff keeps its own. Import it once with \`liftoff import-flyway-history --table ${a.table}\``)
    }
    cfg.project.history_table = a.table
  }
  if (url !== undefined) {
    const name = ctx.env ?? 'default'
    const old = cfg.environments.get(name)
    const env: Environment = {
      url,
      user: a.user ?? old?.user,
      password: a.password ?? old?.password,
      role: old?.role ?? 'test',
      allow_clean: a.allowClean || !!old?.allow_clean,
      placeholders: { ...old?.placeholders },
    }
    cfg.environments.set(name, env)
  }
  for (const e of cfg.environments.values()) Object.assign(e.placeholders, Object.fromEntries(ctx.placeholders))
  return cfg
}

const COMMANDS: Record<string, Command> = {
  init: {
    help: 'Create liftoff.toml, migrations/ and schema-model/ in the project folder',
    options: {
      name: { type: 'string', help: 'Project name (default: the folder name)' },
      engine: { type: 'string', default: 'postgresql', help: 'postgresql, sqlserver, mysql, oracle or sqlite' },
      'from-flyway': { type: 'boolean', help: "Convert the folder's flyway.toml or flyway.conf instead of starting empty (the originals stay)" },
      'flyway-config': { type: 'string', help: 'With --from-flyway: which Flyway config file, when the folder has more than one', value: 'FILE' },
      include: { type: 'string', multiple: true, help: 'With --from-flyway: only this environment (repeatable; default: all)', value: 'NAME' },
      role: { type: 'string', multiple: true, help: 'With --from-flyway: the role for an environment, e.g. live=prod (repeatable)', value: 'NAME=ROLE' },
      preview: { type: 'boolean', help: 'With --from-flyway: show what would be converted, and write nothing' },
      sample: { type: 'boolean', help: 'Start from a small sample shop project (an empty folder only)' },
      check: { type: 'boolean', help: 'Only look at the folder: whether a project can go there, and what already uses it' },
    },
    async run(ctx, v) {
      if (flag(v, 'check')) {
        const c = checkFolder(path.resolve(ctx.root))
        const text = c.findings.map((f) => `${c.state === 'stop' ? 'Not possible' : 'In use'}: ${f.message}${f.files.length ? ` (${f.files.join(', ')})` : ''}`)
        return [c, [...(text.length ? text : [`${c.path} is free`]), ...(c.suggestion ? [`A free folder: ${c.suggestion}`] : [])].join('\n')]
      }
      const name = str(v, 'name') ?? path.basename(fs.realpathSync(ctx.root)) ?? 'project'
      if (flag(v, 'from-flyway')) {
        const roles: Record<string, Role> = {}
        for (const r of (v.role as string[] | undefined) ?? []) {
          const [env, role] = r.split('=')
          if (!env || !['dev', 'scratch', 'test', 'prod'].includes(role)) throw new UsageError(`--role ${r}: use NAME=ROLE, with a role of dev, scratch, test or prod`)
          roles[env] = role as Role
        }
        const r = flyway.convert(ctx.root, name, undefined, {
          source: str(v, 'flyway-config'),
          only: v.include as string[] | undefined,
          roles,
          preview: flag(v, 'preview'),
        })
        const envs = r.planned.map((e) => `    ${e.name.padEnd(16)} ${e.role.padEnd(8)} ${e.url}${e.skipped ? '   (left out)' : ''}`)
        if (r.preview) {
          const text = [
            `Would convert ${r.source} (nothing written):`,
            `  migrations: ${r.migrations}   schemas: ${r.schemas.join(', ')}   Flyway history table: ${r.flyway_table}`,
            '  environments:',
            ...envs,
            ...r.notes.map((n) => `  note: ${n}`),
            ...r.not_converted.map((n) => `  not converted: ${n}`),
          ]
          return [r, text.join('\n')]
        }
        const text = [
          `Converted ${r.source} into ${r.written}`,
          `  environments: ${r.environments.length ? r.environments.join(', ') : 'none'}`,
          `  migrations: ${r.migrations}   schemas: ${r.schemas.join(', ')}`,
          ...r.notes.map((n) => `  note: ${n}`),
          ...r.not_converted.map((n) => `  not converted: ${n}`),
          Config.load(ctx.root).project.engine !== 'postgresql'
            ? 'Next, per database that already ran the scripts: liftoff -e <environment> baseline --version <the latest version it ran>'
            : `Next, per database: liftoff -e <environment> import-flyway-history --table ${r.flyway_table}`,
        ]
        return [r, text.join('\n')]
      }
      if (flag(v, 'sample')) {
        createSample(ctx.root, str(v, 'engine')!)
        return [{ project: 'shop-sample', path: ctx.root }, `Created the sample project in ${ctx.root}; add an environment, then run its scripts`]
      }
      const [other] = recognise(ctx.root)
      if (other) process.stderr.write(`note: this folder is used by ${toolById(other.tool)!.name}; \`liftoff import\` takes its project over, in a new folder\n`)
      init(ctx.root, name, str(v, 'engine')!)
      return [{ project: name, path: ctx.root }, `Created ${PROJECT_FILE} in ${ctx.root}`]
    },
  },
  import: {
    help: 'Take over the project of another migration tool, in a new folder. The old files are only read, and no database is touched',
    options: {
      from: { type: 'string', help: 'Folder of the old project', value: 'DIR' },
      to: { type: 'string', help: 'Folder for the new LiftOff project', value: 'DIR' },
      tool: { type: 'string', help: `Which tool, when the files do not tell: ${TOOLS.filter((t) => t.id !== 'none').map((t) => t.id).join(', ')}` },
      preview: { type: 'boolean', help: 'Show the scripts and what does not carry over, and write nothing' },
      'new-start': { type: 'boolean', help: 'Leave the old scripts behind: `liftoff adopt` then writes one script from a database' },
      name: { type: 'string', help: 'Project name (default: the name of the new folder)' },
      engine: { type: 'string', help: 'postgresql, sqlserver, mysql, oracle or sqlite, when no connection in the old settings tells' },
      table: { type: 'string', help: "The old tool's own table, when it has another name than usual" },
      changelog: { type: 'string', help: 'Liquibase: the changelog to start from, when the folder has more than one', value: 'FILE' },
      contexts: { type: 'string', multiple: true, help: 'Liquibase: the contexts used on an environment, e.g. test=test,demo; test= when none were given (repeatable)', value: 'ENVIRONMENT=CONTEXTS' },
      variable: { type: 'string', multiple: true, help: 'DbUp: the value of a $NAME$ variable (repeatable)', value: 'NAME=VALUE' },
      'use-folder': { type: 'boolean', help: 'Go on when the new folder is already used by something else (nothing there is replaced)' },
    },
    async run(_ctx, v) {
      const from = path.resolve(str(v, 'from') ?? '')
      if (str(v, 'from') === undefined) throw new UsageError('import needs --from: the folder of the old project')
      if (str(v, 'to') === undefined && !flag(v, 'preview')) throw new UsageError('import needs --to: a new folder for the LiftOff project (or --preview)')
      const pairs = (k: string) => Object.fromEntries(((v[k] as string[] | undefined) ?? []).map((p) => {
        if (p.indexOf('=') < 1) throw new UsageError(`--${k} ${p}: use NAME=VALUE`)
        return [p.slice(0, p.indexOf('=')), p.slice(p.indexOf('=') + 1)]
      }))
      const seen = recognise(from)
      const tool = toolById(str(v, 'tool') ?? seen[0]?.tool ?? '')
      if (!tool || tool.id === 'none') throw configError(str(v, 'tool') ? `LiftOff does not know the tool '${str(v, 'tool')}'` : `no migration tool recognised in ${from}; name it with --tool`)
      if (str(v, 'tool') === undefined && seen.length > 1) throw configError(`${from} has files of ${seen.map((s) => toolById(s.tool)!.name).join(' and ')}; choose one with --tool`)
      const start = flag(v, 'new-start')
      if (!tool.keep && !start) throw configError(`the scripts of ${tool.name} cannot be kept: ${tool.why}. Take the new start: --new-start`)
      const contexts = Object.fromEntries(Object.entries(pairs('contexts')).map(([k, c]) => [k, c.split(',').map((x) => x.trim()).filter(Boolean)]))
      const plan = mv.readOld(tool.id, from, { engine: str(v, 'engine') === undefined ? undefined : engineById(str(v, 'engine')!).id, table: str(v, 'table'), changelog: str(v, 'changelog'), contexts, variables: pairs('variable') })
      if (!plan.engine) throw configError('no connection in the old settings tells which database engine it is; name it with --engine')
      if (start) Object.assign(plan, { scripts: [], not_carried: [], contexts: [], variables: [], placeholders: {} })
      if (!start && !plan.scripts.length) throw configError([`there are no scripts to keep in ${from}`, ...plan.not_carried.map((n) => `${n.what}: ${n.why}`), ...(plan.changelogs.length ? [`Choose a changelog with --changelog: ${plan.changelogs.join(', ')}`] : plan.notes)].join('\n'))
      const ask = plan.contexts.length > 0 && !Object.keys(contexts).length
      const lines = [
        ...plan.scripts.map((s) => `  ${s.from}  ->  ${s.name}${s.undo === undefined ? '' : ' and its undo script'}`),
        ...(plan.connections.length ? ['  environments:', ...plan.connections.map(shown).map((c) => `    ${c.name.padEnd(16)} ${c.role.padEnd(8)} ${c.url}`)] : []),
        ...plan.notes.map((n) => `  note: ${n}`),
        ...plan.not_carried.map((n) => `  not carried over: ${n.what}: ${n.why}`),
        ...(plan.variables.length ? [`  variables, give those that are one a value with --variable: ${plan.variables.join(', ')}`] : []),
        ...(ask ? [`  contexts: ${plan.contexts.join(', ')}. Say per environment which were used, with --contexts`] : []),
      ]
      const result = { ...plan, connections: plan.connections.map(shown) }
      if (flag(v, 'preview')) return [{ ...result, written: null }, [`${tool.name} in ${from} (nothing written):`, ...lines].join('\n')]
      if (ask) throw configError(`the changelog uses the contexts ${plan.contexts.join(', ')}. Say per environment which were used, e.g. --contexts prod=prod --contexts test=${plan.contexts[0]}`)
      const to = path.resolve(str(v, 'to')!)
      mv.createProject({ tool: tool.id, from, to, name: str(v, 'name') ?? path.basename(to), engine: plan.engine, environments: plan.connections, plan }, flag(v, 'use-folder'))
      if (start) mv.finish(to)
      const next = start
        ? 'Next: add your databases and a scratch database, then liftoff -e <environment> adopt'
        : 'Next: add your databases and a scratch database, then per database: liftoff -e <environment> import-history. It checks the scripts against the database, and records what ran there'
      return [{ ...result, written: to }, [`${tool.name} taken over from ${from} into ${to}`, ...lines, next].join('\n')]
    },
  },
  'import-history': {
    help: 'After import: check an environment against the scripts, and record what the old tool ran there. Runs none of them',
    options: {
      scratch: { type: 'string', help: 'Scratch environment to build the scripts on; it gets erased (default: the one with role scratch)', value: 'NAME' },
      'accept-differences': { type: 'boolean', help: 'Record also when the database differs from what its scripts build; the differences then show up as drift' },
      preview: { type: 'boolean', help: 'Only check and show, and record nothing' },
    },
    async run(ctx, v) {
      const cfg = load(ctx)
      const [name] = cfg.pick(ctx.env)
      const o = { scratch: str(v, 'scratch'), acceptDifferences: flag(v, 'accept-differences') }
      const r = await (flag(v, 'preview') ? mv.prove(cfg, name, o, log) : mv.record(cfg, name, o, log))
      const text = [
        `${flag(v, 'preview') ? 'Would record' : 'Recorded'} ${r.recorded.length} script(s) on ${r.environment}`,
        ...r.waiting.map((s) => `  waits for the next migrate: ${s}`),
        ...r.skipped.map((s) => `  was skipped there, and only runs with --out-of-order: ${s}`),
        ...r.unknown.map((s) => `  ran there, and has no script here: ${s}`),
        ...r.edited.map((s) => `  changed after it ran: ${s}`),
        ...r.differences.map((d) => `  ${d.kind === 'added' ? 'missing' : d.kind === 'removed' ? 'extra' : 'different'}: ${d.id}`),
        r.differences.length ? '' : '  the database is what its scripts build',
      ].filter(Boolean)
      return [r, text.join('\n')]
    },
  },
  'import-flyway-history': {
    help: "Copy an environment's Flyway history into LiftOff's history table, once",
    options: {
      table: { type: 'string', default: flyway.DEFAULT_TABLE, help: "Flyway's history table" },
      'accept-edited': { type: 'boolean', help: "Import even if applied scripts changed since they ran (stores the current files' checksums)" },
    },
    async run(ctx, v) {
      const r = await flyway.importHistory(load(ctx), ctx.env, str(v, 'table')!, flag(v, 'accept-edited'), log)
      const text = [
        `Imported ${r.imported} row(s) on ${r.environment}`,
        ...r.skipped.map((s) => `  skipped: ${s}`),
        ...r.edited.map((s) => `  accepted edit: ${s}`),
        ...r.attention.map((s) => `  needs attention: ${s}`),
      ]
      return [r, text.join('\n')]
    },
  },
  settings: {
    help: 'Show every project setting and environment as written in the files (passwords left out). With --save, apply changes read as JSON from stdin',
    options: {
      save: { type: 'boolean', help: 'Read {"project": {...}, "environments": [...], "remove": [...]} from stdin and save it; passwords go to the keychain or liftoff.user.toml' },
    },
    async run(ctx, v) {
      if (!flag(v, 'save')) {
        const s = readSettings(ctx.root)
        const text = [
          `${s.project.name} (${s.project.engine}, scripts in ${s.project.migrations}, schemas ${s.project.schemas.join(', ')})`,
          ...s.environments.map((e) => `${e.name.padEnd(16)} ${e.role.padEnd(8)} ${e.url}${e.shared ? '' : '   (this computer only)'}`),
        ]
        return [s, text.join('\n')]
      }
      // Passwords come in on stdin, never as arguments (other programs can read a process's arguments).
      let change: SettingsChange
      try {
        change = JSON.parse(fs.readFileSync(0, 'utf8')) as SettingsChange
      } catch (e) {
        throw new UsageError(`settings --save reads JSON from stdin: ${e instanceof Error ? e.message : String(e)}`)
      }
      const s = saveSettings(ctx.root, change)
      return [s, `Saved the settings of ${s.project.name}`]
    },
  },
  project: {
    help: 'Show the project and its environments: name, role and engine (no connection details)',
    async run(ctx) {
      const cfg = load(ctx)
      const list = [...cfg.environments].map(([name, e]) => ({ allow_clean: e.allow_clean, engine: engineOf(e.url), name, role: e.role }))
      const p = cfg.project
      const text = list.map((e) => `${e.name.padEnd(16)} ${e.role.padEnd(8)} ${e.engine}`).join('\n')
      const scripts = scan(cfg.migrationsDir())
      const hasScripts = scripts.some((s) => s.kind === 'versioned' || s.kind === 'baseline')
      const misnamed = misnamedNote(cfg.migrationsDir()) ?? null
      const notes = [versionNote(scripts), runner.encodingNoteFor(cfg, scripts)].filter((n): n is string => !!n)
      return [
        { engine: p.engine, environments: list, groups: Object.fromEntries(Object.keys(cfg.groups).map((g) => [g, cfg.groupMembers(g)])), migrations: p.migrations, name: p.name, schemas: p.schemas, has_scripts: hasScripts, notes, misnamed },
        [`${p.name} (${p.engine}, scripts in ${p.migrations})`, text, ...[...notes, misnamed].filter((n) => n).map((n) => `note: ${n}`)].filter(Boolean).join('\n'),
      ]
    },
  },
  'test-connection': {
    help: 'Check that an environment is reachable',
    aliases: ['testConnection'],
    async run(ctx) {
      const [name, env] = load(ctx).pick(ctx.env)
      const c = await open(name, env)
      try {
        if (c.notice) log('warn', c.notice)
        const s = await c.serverInfo()
        return [{ ...s, ...(c.notice && { warning: c.notice }) }, `Connected to ${name}: ${s.database} as ${s.user} (${c.engine} ${s.version})`]
      } finally {
        await c.close()
      }
    },
  },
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
  baseline: {
    help: 'Mark an existing database as already at a version, so older scripts never run there',
    options: {
      version: { type: 'string', default: '1', help: 'The version the database is at' },
      description: { type: 'string', default: 'baseline', help: 'A note for the history table' },
    },
    async run(ctx, v) {
      await runner.baseline(load(ctx), ctx.env, str(v, 'version')!, str(v, 'description')!, log)
      return [{ baseline: str(v, 'version') }, '']
    },
  },
  repair: {
    help: 'Remove failed runs, accept edited scripts, forget scripts whose files were deleted',
    async run(ctx) {
      return [await runner.repair(load(ctx), ctx.env, log), '']
    },
  },
  clean: {
    help: "Erase every object in the project's schemas (only where allow_clean = true, or a scratch database)",
    async run(ctx) {
      return [{ cleaned: await runner.clean(load(ctx), ctx.env, log) }, '']
    },
  },
  'mark-applied': {
    help: 'Record a pending script as applied without running it (the dev database it was written from)',
    positional: { name: 'SCRIPT', help: 'File name in the migrations folder, e.g. V3__add_customers.sql' },
    async run(ctx, _v, script) {
      if (!script) throw configError('name the script to record, e.g. liftoff mark-applied V3__add_customers.sql')
      await runner.markApplied(load(ctx), ctx.env, script, log)
      return [{ recorded: script }, '']
    },
  },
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
  ci: {
    help: 'Write a CI workflow that runs the migrations',
    options: {
      stage: { type: 'string', multiple: true, help: 'Environments to deploy to, in order (repeat the flag; required)' },
      platform: { type: 'string', default: 'github', help: 'Where it runs: github (GitHub Actions), azure (Azure Pipelines), gitlab (GitLab CI) or jenkins' },
      branch: { type: 'string', default: 'main', help: 'The branch whose pushes deploy' },
      'no-checks': { type: 'boolean', help: 'Leave out validate and the drift check' },
      model: { type: 'string', default: 'off', help: 'Pull requests and the schema model: off, check (fail when a model change has no migration script) or generate (write it and commit it to the pull request)' },
      'no-tests': { type: 'boolean', help: 'Pull requests do not run the unit tests (liftoff test); they do when the project has any' },
      'test-undo': { type: 'boolean', help: 'Pull requests also try the undo scripts they add (check --undo) on a throwaway database' },
      install: { type: 'string', default: ci.DEFAULT_INSTALL, help: 'Command that installs liftoff on the runner' },
      write: { type: 'boolean', help: 'Write the file where the platform looks for it: .github/workflows/liftoff.yml, azure-pipelines.yml, .gitlab-ci.yml or Jenkinsfile (otherwise print it)' },
      force: { type: 'boolean', help: 'Replace an existing workflow file' },
    },
    async run(ctx, v) {
      const cfg = load(ctx)
      const stages = (v.stage as string[] | undefined) ?? []
      if (!stages.length) throw configError('--stage is required: name the environments to deploy to, in order')
      const m = str(v, 'model')
      if (m !== 'off' && m !== 'check' && m !== 'generate') throw new UsageError(`--model must be off, check or generate, not '${m}'`)
      const platform = str(v, 'platform') as ci.Platform
      if (!Object.hasOwn(ci.PLATFORMS, platform)) throw new UsageError(`--platform must be ${Object.keys(ci.PLATFORMS).join(', ')}, not '${platform}'`)
      const o: ci.CiOptions = { stages, branch: str(v, 'branch')!, checks: !flag(v, 'no-checks'), install: str(v, 'install')!, model: m, undo: flag(v, 'test-undo'), platform, tests: flag(v, 'no-tests') ? [] : tests.testKinds(cfg) }
      const yaml = ci.workflow(cfg, o)
      const missing = ci.missingForTests(o)
      if (missing) log('warn', missing)
      if (flag(v, 'write')) {
        const written = ci.write(cfg, yaml, flag(v, 'force'), platform)
        return [{ written }, `Wrote ${written}`]
      }
      return [{ yaml }, yaml]
    },
  },
  'create-scratch': {
    help: 'Create an empty scratch database next to the dev database and save it as an environment',
    options: {
      from: { type: 'string', help: 'Dev environment (default: the first with role "dev")' },
      name: { type: 'string', default: 'scratch', help: 'Name for the new environment' },
    },
    async run(ctx, v) {
      const r = await diff.createScratch(load(ctx), str(v, 'from'), str(v, 'name')!)
      return [r, `Created database ${r.database} and saved it as environment '${r.environment}' (role scratch, private)`]
    },
  },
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
  renumber: {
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
  },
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
  mcp: {
    help: 'Serve the checks of this project to a coding assistant (Model Context Protocol, on stdin and stdout): info, validate, lint, check, diff and generate. Nothing it offers changes a database other than dev and scratch',
    async run(ctx) {
      await serveMcp(process.stdin, (line) => process.stdout.write(line), async (tool, args) => {
        const v: Values = Object.fromEntries(Object.entries({ ...args, ...tool.always }).map(([k, x]) => [k.replaceAll('_', '-'), x]))
        const command = COMMANDS[tool.command]
        for (const [k, o] of Object.entries(command.options ?? {})) v[k] = o.multiple && v[k] !== undefined ? [v[k] as string] : (v[k] ?? o.default)
        let cfg: Config | undefined
        try {
          cfg = load(ctx)
          const [, text] = await command.run({ ...ctx, env: args.environment as string | undefined }, v, undefined)
          return { text: withoutConnections(text || 'Done', cfg), failed: false }
        } catch (e) {
          const text = e instanceof Reported ? `${e.text}\n${e.error.message}` : e instanceof UsageError ? e.message : asLiftoffError(e).message
          return { text: withoutConnections(text, cfg), failed: true }
        }
      })
      return [null, '']
    },
  },
  generate: {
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

/** Takes connection details out of what a coding assistant gets to see: URLs, servers and passwords. */
function withoutConnections(text: string, cfg: Config | undefined): string {
  const secrets = [...(cfg?.environments.values() ?? [])].flatMap((e) => {
    const host = /^(?:jdbc:)?[a-z]+:(?:\w+:)?(?:\/\/|[^/@]*@\/?\/?)(?:[^@/]*@)?([^:/;,\\]+)/i.exec(redactUrl(e.url))?.[1]
    return [e.password ?? splitPassword(e.url).password, host]
  })
  // Longest first; short ones (localhost aside, a word such as "app") would take ordinary text apart.
  for (const s of secrets.filter((s): s is string => !!s && s.length > 3 && s !== 'localhost').sort((a, b) => b.length - a.length)) text = text.replaceAll(s, '(hidden)')
  return text.replace(/\b(?:jdbc:)?(?:postgres(?:ql)?|mysql|sqlserver|oracle):[^\s'"]+/gi, '(hidden)')
}

/** A failure whose report is the useful part: it goes to stdout like an answer, then the command fails with the error's exit code. */
class Reported extends Error {
  readonly error: LiftoffError
  readonly result: unknown
  readonly text: string
  constructor(error: LiftoffError, result: unknown, text: string) {
    super(error.message)
    this.error = error
    this.result = result
    this.text = text
  }
}

type GroupResult = { environment: string; ok: boolean; result?: unknown; error?: ReturnType<LiftoffError['report']> }

/** Runs a command on each environment of a group: in turn, or `--parallel` at the same time; stops at the first failure unless told to go on. */
async function runGroup(group: string, name: string, command: Command, ctx: Ctx, v: Values): Promise<Answer> {
  const parallel = Number(str(v, 'parallel') ?? 1)
  if (!Number.isInteger(parallel) || parallel < 1) throw new UsageError('--parallel must be a whole number, 1 or more')
  if (parallel > 1 && name === 'check') throw new UsageError('check uses the scratch database, so it does the environments of a group one at a time')
  if (flag(v, 'keep')) throw new UsageError('--keep works on one environment, not on a group')
  const members = load(ctx).groupMembers(group)
  const done = new Map<string, GroupResult & { text: string; failure?: LiftoffError }>()
  const waiting = [...members]
  let failed = false
  const work = async () => {
    for (let env = waiting.shift(); env !== undefined && !(failed && !flag(v, 'continue-on-error')); env = waiting.shift()) {
      const mine = { ...v }
      // A file per environment: report.html -> report-customer-a.html
      for (const o of ['report', 'sarif', 'fix-scripts']) {
        const file = str(v, o)
        if (file) mine[o] = o === 'fix-scripts' ? path.join(file, env) : path.join(path.dirname(file), `${path.parse(file).name}-${env}${path.extname(file)}`)
      }
      try {
        const [result, text] = await current.run(env, () => command.run({ ...ctx, env }, mine, undefined))
        done.set(env, { environment: env, ok: true, result, text })
      } catch (e) {
        if (e instanceof UsageError) throw e
        failed = true
        const failure = e instanceof Reported ? e.error : asLiftoffError(e)
        done.set(env, { environment: env, ok: false, ...(e instanceof Reported && { result: e.result }), error: failure.report(), failure, text: e instanceof Reported ? e.text : '' })
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(parallel, members.length) }, work))
  const list = members.flatMap((m) => done.get(m) ?? [])
  const bad = list.filter((r) => r.failure)
  const result = { group, environments: list.map(({ text: _, failure: __, ...r }) => r), not_run: members.filter((m) => !done.has(m)) }
  const width = Math.max(...members.map((m) => m.length)) + 2
  const text = [
    ...list.filter((r) => r.text).flatMap((r) => [`== ${r.environment} ==`, r.text, '']),
    ...members.map((m) => `${m.padEnd(width)}${!done.has(m) ? 'not run' : (done.get(m)!.failure ? `FAILED  ${done.get(m)!.failure!.message.split('\n')[0]}` : 'ok')}`),
  ].join('\n')
  if (!bad.length) return [result, text]
  const first = bad[0].failure!
  throw new Reported(new LiftoffError(first.code, first.exitCode, `${name} failed on ${bad.length} of ${members.length} environments: ${bad.map((r) => r.environment).join(', ')}`), result, text)
}

/** The changes from the dev database or from the schema model (--from), against the migrations. */
function compareFrom(cfg: Config, v: Values): Promise<diff.Comparison> {
  const from = str(v, 'from') ?? 'dev'
  if (from === 'model') return model.versusMigrations(cfg, str(v, 'scratch'), log)
  if (from !== 'dev') throw new UsageError(`--from must be dev or model, not '${from}'`)
  return diff.devVsMigrations(cfg, str(v, 'source'), str(v, 'scratch'), log)
}

class UsageError extends Error {}

function commandNamed(name: string): [string, Command] | undefined {
  if (COMMANDS[name]) return [name, COMMANDS[name]]
  return Object.entries(COMMANDS).find(([, c]) => c.aliases?.includes(name))
}

function optionLines(opts: Record<string, OptionSpec>): string[] {
  return Object.entries(opts).map(([name, o]) => {
    const head = `${o.short ? `-${o.short}, ` : '    '}--${name}${o.type === 'string' ? ` <${o.value ?? name.toUpperCase()}>` : ''}`
    return `  ${head.padEnd(34)} ${o.help}${o.default !== undefined ? ` [default: ${o.default}]` : ''}`
  })
}

const ROCKET = [
  '      /\\',
  '     |()|    LiftOff',
  '    /|  |\\',
  "      ''",
  '',
].join('\n')

function help(name?: string): string {
  if (name && COMMANDS[name]) {
    const c = COMMANDS[name]
    return [
      c.help,
      '',
      `Usage: liftoff ${name} [OPTIONS]${c.positional ? ` <${c.positional.name}>` : ''}`,
      ...(c.positional ? ['', 'Arguments:', `  <${c.positional.name}>  ${c.positional.help}`] : []),
      '',
      'Options:',
      ...optionLines({ ...c.options, ...GLOBAL, ...c.options }), // a command option wins over a global one of the same name
    ].join('\n')
  }
  return [
    ROCKET,
    'Database migrations: write them from your changes, run them everywhere.',
    '',
    'Usage: liftoff [OPTIONS] <COMMAND>',
    '',
    'Commands:',
    ...Object.entries(COMMANDS).map(([n, c]) => `  ${n.padEnd(22)} ${c.help.split('. ')[0]}`),
    '',
    'Options:',
    ...optionLines(GLOBAL),
    '',
    'Flyway-style options (-url=…, -user=…, -locations=filesystem:…, -schemas=…) are accepted too.',
  ].join('\n')
}

/** The command's name: the first argument that is neither an option nor an option's value. */
function findCommand(args: string[], options: Record<string, OptionSpec>): string | undefined {
  const takesValue = new Set(Object.entries(options).filter(([, o]) => o.type === 'string').flatMap(([n, o]) => [`--${n}`, ...(o.short ? [`-${o.short}`] : [])]))
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--') return args[i + 1]
    if (!a.startsWith('-')) return a
    if (takesValue.has(a)) i++
  }
  return undefined
}

async function main(argv: string[]): Promise<number> {
  // The VS Code panel's connection (host/serve.ts); not a command people type, so not in --help.
  if (argv[0] === 'ui-host') {
    await serve(process.stdin, (line) => process.stdout.write(line))
    return 0
  }
  let json = argv.includes('json') // good enough to format a usage error before parsing
  try {
    const { args, adhoc } = translate(argv)
    const name = findCommand(args, GLOBAL)
    const found = name ? commandNamed(name) : undefined
    if (name && !found) throw new UsageError(`unknown command '${name}'; run liftoff --help`)
    const spec = { ...GLOBAL, ...found?.[1].options } as ParseArgsConfig['options']
    const { values, positionals } = parseArgs({ args, options: spec, allowPositionals: true, strict: true })
    const v = values as Values
    json = v['output-type'] === 'json'
    if (v.version === true) { // baseline has its own --version (a string)
      process.stdout.write(`liftoff ${VERSION}\n`)
      return 0
    }
    if (v.help || !found) {
      process.stdout.write(`${help(found?.[0])}\n`)
      return found || v.help ? 0 : 2
    }
    const outputType = v['output-type']
    if (outputType !== 'text' && outputType !== 'json') throw new UsageError(`--output-type must be text or json, not '${outputType}'`)
    const [, command] = found
    const extra = positionals.slice(1)
    if (extra.length > (command.positional ? 1 : 0)) throw new UsageError(`unexpected argument '${extra.at(-1)}'`)
    const placeholders = ((v.placeholder as string[] | undefined) ?? []).map((p): [string, string] => {
      const i = p.indexOf('=')
      if (i <= 0) throw new UsageError(`${p}: use NAME=VALUE`)
      return [p.slice(0, i), p.slice(i + 1)]
    })
    if (v['lock-timeout'] !== undefined && !/^\d+$/.test(v['lock-timeout'] as string)) throw new UsageError('--lock-timeout must be a whole number of seconds')
    if (v['connect-timeout'] !== undefined && !/^\d+$/.test(v['connect-timeout'] as string)) throw new UsageError('--connect-timeout must be a whole number of seconds')
    if (v['connect-timeout'] !== undefined) connecting.seconds = Number(v['connect-timeout'])
    connecting.say = (m) => log('warn', m)
    const statementTimeout = v['statement-timeout'] === undefined ? undefined : parseSeconds(v['statement-timeout'] as string)
    if (v['statement-timeout'] !== undefined && !statementTimeout) throw new UsageError('--statement-timeout must be a time like 90s, 10m or 2h')
    const ctx: Ctx = {
      root: path.resolve(str(v, 'project-dir')!),
      env: str(v, 'environment') ?? (adhoc.url !== undefined ? 'default' : undefined),
      json,
      placeholders,
      lockTimeout: v['lock-timeout'] === undefined ? undefined : Number(v['lock-timeout']),
      statementTimeout,
      adhoc,
    }
    const group = command.options && 'parallel' in command.options && ctx.env !== undefined && adhoc.url === undefined && load(ctx).groups[ctx.env] ? ctx.env : undefined
    if (!group) for (const o of Object.keys(GROUP)) if (v[o] !== undefined) throw new UsageError(`--${o} goes with a group of environments ([groups.<name>] in ${PROJECT_FILE})`)
    const [result, text] = group ? await runGroup(group, found[0], command, ctx, v) : await command.run(ctx, v, extra[0])
    if (json) process.stdout.write(`${JSON.stringify({ ok: true, result })}\n`)
    else if (text) process.stdout.write(`${text}\n`)
    return 0
  } catch (e) {
    if (e instanceof Reported) {
      process.stdout.write(json ? `${JSON.stringify({ ok: false, result: e.result, error: e.error.report() })}\n` : `${e.text}\n`)
      process.stderr.write(`error: ${e.error.message}\n`)
      return e.error.exitCode
    }
    // Usage mistakes: exit 2, like any command line.
    if (e instanceof UsageError || e instanceof FlywayArgError || (e as { code?: string }).code?.startsWith('ERR_PARSE_ARGS')) {
      process.stderr.write(`error: ${(e as Error).message}\n`)
      return 2
    }
    const err: LiftoffError = asLiftoffError(e)
    if (json) process.stdout.write(`${JSON.stringify({ ok: false, error: err.report() })}\n`)
    else process.stderr.write(`error: ${err.message}\n`)
    return err.exitCode
  }
}

// Node ends with exit code 0 when nothing is left to wait for, also when a command never got its answer.
let finished = false
process.on('exit', () => {
  if (finished) return
  process.stderr.write('error: LiftOff stopped before the command was finished; check the state with liftoff info\n')
  process.exitCode = 1
})
void main(process.argv.slice(2)).then((code) => {
  finished = true
  process.exitCode = code
})
