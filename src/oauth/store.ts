/** Where the OAuth server keeps what it issued: in memory for tests, or in the app's database. */
import { and, count, desc, eq, gt, lte, notInArray, sql } from 'drizzle-orm'
import { memoryStore, type KeyValueStore } from '../core/kv.js'
import { isPostgres, migrate, type Db } from '../db/index.js'
import { OAUTH_MIGRATIONS, oauthKeys } from './schema.js'
import { taskIndex } from './tasks.js'

const now = () => Math.floor(Date.now() / 1000)

/**
 * Where the server keeps what it issued. Values are small JSON objects; `expiresAt` is epoch seconds. `take` and
 * `markUsed` are what make a code or a refresh token single use under concurrent requests: without them the server
 * falls back to a read then a write, which is safe only one request at a time (tests). Never Workers KV: it is
 * eventually consistent, so a fresh code can read as unknown and a revoke can be undone.
 */
export type OAuthStore = KeyValueStore & {
  /** Deletes a live row and returns its value, to exactly one caller: a single-use ticket. */
  take?: (kind: string, id: string) => Promise<Record<string, unknown> | null>
  /**
   * Marks a live, unused row used (`used: true`, `usedAt` in epoch seconds) and returns the marked value, to exactly
   * one caller. A row with no `used` key counts as unused. `keepUntil` keeps it at least that long (epoch seconds).
   */
  markUsed?: (kind: string, id: string, keepUntil?: number) => Promise<Record<string, unknown> | null>
  /**
   * Keeps the `keep` newest unused rows of a kind (`used: false`, newest by expiry, then by write) and deletes the rest:
   * what caps unused registrations and open consent tickets. A row with no `used` key (from before) is never trimmed,
   * nor a held one (`held: true`), which takes no place among the `keep`. A kind with no more rows than `keep`, used or
   * not, is left without reading a row. With `heldBy`, a row whose id a live row of that kind names as `holds` is never
   * trimmed either: a client a consent ticket waits on. A store without it is not capped.
   */
  trim?: (kind: string, keep: number, heldBy?: string) => Promise<void>
  /**
   * Moves a live, unused row's expiry to `expiresAt` (its value's `expiresAt` too) and marks it `held: true`, returning
   * the new value; null for a used, expired or unknown row. Conditional, so a hold racing `markUsed` never reopens it.
   */
  hold?: (kind: string, id: string, expiresAt: number) => Promise<Record<string, unknown> | null>
  /**
   * Keeps `{ until }` under the id, living until then, and never lowers it: the longest `until` written stays, and is
   * returned. An expired row counts as none. Conditional, so two holds racing keep the longer.
   */
  extend?: (kind: string, id: string, until: number) => Promise<number>
}

/** A store in memory, for tests and single-process scripts. */
export const memoryOAuthStore = (): OAuthStore => {
  const rows = new Map<string, { value: Record<string, unknown>; expiresAt: number }>()
  const live = (kind: string, id: string) => {
    const row = rows.get(`${kind}:${id}`)
    return row && row.expiresAt > now() ? row : null
  }
  // No await between a read and its write: each method is atomic in one process
  return {
    ...memoryStore(rows),
    take: async (kind, id) => {
      const row = live(kind, id)
      rows.delete(`${kind}:${id}`)
      return row?.value ?? null
    },
    markUsed: async (kind, id, keepUntil = 0) => {
      const row = live(kind, id)
      if (!row || row.value.used) return null
      const value = { ...row.value, used: true, usedAt: now() }
      rows.set(`${kind}:${id}`, { value, expiresAt: Math.max(row.expiresAt, keepUntil) })
      return value
    },
    trim: async (kind, keep, heldBy) => {
      const namedByHolders = new Set([...rows].filter(([key, row]) => heldBy && key.startsWith(`${heldBy}:`) && row.expiresAt > now() && row.value.holds !== undefined).map(([, row]) => `${kind}:${row.value.holds}`))
      // The map keeps write order: among rows that expire together, the later one is the newer
      const unused = [...rows].map(([key, row], order) => ({ key, row, order })).filter(({ key, row }) => key.startsWith(`${kind}:`) && row.value.used === false && row.value.held !== true)
      unused.sort((a, b) => b.row.expiresAt - a.row.expiresAt || b.order - a.order)
      for (const { key } of unused.slice(keep)) if (!namedByHolders.has(key)) rows.delete(key)
    },
    hold: async (kind, id, expiresAt) => {
      const row = live(kind, id)
      if (!row || row.value.used) return null
      const value = { ...row.value, expiresAt, held: true }
      rows.set(`${kind}:${id}`, { value, expiresAt })
      return value
    },
    extend: async (kind, id, until) => {
      const longest = Math.max(live(kind, id)?.expiresAt ?? 0, until)
      rows.set(`${kind}:${id}`, { value: { until: longest }, expiresAt: longest })
      return longest
    },
  }
}

/**
 * A store in the app's database (`openDb`), so issued tokens survive a restart and ride along in the app's backup.
 * Migrates its `oauth` table and drops expired rows when made, then on a write at most once a minute. `take`,
 * `markUsed`, `hold` and `extend` each update a row in one statement on SQLite, D1 and PostgreSQL.
 *
 * @example
 * const store = await dbOAuthStore(await openDb(`file:${join(env.STATE_DIR, 'state.sqlite')}`))
 */
