/**
 * What happened, in order: an append-only table of events numbered by `seq`, read after a `seq` the reader has, with a
 * wait that answers the moment an event is stored in this process (and re-reads the table every `pollMs`, for events
 * stored by another instance). In-process listeners hear each event once it is stored.
 *
 * @example
 * const events = await createEvents(db)
 * await events.emit('build.ended', { subject: build.id, data: { status: 'done' } })
 * const { events: page, nextAfter } = await events.read({ after: 0, types: ['build.ended'] }, { waitSeconds: 25 })
 */
import { and, asc, eq, gt, inArray, isNull, lt, lte, max, or } from 'drizzle-orm'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { tellApp } from '../core/hooks.js'
import { newId } from '../core/ids.js'
import { migrate, migrationSteps, serializedWrite, type Db } from '../db/index.js'

/**
 * The `events` table, for an app that reads it with its own queries.
 *
 * @example
 * await db.select().from(eventsTable).where(eq(eventsTable.subject, build.id))
 */
export const eventsTable = sqliteTable('events', {
  seq: integer('seq').primaryKey({ autoIncrement: true }),
  id: text('id').notNull(),
  type: text('type').notNull(),
  subject: text('subject'),
  scope: text('scope'),
  owner: text('owner'),
  data: text('data').notNull(),
  at: text('at').notNull(),
})

/**
 * The part's migration steps, run by `createEvents` and written to D1 files by an app's `scripts/migrations.ts`. A step
 * never changes once released: a change is a new step at the end.
 *
 * @example
 * await migrate(db, 'events', EVENTS_MIGRATIONS)
 */
export const EVENTS_MIGRATIONS = migrationSteps([
  'create table if not exists events (seq integer primary key autoincrement, id text not null unique, type text not null, subject text, scope text, owner text, data text not null, at text not null); create index if not exists events_by_scope on events (scope, seq)',
], [
  'create table if not exists events (seq bigint generated always as identity primary key, id text not null unique, type text not null, subject text, scope text, owner text, data text not null, at text not null); create index if not exists events_by_scope on events (scope, seq)',
])

/**
 * One stored event.
 *
 * @example
 * const event: AppEvent<{ status: string }> = await events.emit('build.ended', { subject: 'bld_1', data: { status: 'done' } })
 */
export interface AppEvent<Data = Record<string, unknown>> {
  /** Its place in the feed: read `after` it to get only newer ones. */
  seq: number
  /** A unique id (`evt_…`): a webhook delivery's `webhook-id`, the same for every attempt. */
  id: string
  /** `<noun>.<past-tense verb>`: `build.ended`, `order.shipped`. */
  type: string
  /** The id of the thing it is about. */
  subject: string | null
  /** What it belongs to, for reading one thing's whole story: a build step's events carry its build. */
  scope: string | null
  /** Who may see it (a caller's name); null for everyone. */
  owner: string | null
  data: Data
  at: string
}

/**
 * Which events a read wants; every field narrows it.
 *
 * @example
 * const filter: EventQuery = { after: 41, scope: 'bld_1', types: ['build.ended'], owner: caller.name }
 */
export interface EventQuery {
  /** Only events after this `seq` (default 0: all kept). */
  after?: number
  types?: string[]
  subject?: string
  scope?: string
  /** A caller's name: their events and everyone's (owner null). Leave it out to read all. */
  owner?: string
  /** At most this many (default 100). */
  limit?: number
}

/**
 * How long events are kept, and how often a wait re-reads the table.
 *
 * @example
 * await createEvents(db, { retainDays: 30, maxRows: 1_000_000 })
 */
export interface EventsOptions {
  /** Events older than this many days go at `prune()` (default 7). */
  retainDays?: number
  /** The most kept; the oldest go first at `prune()` (default 100,000). */
  maxRows?: number
  /** How often a waiting read re-reads the table, for events stored by another instance (default 2,000 ms; 0: never, one instance only). */
  pollMs?: number
}

type Listener = (event: AppEvent) => void | Promise<void>

/**
 * Migrates the `events` table and gives the feed: `emit`, `read`, `latest`, `prune` and `on`.
 *
 * @example
 * const events = await createEvents(db, { retainDays: 7 })
 * const stop = events.on((event) => { if (event.type === 'build.ended') notify(event) })
 */
