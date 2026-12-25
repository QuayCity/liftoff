import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { HistoryRow } from './db.ts'
import type { Script } from './migration.ts'
import { parseVersion } from './migration.ts'
import { compute } from './runner.ts'

const script = (version: string, more: Partial<Script> = {}): Script =>
  ({ kind: 'versioned', version: parseVersion(version), description: 'x', fileName: `V${version}__x.sql`, path: '', sql: '', checksum: 1, ...more }) as Script
const row = (rank: number, version: string | null, more: Partial<HistoryRow> = {}): HistoryRow =>
  ({ installed_rank: rank, version, description: 'x', type: 'SQL', script: `V${version}__x.sql`, checksum: 1, installed_by: 'me', installed_on: '', execution_time: 1, success: true, ...more }) as HistoryRow

test('states: the same version written differently, undone, forgotten, failed, missing, future', () => {
  const states = compute(
    [script('1.0'), script('2'), script('3'), script('4'), script('6')],
    [row(1, '1'), row(2, '2'), row(3, '2', { type: 'UNDO_SQL' }), row(4, '3', { success: false }), row(5, '5'), row(6, '7'), row(7, '8'), row(8, '8.0', { type: 'DELETE' }), row(9, '4', { checksum: 2 })],
  ).map((i) => [i.version, i.state, i.checksum_mismatch])
  assert.deepEqual(states, [
    ['1.0', 'applied', false],
    ['2', 'ignored', false],
    ['3', 'failed', false],
    ['4', 'applied', true],
    ['5', 'missing', false],
    ['6', 'ignored', false],
    ['7', 'future', false],
  ])
})

test('repeatables: the latest row counts; a forgotten one stays out; one without its file is missing', () => {
  const r = (description: string, checksum = 1) => script('1', { kind: 'repeatable', version: undefined, description, fileName: `R__${description}.sql`, checksum })
  const states = compute(
    [r('a', 2), r('b'), r('c')],
    [row(1, null, { description: 'a' }), row(2, null, { description: 'b', checksum: 9 }), row(3, null, { description: 'b' }), row(4, null, { description: 'd' }), row(5, null, { description: 'e' }), row(6, null, { description: 'e', type: 'DELETE' })],
  ).map((i) => [i.description, i.state])
  assert.deepEqual(states, [['a', 'outdated'], ['b', 'applied'], ['c', 'pending'], ['d', 'missing']])
})

test('thousands of scripts: the time grows with their number, not with its square', () => {
  const n = 8000
  const scripts = Array.from({ length: n }, (_, i) => script(String(i + 1)))
  const rows = Array.from({ length: n }, (_, i) => row(i + 1, String(i + 1)))
  const started = performance.now()
  assert.ok(compute(scripts, rows).every((i) => i.state === 'applied'))
  // Searching lists inside loops took about 7 s here; well under a tenth of one now. The margin is for a busy machine.
  assert.ok(performance.now() - started < 1000, `${performance.now() - started} ms`)
})