export const dbOAuthStore = async (db: Db): Promise<OAuthStore> => {
  await migrate(db, 'oauth', OAUTH_MIGRATIONS)
  await db.delete(oauthKeys).where(lte(oauthKeys.expiresAt, now()))
  // Set before each delete runs, so writes arriving together prune once
  let prunedAt = now()
  const prune = async () => {
    if (now() - prunedAt < 60) return
    prunedAt = now()
    await db.delete(oauthKeys).where(lte(oauthKeys.expiresAt, prunedAt))
  }
  const at = (kind: string, id: string) => and(eq(oauthKeys.kind, kind), eq(oauthKeys.id, id))
  const liveAt = (kind: string, id: string) => and(at(kind, id), gt(oauthKeys.expiresAt, now()))
  const pg = isPostgres(db)
  const unused = pg ? sql`coalesce(${oauthKeys.value}::jsonb->'used', 'false'::jsonb) = 'false'::jsonb` : sql`coalesce(json_extract(${oauthKeys.value}, '$.used'), 0) = 0`
  const trimmable = pg
    ? sql`${oauthKeys.value}::jsonb->'used' = 'false'::jsonb and coalesce(${oauthKeys.value}::jsonb->'held', 'false'::jsonb) = 'false'::jsonb`
    : and(sql`json_extract(${oauthKeys.value}, '$.used') = 0`, sql`coalesce(json_extract(${oauthKeys.value}, '$.held'), 0) = 0`)
  return {
    tasks: taskIndex(db, prune),
    get: async (kind, id) => {
      const [row] = await db.select({ value: oauthKeys.value }).from(oauthKeys).where(liveAt(kind, id))
      return row ? JSON.parse(row.value) : null
    },
    put: async (kind, id, value, expiresAt) => {
      await prune()
      await db.insert(oauthKeys).values({ kind, id, value: JSON.stringify(value), expiresAt }).onConflictDoUpdate({ target: [oauthKeys.kind, oauthKeys.id], set: { value: JSON.stringify(value), expiresAt } })
    },
    delete: async (kind, id) => void (await db.delete(oauthKeys).where(at(kind, id))),
    take: async (kind, id) => {
      const [row] = await db.delete(oauthKeys).where(liveAt(kind, id)).returning({ value: oauthKeys.value })
      return row ? JSON.parse(row.value) : null
    },
    markUsed: async (kind, id, keepUntil = 0) => {
      const [row] = await db.update(oauthKeys)
        .set({
          value: pg
            ? sql`(${oauthKeys.value}::jsonb || jsonb_build_object('used', true, 'usedAt', ${now()}::bigint))::text`
            : sql`json_set(${oauthKeys.value}, '$.used', json('true'), '$.usedAt', ${now()})`,
          expiresAt: pg ? sql`greatest(${oauthKeys.expiresAt}, ${keepUntil})` : sql`max(${oauthKeys.expiresAt}, ${keepUntil})`,
        })
        // A row written before `used` existed has no such key: unused, not a replay
        .where(and(liveAt(kind, id), unused))
        .returning({ value: oauthKeys.value })
      return row ? JSON.parse(row.value) : null
    },
    trim: async (kind, keep, heldBy) => {
      // Counted by the key alone, no JSON read: a kind within its cap, unused or not, has nothing to trim
      const [{ rows } = { rows: 0 }] = await db.select({ rows: count() }).from(oauthKeys).where(eq(oauthKeys.kind, kind))
      if (rows <= keep) return
      // Strictly false: a row with no `used` key is from before, and NULL = 0 is never true. A held row is outside the cap
      const candidates = and(eq(oauthKeys.kind, kind), trimmable)
      const kept = db.select({ id: oauthKeys.id }).from(oauthKeys).where(candidates).orderBy(desc(oauthKeys.expiresAt), pg ? sql`write_order desc` : sql`rowid desc`).limit(keep)
      // Never a NULL in the list: `not in` a list holding NULL is never true, so nothing would be trimmed
      const holds = pg ? sql`${oauthKeys.value}::jsonb->>'holds'` : sql`json_extract(${oauthKeys.value}, '$.holds')`
      const namedByHolders = db.select({ id: holds }).from(oauthKeys).where(and(eq(oauthKeys.kind, heldBy ?? ''), gt(oauthKeys.expiresAt, now()), sql`${holds} is not null`))
      await db.delete(oauthKeys).where(and(candidates, notInArray(oauthKeys.id, kept), heldBy ? notInArray(oauthKeys.id, namedByHolders) : undefined))
    },
    hold: async (kind, id, expiresAt) => {
      const [row] = await db.update(oauthKeys)
        .set({
          value: pg
            ? sql`(${oauthKeys.value}::jsonb || jsonb_build_object('expiresAt', ${expiresAt}::bigint, 'held', true))::text`
            : sql`json_set(${oauthKeys.value}, '$.expiresAt', ${expiresAt}, '$.held', json('true'))`,
          expiresAt,
        })
        .where(and(liveAt(kind, id), unused))
        .returning({ value: oauthKeys.value })
      return row ? JSON.parse(row.value) : null
    },
    extend: async (kind, id, until) => {
      await prune()
      // An expired row not yet pruned ends before `until`, so the larger is always the live one
      const longest = pg ? sql`greatest(${oauthKeys.expiresAt}, excluded.expires_at)` : sql`max(${oauthKeys.expiresAt}, excluded.expires_at)`
      const [row] = await db.insert(oauthKeys).values({ kind, id, value: JSON.stringify({ until }), expiresAt: until })
        .onConflictDoUpdate({ target: [oauthKeys.kind, oauthKeys.id], set: { value: pg ? sql`json_build_object('until', ${longest})::text` : sql`json_object('until', ${longest})`, expiresAt: longest } })
        .returning({ expiresAt: oauthKeys.expiresAt })
      return row!.expiresAt
    },
  }
}
