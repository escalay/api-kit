/**
 * The app's database through Drizzle. Only repos (`<feature>/repo.ts`) touch it.
 *   a PostgreSQL URL or { postgres: pool }                                      → PostgreSQL (pg)
 *   'file:./state.sqlite', a plain path, ':memory:', or an open `DatabaseSync`  → node:sqlite (built in, no native
 *                                                                                 module), through Drizzle's proxy driver
 *   any async Drizzle SQLite database                                           → used as it is: Turso / libSQL
 *                                                                                 `drizzle(createClient({ url, authToken }))`
 *                                                                                 (`drizzle-orm/libsql`), D1 `drizzle(env.DB)`
 * The module imports on Workers: node:sqlite loads only when a path asks for it. Raw `db.all(sql…)` rows are arrays
 * on node:sqlite and objects on D1, so repos read rows through the query builder or name their columns.
 * Each feature brings its tables and its migrations: `migrate(db, 'boards', BOARDS_MIGRATIONS)` applies the steps it
 * hasn't yet, in order, and records them in `kit_migrations`, which it reads once per database: a start with nothing
 * behind costs one round trip. A step never changes once shipped; a change is a new step.
 *
 * @example
 * const db = await openDb(`file:${join(env.STATE_DIR, 'state.sqlite')}`)
 * registerBoards(app, { db, … })                  // migrates its own tables
 * const rows = await db.select().from(notes).where(eq(notes.owner, id))
 */
import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { is, sql } from 'drizzle-orm'
import { DrizzleD1Database } from 'drizzle-orm/d1'
import type { BaseSQLiteDatabase } from 'drizzle-orm/sqlite-core'
import { drizzle, type RemoteCallback } from 'drizzle-orm/sqlite-proxy'
import { isPostgres, openPostgres, type PostgresPool } from './postgres.js'

export { closeDb, isPostgres, type PostgresPool } from './postgres.js'

/** The shared query surface used by the kit's repos. @example const db: Db = await openDb(':memory:') */
export type Db = BaseSQLiteDatabase<'async', unknown>

/** A file, PostgreSQL URL or pool, open SQLite handle or Drizzle SQLite instance. @example const source: DbSource = { postgres: pool } */
export type DbSource = string | DatabaseSync | Db | { postgres: PostgresPool }

// node:sqlite is loaded only when a source needs it, so the module imports on Workers (where it is a stub)
const isDb = (source: DbSource): source is Db => typeof source === 'object' && 'select' in source
const isDatabaseSync = (source: DbSource): source is DatabaseSync => typeof source === 'object' && 'prepare' in source && 'exec' in source

/** What migrate needs of a D1 binding (typed here so the module needs no Workers types). */
type D1Statement = { bind: (...values: unknown[]) => D1Statement }
type D1Client = { prepare: (query: string) => D1Statement; batch: (statements: D1Statement[]) => Promise<unknown> }

/** Drizzle over an open node:sqlite handle. @example const db = nodeSqlite(sqlite) */
export const nodeSqlite = (sqlite: DatabaseSync): Db => {
  sqlite.exec('pragma foreign_keys = on')
  const execute = (query: string, params: unknown[], method: Parameters<RemoteCallback>[2]) => {
    const statement = sqlite.prepare(query)
    const values = params as SQLInputValue[]
    if (method === 'run') {
      statement.run(...values)
      return { rows: [] }
    }
    statement.setReturnArrays(true)
    return method === 'get' ? { rows: statement.get(...values) as unknown as unknown[] } : { rows: statement.all(...values) as unknown as unknown[] }
  }
  // Keep the entire batch synchronous so another request cannot enter the same transaction.
  return drizzle(async (...args) => execute(...args), async (batch) => {
    sqlite.exec('savepoint kit_batch')
    try {
      const results = batch.map(({ sql, params, method }) => execute(sql, params, method))
      sqlite.exec('release kit_batch')
      return results
    } catch (error) {
      sqlite.exec('rollback to kit_batch; release kit_batch')
      throw error
    }
  }) as unknown as Db
}

