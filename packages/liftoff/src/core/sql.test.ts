import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createdSchemas } from './sql.ts'

test('the schemas that scripts make', () => {
  const ms = ["IF SCHEMA_ID(N'sales') IS NULL\nEXEC sp_executesql N'CREATE SCHEMA [sales]\nAUTHORIZATION [dbo]'\nGO\nPRINT N'Create schema now'", '/* create schema a */ -- create schema b\ncreate schema c\nGO\ndrop schema c', 'CREATE SCHEMA [a]]b];\nCREATE SCHEMA [SALES]']
  assert.deepEqual(createdSchemas(ms, 'sqlserver'), ['sales', 'a]b'])
  assert.deepEqual(createdSchemas(['CREATE SCHEMA IF NOT EXISTS Sales; create schema "Big One" authorization joe; CREATE SCHEMA AUTHORIZATION joe; DROP SCHEMA IF EXISTS x; CREATE SCHEMA ${app}'], 'postgresql'), ['sales', 'Big One'])
  assert.deepEqual(createdSchemas(['CREATE SCHEMA shop'], 'mysql'), [])
})
