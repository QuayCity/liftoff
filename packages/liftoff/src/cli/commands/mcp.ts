// The project's checks for a coding assistant.

import { type Config, redactUrl, splitPassword } from '../../core/config.ts'
import { asLiftoffError } from '../../core/errors.ts'
import { serveMcp } from '../mcp.ts'
import { type Values, type Command, load, Reported, UsageError } from '../command.ts'

/** `commands`: every command, also this one, so asked for when it runs. */
export const mcp = (commands: () => Record<string, Command>): Command => ({
  help: 'Serve the checks of this project to a coding assistant (Model Context Protocol, on stdin and stdout): info, validate, lint, check, diff and generate. Nothing it offers changes a database other than dev and scratch',
  async run(ctx) {
    await serveMcp(process.stdin, (line) => process.stdout.write(line), async (tool, args) => {
      const v: Values = Object.fromEntries(Object.entries({ ...args, ...tool.always }).map(([k, x]) => [k.replaceAll('_', '-'), x]))
      const command = commands()[tool.command]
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
})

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
