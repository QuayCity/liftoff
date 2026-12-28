// The commands behind the LiftOff screens (the desktop app, and the VS Code panel through
// `liftoff ui-host`): each maps to one core function and returns the same JSON shape as
// `liftoff --output-type json`. The screens call them through src/api.ts.

import * as fs from 'node:fs'
import * as path from 'node:path'
import * as activity from '../core/activity.ts'
import * as checks from '../core/checks.ts'
import * as ci from '../core/ci.ts'
import * as compare from '../core/compare.ts'
import { DataSession } from '../core/datacompare.ts'
import { rebaseline } from '../core/rebaseline.ts'
import { adopt } from '../core/adopt.ts'
import { Config, init, interpolate, orderEnvironments, PROJECT_FILE, readSettings, redactUrl, saveProject, saveRules, saveSettings, serverOf, type Environment, type Project, type Role } from '../core/config.ts'
import { open } from '../core/db.ts'
import * as diff from '../core/diff.ts'
import { configError, LiftoffError } from '../core/errors.ts'
import * as flyway from '../core/flyway.ts'
import * as git from '../core/git.ts'
import { finish, readMove } from '../core/move.ts'
import { recognise, toolById } from '../core/tools.ts'
import { create, moveCommands } from './move.ts'
import { misnamedNote, scan, versionNote } from '../core/migration.ts'
import * as model from '../core/model.ts'
import * as tests from '../core/tests.ts'
import * as rules from '../core/rules.ts'
import * as runner from '../core/runner.ts'
import { createSample } from '../core/sample.ts'

/** What a command gets besides its arguments. */
export type Host = {
  /** where recent.json lives */
  configDir: string
  /** sends a progress line to the window */
  log: runner.Log
}

export type Args = Record<string, unknown>


/**
 * A project as the screens see it: no passwords. Environments are shown as written in the files
 * (`${env.X}` kept), so editing one and saving it back keeps what was there.
 */
function view(cfg: Config) {
  const written = new Map(readSettings(cfg.root).environments.map((e) => [e.name, e]))
  const scripts = scan(cfg.migrationsDir())
  return {
    /** any versioned or baseline script yet (without: an existing database can be adopted) */
    has_scripts: scripts.some((x) => x.kind === 'versioned' || x.kind === 'baseline'),
    /** e.g. the numbering nearing 9999 */
    notes: [versionNote(scripts), runner.encodingNoteFor(cfg, scripts)].filter((n): n is string => !!n),
    /** SQL files in the migrations folder that never run, by their names */
    misnamed: misnamedNote(cfg.migrationsDir()) ?? null,
    /** taken over from another tool, with databases that may not be recorded yet */
    moving: moving(cfg.root),
    root: cfg.root,
    name: cfg.project.name,
    engine: cfg.project.engine,
    schemas: cfg.project.schemas,
    migrations: cfg.project.migrations,
    history_table: cfg.project.history_table,
    filters: cfg.project.filters,
    lock: cfg.project.lock,
    environments: [...cfg.environments].map(([name, e]) => {
      const w = written.get(name)
      // Not in the files: the environment comes from LIFTOFF_ENV_<NAME>_* variables only.
      if (!w) return { name, role: e.role, url: redactUrl(e.url), user: e.user ?? null, has_password: (e.password ?? e.password_command) !== undefined || redactUrl(e.url) !== e.url, allow_clean: e.allow_clean, shared: false }
      return { name, role: w.role, url: w.url, user: w.user, has_password: w.has_password, allow_clean: w.allow_clean, shared: w.shared }
    }),
  }
}

function moving(root: string) {
  const m = readMove(root)
  return m ? { tool: m.tool, name: toolById(m.tool)!.name } : null
}

const load = (p: unknown) => Config.load(String(p))

