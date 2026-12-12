import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { sql } from 'drizzle-orm'
import { expect, it } from 'vitest'
import { dbGuardStore, migrate, migrationSteps, openDb, testDb } from '../src/db/index.js'

it('drains guard expiry in indexed batches while keeping live locks', async () => {
  const db = await testDb()
  const guards = await dbGuardStore(db)
  const plan = await db.all(sql`explain query plan select kind, id from kit_guards where expires_at <= 100 order by expires_at limit 256`)
  expect(JSON.stringify(plan)).toContain('kit_guards_expires_at')
  await db.run(sql`with recursive ids(n) as (select 1 union all select n+1 from ids where n<300)
    insert into kit_guards select 'rate', cast(n as text), 0, 0, '', 50 from ids`)
  const remaining = () => db.all(sql`select count(*) from kit_guards where kind='rate'`)
  expect(await guards.claim('active', 60_000, 100)).toBeNull()
  expect(await remaining()).toEqual([[44]])
  expect(await guards.claim('active', 60_000, 1_100)).toBe('running')
  expect(await remaining()).toEqual([[0]])
})

it('preserves the timeout of a supplied handle and retries a blocked migration after the writer releases', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'kit-locked-')), 'state.sqlite')
  const db = await openDb(file)
  const writer = new DatabaseSync(file)
  writer.exec('pragma busy_timeout = 37')
  const supplied = await openDb(writer)
  expect(await supplied.all(sql`pragma busy_timeout`)).toEqual([[37]])
  expect(await db.all(sql`pragma busy_timeout`)).toEqual([[250]])
  const steps = ['create table books (id integer primary key)', 'alter table books add column name text']
  await migrate(db, 'books', steps.slice(0, 1))
  writer.exec('begin immediate')
  try {
    await expect(migrate(db, 'books', steps)).rejects.toThrow()
  } finally {
    writer.exec('rollback')
    writer.close()
  }
  await migrate(db, 'books', steps)
  expect(await db.all(sql`select step from kit_migrations where feature='books' order by step`)).toEqual([[1], [2]])
})

it('rejects mismatched dialect migration counts and preserves existing D1 SQL', () => {
  expect(() => migrationSteps(['one'], [])).toThrow('PostgreSQL step')
  expect(JSON.stringify(migrationSteps(['one'], ['other']))).toBe('["one"]')
})
