/** The audit log: one row per change, never updated through the API. Ids and field names only: no content, email of a user or address. */
import { index, sqliteTable, text } from 'drizzle-orm/sqlite-core'

export const auditLog = sqliteTable(
  'audit_log',
  {
    /** Sorts by time, so the newest entry is the greatest id. */
    id: text('id').primaryKey(),
    at: text('at').notNull(),
    /** What happened, `<noun>.<past verb>`: `note.deleted`. */
    action: text('action').notNull(),
    actorKind: text('actor_kind', { enum: ['user', 'person', 'key', 'agent', 'system'] }).notNull(),
    /** A user's id (`deleted` once they are gone), a team member's email, or a key's or agent's name. */
    actorId: text('actor_id').notNull(),
    /** How it came in: `web`, `phone`, `key`, `connected_app`, `team`, `agent` or `system`. */
    via: text('via').notNull(),
    app: text('app'),
    workspace: text('workspace'),
    subjectType: text('subject_type'),
    subjectId: text('subject_id'),
    /** The names of the fields that changed, never their values. */
    changed: text('changed', { mode: 'json' }).$type<string[]>().notNull(),
    reason: text('reason'),
    requestId: text('request_id'),
  },
  (table) => [index('audit_by_workspace').on(table.workspace, table.id), index('audit_by_actor').on(table.actorId, table.id), index('audit_by_subject').on(table.subjectId, table.id)],
)

export const AUDIT_MIGRATIONS = [
  'create table if not exists audit_log (id text primary key, at text not null, action text not null, actor_kind text not null, actor_id text not null, via text not null, app text, workspace text, subject_type text, subject_id text, changed text not null, reason text, request_id text)',
  'create index if not exists audit_by_workspace on audit_log (workspace, id)',
  'create index if not exists audit_by_actor on audit_log (actor_id, id)',
  'create index if not exists audit_by_subject on audit_log (subject_id, id)',
] as const

export type AuditRow = typeof auditLog.$inferSelect