const dataSessions = new Map<string, DataSession>()
let dataIds = 0
const dataSession = (a: Args) => {
  const d = dataSessions.get(String(a.id))
  if (!d) throw new LiftoffError('LIFTOFF_CONFIG', 2, 'that comparison is closed; compare again')
  return d
}
async function closeData(): Promise<void> {
  await Promise.allSettled([...dataSessions.values()].map((d) => d.close()))
  dataSessions.clear()
}
const s = (a: Args, k: string) => a[k] as string
const b = (a: Args, k: string) => a[k] === true

/* ---------- recent projects: one JSON file in the app's config folder ---------- */

type Recent = { name: string; path: string; exists: boolean }

const recentFile = (h: Host) => path.join(h.configDir, 'recent.json')

function readRecent(h: Host): Recent[] {
  try {
    return JSON.parse(fs.readFileSync(recentFile(h), 'utf8')) as Recent[]
  } catch {
    return []
  }
}

function writeRecent(h: Host, list: Recent[]): void {
  fs.mkdirSync(h.configDir, { recursive: true })
  fs.writeFileSync(recentFile(h), JSON.stringify(list, null, 2))
}

function remember(h: Host, name: string, root: string): void {
  writeRecent(h, [{ name, path: root, exists: true }, ...readRecent(h).filter((r) => r.path !== root)].slice(0, 10))
}

/** The environment as typed in the connection dialog. */
function envFromInput(e: Record<string, unknown>): Environment {
  const blank = (v: unknown) => (typeof v === 'string' && v.trim() ? v : undefined)
  return { url: String(e.url).trim(), user: blank(e.user), password: blank(e.password), role: e.role as Role, allow_clean: e.allow_clean === true, placeholders: {} }
}

/**
 * What the dialog's Test connects to. Editing a saved environment: an unchanged URL is the saved
 * one (with its password and variables), and an empty password field means the saved password, when
 * the URL still names the server it was entered for.
 */
function draftToTest(root: string, name: string | undefined, typed: Environment): Environment {
  const env = { ...typed }
  if (name) {
    const cfg = Config.load(root)
    const saved = cfg.environments.get(name)
    const written = readSettings(root).environments.find((e) => e.name === name)
    if (saved && written && env.url === written.url) env.url = saved.url
    env.url = interpolate(env.url)
    if (saved && env.password === undefined) {
      if (serverOf(env.url) === serverOf(saved.url)) Object.assign(env, { password: saved.password, password_command: saved.password_command, savedFor: saved.savedFor })
      else if (saved.password !== undefined) env.savedFor = serverOf(saved.url)
    }
  }
  env.url = interpolate(env.url)
  if (env.user !== undefined) env.user = interpolate(env.user)
  return env
}

async function serverInfo(name: string, env: Environment) {
  const c = await open(name, env)
  try {
    return { ...(await c.serverInfo()), ...(c.notice && { warning: c.notice }) }
  } finally {
    await c.close()
  }
}

function rulesView(cfg: Config) {
  const eff = rules.effective(cfg.rules)
  return {
    builtin: Object.entries(rules.RULES).map(([id, r]) => ({ id, help: r.help, engine: r.engine ?? null, default: r.severity, needs_pattern: !!r.needsPattern, sized: !!r.sized, min_rows: eff[id].min_rows ?? null, severity: eff[id].severity, pattern: eff[id].pattern ?? null })),
    custom: cfg.rules.custom,
  }
}