export const createEvents = async (db: Db, { retainDays = 7, maxRows = 100_000, pollMs = 2_000 }: EventsOptions = {}) => {
  await migrate(db, 'events', EVENTS_MIGRATIONS)
  const listeners = new Set<Listener>()
  const waiters = new Set<() => void>()

  const parse = (row: typeof eventsTable.$inferSelect): AppEvent => ({ ...row, data: JSON.parse(row.data) })

  /** Stores an event, wakes every waiting read, then tells each listener in turn (one that throws is logged). */
  const emit = async <Data extends Record<string, unknown>>(
    type: string,
    { subject = null, scope = subject, owner = null, data }: { subject?: string | null; scope?: string | null; owner?: string | null; data?: Data } = {},
  ): Promise<AppEvent<Data>> => {
    const row = { id: newId('evt'), type, subject, scope, owner, data: JSON.stringify(data ?? {}), at: new Date().toISOString() }
    // A cursor must never pass a lower sequence number whose transaction hasn't committed yet.
    const [stored] = await serializedWrite(db, 'events', (tx) => tx.insert(eventsTable).values(row).returning({ seq: eventsTable.seq }))
    const event = { ...row, seq: stored!.seq, data: (data ?? {}) as Data }
    for (const wake of waiters) wake()
    waiters.clear()
    for (const listener of listeners) await tellApp(`a listener of ${type}`, () => listener(event))
    return event
  }

  const query = async ({ after = 0, types, subject, scope, owner, limit = 100 }: EventQuery) =>
    (
      await db
        .select()
        .from(eventsTable)
        .where(
          and(
            gt(eventsTable.seq, after),
            types?.length ? inArray(eventsTable.type, types) : undefined,
            subject ? eq(eventsTable.subject, subject) : undefined,
            scope ? eq(eventsTable.scope, scope) : undefined,
            owner === undefined ? undefined : or(eq(eventsTable.owner, owner), isNull(eventsTable.owner)),
          ),
        )
        .orderBy(asc(eventsTable.seq))
        .limit(limit)
    ).map(parse)

  /** Waits until an event is stored here, `pollMs` passes, the deadline comes or the signal aborts. */
  const pause = (deadline: number, signal?: AbortSignal) =>
    new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer)
        waiters.delete(done)
        signal?.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, Math.max(0, Math.min(pollMs > 0 ? pollMs : Infinity, deadline - Date.now())))
      waiters.add(done)
      signal?.addEventListener('abort', done, { once: true })
    })

  /** Events after `after` that match; with `waitSeconds`, waits for the first one when there is none yet. */
  const read = async (filter: EventQuery, { waitSeconds = 0, signal }: { waitSeconds?: number; signal?: AbortSignal } = {}) => {
    const deadline = Date.now() + waitSeconds * 1000
    let found = await query(filter)
    while (!found.length && Date.now() < deadline && !signal?.aborted) {
      await pause(deadline, signal)
      if (signal?.aborted) break
      found = await query(filter)
    }
    return { events: found, nextAfter: found.at(-1)?.seq ?? filter.after ?? 0 }
  }

  /** The newest `seq`, or 0: a reader that wants only what happens from now on starts after it. */
  const latest = async () => (await db.select({ seq: max(eventsTable.seq) }).from(eventsTable))[0]?.seq ?? 0

  /** Drops events past their days, and the oldest past `maxRows`. */
  const prune = async () => {
    const cutoff = new Date(Date.now() - retainDays * 86_400_000).toISOString()
    await db.delete(eventsTable).where(lt(eventsTable.at, cutoff))
    const newest = await latest()
    if (newest > maxRows) await db.delete(eventsTable).where(lte(eventsTable.seq, newest - maxRows))
  }

  return {
    emit,
    read,
    latest,
    prune,
    /** Hears every event once it is stored, in this process; returns the way to stop. */
    on: (listener: Listener) => {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
  }
}

/**
 * The feed `createEvents` gives.
 *
 * @example
 * type Parts = { events: Events }
 */
export type Events = Awaited<ReturnType<typeof createEvents>>
