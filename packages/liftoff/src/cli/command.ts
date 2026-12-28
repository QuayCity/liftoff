// What the commands share: their shape, the messages, and the project with the overrides of the command line.

import { AsyncLocalStorage } from 'node:async_hooks'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { Config, defaultSchemas, PROJECT_FILE, type Environment } from '../core/config.ts'
import { ENGINES, engineForUrl } from '../core/db.ts'
import { configError, type LiftoffError } from '../core/errors.ts'
import * as flyway from '../core/flyway.ts'
import type * as runner from '../core/runner.ts'
import type { Adhoc } from './flyway-args.ts'

export type OptionSpec = { type: 'string' | 'boolean'; short?: string; multiple?: boolean; default?: string; help: string; value?: string }
export type Values = Record<string, string | boolean | string[] | undefined>

export type Ctx = {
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
export type Answer = [result: unknown, text: string]

export type Command = {
  help: string
  aliases?: string[]
  options?: Record<string, OptionSpec>
  positional?: { name: string; help: string }
  run(ctx: Ctx, v: Values, positional: string | undefined): Promise<Answer>
}

/** The environment a line is about, when a group runs. */
export const current = new AsyncLocalStorage<string>()
export const log: runner.Log = (level, msg) => {
  const of = current.getStore()
  process.stderr.write(`${of ? `[${of}] ` : ''}${level === 'warn' ? 'warning: ' : ''}${msg}\n`)
}

/** Commands that also take a group (`[groups.<name>]`) after -e. */
export const GROUP: Record<string, OptionSpec> = {
  parallel: { type: 'string', help: 'With a group of environments: how many at the same time [default: 1]', value: 'N' },
  'continue-on-error': { type: 'boolean', help: 'With a group of environments: go on with the others when one fails' },
}

export const str = (v: Values, k: string) => v[k] as string | undefined
export const flag = (v: Values, k: string) => v[k] === true

export const kindOf = (c: { kind: string }) => c.kind.padEnd(8)

/** liftoff.toml with Flyway-style overrides. With `-url` and no liftoff.toml, a project is made up on the spot, as the Flyway CLI works without a config file. */
export function load(ctx: Ctx): Config {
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

/** A failure whose report is the useful part: it goes to stdout like an answer, then the command fails with the error's exit code. */
export class Reported extends Error {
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

export class UsageError extends Error {}
