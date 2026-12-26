import assert from 'node:assert/strict'
import * as net from 'node:net'
import { test } from 'node:test'
import { connecting, keepRenewing, open, plainNotice } from './db.ts'

/** A server that refuses every sign-in the way PostgreSQL does, with this SQLSTATE. */
async function refusing(code: string, work: (url: string, tries: () => number) => Promise<void>) {
  let tries = 0
  const server = net.createServer((s) => {
    s.on('error', () => {})
    s.once('data', () => {
      tries++
      const fields = Buffer.from(`SFATAL\0VFATAL\0C${code}\0Mthe database system is starting up\0\0`)
      const head = Buffer.alloc(5)
      head.write('E')
      head.writeInt32BE(fields.length + 4, 1)
      s.end(Buffer.concat([head, fields]))
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  try {
    await work(`postgres://u:p@127.0.0.1:${(server.address() as net.AddressInfo).port}/x?sslmode=disable`, () => tries)
  } finally {
    server.close()
  }
}

test('a server that is starting up is tried again, for as long as it may take; a wrong password is not', async () => {
  const was = { ...connecting }
  const said: string[] = []
  Object.assign(connecting, { seconds: 2.5, say: (m: string) => said.push(m) })
  const env = (url: string) => ({ url, role: 'test' as const, allow_clean: false, placeholders: {} })
  try {
    await refusing('57P03', async (url, tries) => {
      await assert.rejects(open('test', env(url)), /could not connect to 'test'.*starting up/)
      assert.ok(tries() >= 2, String(tries()))
      assert.equal(said.length, tries() - 1)
      assert.match(said[0], /starting up.*trying again/)
    })
    await refusing('28P01', async (url, tries) => {
      await assert.rejects(open('test', env(url)))
      assert.equal(tries(), 1)
    })
    connecting.seconds = 0
    await refusing('57P03', async (url, tries) => {
      await assert.rejects(open('test', env(url)))
      assert.equal(tries(), 1)
    })
  } finally {
    Object.assign(connecting, was)
  }
})

test('MySQL: a refused connection says why', async () => {
  await assert.rejects(open('test', { url: 'mysql://u:p@localhost:1/x', role: 'test', allow_clean: false, placeholders: {} }), /could not connect to 'test': .*ECONNREFUSED/)
})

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
