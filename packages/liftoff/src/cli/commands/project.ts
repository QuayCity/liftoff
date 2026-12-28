// Commands for the project itself: starting one, moving one here, its settings.

import * as fs from 'node:fs'
import * as path from 'node:path'
import { init, PROJECT_FILE, readSettings, saveSettings, type Role, type SettingsChange } from '../../core/config.ts'
import { engineById, engineOf, open } from '../../core/db.ts'
import { misnamedNote, scan, versionNote } from '../../core/migration.ts'
import { configError } from '../../core/errors.ts'
import * as flyway from '../../core/flyway.ts'
import { checkFolder } from '../../core/folder.ts'
import * as mv from '../../core/move.ts'
import { shown } from '../../core/oldtools.ts'
import { recognise, toolById, TOOLS } from '../../core/tools.ts'
import * as runner from '../../core/runner.ts'
import { createSample } from '../../core/sample.ts'
import { type Command, log, str, flag, load, UsageError } from '../command.ts'

export const project: Record<string, Command> = {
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
          `Next, per database: liftoff -e <environment> import-flyway-history --table ${r.flyway_table}`,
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
        `Next: liftoff -e ${r.environment} check --drift, to see whether the database is what its scripts build`,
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
}
