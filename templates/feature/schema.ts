/** The __labels__ table, and the SQL that makes it: one migration step per change, never edited once it has run. */
import { __column_imports__ } from 'drizzle-orm/sqlite-core'
import { migrationSteps } from '../../kit/index.js' // feature:postgres

export const __camel__ = sqliteTable('__table__', {
  id: text('id').primaryKey(),
  workspaceId: text('workspace_id').notNull(), // feature:workspace
  /** The user who made it; `deleted` once they are gone. */ // feature:workspace
  createdBy: text('created_by').notNull(), // feature:workspace
__columns__
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
})

export const __CONST___MIGRATIONS = ['create table if not exists __table__ (id text primary key, __workspace_sql____sql_columns__, created_at text not null, updated_at text not null)'__workspace_index__] as const // feature:portable
export const __CONST___MIGRATIONS = migrationSteps( // feature:postgres
  ['create table if not exists __table__ (id text primary key, __workspace_sql____sql_columns__, created_at text not null, updated_at text not null)'__workspace_index__], // feature:postgres
  ['create table if not exists __table__ (id text primary key, __workspace_sql____postgres_columns__, created_at text not null, updated_at text not null)'__workspace_index__], // feature:postgres
) // feature:postgres

export type __Singular__Row = typeof __camel__.$inferSelect
/** What a new __label__ is made of; the kit fills its id and times. */
export type __Singular__Input = Omit<typeof __camel__.$inferInsert, 'id' | 'createdAt' | 'updatedAt'> // feature:shared
export type __Singular__Input = Omit<typeof __camel__.$inferInsert, 'id' | 'workspaceId' | 'createdBy' | 'createdAt' | 'updatedAt'> // feature:workspace
