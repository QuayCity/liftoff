// `liftoff mcp`: the project's own checks as tools for a coding assistant (Model Context Protocol,
// JSON-RPC over stdin and stdout, a line per message). Every tool is a command of the CLI; none of
// them changes a database other than dev and scratch, and no answer has a connection's details.

import * as readline from 'node:readline'
import { VERSION } from '../core/version.ts'

type Property = { type: 'string' | 'boolean'; description: string; enum?: string[] }
/** `command`: the CLI command it runs; a property is the option of the same name (_ for -). `always`: options the assistant does not choose. */
export type Tool = { command: string; description: string; readOnly: boolean; properties: Record<string, Property>; required?: string[]; always?: Record<string, boolean> }

const environment: Property = { type: 'string', description: 'The name of an environment, as the tool project lists them' }
const from: Property = { type: 'string', enum: ['dev', 'model'], description: 'Where the changes are: dev (the dev database, the default) or model (the schema-model folder)' }
const flag = (description: string): Property => ({ type: 'boolean', description })

export const TOOLS: Record<string, Tool> = {
  project: { command: 'project', readOnly: true, description: 'The project: its engine, where the migration scripts are, and its environments with their role (dev, scratch, test, prod). Start here.', properties: {} },
  info: { command: 'info', readOnly: true, description: 'Every migration script and its state on an environment: applied, pending, failed, edited after it ran.', properties: { environment }, required: ['environment'] },
  validate: { command: 'validate', readOnly: true, description: 'Whether the scripts still match what ran on an environment.', properties: { environment }, required: ['environment'] },
  lint: { command: 'lint', readOnly: true, description: "The project's rules on the migration scripts: data loss, locks, missing keys, naming. Run it after writing a script.", properties: { script: { type: 'string', description: 'Only this script (file name)' }, since: { type: 'string', description: 'Only scripts that are not on this git branch yet, e.g. origin/main' } } },
  check: {
    command: 'check', readOnly: false, required: ['environment'],
    description: 'What deploying to an environment would do, without doing it: drift, the changes the pending scripts make, their SQL, the rules. Rebuilds the scratch database. Without any of the flags it does all four.',
    properties: { environment, drift: flag('Changes made to the environment outside the scripts'), changes: flag('What the pending scripts change'), dry_run: flag('The SQL that would run'), rules: flag('The rules on the pending scripts'), undo: flag('Whether the undo scripts work') },
  },
  test: {
    command: 'test', readOnly: false, always: { no_dotnet: true },
    description: 'Rebuilds the scratch database and runs the unit tests of the tests folder on it. The .NET test projects are left out: they run any code, so a person runs those.',
    properties: { class: { type: 'string', description: 'Only this test class (* and ? may be in it)' }, test: { type: 'string', description: 'Only this test (* and ? may be in it)' }, path: { type: 'string', description: 'Only the tests in this file or folder' } },
  },
  diff: { command: 'diff', readOnly: false, description: 'The changes that no migration script makes yet. Rebuilds the scratch database.', properties: { from } },
  generate: {
    command: 'generate', readOnly: false, required: ['description'],
    description: 'Writes the next migration script from those changes, for a person to review. Rebuilds the scratch database.',
    properties: { description: { type: 'string', description: 'What the script does, in a few words; becomes part of the file name' }, from, undo: flag('Also write the undo script'), dry_run: flag('Show the script without writing it'), skip_destructive: flag('Leave out changes that may lose data'), record_on_dev: flag('Record the script as applied on the dev database, which has the change already') },
  },
}

/** Versions of the protocol this speaks (the parts used here are the same in all of them). */
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']

type Message = { id?: string | number | null; method?: string; params?: Record<string, unknown> }
export type Outcome = { text: string; failed: boolean }

/** Why the arguments of a tool are not right; undefined when they are. */
function wrong(tool: Tool, args: Record<string, unknown>): string | undefined {
  for (const [k, v] of Object.entries(args)) {
    const p = tool.properties[k]
    if (!p) return `there is no argument '${k}'; use ${Object.keys(tool.properties).join(', ') || 'none'}`
    if (typeof v !== p.type || (p.enum && !p.enum.includes(v as string))) return `${k} must be ${p.enum?.join(' or ') ?? (p.type === 'boolean' ? 'true or false' : 'text')}`
  }
  return tool.required?.filter((k) => !args[k]).map((k) => `${k} is required`)[0]
}

/** Answers until the input ends. `call` runs a tool; two never run at the same time, since they share the scratch database. */
export async function serveMcp(input: NodeJS.ReadableStream, write: (line: string) => void, call: (tool: Tool, args: Record<string, string | boolean>) => Promise<Outcome>): Promise<void> {
  const answer = (id: Message['id'], body: object) => write(`${JSON.stringify({ jsonrpc: '2.0', id: id ?? null, ...body })}\n`)
  const refuse = (id: Message['id'], code: number, message: string) => answer(id, { error: { code, message } })
  let turn = Promise.resolve()
  for await (const line of readline.createInterface({ input })) {
    if (!line.trim()) continue
    let m: Message
    try {
      m = JSON.parse(line) as Message
    } catch {
      refuse(null, -32700, 'not JSON')
      continue
    }
    if (typeof m !== 'object' || m === null || typeof m.method !== 'string') {
      refuse(null, -32600, 'not a request')
      continue
    }
    const { id, params = {} } = m
    if (id === undefined) continue // a notification
    if (m.method === 'initialize') {
      const wanted = String(params.protocolVersion)
      answer(id, { result: { protocolVersion: PROTOCOLS.includes(wanted) ? wanted : PROTOCOLS[0], capabilities: { tools: {} }, serverInfo: { name: 'liftoff', version: VERSION }, instructions: 'Database migrations of this project. Write changes as migration scripts, never edit a script that has run, and run lint and check on what you wrote. A person deploys.' } })
    } else if (m.method === 'ping') answer(id, { result: {} })
    else if (m.method === 'tools/list') {
      answer(id, { result: { tools: Object.entries(TOOLS).map(([name, t]) => ({ name, description: t.description, inputSchema: { type: 'object', properties: t.properties, required: t.required ?? [], additionalProperties: false }, annotations: { readOnlyHint: t.readOnly, destructiveHint: false, openWorldHint: false } })) } })
    } else if (m.method === 'tools/call') {
      const tool = Object.hasOwn(TOOLS, String(params.name)) ? TOOLS[String(params.name)] : undefined
      const args = (params.arguments ?? {}) as Record<string, string | boolean>
      const why = tool ? wrong(tool, args) : `there is no tool '${String(params.name)}'`
      if (!tool || why) refuse(id, -32602, why!)
      else turn = turn.then(async () => {
        const r = await call(tool, args)
        answer(id, { result: { content: [{ type: 'text', text: r.text }], isError: r.failed } })
      })
    } else refuse(id, -32601, `there is no method '${m.method}'`)
  }
  await turn
}
