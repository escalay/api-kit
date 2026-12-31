/** Accounts over PostgreSQL, each test in a schema of its own. Set `PG_TEST_URL` to a disposable database. */
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { afterAll, describe, onTestFinished } from 'vitest'
import { openDb } from '../src/index.js'
import { accountsContract } from './accounts-contract.js'

const address = process.env.PG_TEST_URL
describe.runIf(address)('PostgreSQL', () => {
  const admin = new Pool({ connectionString: address })
  accountsContract('PostgreSQL', async () => {
    const schema = 'kit_' + randomUUID().replaceAll('-', '')
    await admin.query(`create schema ${schema}`)
    const postgres = new Pool({ connectionString: address, options: `-c search_path=${schema}`, max: 3 })
    onTestFinished(() => postgres.end())
    return openDb({ postgres })
  })
  afterAll(() => admin.end())
})
