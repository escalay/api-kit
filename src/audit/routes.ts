/** Reading the log over HTTP: the contract, and the page both the admin route and a workspace's own share. */
import { createRoute, z, type OpenAPIHono } from '@hono/zod-openapi'
import type { Context } from 'hono'
import { hasScope, type Caller } from '../core/auth.js'
import { HAL_JSON, originOf } from '../core/hal.js'
import { ProblemError, problemResponses } from '../core/problem.js'
import { cursorQuery, decodeCursor, limitQuery, pageOf, pageSchema, type CursorScope } from '../pagination/index.js'
import type { Audit, AuditFilter } from './index.js'
import type { AuditRow } from './schema.js'

export const AUDIT_TAG = { name: 'Audit', description: 'Who changed what, when and from where. Entries hold ids and field names, never content.' }

const example = { id: 'aud_0mk2x9f1qabcdefghjk', at: '2027-01-04T10:12:44.000Z', action: 'note.updated', actor: { kind: 'user' as const, id: 'usr_0mk2x9f1qabcdefghjk' }, via: 'connected_app', app: 'Claude', workspace: 'wsp_0mk2x9f1qabcdefghjk', subject: { type: 'note', id: 'note_77' }, changed: ['title'], reason: null, requestId: 'req_5b1' }

export const AuditEntrySchema = z
  .object({
    id: z.string(),
    at: z.string().openapi({ description: 'When, in UTC.' }),
    action: z.string().openapi({ description: 'What happened: `<thing>.<past verb>`.' }),
    actor: z.object({ kind: z.enum(['user', 'person', 'key', 'agent', 'system']), id: z.string() }).openapi({ description: 'Who did it: a user by id (`deleted` once they left), a team member, a key, an agent, or the app itself.' }),
    via: z.string().openapi({ description: 'How it came in: `web`, `phone`, `key`, `connected_app`, `team`, `agent` or `system`.' }),
    app: z.string().nullable().openapi({ description: 'The connected app or agent, by the name it gave itself.' }),
    workspace: z.string().nullable(),
    subject: z.object({ type: z.string().nullable(), id: z.string().nullable() }).openapi({ description: 'What it was done to.' }),
    changed: z.array(z.string()).openapi({ description: 'The fields that changed, by name.' }),
    reason: z.string().nullable(),
    requestId: z.string().nullable(),
  })
  .openapi('AuditEntry', { description: 'One change.', example })

export const AuditPageSchema = pageSchema('AuditPage', 'entries', AuditEntrySchema, 'Changes, the newest first.', { path: '/api/audit', items: [example] })

export const auditCard = (row: AuditRow) => ({
  id: row.id, at: row.at, action: row.action, actor: { kind: row.actorKind, id: row.actorId }, via: row.via, app: row.app, workspace: row.workspace,
  subject: { type: row.subjectType, id: row.subjectId }, changed: row.changed, reason: row.reason, requestId: row.requestId,
})

/** The filters every audit list takes. */
export const auditQuery = z.object({
  app: z.string().max(120).optional().openapi({ description: 'Only this connected app.', example: 'Notes' }),
  action: z.string().max(80).optional().openapi({ description: 'Only this action.', example: 'note.updated' }),
  subject: z.string().max(120).optional().openapi({ description: 'Only what was done to this id.', example: 'note_77' }),
  since: z.iso.datetime().optional().openapi({ description: 'Only from this time on, in UTC.', example: '2027-01-01T00:00:00Z' }),
  limit: limitQuery({ fallback: 50, max: 200 }),
  cursor: cursorQuery,
})

/** auditPage answers a page of the log for a filter the route fixed (its workspace). */
export const auditPage = async (c: Context, audit: Audit, query: z.infer<typeof auditQuery> & { user?: string; workspace?: string }, fixed: Partial<AuditFilter> = {}) => {
  const { cursor, limit, ...filter } = query
  const scope: CursorScope = { path: c.req.path, sortBy: 'id', order: 'desc', filter: JSON.stringify(filter) }
  const before = decodeCursor(cursor, z.object({ id: z.string() }), scope)?.id
  const rows = await audit.list({ ...filter, ...fixed, before, limit })
  const items = rows.slice(0, limit)
  return pageOf({ origin: originOf(c), path: c.req.path, scope, query: { ...filter, limit }, name: 'entries', items: items.map(auditCard), next: rows.length > limit ? { id: items.at(-1)!.id } : null })
}

export type AuditConfig = { audit: Audit; /** Default `/api/audit`. */ path?: string; tag?: string }

const PRUNING = new WeakMap<object, () => Promise<unknown>>()
/** Drops entries past their time, for a scheduled handler that has only the app. */
export const pruneAudit = async (app: object) => { await PRUNING.get(app)?.() }

/** registerAudit adds the admin's view of the whole log. A workspace's own is the accounts part's. */
export const registerAudit = (app: OpenAPIHono, { audit, path = '/api/audit', tag = AUDIT_TAG.name }: AuditConfig) => {
  PRUNING.set(app, audit.prune)
  const list = createRoute({
    method: 'get', path, operationId: 'listAudit', tags: [tag], summary: 'What changed, and who changed it',
    description: 'Every recorded change, the newest first. Needs the admin scope. `user` finds what someone did and what was done to them.',
    request: { query: auditQuery.extend({
      user: z.string().max(200).optional().openapi({ description: 'A user’s id: what they did, and what was done to them.', example: example.actor.id }),
      workspace: z.string().max(80).optional().openapi({ description: 'Only this workspace.', example: example.workspace }),
    }) },
    responses: { 200: { description: 'A page of changes.', content: { [HAL_JSON]: { schema: AuditPageSchema } } }, ...problemResponses(400, 401, 403) },
  })
  app.openapi(list, async (c) => {
    if (!hasScope(c.get('caller' as never) as Caller | undefined, 'admin')) throw new ProblemError('forbidden', { detail: 'The audit log needs the admin scope: ask the owner.' })
    return c.json((await auditPage(c, audit, c.req.valid('query'))) as never, 200, { 'cache-control': 'no-store' })
  })
}

