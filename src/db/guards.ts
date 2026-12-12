/**
 * The guards' state (`core/guards.ts`) in the app's database, so every instance shares it: on Workers each isolate has
 * its own memory, and a rate limit or an idempotency key kept there holds for that isolate alone. Each method is one
 * atomic statement (an upsert with `returning`, or an insert that does nothing on conflict), on node:sqlite and D1
 * alike.
 *
 * @example
 * const guards = await dbGuardStore(db)
 * const app = createAgentApi({ …, guards: { store: guards } })
 */
import { and, eq, lte, sql } from 'drizzle-orm'
import { index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import type { GuardStore, StoredAnswer } from '../core/guards.js'
import { migrate, migrationSteps, type Db } from './index.js'

/** One row per rate window (`rate`) or idempotency key (`key`); `value` is empty while a key's request runs. */
export const kitGuards = sqliteTable('kit_guards', {
  kind: text('kind').notNull(),
  id: text('id').notNull(),
  start: integer('start').notNull(),
  used: integer('used').notNull(),
  value: text('value').notNull(),
  expiresAt: integer('expires_at').notNull(),
}, (table) => [primaryKey({ columns: [table.kind, table.id] }), index('kit_guards_expires_at').on(table.expiresAt)])

/**
 * The table's steps, in order. Step 2 drops every stored idempotency answer once: through 1.30.0 an answer that showed
 * a secret once (a new key) was kept whole for a day, and it lapses within that day anyway. Locks of requests still
 * running and rate windows stay. One a 1.30.0 instance writes later has no version and is never replayed.
 */
const sqlite = [
  'create table if not exists kit_guards (kind text not null, id text not null, start integer not null, used integer not null, value text not null, expires_at integer not null, primary key (kind, id))',
  "delete from kit_guards where kind = 'key' and value <> ''",
  'create index if not exists kit_guards_expires_at on kit_guards (expires_at)',
] as const
/** Steps for both guard stores. @example await migrate(db, 'guards', GUARD_MIGRATIONS) */
export const GUARD_MIGRATIONS = migrationSteps(sqlite, [
  'create table if not exists kit_guards (kind text not null, id text not null, start bigint not null, used integer not null, value text not null, expires_at bigint not null, primary key (kind, id))',
  ...sqlite.slice(1),
])

const PRUNE_BATCH = 256

/** Reclaims expired guards in indexed batches. @example const store = await dbGuardStore(db) */
export const dbGuardStore = async (db: Db): Promise<GuardStore> => {
  await migrate(db, 'guards', GUARD_MIGRATIONS)
  const key = (id: string) => and(eq(kitGuards.kind, 'key'), eq(kitGuards.id, id))
  // Set before the delete runs, so calls arriving together prune once
  let nextPrune = -Infinity
  const prune = async (now: number) => {
    if (now < nextPrune) return
    nextPrune = now + 60_000
    const batch = sql`(kind, id) in (select kind, id from kit_guards where expires_at <= ${now} order by expires_at limit ${PRUNE_BATCH})`
    const removed = await db.delete(kitGuards).where(and(batch, lte(kitGuards.expiresAt, now))).returning({ at: kitGuards.expiresAt })
    if (removed.length === PRUNE_BATCH) nextPrune = now + 1_000
  }
  return {
    count: async (id, windowMs, now) => {
      await prune(now)
      // SQLite evaluates every `set` against the row as it was, so `start` and `used` restart together
      const stale = sql`${kitGuards.start} <= ${now - windowMs}`
      const [window] = await db.insert(kitGuards).values({ kind: 'rate', id, start: now, used: 1, value: '', expiresAt: now + windowMs })
        .onConflictDoUpdate({
          target: [kitGuards.kind, kitGuards.id],
          set: {
            used: sql`case when ${stale} then 1 else ${kitGuards.used} + 1 end`,
            start: sql`case when ${stale} then ${now} else ${kitGuards.start} end`,
            expiresAt: sql`case when ${stale} then ${now + windowMs} else ${kitGuards.expiresAt} end`,
          },
        })
        .returning({ start: kitGuards.start, used: kitGuards.used })
      return window!
    },
    claim: async (id, lockMs, now) => {
      await prune(now)
      // An expired answer, or a lock whose request died, no longer holds the key
      await db.delete(kitGuards).where(and(key(id), lte(kitGuards.expiresAt, now)))
      const taken = await db.insert(kitGuards).values({ kind: 'key', id, start: now, used: 0, value: '', expiresAt: now + lockMs }).onConflictDoNothing().returning({ id: kitGuards.id })
      if (taken.length) return null
      const [row] = await db.select({ value: kitGuards.value }).from(kitGuards).where(key(id))
      if (!row) return null
      return row.value ? (JSON.parse(row.value) as StoredAnswer) : 'running'
    },
    // An upsert: a request that outlived its lock may find its row pruned, and its answer still counts
    save: async (id, answer, expiresAt) => {
      const value = JSON.stringify(answer)
      await db.insert(kitGuards).values({ kind: 'key', id, start: 0, used: 0, value, expiresAt }).onConflictDoUpdate({ target: [kitGuards.kind, kitGuards.id], set: { value, expiresAt } })
    },
    release: async (id) => void (await db.delete(kitGuards).where(and(key(id), eq(kitGuards.value, '')))),
  }
}