/** Opens the database a source names. @example const db = await openDb(postgresUrl) */
export const openDb = async (source: DbSource): Promise<Db> => {
  if (isDb(source)) return source
  if (isDatabaseSync(source)) return nodeSqlite(source)
  if (typeof source !== 'string') return openPostgres(source.postgres)
  if (/^postgres(?:ql)?:\/\//i.test(source)) return openPostgres(source)
  if (/^[a-z]+:\/\//.test(source)) throw new Error(`openDb: ${source.split('//')[0]}// is not a file; open it with its Drizzle driver and pass the database in (Turso: drizzle-orm/libsql, D1: drizzle(env.DB) from drizzle-orm/d1)`)
  const { DatabaseSync } = await import('node:sqlite')
  if (source === ':memory:') return nodeSqlite(new DatabaseSync(source))
  const sqlite = new DatabaseSync(source.replace(/^file:/, ''))
  // A file writes through a write-ahead log, synced at checkpoints rather than on every commit: on a disk with slow
  // syncs a write goes from milliseconds to tens of microseconds. A power cut can lose the last commits, never the file
  sqlite.exec('pragma busy_timeout = 250; pragma journal_mode = wal; pragma synchronous = normal')
  return nodeSqlite(sqlite)
}

/**
 * A database for tests: empty and in memory on Node; inside workerd (the Workers test project) the `DB` D1 binding,
 * whose storage is kept apart per test file, not per test, so tests there use their own ids.
 */
export const testDb = async () => {
  if (globalThis.navigator?.userAgent !== 'Cloudflare-Workers') return openDb(':memory:')
  const runtime = 'cloudflare:workers'
  const { env } = (await import(runtime)) as { env: { DB?: unknown } }
  if (!env.DB) throw new Error('testDb: the Workers test project has no D1 binding named DB; add one to its wrangler config')
  const { drizzle } = await import('drizzle-orm/d1')
  return openDb(drizzle(env.DB as never) as unknown as Db)
}

/** A step's statements: split on every `;` outside quotes (a prepared statement runs only the first of several). */
const statementsOf = (step: string) => {
  const statements: string[] = []
  let current = ''
  let quote: string | null = null
  for (const char of step) {
    if (quote) quote = char === quote ? null : quote
    else if (char === "'" || char === '"' || char === '`') quote = char
    else if (char === ';') {
      statements.push(current)
      current = ''
      continue
    }
    current += char
  }
  return [...statements, current].map((statement) => statement.trim()).filter(Boolean)
}

const CREATE_RECORDS = 'create table if not exists kit_migrations (feature text not null, step integer not null, applied_at text not null, primary key (feature, step))'
const READ_RECORDS = 'select feature, step from kit_migrations'

/**
 * The steps each database has recorded, by feature: read once per database and kept for the isolate's life (module
 * scope is per deploy), so a start with nothing behind costs one round trip, not two per feature. Only a settled set
 * is kept, never a promise, and it changes only after a step commits.
 */
const recordedByDb = new WeakMap<Db, Map<string, Set<number>>>()

type Steps = readonly string[] & { readonly postgres?: readonly string[] }

/**
 * Pairs the SQLite steps used by D1's file generator with the corresponding PostgreSQL steps.
 * @example const STEPS = migrationSteps(['create table t (n integer)'], ['create table t (n bigint)'])
 */
export function migrationSteps<const T extends readonly string[]>(sqlite: T, postgres: readonly string[]): T & Steps {
  if (sqlite.length !== postgres.length) throw new Error('Each SQLite migration needs a corresponding PostgreSQL step')
  return Object.defineProperty([...sqlite], 'postgres', { value: [...postgres] }) as unknown as T & Steps
}

/**
 * Serializes a write by name on PostgreSQL. SQLite already serializes writes, so there the callback must issue one statement.
 * @example await serializedWrite(db, 'events', (tx) => tx.insert(events).values(event).returning())
 */
export const serializedWrite = async <T>(db: Db, name: string, write: (tx: Db) => Promise<T>): Promise<T> => {
  if (!isPostgres(db)) return write(db)
  return db.transaction(async (tx) => {
    await tx.run(sql`select pg_advisory_xact_lock(hashtext(current_schema()), hashtext(${name}))`)
    return write(tx)
  })
}

const d1Of = (db: Db) => (is(db, DrizzleD1Database) ? (db as unknown as { $client: D1Client }).$client : null)

/** Reads every record (making the table first): one batch on D1, the create and the read elsewhere. */
const readRecorded = async (db: Db) => {
  const d1 = d1Of(db)
  let rows: unknown[]
  if (d1) {
    rows = ((await d1.batch([d1.prepare(CREATE_RECORDS), d1.prepare(READ_RECORDS)])) as { results: unknown[] }[])[1]!.results
  } else if (isPostgres(db)) {
    try {
      // A missing table must roll back inside a savepoint when the caller already owns a transaction.
      rows = await db.transaction(async (tx) => tx.all(sql.raw(READ_RECORDS)))
    } catch (error) {
      if ((error as { cause?: { code?: string } }).cause?.code !== '42P01') throw error
      rows = await serializedWrite(db, 'kit_migrations', async (tx) => {
        await tx.run(sql.raw(CREATE_RECORDS))
        return tx.all(sql.raw(READ_RECORDS))
      })
    }
  } else {
    await db.run(sql.raw(CREATE_RECORDS))
    rows = await db.all(sql.raw(READ_RECORDS))
  }
  const recorded = new Map<string, Set<number>>()
  for (const row of rows as ([string, number] | { feature: string; step: number })[]) {
    const [feature, step] = Array.isArray(row) ? row : [row.feature, row.step]
    recorded.set(feature, (recorded.get(feature) ?? new Set()).add(Number(step)))
  }
  recordedByDb.set(db, recorded)
  return recorded
}

/** One step and its record, atomically: a batch on D1 (which refuses `begin`), a transaction elsewhere. */
const applyStep = async (db: Db, feature: string, number: number, step: string) => {
  const appliedAt = new Date().toISOString()
  const d1 = d1Of(db)
  if (d1) {
    const record = d1.prepare('insert into kit_migrations (feature, step, applied_at) values (?, ?, ?)').bind(feature, number, appliedAt)
    await d1.batch([...statementsOf(step).map((statement) => d1.prepare(statement)), record])
    return
  }
  if (isPostgres(db)) {
    return serializedWrite(db, 'kit_migrations', async (tx) => {
      const applied = await tx.get(sql`select 1 from kit_migrations where feature = ${feature} and step = ${number}`)
      if (applied) return
      await tx.run(sql.raw(step))
      await tx.run(sql`insert into kit_migrations (feature, step, applied_at) values (${feature}, ${number}, ${appliedAt})`)
    })
  }
  await db.transaction(async (tx) => {
    for (const statement of statementsOf(step)) await tx.run(sql.raw(statement))
    await tx.run(sql`insert into kit_migrations (feature, step, applied_at) values (${feature}, ${number}, ${appliedAt})`)
  })
}

/**
 * Applies a feature's migration steps it hasn't applied yet, in order, each in a transaction with its record in
 * `kit_migrations (feature, step)`. Steps are SQL; one step may hold several statements separated by `;` (not
 * triggers: their bodies hold `;`, so give each its own step and no other statement). On D1, which refuses `begin`,
 * a step and its record go as one batch: D1 runs a batch as a single transaction. The records are read once per
 * database, so a feature with nothing behind costs no query. A step that fails is rolled back whole; when another
 * isolate or caller recorded it meanwhile (the primary key keeps it to once), the records are read again and the
 * migration goes on.
 */
export const migrate = async (db: Db, feature: string, migrations: Steps) => {
  const steps = isPostgres(db) && migrations.postgres ? migrations.postgres : migrations
  const isRecorded = (recorded: Map<string, Set<number>> | null | undefined, number: number) => Boolean(recorded?.get(feature)?.has(number))
  if (steps.every((_, index) => isRecorded(recordedByDb.get(db), index + 1))) return
  if (!recordedByDb.has(db)) await readRecorded(db)
  for (const [index, step] of steps.entries()) {
    const number = index + 1
    if (isRecorded(recordedByDb.get(db), number)) continue
    try {
      await applyStep(db, feature, number, step)
    } catch (error) {
      if (!isRecorded(await readRecorded(db).catch(() => null), number)) throw error
      continue
    }
    const recorded = recordedByDb.get(db)
    recorded?.set(feature, (recorded.get(feature) ?? new Set()).add(number))
  }
}

// An app's generated kit index re-exports each module's own index.ts, so the module's other parts go out from here
export { dbGuardStore, kitGuards, GUARD_MIGRATIONS } from './guards.js'
