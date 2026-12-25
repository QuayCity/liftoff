import assert from 'node:assert/strict'
import { test } from 'node:test'
import { keepRenewing, plainNotice } from './db.ts'

test('an unencrypted connection is only worth a warning when it leaves this computer', () => {
  for (const host of ['localhost', '127.0.0.1', '::1', '/var/run/postgresql']) assert.equal(plainNotice(host), undefined, host)
  for (const host of ['db.example.com', '10.0.0.5', 'localhost.example.com', '127.example.com']) assert.match(plainNotice(host) ?? '', /not encrypted/, host)
})

test('a lease that cannot be renewed is said once, and again after it worked in between', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const answers: (boolean | Error)[] = [new Error('gone'), new Error('gone'), true, false]
  const said: string[] = []
  const stop = keepRenewing(async () => {
    const a = answers.shift()!
    if (a instanceof Error) throw a
    return a
  }, (m) => said.push(m))
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(30_000)
    await new Promise((r) => setImmediate(r))
  }
  stop()
  assert.equal(said.length, 2, said.join('\n'))
  assert.match(said[0], /could not be renewed \(gone\)/)
  assert.match(said[1], /Another run took over/)
})
