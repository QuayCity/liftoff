#!/usr/bin/env node
// The `liftoff` command line: a thin layer over the core. The CI contract (architecture.md): with
// --output-type json, one JSON object per command on stdout; progress on stderr; stable exit
// codes; never prompts.

import * as path from 'node:path'
import { parseArgs, type ParseArgsConfig } from 'node:util'
import { PROJECT_FILE } from '../core/config.ts'
import { connecting } from '../core/db.ts'
import { parseSeconds } from '../core/migration.ts'
import { asLiftoffError, type LiftoffError } from '../core/errors.ts'
import { VERSION } from '../core/version.ts'
import { FlywayArgError, translate } from './flyway-args.ts'
import { serve } from '../host/serve.ts'
import { type OptionSpec, type Values, type Ctx, type Command, log, GROUP, str, load, Reported, UsageError } from './command.ts'
import { runGroup } from './group.ts'
import { project } from './commands/project.ts'
import { run } from './commands/run.ts'
import { check } from './commands/check.ts'
import { history } from './commands/history.ts'
import { scripts, renumber, generate } from './commands/scripts.ts'
import { pipeline } from './commands/pipeline.ts'
import { comparing, differences } from './commands/compare.ts'
import { mcp } from './commands/mcp.ts'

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

/** In the order that --help shows them. */
const COMMANDS: Record<string, Command> = {
  ...project,
  ...run,
  ...check,
  ...history,
  ...scripts,
  ...pipeline,
  ...comparing,
  renumber,
  ...differences,
  mcp: mcp(() => COMMANDS),
  generate,
}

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
