/**
 * The audit log: who changed what, when, from where. Every successful change records itself from the route's
 * `operationId`, so a new feature is in the log with no code of its own; a route adds a reason or the fields it changed
 * with `describe`. Kept a year, apart from `events` (what just happened, kept a week), and handed on through `onEntry`.
 *
 * @example
 * const audit = await createAudit(db, { onEntry: (entry) => events.emit(entry.action, { subject: entry.subjectId, scope: entry.workspace, data: { by: entry.actorId } }) })
 * app.use('*', audit.writes(app))                         // after createAgentApi, before the features
 * registerAudit(app, { audit })                           // GET /api/audit, for admins
 * audit.describe(c, { reason: body.reason, changed: ['status'] })
 */
import { createHash } from 'node:crypto'
import type { OpenAPIHono } from '@hono/zod-openapi'
import { and, desc, eq, gte, lt, or, type SQL } from 'drizzle-orm'
import type { Context, MiddlewareHandler } from 'hono'
import type { Caller } from '../core/auth.js'
import { tellApp } from '../core/hooks.js'
import { newId } from '../core/ids.js'
import { migrate, type Db } from '../db/index.js'
import { actionOf, subjectOf } from './action.js'
import { AUDIT_MIGRATIONS, auditLog, type AuditRow } from './schema.js'

export { actionOf } from './action.js'
export { AUDIT_TAG, AuditEntrySchema, AuditPageSchema, auditCard, auditPage, auditQuery, pruneAudit, registerAudit, type AuditConfig } from './routes.js'
export { AUDIT_MIGRATIONS, auditLog, type AuditRow } from './schema.js'
export { auditTools } from './tools.js'

/** What an entry says beyond who and when. `action` names it; the rest is optional. */
export type AuditDetail = { action: string; subject?: { type?: string; id?: string | null }; workspace?: string | null; changed?: string[]; reason?: string | null }
export type AuditFilter = { workspace?: string; user?: string; app?: string; action?: string; subject?: string; since?: string; before?: string; limit: number }
export type AuditOptions = {
  /** Days an entry is kept (default 365); older ones go at `prune()`. */
  retainDays?: number
  /** Hears every entry once stored: an event, a webhook. A throw is logged and changes nothing. */
  onEntry?: (entry: AuditRow) => void | Promise<void>
  /** Hears a change whose entry could not be stored (the change stands): alert on it. Default: logged as an error. */
  onLost?: (error: unknown, detail: AuditDetail) => void
}

/** Who a removed user becomes in the entries they leave. */
export const DELETED_USER = 'deleted'

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS'])
const DETAIL = 'kit:audit-detail'
const RECORDED = 'kit:audited'

const operatorId = (id: string) => id.includes('@') ? 'person_' + createHash('sha256').update(id.trim().toLowerCase()).digest('hex') : id
const redact = (value: string) => value.replace(/[^\s@]+@[^\s@]+/g, '[email]')

type Actor = Pick<AuditRow, 'actorKind' | 'actorId' | 'via' | 'app' | 'workspace'>

/** Who a caller is in the log. @example actorOf({ kind: 'user', id: 'usr_1', via: 'web', … }) // { actorKind: 'user', actorId: 'usr_1', via: 'web', … } */
export const actorOf = (caller: Caller | undefined): Actor => {
  if (!caller) return { actorKind: 'system', actorId: 'system', via: 'system', app: null, workspace: null }
  if (caller.kind === 'user') return { actorKind: 'user', actorId: caller.id, via: caller.via, app: caller.app ?? null, workspace: caller.workspace ?? null }
  if (caller.kind === 'person') return { actorKind: 'person', actorId: operatorId(caller.email), via: 'team', app: null, workspace: null }
  if (caller.kind === 'agent') return { actorKind: 'agent', actorId: operatorId(caller.owner), via: 'agent', app: caller.name, workspace: null }
  return { actorKind: 'key', actorId: operatorId(caller.name), via: 'key', app: null, workspace: null }
}

