/** The tables Better Auth reads and writes, held to the version the kit pins: a column it gains and ours lacks fails here. */
import { getAuthTables } from 'better-auth/db'
import { getTableColumns } from 'drizzle-orm'
import { expect, it } from 'vitest'
import { userCodes, userLogins, userRateLimits, users, userSessions } from '../src/accounts/schema.js'

const TABLES = { user: users, session: userSessions, account: userLogins, verification: userCodes, rateLimit: userRateLimits }

it('have every column Better Auth has, optional where it is optional', () => {
  const theirs = getAuthTables({ rateLimit: { enabled: true, storage: 'database' } })
  expect(Object.keys(theirs).sort()).toEqual(Object.keys(TABLES).sort())
  for (const [model, table] of Object.entries(TABLES)) {
    const ours = getTableColumns(table) as Record<string, { notNull: boolean }>
    for (const [name, field] of Object.entries(theirs[model]!.fields)) {
      expect(ours[name], `${model}.${name} is missing`).toBeDefined()
      if (field.required === false) expect(ours[name]!.notNull, `${model}.${name} must be optional`).toBe(false)
    }
  }
})
