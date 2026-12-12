/** PostgreSQL connections and transactions for the kit's Drizzle repos. */
import { TransactionRollbackError, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { drizzle } from 'drizzle-orm/pg-proxy'
import type { Db } from './index.js'

type QueryResult = { fields: { dataTypeID: number }[]; rows: unknown[][] }
type Connection = { query: (query: { text: string; values: unknown[]; rowMode: 'array' }) => Promise<QueryResult | QueryResult[]> }

/** The part of a pg.Pool the kit uses. @example await openDb({ postgres: pool }) */
export type PostgresPool = Connection & { connect: () => Promise<Connection & { release: (error?: Error | boolean) => void }> }

const databases = new WeakSet<Db>()
const owned = new WeakMap<Db, () => Promise<void>>()

/** True for a PostgreSQL connection or transaction. @example if (isPostgres(db)) await db.run(statement) */
export const isPostgres = (db: Db) => databases.has(db)

/** Ends the pool opened by a PostgreSQL URL. The caller owns a supplied pool. @example await closeDb(db) */
export const closeDb = async (db: Db) => {
  const end = owned.get(db)
  owned.delete(db)
  await end?.()
}

// The shared column encoders don't need PG type hints. Bundlers can omit the unused PostgreSQL column classes.
class KitDialect extends PgDialect {
  override prepareTyping() { return 'none' as const }
}

// Drizzle's PostgreSQL builder shares the kit's table metadata and column encoders. Rows keep column order even on joins.
const database = (connection: Connection, depth = 0): Db => {
  const pg = drizzle(async (text, values) => {
    const results = await connection.query({ text, values, rowMode: 'array' })
    // A migration with several statements yields one result per statement.
    const { rows, fields } = Array.isArray(results) ? results.at(-1)! : results
    // pg returns int8 as text. Never round an event cursor or expiry outside JavaScript's safe integer range.
    for (const [i, field] of fields.entries()) {
      if (field.dataTypeID !== 20) continue
      for (const row of rows) {
        if (row[i] === null) continue
        const n = Number(row[i])
        if (!Number.isSafeInteger(n)) throw new RangeError('PostgreSQL bigint exceeds the safe integer range')
        row[i] = n
      }
    }
    return { rows }
  }, {}, () => new KitDialect())

  const all = async (query: SQL | string) => pg.execute(query)
  // The proxy driver leaves transactions to its transport. Check out one client for all statements in the callback.
  const transaction = async <T>(work: (tx: Db) => Promise<T>): Promise<T> => {
    const client = depth === 0 ? await (connection as PostgresPool).connect() : undefined
    const current = client ?? connection
    const command = (text: string) => current.query({ text, values: [], rowMode: 'array' })
    const point = `kit_savepoint_${depth}`
    let discard = false
    try {
      await command(depth ? `savepoint ${point}` : 'begin')
      try {
        const result = await work(database(current, depth + 1))
        await command(depth ? `release savepoint ${point}` : 'commit')
        return result
      } catch (error) {
        try {
          await command(depth ? `rollback to savepoint ${point}` : 'rollback')
        } catch {
          discard = true
        }
        throw error
      }
    } finally {
      client?.release(discard)
    }
  }
  const db = Object.assign(pg, {
    run: all, all, values: all,
    get: async (query: SQL | string) => (await all(query))[0],
    transaction,
    rollback: () => { throw new TransactionRollbackError() },
  }) as unknown as Db
  databases.add(db)
  return db
}

/** Opens a Node pool on demand or uses a pool supplied by the app. @example await openPostgres(pool) */
export const openPostgres = async (source: string | PostgresPool): Promise<Db> => {
  if (typeof source !== 'string') return database(source)
  // A variable import keeps pg optional for SQLite apps. Workers bundle pg in the entrypoint and pass the pool.
  const driver = 'pg'
  const { Pool } = await import(/* @vite-ignore */ driver) as { Pool: new (options: { connectionString: string }) => PostgresPool & { end: () => Promise<void> } }
  const pool = new Pool({ connectionString: source })
  const db = database(pool)
  owned.set(db, () => pool.end())
  return db
}
