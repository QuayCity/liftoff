// Sets LiftOff's version in the three package.json files and their lock files; the code reads it from there.
//
//   node scripts/set-version.mjs 1.2.3

import * as fs from 'node:fs'
import * as path from 'node:path'

const version = process.argv[2]
if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) {
  console.error('Usage: node scripts/set-version.mjs <version>, such as 1.2.3')
  process.exit(2)
}
const repo = path.resolve(import.meta.dirname, '../../..')
for (const dir of ['packages/liftoff', 'apps/vscode', 'apps/desktop']) {
  for (const name of ['package.json', 'package-lock.json']) {
    const file = path.join(repo, dir, name)
    const json = JSON.parse(fs.readFileSync(file, 'utf8'))
    json.version = version
    if (json.packages) json.packages[''].version = version
    fs.writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`)
  }
  console.log(`${dir}: ${version}`)
}
