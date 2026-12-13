import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { Pool } from 'pg'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import {
  BOARDS_MIGRATIONS, boardsRepo, closeDb, databaseProvider, dbGuardStore, dbOAuthStore, isPostgres, KEYS_MIGRATIONS,
  keysRepo, memoryJobs, migrate, migrationSteps, openDb, PEOPLE_MIGRATIONS, peopleRepo, SETUP_MIGRATIONS, setupState,
  TELEMETRY_MIGRATIONS, telemetryRepo, type Db,
} from '../src/index.js'
import { createEvents } from '../src/events/index.js'
import { createWebhooks, type DeliveryJob } from '../src/webhooks/index.js'
import { MAX_OPEN_INVITES, SHARING_MIGRATIONS, sharingRepo } from '../src/sharing/index.js'
import { countedDbStore, guardStoreContract } from './guard-store-contract.js'
import { taskStoreContract } from './a2a-store-contract.js'
import { oauthStoreContract } from './oauth-store-contract.js'
import { sharingGrantsContract } from './sharing-grants-contract.js'
import { inviteRow } from './sharing-rows.js'

const address = process.env.PG_TEST_URL

// Only a disposable PostgreSQL service. Every test starts in its own empty schema.
describe.runIf(address)('PostgreSQL', () => {
  const admin = new Pool({ connectionString: address })
  const pools: Pool[] = []
  const makePool = async () => {
    const schema = 'kit_' + randomUUID().replaceAll('-', '')
    await admin.query(`create schema ${schema}`)
    const pool = new Pool({ connectionString: address, options: `-c search_path=${schema}` })
    pools.push(pool)
    return pool
  }
  const database = async () => openDb({ postgres: await makePool() })
  afterEach(async () => { await Promise.all(pools.splice(0).map((pool) => pool.end())) })
  afterAll(async () => { await admin.end() })

  guardStoreContract('PostgreSQL', async () => dbGuardStore(await database()), async () => countedDbStore(await database()))
  oauthStoreContract('PostgreSQL', async () => dbOAuthStore(await database()))
  taskStoreContract('PostgreSQL', async () => dbOAuthStore(await database()))
  sharingGrantsContract('PostgreSQL', async () => {
    const db = await database()
    await migrate(db, 'sharing', SHARING_MIGRATIONS)
    return db
  })

  it('opens and closes a URL-owned pool without closing a pool the app supplied', async () => {
    const db = await openDb(address!)
    expect(isPostgres(db)).toBe(true)
    try {
      expect(await db.all(sql`select 42`)).toEqual([[42]])
    } finally { await closeDb(db) }
    const pool = await makePool()
    await closeDb(await openDb({ postgres: pool }))
    expect((await pool.query('select 42 as n')).rows).toEqual([{ n: 42 }])
  })

  it('initializes an empty workspace inside an existing transaction and keeps it usable', async () => {
    const db = await database()
    await db.transaction(async (tx) => {
      await migrate(tx, 'example', ['create table first_step (id text primary key)'])
      await tx.run(sql`insert into first_step (id) values ('saved')`)
    })
    expect(await db.values(sql`select id from first_step`)).toEqual([['saved']])
  })

  it('applies each step once across connections, rolls back a failing step and retries it', async () => {
    const pool = await makePool()
    const apps = await Promise.all(Array.from({ length: 4 }, () => openDb({ postgres: pool })))
    const steps = migrationSteps(['create table t (n integer)', 'alter table t add column body text'], [
      'create table t (n bigint); insert into t values (4000000000)',
      "alter table t add column body text default 'before; after'",
    ])
    await Promise.all(apps.map((db) => migrate(db, 't', steps)))
    const db = apps[0]!
    expect(await db.all(sql`select * from t`)).toEqual([[4_000_000_000, 'before; after']])
    expect(await db.all(sql`select step from kit_migrations order by step`)).toEqual([[1], [2]])
    await expect(migrate(db, 'retry', ['create table retry (n integer); insert into missing values (1)'])).rejects.toThrow()
    expect(await db.all(sql`select to_regclass('retry')`)).toEqual([[null]])
    await migrate(db, 'retry', ['create table retry (n integer)'])
    await db.transaction(async (tx) => {
      await tx.run(sql`insert into retry values (1)`)
      await expect(tx.transaction(async (inner) => {
        await inner.run(sql`insert into retry values (2)`)
        throw new Error('cancel inner')
      })).rejects.toThrow('cancel inner')
    })
    expect(await db.all(sql`select n from retry`)).toEqual([[1]])
  })

  it('serializes competing invite counts in a space', async () => {
    const db = await database()
    await migrate(db, 'sharing', SHARING_MIGRATIONS)
    const repo = sharingRepo(db)
    const now = new Date()
    const ids = await Promise.all(Array.from({ length: MAX_OPEN_INVITES + 5 }, (_, i) => repo.addInvite(inviteRow('soups', now, String(i)))))
    expect(ids.filter(Boolean)).toHaveLength(MAX_OPEN_INVITES)
    expect(await repo.addInvite(inviteRow('bakes', now, 'bakes'))).toBeTruthy()
  })

  it('returns committed event cursors as numbers and records one local webhook delivery per event', async () => {
    const db = await database()
    const events = await createEvents(db)
    const jobs = memoryJobs<DeliveryJob>()
    const hooks = await createWebhooks({ db, events, jobs, fetch: async () => new Response(null, { status: 204 }) })
    const { webhook } = await hooks.subscribe({ url: 'https://receiver.example.test/' })
    await Promise.all(Array.from({ length: 8 }, (_, i) => events.emit('note.created', { subject: String(i) })))
    const page = await events.read({ after: 3 })
    expect(page.events.map((row) => row.seq)).toEqual([4, 5, 6, 7, 8])
    expect(await events.latest()).toBe(8)
    expect(jobs.sent).toHaveLength(8)
    await hooks.deliver(jobs.sent[0]!.job.deliveryId)
    expect((await hooks.deliveries(webhook.id)).filter((row) => row.status === 'delivered')).toHaveLength(1)
  })

  it('keeps state across the remaining kit tables, including boolean, JSON, counter and joined columns', async () => {
    const db: Db = await database()
    for (const [name, steps] of [['boards', BOARDS_MIGRATIONS], ['keys', KEYS_MIGRATIONS], ['people', PEOPLE_MIGRATIONS], ['setup', SETUP_MIGRATIONS], ['telemetry', TELEMETRY_MIGRATIONS]] as const) {
      await migrate(db, name, steps)
    }
    const boards = boardsRepo(db)
    const id = await boards.create({ name: 'Favourites', description: null })
    await boards.save(id, 'note:1', null)
    expect(await boards.list('note:1')).toMatchObject([{ id, items: 1 }])
    expect(await boards.assignOwner(id, 'owner')).toBe(true)
    expect(await boards.assignOwner(id, 'other')).toBe(false)
    expect(await boards.list()).toEqual([])
    expect(await boardsRepo(db, 'owner').list('note:1', { limit: 1 })).toMatchObject([{ id, items: 1 }])
    expect(await boardsRepo(db, 'other').items(id)).toEqual([])
    const now = new Date().toISOString()
    const keys = keysRepo(db)
    await keys.create({ id: 'key-1', name: 'reader', hash: 'test-hash', start: 'test', createdAt: now, createdBy: 'owner', lastUsedAt: null, scopes: 'read' })
    expect(await keys.nameOf('test-hash')).toEqual({ keyId: 'key-1', name: 'reader', scopes: ['read'] })
    const people = peopleRepo(db)
    await people.add({ id: 'owner', email: 'owner@example.test', role: 'owner', createdAt: now, lastSeenAt: null, name: null })
    await people.addPasskey({ id: 'pass', personId: 'owner', publicKey: 'fixture', counter: 4_000_000_000, transports: ['usb'], deviceType: 'singleDevice', backedUp: true, rpId: 'example.test', name: null, createdAt: now, lastUsedAt: null })
    expect(await people.passkey('pass')).toMatchObject({ backedUp: true, counter: 4_000_000_000, transports: ['usb'] })
    await people.addSession('session', 'owner', '2050-01-01T00:00:00.000Z', null)
    expect((await people.session('session'))?.person.id).toBe('owner')
    await db.insert(setupState).values({ id: 1, claimedAt: now, ownerId: 'owner', codeHash: 'test' })
    expect(await db.select().from(setupState)).toMatchObject([{ ownerId: 'owner' }])
    const flags = databaseProvider(db)
    await flags.write!({ key: 'demo', scope: 'everyone', on: false, by: 'owner' })
    expect((await flags.resolve(['demo'], {})).demo?.value).toBe(false)
    await flags.write!({ key: 'new-demo', scope: 'everyone', on: true, by: 'owner' }, { oldNames: { 'new-demo': ['demo'] } })
    expect(await flags.overrides!()).toMatchObject([{ key: 'new-demo', on: true }])
    expect((await telemetryRepo(db).state()).enabled).toBe(true)
  })
})
