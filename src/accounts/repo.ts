/** Users, workspaces and what hangs off them in the database: the only place they are queried. */
import { and, asc, count, countDistinct, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, ne, or, sql } from 'drizzle-orm'
import type { WorkspaceRole } from '../core/auth.js'
import { newId } from '../core/ids.js'
import type { Db } from '../db/index.js'
import { userApps, userCodes, userConsents, userExportParts, userExports, userKeys, userLogins, userRateLimits, userRequests, users, userSessions, workspaceInvites, workspaceMembers, workspaces, type InviteRow, type UserAppRow, type UserExportRow, type UserKeyRow, type UserRequestRow } from './schema.js'

const now = () => new Date().toISOString()
const HOUR = 3_600_000
/** Used within the hour already? A write per request would cost more than it tells. */
const stale = (at: string | null) => !at || Date.now() - Date.parse(at) >= HOUR

/** A user's own workspace, from their id. @example personalWorkspaceOf('usr_1') // 'wsp_1' */
export const personalWorkspaceOf = (userId: string) => userId.replace(/^usr_/, 'wsp_')

export const accountsRepo = (db: Db) => {
  const member = async (workspaceId: string, userId: string) =>
    (await db.select({ workspace: workspaces, role: workspaceMembers.role }).from(workspaceMembers).innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId)).where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId))))[0]
  return {
    user: async (id: string) => (await db.select().from(users).where(eq(users.id, id)))[0],
    userByEmail: async (email: string) => (await db.select().from(users).where(eq(users.email, email.toLowerCase())))[0],
    updateUser: (id: string, change: Partial<typeof users.$inferInsert>) => db.update(users).set({ ...change, updatedAt: new Date() }).where(eq(users.id, id)),
    deleting: () => db.select({ id: users.id }).from(users).where(eq(users.deleting, true)),
    removeUser: (id: string) => db.delete(users).where(eq(users.id, id)),
    /** The newest first; `q` matches part of an email or a name. Asks for one more than `limit`. */
    users: ({ q, status, before, limit }: { q?: string; status?: 'active' | 'suspended'; before?: string; limit: number }) => {
      const part = q && `%${q.toLowerCase().replace(/[\\%_]/g, (char) => `\\${char}`)}%`
      return db.select().from(users).where(and(
        part ? or(sql`${users.email} like ${part} escape '\\'`, sql`lower(${users.name}) like ${part} escape '\\'`) : undefined,
        status === 'suspended' ? isNotNull(users.suspendedAt) : status === 'active' ? isNull(users.suspendedAt) : undefined,
        before ? lt(users.id, before) : undefined,
      )).orderBy(desc(users.id)).limit(limit + 1)
    },
    stats: async () => {
      const since = (days: number) => new Date(Date.now() - days * 24 * HOUR)
      const one = async (where?: ReturnType<typeof gte>) => Number((await db.select({ n: count() }).from(users).where(where))[0]!.n)
      const active = async (days: number) => Number((await db.select({ n: countDistinct(userSessions.userId) }).from(userSessions).where(gte(userSessions.updatedAt, since(days))))[0]!.n)
      const [total, suspended, new7, new30, active7, active30] = await Promise.all([one(), one(isNotNull(users.suspendedAt)), one(gte(users.createdAt, since(7))), one(gte(users.createdAt, since(30))), active(7), active(30)])
      return { total, suspended, joined: { last7Days: new7, last30Days: new30 }, active: { last7Days: active7, last30Days: active30 } }
    },

    logins: (userId: string) => db.select({ provider: userLogins.providerId, connectedAt: userLogins.createdAt }).from(userLogins).where(eq(userLogins.userId, userId)),
    loginRows: (userId: string) => db.select().from(userLogins).where(eq(userLogins.userId, userId)),
    sessions: (userId: string) => db.select({ id: userSessions.id, userAgent: userSessions.userAgent, createdAt: userSessions.createdAt, lastSeenAt: userSessions.updatedAt, expiresAt: userSessions.expiresAt }).from(userSessions).where(and(eq(userSessions.userId, userId), gt(userSessions.expiresAt, new Date()))).orderBy(desc(userSessions.updatedAt)),
    /** Ends one session of the user, or all, or all but one. How many ended. */
    endSessions: async (userId: string, { only, except }: { only?: string; except?: string } = {}) =>
      (await db.delete(userSessions).where(and(eq(userSessions.userId, userId), only ? eq(userSessions.id, only) : undefined, except ? ne(userSessions.id, except) : undefined)).returning({ id: userSessions.id })).length,

    member,
    /** Makes the user's own workspace; making it again changes nothing. */
    ensurePersonal: async (userId: string, name: string) => {
      const id = personalWorkspaceOf(userId)
      await db.insert(workspaces).values({ id, name, personal: true, createdAt: now() }).onConflictDoNothing()
      await db.insert(workspaceMembers).values({ workspaceId: id, userId, role: 'owner', joinedAt: now() }).onConflictDoNothing()
      return member(id, userId)
    },
    workspacesOf: (userId: string) => db.select({ workspace: workspaces, role: workspaceMembers.role }).from(workspaceMembers).innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId)).where(eq(workspaceMembers.userId, userId)).orderBy(desc(workspaces.personal), asc(workspaces.createdAt), asc(workspaces.id)),
    createWorkspace: async (userId: string, name: string) => {
      const id = newId('wsp')
      await db.insert(workspaces).values({ id, name, personal: false, createdAt: now() })
      await db.insert(workspaceMembers).values({ workspaceId: id, userId, role: 'owner', joinedAt: now() })
      return id
    },
    renameWorkspace: (id: string, name: string) => db.update(workspaces).set({ name }).where(eq(workspaces.id, id)),
    removeWorkspace: (id: string) => db.delete(workspaces).where(eq(workspaces.id, id)),
    members: (workspaceId: string) => db.select({ id: users.id, name: users.name, email: users.email, image: users.image, role: workspaceMembers.role, joinedAt: workspaceMembers.joinedAt }).from(workspaceMembers).innerJoin(users, eq(users.id, workspaceMembers.userId)).where(eq(workspaceMembers.workspaceId, workspaceId)).orderBy(asc(workspaceMembers.joinedAt), asc(users.id)),
    memberCount: async (workspaceId: string) => Number((await db.select({ n: count() }).from(workspaceMembers).where(eq(workspaceMembers.workspaceId, workspaceId)))[0]!.n),
    /** Never the owner: ownership moves only through `handOver`. */
    setRole: (workspaceId: string, userId: string, role: Exclude<WorkspaceRole, 'owner'>) => db.update(workspaceMembers).set({ role }).where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId), ne(workspaceMembers.role, 'owner'))),
    /** Never the owner, for the same reason. */
    removeMember: (workspaceId: string, userId: string) => db.delete(workspaceMembers).where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId), ne(workspaceMembers.role, 'owner'))),
    /** One statement, so there is never a moment with two owners or none; false when `from` no longer owns it or `to` left. */
    handOver: async (workspaceId: string, from: string, to: string) =>
      (await db.update(workspaceMembers).set({ role: sql`case when ${workspaceMembers.userId} = ${to} then 'owner' else 'admin' end` as never }).where(and(
        eq(workspaceMembers.workspaceId, workspaceId), inArray(workspaceMembers.userId, [from, to]),
        sql`exists (select 1 from workspace_members o where o.workspace_id = ${workspaceId} and o.user_id = ${from} and o.role = 'owner')`,
        sql`exists (select 1 from workspace_members t where t.workspace_id = ${workspaceId} and t.user_id = ${to})`,
      )).returning({ id: workspaceMembers.userId })).length === 2,

    invites: (workspaceId: string) => db.select().from(workspaceInvites).where(and(eq(workspaceInvites.workspaceId, workspaceId), gt(workspaceInvites.expiresAt, now()))).orderBy(desc(workspaceInvites.createdAt)),
    /** One open invite per address: inviting again replaces it, and the old link stops working. */
    invite: async (row: InviteRow) => {
      await db.delete(workspaceInvites).where(and(eq(workspaceInvites.workspaceId, row.workspaceId), eq(workspaceInvites.email, row.email)))
      await db.insert(workspaceInvites).values(row)
    },
    removeInvite: async (workspaceId: string, id: string) => (await db.delete(workspaceInvites).where(and(eq(workspaceInvites.workspaceId, workspaceId), eq(workspaceInvites.id, id))).returning({ id: workspaceInvites.id })).length > 0,
    inviteByCode: async (codeHash: string) => (await db.select({ invite: workspaceInvites, workspace: workspaces }).from(workspaceInvites).innerJoin(workspaces, eq(workspaces.id, workspaceInvites.workspaceId)).where(and(eq(workspaceInvites.codeHash, codeHash), gt(workspaceInvites.expiresAt, now()))))[0],
    invited: async (email: string) => (await db.select({ id: workspaceInvites.id }).from(workspaceInvites).where(and(eq(workspaceInvites.email, email.toLowerCase()), gt(workspaceInvites.expiresAt, now()))).limit(1)).length > 0,
    /** Takes the invite in one statement, so a link used twice at once joins once; then the member. */
    join: async (invite: InviteRow, userId: string) => {
      const [taken] = await db.delete(workspaceInvites).where(eq(workspaceInvites.id, invite.id)).returning({ id: workspaceInvites.id })
      if (!taken) return false
      await db.insert(workspaceMembers).values({ workspaceId: invite.workspaceId, userId, role: invite.role, joinedAt: now() }).onConflictDoNothing()
      return true
    },

    apps: (userId: string) => db.select({ app: userApps, workspace: workspaces.name }).from(userApps).innerJoin(workspaces, eq(workspaces.id, userApps.workspaceId)).where(eq(userApps.userId, userId)).orderBy(desc(userApps.createdAt)),
    grantsOf: async (where: { userId?: string; workspaceId?: string }) => (await db.select({ grant: userApps.grantId }).from(userApps).where(and(where.userId ? eq(userApps.userId, where.userId) : undefined, where.workspaceId ? eq(userApps.workspaceId, where.workspaceId) : undefined))).map((row) => row.grant),
    addApp: (row: UserAppRow) => db.insert(userApps).values(row).onConflictDoNothing(),
    removeApps: (where: { grantId?: string; clientId?: string }) => db.delete(userApps).where(where.grantId ? eq(userApps.grantId, where.grantId) : eq(userApps.clientId, where.clientId!)).returning(),
    /** The app a grant is, with its user and their place in its workspace, as they are now. */
    appByGrant: async (grantId: string) => {
      const row = (await db.select({ app: userApps, user: users, role: workspaceMembers.role }).from(userApps).innerJoin(users, eq(users.id, userApps.userId)).innerJoin(workspaceMembers, and(eq(workspaceMembers.workspaceId, userApps.workspaceId), eq(workspaceMembers.userId, userApps.userId))).where(eq(userApps.grantId, grantId)))[0]
      if (row && stale(row.app.lastUsedAt)) await db.update(userApps).set({ lastUsedAt: now() }).where(eq(userApps.grantId, grantId))
      return row
    },

    keys: (userId: string) => db.select({ key: userKeys, workspace: workspaces.name }).from(userKeys).innerJoin(workspaces, eq(workspaces.id, userKeys.workspaceId)).where(eq(userKeys.userId, userId)).orderBy(desc(userKeys.createdAt)),
    addKey: (row: UserKeyRow) => db.insert(userKeys).values(row),
    removeKey: async (userId: string, id: string) => (await db.delete(userKeys).where(and(eq(userKeys.userId, userId), eq(userKeys.id, id))).returning({ id: userKeys.id })).length > 0,
    keyByHash: async (hash: string) => {
      const row = (await db.select({ key: userKeys, user: users, role: workspaceMembers.role }).from(userKeys).innerJoin(users, eq(users.id, userKeys.userId)).innerJoin(workspaceMembers, and(eq(workspaceMembers.workspaceId, userKeys.workspaceId), eq(workspaceMembers.userId, userKeys.userId))).where(eq(userKeys.hash, hash)))[0]
      if (row && stale(row.key.lastUsedAt)) await db.update(userKeys).set({ lastUsedAt: now() }).where(eq(userKeys.id, row.key.id))
      return row
    },

    consents: (userId: string) => db.select().from(userConsents).where(eq(userConsents.userId, userId)).orderBy(desc(userConsents.id)),
    addConsent: (userId: string, kind: string, granted: boolean, version: string | null) => db.insert(userConsents).values({ id: newId('con'), userId, kind, granted, version, at: now() }),

    exports: (userId: string) => db.select().from(userExports).where(eq(userExports.userId, userId)).orderBy(desc(userExports.id)),
    export: async (id: string) => (await db.select().from(userExports).where(eq(userExports.id, id)))[0],
    addExport: async (userId: string) => {
      const row: UserExportRow = { id: newId('exp'), userId, state: 'waiting', createdAt: now(), startedAt: null, readyAt: null, notifyAfter: null, expiresAt: null, bytes: null }
      return (await db.insert(userExports).values(row).onConflictDoNothing().returning())[0]
    },
    finishExport: async (row: UserExportRow, change: Partial<UserExportRow>) => (await db.update(userExports).set(change).where(and(
      eq(userExports.id, row.id), eq(userExports.state, 'running'), eq(userExports.startedAt, row.startedAt!),
    )).returning({ id: userExports.id })).length === 1,
    pendingMail: () => db.select().from(userExports).where(and(eq(userExports.state, 'ready'), gt(userExports.expiresAt, now()), lt(userExports.notifyAfter, now()))),
    moveMail: async (id: string, before: string, after: string | null) => (await db.update(userExports).set({ notifyAfter: after }).where(and(
      eq(userExports.id, id), eq(userExports.notifyAfter, before),
    )).returning({ id: userExports.id })).length === 1,
    removeExport: (id: string) => db.delete(userExports).where(eq(userExports.id, id)),
    /** Takes the oldest waiting export, or one whose worker died a quarter of an hour ago. The conditional update awards the claim to one worker. */
    claimExport: async () => {
      const free = or(eq(userExports.state, 'waiting'), and(eq(userExports.state, 'running'), lt(userExports.startedAt, new Date(Date.now() - HOUR / 4).toISOString())))
      const [next] = await db.select({ id: userExports.id }).from(userExports).where(free).orderBy(asc(userExports.id)).limit(1)
      if (!next) return undefined
      return (await db.update(userExports).set({ state: 'running', startedAt: now() }).where(and(eq(userExports.id, next.id), free)).returning())[0]
    },
    expiredExports: () => db.select().from(userExports).where(or(lt(userExports.expiresAt, now()), and(eq(userExports.state, 'failed'), lt(userExports.createdAt, new Date(Date.now() - 7 * 24 * HOUR).toISOString())))),
    exportParts: (exportId: string) => db.select({ data: userExportParts.data }).from(userExportParts).where(eq(userExportParts.exportId, exportId)).orderBy(asc(userExportParts.part)),
    addExportPart: (exportId: string, part: number, data: string) => db.insert(userExportParts).values({ exportId, part, data }),
    removeExportParts: (exportId: string) => db.delete(userExportParts).where(eq(userExportParts.exportId, exportId)),

    requests: () => db.select({ request: userRequests, email: users.email, name: users.name }).from(userRequests).innerJoin(users, eq(users.id, userRequests.userId)).orderBy(asc(userRequests.id)),
    addRequest: async (row: Omit<UserRequestRow, 'id' | 'createdAt' | 'claimedAt'>) => {
      const waiting = (await db.select().from(userRequests).where(and(eq(userRequests.userId, row.userId), eq(userRequests.action, row.action))))[0]
      if (waiting) return waiting
      const made = { ...row, id: newId('req'), createdAt: now() }
      await db.insert(userRequests).values(made)
      return made
    },
    claimRequest: async (id: string) => (await db.update(userRequests).set({ claimedAt: now() }).where(and(
      eq(userRequests.id, id), or(isNull(userRequests.claimedAt), lt(userRequests.claimedAt, new Date(Date.now() - HOUR / 4).toISOString())),
    )).returning())[0],
    finishRequest: (id: string, claimedAt: string, done: boolean) => {
      const owned = and(eq(userRequests.id, id), eq(userRequests.claimedAt, claimedAt))
      return done ? db.delete(userRequests).where(owned) : db.update(userRequests).set({ claimedAt: null }).where(owned)
    },

    /** Drops what expired: sessions, codes, invites, keys and old rate windows. */
    sweep: async () => {
      const at = new Date()
      await db.delete(userSessions).where(lt(userSessions.expiresAt, at))
      await db.delete(userCodes).where(lt(userCodes.expiresAt, at))
      await db.delete(workspaceInvites).where(lt(workspaceInvites.expiresAt, at.toISOString()))
      await db.delete(userKeys).where(lt(userKeys.expiresAt, at.toISOString()))
      await db.delete(userRateLimits).where(lt(userRateLimits.lastRequest, at.getTime() - 24 * HOUR))
    },
  }
}

export type AccountsRepo = ReturnType<typeof accountsRepo>
