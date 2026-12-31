/**
 * Users of the app and everything that hangs off one. The first five are Better Auth's own models under the kit's names
 * (its times are milliseconds); the rest are the kit's. Deleting a user takes every row that names them.
 */
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'
import type { WorkspaceRole } from '../core/auth.js'
import { migrationSteps } from '../db/index.js'

const time = (name: string) => integer(name, { mode: 'timestamp_ms' })

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  /** Lowercase and verified: a code reached it, or Apple or Google vouched for it. */
  email: text('email').notNull().unique(),
  emailVerified: integer('email_verified', { mode: 'boolean' }).notNull(),
  image: text('image'),
  createdAt: time('created_at').notNull(),
  updatedAt: time('updated_at').notNull(),
  suspendedAt: time('suspended_at'),
  suspendedReason: text('suspended_reason'),
  deleting: integer('deleting', { mode: 'boolean' }),
  /** The version of the terms they last accepted. */
  termsVersion: text('terms_version'),
})

/** Better Auth keeps the token as it is; a request must also carry its signature, so a copied row signs nobody in. No address is kept. */
export const userSessions = sqliteTable(
  'user_sessions',
  {
    id: text('id').primaryKey(),
    token: text('token').notNull().unique(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    expiresAt: time('expires_at').notNull(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    createdAt: time('created_at').notNull(),
    updatedAt: time('updated_at').notNull(),
  },
  (table) => [index('user_sessions_by_user').on(table.userId)],
)

export const userLogins = sqliteTable(
  'user_logins',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: time('access_token_expires_at'),
    refreshTokenExpiresAt: time('refresh_token_expires_at'),
    scope: text('scope'),
    password: text('password'),
    createdAt: time('created_at').notNull(),
    updatedAt: time('updated_at').notNull(),
  },
  (table) => [index('user_logins_by_user').on(table.userId)],
)

export const userCodes = sqliteTable(
  'user_codes',
  { id: text('id').primaryKey(), identifier: text('identifier').notNull(), value: text('value').notNull(), expiresAt: time('expires_at').notNull(), createdAt: time('created_at').notNull(), updatedAt: time('updated_at').notNull() },
  (table) => [index('user_codes_by_identifier').on(table.identifier)],
)

export const userRateLimits = sqliteTable('user_rate_limits', { id: text('id').primaryKey(), key: text('key').notNull().unique(), count: integer('count').notNull(), lastRequest: integer('last_request').notNull() })

export const workspaces = sqliteTable('workspaces', {
  /** A personal one is its user's id with `wsp_` for `usr_`, so making it twice makes one. */
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  personal: integer('personal', { mode: 'boolean' }).notNull(),
  createdAt: text('created_at').notNull(),
})

export const workspaceMembers = sqliteTable(
  'workspace_members',
  {
    workspaceId: text('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    role: text('role').$type<WorkspaceRole>().notNull(),
    joinedAt: text('joined_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.workspaceId, table.userId] }), index('workspace_members_by_user').on(table.userId)],
)

export const workspaceInvites = sqliteTable(
  'workspace_invites',
  {
    id: text('id').primaryKey(),
    workspaceId: text('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
    email: text('email').notNull(),
    role: text('role').$type<'admin' | 'member'>().notNull(),
    codeHash: text('code_hash').notNull().unique(),
    createdAt: text('created_at').notNull(),
    expiresAt: text('expires_at').notNull(),
  },
  (table) => [uniqueIndex('workspace_invites_by_email').on(table.workspaceId, table.email)],
)

/** An app a user connected through OAuth: one approval, for one workspace. */
export const userApps = sqliteTable(
  'user_apps',
  {
    grantId: text('grant_id').primaryKey(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
    clientId: text('client_id').notNull(),
    name: text('name').notNull(),
    scopes: text('scopes').notNull(),
    createdAt: text('created_at').notNull(),
    lastUsedAt: text('last_used_at'),
  },
  (table) => [index('user_apps_by_user').on(table.userId), index('user_apps_by_client').on(table.clientId)],
)

/** A user's own API key, for one workspace. Only its hash is kept. */
export const userKeys = sqliteTable(
  'user_keys',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    workspaceId: text('workspace_id').notNull().references(() => workspaces.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    hash: text('hash').notNull().unique(),
    start: text('start').notNull(),
    scopes: text('scopes').notNull(),
    createdAt: text('created_at').notNull(),
    expiresAt: text('expires_at'),
    lastUsedAt: text('last_used_at'),
  },
  (table) => [index('user_keys_by_user').on(table.userId)],
)

/** What a user agreed to, each answer a row: the newest of a kind counts, the older ones show when it changed. */
export const userConsents = sqliteTable(
  'user_consents',
  { id: text('id').primaryKey(), userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }), kind: text('kind').notNull(), granted: integer('granted', { mode: 'boolean' }).notNull(), version: text('version'), at: text('at').notNull() },
  (table) => [index('user_consents_by_user').on(table.userId)],
)

export const userExports = sqliteTable(
  'user_exports',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    state: text('state', { enum: ['waiting', 'running', 'ready', 'failed'] }).notNull(),
    createdAt: text('created_at').notNull(),
    startedAt: text('started_at'),
    readyAt: text('ready_at'),
    notifyAfter: text('notify_after'),
    expiresAt: text('expires_at'),
    bytes: integer('bytes'),
  },
  (table) => [index('user_exports_by_state').on(table.state)],
)

/** An export's file in the database, in parts small enough for any of them, when the app gives no file store. */
export const userExportParts = sqliteTable('user_export_parts', { exportId: text('export_id').notNull().references(() => userExports.id, { onDelete: 'cascade' }), part: integer('part').notNull(), data: text('data').notNull() }, (table) => [primaryKey({ columns: [table.exportId, table.part] })])

/** A change past the hourly limit, waiting for the owner. */
export const userRequests = sqliteTable('user_requests', {
  id: text('id').primaryKey(),
  action: text('action', { enum: ['suspend', 'delete'] }).notNull(),
  userId: text('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  reason: text('reason'),
  requestedBy: text('requested_by').notNull(),
  claimedAt: text('claimed_at'),
  createdAt: text('created_at').notNull(),
})

const by = 'references users(id) on delete cascade'
const inWorkspace = 'references workspaces(id) on delete cascade'
const sqlite = [
  'create table if not exists users (id text primary key, name text not null, email text not null unique, email_verified integer not null, image text, created_at integer not null, updated_at integer not null, suspended_at integer, suspended_reason text, terms_version text)',
  `create table if not exists user_sessions (id text primary key, token text not null unique, user_id text not null ${by}, expires_at integer not null, ip_address text, user_agent text, created_at integer not null, updated_at integer not null)`,
  'create index if not exists user_sessions_by_user on user_sessions (user_id)',
  `create table if not exists user_logins (id text primary key, account_id text not null, provider_id text not null, user_id text not null ${by}, access_token text, refresh_token text, id_token text, access_token_expires_at integer, refresh_token_expires_at integer, scope text, password text, created_at integer not null, updated_at integer not null)`,
  'create index if not exists user_logins_by_user on user_logins (user_id)',
  'create table if not exists user_codes (id text primary key, identifier text not null, value text not null, expires_at integer not null, created_at integer not null, updated_at integer not null)',
  'create index if not exists user_codes_by_identifier on user_codes (identifier)',
  'create table if not exists user_rate_limits (id text primary key, key text not null unique, count integer not null, last_request integer not null)',
  'create table if not exists workspaces (id text primary key, name text not null, personal integer not null, created_at text not null)',
  `create table if not exists workspace_members (workspace_id text not null ${inWorkspace}, user_id text not null ${by}, role text not null, joined_at text not null, primary key (workspace_id, user_id))`,
  'create index if not exists workspace_members_by_user on workspace_members (user_id)',
  `create table if not exists workspace_invites (id text primary key, workspace_id text not null ${inWorkspace}, email text not null, role text not null, code_hash text not null unique, created_at text not null, expires_at text not null)`,
  'create unique index if not exists workspace_invites_by_email on workspace_invites (workspace_id, email)',
  `create table if not exists user_apps (grant_id text primary key, user_id text not null ${by}, workspace_id text not null ${inWorkspace}, client_id text not null, name text not null, scopes text not null, created_at text not null, last_used_at text)`,
  'create index if not exists user_apps_by_user on user_apps (user_id)',
  'create index if not exists user_apps_by_client on user_apps (client_id)',
  `create table if not exists user_keys (id text primary key, user_id text not null ${by}, workspace_id text not null ${inWorkspace}, name text not null, hash text not null unique, start text not null, scopes text not null, created_at text not null, expires_at text, last_used_at text)`,
  'create index if not exists user_keys_by_user on user_keys (user_id)',
  `create table if not exists user_consents (id text primary key, user_id text not null ${by}, kind text not null, granted integer not null, version text, at text not null)`,
  'create index if not exists user_consents_by_user on user_consents (user_id)',
  `create table if not exists user_exports (id text primary key, user_id text not null ${by}, state text not null, created_at text not null, started_at text, ready_at text, expires_at text, bytes integer)`,
  'create index if not exists user_exports_by_state on user_exports (state)',
  'create table if not exists user_export_parts (export_id text not null references user_exports(id) on delete cascade, part integer not null, data text not null, primary key (export_id, part))',
  `create table if not exists user_requests (id text primary key, action text not null, user_id text not null ${by}, reason text, requested_by text not null, created_at text not null)`,
  'alter table users add column deleting integer',
  'alter table user_requests add column claimed_at text',
  'alter table user_exports add column notify_after text',
  "create unique index if not exists user_exports_active on user_exports (user_id) where state in ('waiting', 'running')",
] as const

/** Milliseconds outgrow PostgreSQL's 32-bit integer. @example await migrate(db, 'accounts', ACCOUNTS_MIGRATIONS) */
export const ACCOUNTS_MIGRATIONS = migrationSteps(sqlite, sqlite.map((step) => step.replace(/\b(created_at|updated_at|expires_at|suspended_at|access_token_expires_at|refresh_token_expires_at|last_request) integer/g, '$1 bigint')))

export type UserRow = typeof users.$inferSelect
export type WorkspaceRow = typeof workspaces.$inferSelect
export type UserAppRow = typeof userApps.$inferSelect
export type UserKeyRow = typeof userKeys.$inferSelect
export type UserExportRow = typeof userExports.$inferSelect
export type UserRequestRow = typeof userRequests.$inferSelect
export type InviteRow = typeof workspaceInvites.$inferSelect
