/** Accounts over PostgreSQL, each test in a schema of its own. Set `PG_TEST_URL` to a disposable database. */
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { afterAll, describe } from 'vitest'
import { openDb } from '../src/index.js'
import { accountsContract } from './accounts-contract.js'

const address = process.env.PG_TEST_URL
describe.runIf(address)('PostgreSQL', () => {
  const pools = [new Pool({ connectionString: address })]
  accountsContract('PostgreSQL', async () => {
    const schema = 'kit_' + randomUUID().replaceAll('-', '')
    await pools[0]!.query(`create schema ${schema}`)
    pools.push(new Pool({ connectionString: address, options: `-c search_path=${schema}`, max: 3 }))
    return openDb({ postgres: pools.at(-1)! })
  })
  afterAll(async () => { await Promise.all(pools.map((pool) => pool.end())) })
})