export const createAudit = async (db: Db, { retainDays = 365, onEntry, onLost }: AuditOptions = {}) => {
  await migrate(db, 'audit', AUDIT_MIGRATIONS)
  const listeners = new Set<NonNullable<AuditOptions['onEntry']>>()
  if (onEntry) listeners.add(onEntry)
  const callerOf = (c: Context) => c.get('caller' as never) as Caller | undefined

  const store = async (actor: Actor, detail: AuditDetail, requestId: string | null) => {
    const row: AuditRow = {
      id: newId('aud'), at: new Date().toISOString(), action: detail.action, ...actor, app: actor.app ? redact(actor.app) : null,
      workspace: detail.workspace === undefined ? actor.workspace : detail.workspace,
      subjectType: detail.subject?.type ?? subjectOf(detail.action), subjectId: detail.subject?.id ?? null,
      changed: detail.changed ?? [], reason: redact(detail.reason?.trim() ?? '').slice(0, 500) || null, requestId,
    }
    await db.insert(auditLog).values(row)
    for (const listener of listeners) await tellApp('onEntry', () => listener(row))
    return row
  }

  /** Records something that is not a request: a job, a sign-in. @example await audit.record({ action: 'plan.expired', workspace: id }) */
  const record = (detail: AuditDetail, caller?: Caller) => store(actorOf(caller), detail, null)

  /** Records this request now, before it changes anything, so the change can't happen without its entry; `writes` then adds none. */
  const recordFirst = async (c: Context, detail: AuditDetail) => {
    const row = await store(actorOf(callerOf(c)), detail, (c.get('requestId' as never) as string | undefined) ?? null)
    c.set(RECORDED as never, true as never)
    return row
  }

  /** Adds to the entry `writes` makes for this request: a reason, the fields changed, another name for the action. */
  const describe = (c: Context, detail: Partial<AuditDetail>) => c.set(DETAIL as never, { ...(c.get(DETAIL as never) as object | undefined), ...detail } as never)

  /** Leaves this request out: a change nobody needs to look up later. */
  const omit = (c: Context) => c.set(RECORDED as never, true as never)

  /** The middleware that records every successful change made through a documented route. */
  const writes = (app: Pick<OpenAPIHono, 'openAPIRegistry'>): MiddlewareHandler => {
    let routes: { method: string; pattern: RegExp; operationId: string }[] | null = null
    return async (c, next) => {
      await next()
      if (SAFE.has(c.req.method) || c.res.status >= 300 || c.get(RECORDED as never) || c.res.headers.has('idempotent-replayed')) return
      routes ??= app.openAPIRegistry.definitions.flatMap((definition) => {
        if (definition.type !== 'route' || !definition.route.operationId) return []
        return [{ method: definition.route.method.toUpperCase(), pattern: new RegExp(`^${definition.route.path.replace(/\{[^}]+\}/g, '([^/]+)')}$`), operationId: definition.route.operationId }]
      })
      const path = c.req.path
      const route = routes.find((one) => one.method === c.req.method && one.pattern.test(path))
      if (!route) return
      const inPath = route.pattern.exec(path)!.slice(1).at(-1)
      // A new thing's id is the last segment of its Location
      const created = c.res.status === 201 ? c.res.headers.get('location')?.split(/[?#]/)[0]?.split('/').filter(Boolean).at(-1) : undefined
      const id = created ?? inPath
      const described = c.get(DETAIL as never) as Partial<AuditDetail> | undefined
      const action = described?.action ?? actionOf(route.operationId)
      const detail: AuditDetail = { ...described, action, subject: { type: subjectOf(action), id: id ? decodeURIComponent(id) : null, ...described?.subject } }
      try {
        await store(actorOf(callerOf(c)), detail, (c.get('requestId' as never) as string | undefined) ?? null)
      } catch (error) {
        // The change is made: answering an error would have it made again
        if (onLost) onLost(error, detail)
        else console.error(`audit entry lost: ${action} ${detail.subject?.id ?? ''}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  /** The newest first; `user` matches what they did and what was done to them. Asks for one more than `limit`. */
  const list = ({ workspace, user, app, action, subject, since, before, limit }: AuditFilter) => {
    const where: (SQL | undefined)[] = [
      workspace ? eq(auditLog.workspace, workspace) : undefined,
      user ? or(eq(auditLog.actorId, user), eq(auditLog.subjectId, user)) : undefined,
      app ? eq(auditLog.app, app) : undefined,
      action ? eq(auditLog.action, action) : undefined,
      subject ? eq(auditLog.subjectId, subject) : undefined,
      since ? gte(auditLog.at, since) : undefined,
      before ? lt(auditLog.id, before) : undefined,
    ]
    return db.select().from(auditLog).where(and(...where)).orderBy(desc(auditLog.id)).limit(limit + 1)
  }

  /** Takes a user out of the log: their id where they acted or were acted on, any reason written about them, and the workspace that was theirs alone. */
  const forgetUser = async (id: string, workspace?: string) => {
    if (workspace) await db.update(auditLog).set({ workspace: null, subjectId: null }).where(eq(auditLog.workspace, workspace))
    await db.update(auditLog).set({ subjectId: DELETED_USER, reason: null }).where(eq(auditLog.subjectId, id))
    await db.update(auditLog).set({ actorId: DELETED_USER, reason: null }).where(eq(auditLog.actorId, id))
  }

  /** Drops entries past their days. Call it on a schedule. */
  const prune = async () => { await db.delete(auditLog).where(lt(auditLog.at, new Date(Date.now() - retainDays * 86_400_000).toISOString())) }

  /** Subscribe after the app mounts its event feed. @example audit.onEntry(publish) */
  const subscribe = (listener: NonNullable<AuditOptions['onEntry']>) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  return { record, recordFirst, describe, omit, writes, list, forgetUser, prune, onEntry: subscribe }
}

export type Audit = Awaited<ReturnType<typeof createAudit>>
