/** The OAuth server's table (a key-value store with expiry), and the SQL that makes it. */
import { index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { migrationSteps } from '../db/index.js'

export const oauthKeys = sqliteTable('oauth', { kind: text('kind').notNull(), id: text('id').notNull(), value: text('value').notNull(), expiresAt: integer('expires_at').notNull() }, (table) => [primaryKey({ columns: [table.kind, table.id] }), index('oauth_expires_at').on(table.expiresAt)])

const sqlite = [
  'create table if not exists oauth (kind text not null, id text not null, value text not null, expires_at integer not null, primary key (kind, id))',
  'create index if not exists oauth_expires_at on oauth (expires_at)',
  "create index if not exists oauth_tasks_by_owner on oauth (json_extract(value, '$.owner'), json_extract(value, '$.task.status.timestamp') desc, id desc) where kind = 'a2a-task'",
] as const

/** PostgreSQL uses a sequence to break expiry ties. @example await migrate(db, 'oauth', OAUTH_MIGRATIONS) */
export const OAUTH_MIGRATIONS = migrationSteps(sqlite, [
  'create table if not exists oauth (kind text not null, id text not null, value text not null, expires_at bigint not null, write_order bigint generated always as identity, primary key (kind, id))',
  sqlite[1],
  "create index if not exists oauth_tasks_by_owner on oauth ((value::jsonb->>'owner'), (value::jsonb#>>'{task,status,timestamp}') desc, id desc) where kind = 'a2a-task'",
])
