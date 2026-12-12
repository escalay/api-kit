/** The database index over task rows held by the OAuth store. */
import { and, count, desc, eq, gt, gte, lt, notInArray, or, sql } from 'drizzle-orm'
import type { KeyValueStore, TaskRecord } from '../core/kv.js'
import { isPostgres, type Db } from '../db/index.js'
import { oauthKeys } from './schema.js'

/** Paged reads and conditional writes over the existing task rows. @example taskIndex(db, prune).list({ owner, limit: 51 }) */
export const taskIndex = (db: Db, prune: () => Promise<void>): NonNullable<KeyValueStore['tasks']> => {
  const pg = isPostgres(db)
  const { kind, id, value, expiresAt } = oauthKeys
  const task = sql`${kind} = 'a2a-task'`
  const owner = pg ? sql`${value}::jsonb->>'owner'` : sql`json_extract(${value}, '$.owner')`
  const time = pg ? sql`${value}::jsonb#>>'{task,status,timestamp}'` : sql`json_extract(${value}, '$.task.status.timestamp')`
  const state = pg ? sql`${value}::jsonb#>>'{task,status,state}'` : sql`json_extract(${value}, '$.task.status.state')`
  const context = pg ? sql`${value}::jsonb#>>'{task,contextId}'` : sql`json_extract(${value}, '$.task.contextId')`
  return {
    save: async (row, expiry, terminal) => {
      await prune()
      const fields = { value: JSON.stringify(row), expiresAt: expiry }
      const updated = await db.insert(oauthKeys).values({ kind: 'a2a-task', id: row.task.id, ...fields })
        .onConflictDoUpdate({ target: [kind, id], set: fields, setWhere: and(eq(owner, row.owner), notInArray(state, [...terminal])) }).returning({ id })
      if (updated.length) return row
      const [current] = await db.select({ value }).from(oauthKeys).where(and(task, eq(id, row.task.id), eq(owner, row.owner)))
      if (!current) throw new Error('Task is no longer available')
      return JSON.parse(current.value) as TaskRecord
    },
    list: async (query) => {
      const match = and(task, eq(owner, query.owner), gt(expiresAt, Math.floor(Date.now() / 1000)),
        query.contextId ? eq(context, query.contextId) : undefined,
        query.status ? eq(state, query.status) : undefined,
        query.since ? gte(time, query.since) : undefined)
      const before = query.before
      const past = before && or(lt(time, before.time), and(eq(time, before.time), lt(id, before.id)))
      // Avoid loading artifacts and conversation history into the Worker for an ordinary task list.
      let payload = pg ? sql`${value}::jsonb` : sql`${value}`
      if (!query.includeArtifacts) payload = pg ? sql`${payload} #- '{task,artifacts}'` : sql`json_remove(${payload}, '$.task.artifacts')`
      if (!query.historyLength) payload = pg ? sql`${payload} #- '{task,history}'` : sql`json_remove(${payload}, '$.task.history')`
      const body = pg ? sql<string>`(${payload})::text` : sql<string>`${payload}`
      const [page, totals] = await Promise.all([
        db.select({ value: body }).from(oauthKeys).where(and(match, past)).orderBy(desc(time), desc(id)).limit(query.limit),
        db.select({ total: count() }).from(oauthKeys).where(match),
      ])
      return { rows: page.map((row) => JSON.parse(row.value) as TaskRecord), total: totals[0]!.total }
    },
  }
}
