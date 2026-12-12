import { env } from 'cloudflare:workers'
import { Socket } from 'node:net'
import { sql } from 'drizzle-orm'
import { Pool } from 'pg'
import { expect, it } from 'vitest'
import { dbGuardStore, dbOAuthStore, openDb, type Db } from '../../src/index.js'

it.runIf(env.HYPERDRIVE)('reads shared guards and OAuth grants through separate Hyperdrive connections', async () => {
  const connectionString = env.HYPERDRIVE!.connectionString
  const schema = 'kit_worker_' + crypto.randomUUID().replaceAll('-', '')
  const request = async (call: (db: Db) => Promise<void>) => {
    // The test runner loads pg-cloudflare's Node fallback. Use workerd's native TCP socket instead.
    const pool = new Pool({ connectionString, max: 1, stream: () => new Socket(), options: `-c search_path=${schema}` })
    try {
      await call(await openDb({ postgres: pool }))
    } finally { await pool.end() }
  }
  const now = Date.now()
  await request(async (db) => {
    await db.run(sql.raw(`create schema ${schema}`))
    const guards = await dbGuardStore(db)
    expect(await guards.count('local', 60_000, now)).toEqual({ start: now, used: 1 })
    const store = await dbOAuthStore(db)
    await store.put('ticket', 'one', { used: false }, Math.floor(now / 1000) + 60)
  })
  await request(async (db) => {
    const guards = await dbGuardStore(db)
    expect(await guards.count('local', 60_000, now)).toEqual({ start: now, used: 2 })
    const store = await dbOAuthStore(db)
    expect(await store.markUsed!('ticket', 'one')).toMatchObject({ used: true })
    expect(await store.markUsed!('ticket', 'one')).toBeNull()
  })
})