export const commands: Record<string, (a: Args, h: Host) => unknown> = {
  recent_projects: (_a, h) => readRecent(h).map((r) => ({ ...r, exists: fs.existsSync(path.join(r.path, PROJECT_FILE)) })),
  /** S01: the sample project, in a new liftoff-sample folder inside the chosen one. */
  sample_create: (a, h) => commands.project_open({ path: createSample(path.join(s(a, 'folder'), 'liftoff-sample')) }, h),
  recent_forget: (a, h) => writeRecent(h, readRecent(h).filter((r) => r.path !== a.path)),

  /* F01: projects and environments */
  project_init: (a, h) => {
    init(s(a, 'path'), s(a, 'name'), s(a, 'engine'))
    return commands.project_open(a, h)
  },
  project_open: (a, h) => {
    const root = s(a, 'path')
    const [other] = fs.existsSync(path.join(root, PROJECT_FILE)) ? [] : recognise(root)
    // The screens offer to move the project for this code.
    if (other) throw new LiftoffError('LIFTOFF_OTHER_TOOL', 2, `This folder has a ${toolById(other.tool)!.name} project. LiftOff can take it over, in a new folder.`)
    const cfg = load(root)
    remember(h, cfg.project.name, cfg.root)
    return view(cfg)
  },
  /* moving from another tool */
  ...moveCommands,
  move_create: async (a, h) => commands.project_open({ path: await create(a) }, h),
  move_finish: (a) => {
    finish(s(a, 'path'))
    return view(load(a.path))
  },
  history_import: (a, h) => flyway.importHistory(load(a.path), s(a, 'env'), s(a, 'table'), b(a, 'acceptEdited'), h.log),
  env_save: (a) => {
    const root = s(a, 'path')
    const env = envFromInput(a.env as Record<string, unknown>)
    // As in the VS Code settings: an unchanged URL keeps what is written (variables, a password in
    // it); no password typed keeps the stored one; the environment's placeholders stay.
    saveSettings(root, { environments: [{ name: s(a, 'name'), url: env.url, user: env.user ?? null, password: env.password, role: env.role, allow_clean: env.allow_clean, shared: b(a, 'shared') }] })
    return view(load(root))
  },
  env_order: (a) => {
    const root = s(a, 'path')
    if (!Array.isArray(a.names) || !a.names.every((n) => typeof n === 'string')) throw configError('names must be a list of environment names')
    orderEnvironments(root, a.names as string[])
    return view(load(root))
  },
  env_test: (a) => {
    const cfg = load(a.path)
    return serverInfo(s(a, 'name'), cfg.env(s(a, 'name')))
  },
  /** Tests the connection dialog's values before anything is saved. */
  env_test_draft: (a) => {
    const name = a.name === undefined ? undefined : s(a, 'name')
    return serverInfo(name ?? 'new environment', a.path === undefined ? envFromInput(a.env as Record<string, unknown>) : draftToTest(s(a, 'path'), name, envFromInput(a.env as Record<string, unknown>)))
  },

  /* F04: run */
  migrations_info: (a) => runner.info(load(a.path), s(a, 'env')),
  overview: (a) => activity.overview(load(a.path)),
  migrate: (a, h) => runner.migrate(load(a.path), s(a, 'env'), { outOfOrder: b(a, 'outOfOrder'), allowNonEmpty: b(a, 'allowNonEmpty'), only: a.only as string[] | undefined, acceptDifferences: b(a, 'acceptDifferences') }, h.log),
  /** A project without scripts starts from this database: B0001, checked, recorded there. */
  adopt: (a, h) => adopt(load(a.path), s(a, 'env'), undefined, undefined, h.log),
  validate: (a, h) => runner.validateEnv(load(a.path), s(a, 'env'), h.log),
  baseline: (a, h) => runner.baseline(load(a.path), s(a, 'env'), s(a, 'version'), s(a, 'description'), h.log),
  repair: (a, h) => runner.repair(load(a.path), s(a, 'env'), h.log),
  clean: (a, h) => runner.clean(load(a.path), s(a, 'env'), h.log),
  mark_applied: (a, h) => runner.markApplied(load(a.path), s(a, 'env'), s(a, 'script'), h.log),

  /* F03: changes */
  changes_diff: (a, h) => {
    const cfg = load(a.path)
    return diff.devVsMigrations(cfg, undefined, undefined, h.log)
  },
  migration_generate: (a) => {
    const cfg = load(a.path)
    return diff.generate(cfg, a.changes as diff.Comparison['changes'], s(a, 'description'), b(a, 'withUndo'))
  },
  undo: (a, h) => {
    const cfg = load(a.path)
    return runner.undo(cfg, s(a, 'env'), h.log)
  },
  check: (a, h) => {
    const cfg = load(a.path)
    return checks.check(cfg, s(a, 'env'), undefined, { drift: b(a, 'drift'), changes: b(a, 'changes'), dryRun: b(a, 'dryRun'), rules: b(a, 'rules'), undo: b(a, 'undo') }, h.log)
  },
  /** Drift: the script that reverts it, for the user to save; or a migration that keeps it, written and recorded. */
  drift_revert: (a) => diff.driftFix(load(a.path), s(a, 'env'), a.changes as diff.Comparison['changes']).revert,
  drift_keep: (a, h) => diff.keepDrift(load(a.path), s(a, 'env'), a.changes as diff.Comparison['changes'], h.log),
  migration_save: (a) => diff.save(load(a.path), s(a, 'fileName'), s(a, 'sql')),
  /** After a migration from Compare: recorded on dev when dev already has it (diff.recordWhereAlreadyThere). */
  migration_record_where_there: (a, h) => {
    if (!Array.isArray(a.changed) || !a.changed.every((x) => typeof x === 'string')) throw configError('changed must be a list of object ids')
    return diff.recordWhereAlreadyThere(load(a.path), s(a, 'script'), a.changed as string[], {}, h.log)
  },

  /* Compare: any two sides (an environment, a URL, model, migrations, snapshot:<file>) */
  compare_run: (a, h) => compare.compare(load(a.path), compare.parseSide(s(a, 'source')), compare.parseSide(s(a, 'target')), undefined, h.log),
  compare_script: (a) => compare.syncScript({ source: s(a, 'sourceLabel'), target: s(a, 'targetLabel') }, a.changes as diff.Comparison['changes']),
  compare_apply: (a, h) => compare.apply(load(a.path), compare.parseSide(s(a, 'target')), s(a, 'script'), h.log),
  snapshot_save: (a, h) => compare.snapshot(load(a.path), compare.parseSide(s(a, 'of')), s(a, 'file'), undefined, h.log),
  /* Data compare: one open comparison at a time, kept here so its rows can be paged */
  data_open: async (a, h) => {
    await closeData()
    const session = await DataSession.open(load(a.path), compare.parseSide(s(a, 'source')), compare.parseSide(s(a, 'target')), undefined, h.log)
    const id = String(++dataIds)
    dataSessions.set(id, session)
    return { id, ...session.result }
  },
  data_page: (a) => dataSession(a).page(s(a, 'table'), s(a, 'kind') as 'different', Number(a.offset), Number(a.limit)),
  /** Writes the sync script, as it is made, to the file the user picked. */
  data_script: async (a) => {
    const fd = fs.openSync(s(a, 'file'), 'w')
    try {
      for await (const chunk of dataSession(a).script(a.tables as string[], a.what as Record<string, boolean>)) fs.writeSync(fd, chunk)
    } finally {
      fs.closeSync(fd)
    }
    return s(a, 'file')
  },
  data_apply: (a, h) => dataSession(a).apply(a.tables as string[], a.what as Record<string, boolean>, h.log),
  data_close: () => closeData(),
  /** Writes text to a file the user picked in a save dialog (the sync script). */
  text_save: (a) => fs.writeFileSync(s(a, 'file'), s(a, 'text')),

  /* S09: scripts */
  scripts_list: (a) =>
    scan(load(a.path).migrationsDir()).map((x) => ({ kind: x.kind, version: x.version?.text ?? null, description: x.description, file_name: x.fileName, sql: x.sql })),
  script_add: (a) => diff.add(load(a.path), b(a, 'repeatable'), s(a, 'description'), s(a, 'sql')),
  capture: (a) => {
    const cfg = load(a.path)
    return diff.capture(cfg, s(a, 'env'), s(a, 'description'), b(a, 'asBaseline'))
  },
  /** Writes the B script and checks it builds the same schema; returns its file name. */
  squash: async (a, h) => {
    const cfg = load(a.path)
    return (await diff.squash(cfg, s(a, 'upTo'), s(a, 'description'), undefined, false, h.log)).generated.file_name
  },
  /** One baseline script replaces the scripts up to a version; they are deleted (git keeps them) or archived. */
  rebaseline: (a, h) => rebaseline(load(a.path), { upTo: a.restart ? undefined : s(a, 'upTo'), description: s(a, 'description'), archive: a.archive ? s(a, 'archive') : undefined, restart: b(a, 'restart') }, h.log),
  /** Writes the HTML report of a check to the file the user picked. */
  report_save: (a) => fs.writeFileSync(s(a, 'file'), checks.reportHtml(a.report as checks.CheckReport, load(a.path).project.name, new Date().toISOString())),
  scratch_create: async (a) => {
    await diff.createScratch(load(a.path), undefined, 'scratch')
    return view(load(a.path))
  },

  /* S14: git */
  git_status: (a) => git.status(s(a, 'path')),
  git_diff: (a) => git.diff(s(a, 'path'), s(a, 'file')),
  git_commit: (a) => git.commit(s(a, 'path'), a.files as string[], s(a, 'message')),
  git_push: (a) => git.push(s(a, 'path')),
  git_pull: (a) => git.pull(s(a, 'path')),

  /* S05 schema model, S15/S16 settings, S17 CI */
  model_status: (a) => {
    const cfg = load(a.path)
    return model.status(cfg, undefined)
  },
  model_save: (a) => {
    const cfg = load(a.path)
    return model.save(cfg, a.changes as model.ModelChange[])
  },
  model_files: (a) => {
    const cfg = load(a.path)
    return model.listFiles(cfg)
  },
  /** S20: the commits that changed one schema-model file (path relative to schema-model/). */
  object_history: (a) => git.history(s(a, 'path'), `${model.FOLDER}/${s(a, 'file')}`),
  /** The file at a commit (its path as that commit has it, relative to the repository). */
  object_at: (a) => git.showAt(s(a, 'path'), s(a, 'sha'), s(a, 'file')),
  project_save: (a) => {
    const root = s(a, 'path')
    // Placeholders are edited in liftoff.toml, not on this screen; keep them.
    const project = { ...(a.project as Project), placeholders: load(root).project.placeholders }
    saveProject(root, project)
    return view(load(root))
  },
  /* Rules: every rule with its severity in this project, the custom ones, and checking the scripts */
  rules_get: (a) => rulesView(load(a.path)),
  rules_save: (a) => {
    saveRules(s(a, 'path'), a.rules as rules.RulesConfig)
    return rulesView(load(a.path))
  },
  lint: (a) => rules.lint(load(a.path)),
  /* Unit tests (liftoff test): the files, a run, and an example to start from */
  tests_files: (a) => {
    const cfg = load(a.path)
    return { folder: cfg.test.folder, kinds: tests.kindsFor(cfg.project.engine), files: tests.scanTests(cfg).map((f) => ({ file: f.file, kind: f.kind })) }
  },
  tests_run: (a, h) => tests.run(load(a.path), { class: a.class as string | undefined, test: a.test as string | undefined, ...(b(a, 'withoutDotnet') && { kinds: ['sql', 'tsqlt', 'pgtap', 'utplsql'] }) }, h.log),
  tests_prepare: (a, h) => tests.prepareServer(load(a.path), {}, h.log),
  tests_new: (a) => tests.newTest(load(a.path), s(a, 'kind')),
  ci_workflow: (a) => {
    const cfg = load(a.path)
    return ci.workflow(cfg, { ...(a.options as ci.CiOptions), tests: tests.testKinds(cfg) })
  },
  ci_write: (a) => ci.write(load(a.path), s(a, 'yaml'), b(a, 'overwrite'), a.platform as ci.Platform),

}
