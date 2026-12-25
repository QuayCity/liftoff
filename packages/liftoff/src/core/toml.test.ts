import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parse } from 'smol-toml'
import { edited } from './toml.ts'

const TEXT = `# Our shop
[project]
name = "shop" # shown in the app
schemas = [
  "public", # the default
  "sales",
]

# Leave the audit tables out
[[project.filters]]
action = "exclude"
pattern = "audit_*"

# --- databases ---

# Everyone's own copy
[environments.dev]
url = "postgres://localhost/dev"   # no password here
role = "dev"

# Ask Kim before touching this one
[environments.prod]
url = "postgres://db/prod"
role = "prod"
`
type T = Record<string, any>
const change = (f: (t: T) => void, text = TEXT) => {
  const t = parse(text) as T
  f(t)
  const out = edited(text, t)
  assert.deepEqual(JSON.parse(JSON.stringify(parse(out))), JSON.parse(JSON.stringify(t)), out)
  return out
}

test('nothing changed: the same text', () => assert.equal(change(() => {}), TEXT))

test('a changed value: only that value differs, its comment stays', () => {
  assert.equal(change((t) => void (t.project.name = 'store')), TEXT.replace('name = "shop" #', 'name = "store" #'))
  assert.equal(change((t) => void (t.project.schemas = ['public'])), TEXT.replace(/schemas = \[[^\]]*\]/, 'schemas = [ "public" ]'))
})

test('added and removed keys, tables and list entries', () => {
  assert.equal(change((t) => void (t.environments.dev.order = 1)), TEXT.replace('role = "dev"\n', 'role = "dev"\norder = 1\n'))
  assert.equal(change((t) => void delete t.environments.dev.role), TEXT.replace('role = "dev"\n', ''))
  const removed = change((t) => void delete t.environments.dev)
  assert.ok(!removed.includes("Everyone's own copy") && removed.includes('# --- databases ---') && removed.includes('# Ask Kim'), removed)
  const added = change((t) => void (t.environments.test = { url: 'postgres://db/test', placeholders: { a: 'b' } }))
  assert.ok(added.startsWith(TEXT.trimEnd()) && added.includes('[environments.test.placeholders]'), added)
  const filters = change((t) => void t.project.filters.push({ action: 'include', pattern: 'audit_keep' }))
  assert.ok(filters.includes('# Leave the audit tables out') && filters.includes('# Ask Kim'), filters)
  change((t) => void delete t.project.filters)
})

test('Windows line ends stay; a layout it cannot edit is written new, with the right values', () => {
  const crlf = TEXT.replaceAll('\n', '\r\n')
  assert.equal(change((t) => void (t.project.name = 'store'), crlf), crlf.replace('"shop"', '"store"'))
  change((t) => void (t.a.b = 2), 'a = { b = 1, c = "#" }\n')
  change((t) => void (t.a.b.c = 2), 'a.b.c = 1 # x\na.b.d = "it\\"s # not a comment" # y\n')
  change((t) => void (t.x = 1), '')
})
