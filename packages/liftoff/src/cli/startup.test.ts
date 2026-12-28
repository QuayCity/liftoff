import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import * as path from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

// The drivers take most of a second to load: only the engine that connects loads its own.
test('starting the command line loads no database driver', () => {
  const main = pathToFileURL(path.join(import.meta.dirname, 'main.ts')).href
  const code = `import { registerHooks } from 'node:module'
    registerHooks({ resolve(s, c, next) { const r = next(s, c); const p = /node_modules\\/((?:@[^/]+\\/)?[^/]+)/.exec(r.url); if (p) console.log('package ' + p[1]); return r } })
    process.argv = ['node', 'liftoff', '--version']
    await import(${JSON.stringify(main)})`
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' })
  assert.match(out, /^liftoff \d/m)
  assert.deepEqual([...new Set(out.match(/(?<=^package ).+/gm))], ['smol-toml'])
})
