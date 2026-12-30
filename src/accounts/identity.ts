/** Who a request is, for `createAgentApi`'s `auth.users`: the same user whichever way they came, in one workspace. */
import type { Context } from 'hono'
import { getCookie } from 'hono/cookie'
import { requireUser, type Caller, type UserCaller, type UserIdentity, type WorkspaceRole } from '../core/auth.js'
import { ProblemError } from '../core/problem.js'
import { personalWorkspaceOf, type AccountsRepo } from './repo.js'
import type { UserRow } from './schema.js'
import type { SignIn } from './signin.js'

/** The header a browser or a phone names its workspace in; without it, the user's own. A key and a connected app carry theirs. */
export const WORKSPACE_HEADER = 'kit-workspace'

/** What the accounts routes need to know about a request beyond its caller. */
export type SessionFacts = { sessionId?: string; signedInAt?: Date; termsVersion: string | null }
const FACTS = 'kit:account'
export const factsOf = (c: Context) => c.get(FACTS as never) as SessionFacts | undefined

const RANK: Record<WorkspaceRole, number> = { member: 1, admin: 2, owner: 3 }

/**
 * requireWorkspace is `requireUser` for a route that needs a role in the request's workspace; `workspace` is always set.
 *
 * @example
 * const { id, workspace } = requireWorkspace(c, 'admin')
 * await repo.remove(workspace, noteId)
 */
export const requireWorkspace = (c: Context, role: WorkspaceRole = 'member') => {
  const user = requireUser(c.get('caller' as never) as Caller | undefined)
  if (!user.workspace || !user.workspaceRole) throw new ProblemError('forbidden', { detail: `Say which workspace this is for in the ${WORKSPACE_HEADER} header.` })
  if (RANK[user.workspaceRole] < RANK[role]) throw new ProblemError('forbidden', { detail: `This needs the ${role} role in this workspace; you are ${user.workspaceRole === 'member' ? 'a member' : `an ${user.workspaceRole}`}.` })
  return user as UserCaller & { workspace: string; workspaceRole: WorkspaceRole }
}

/**
 * requireSession is a user in person, in a browser or on their phone: for what an app they connected or a key must not
 * do for them (make keys, invite people, delete the account).
 */
export const requireSession = (c: Context) => {
  const user = requireUser(c.get('caller' as never) as Caller | undefined)
  if (user.via === 'web' || user.via === 'phone') return user
  throw new ProblemError('forbidden', { detail: 'Only the person can do this, signed in to the app: a key or a connected app can’t.', extensions: { reason: 'in_person' } })
}

export const createIdentity = ({ repo, signIn }: { repo: AccountsRepo; signIn: SignIn }) => {
  const inWorkspace = async (user: Pick<UserRow, 'id' | 'name' | 'email'>, wanted: string | undefined): Promise<UserIdentity> => {
    const id = wanted || personalWorkspaceOf(user.id)
    // Their own workspace is made with them; a sign-up that died between the two is mended here
    const place = (await repo.member(id, user.id)) ?? (wanted ? undefined : await repo.ensurePersonal(user.id, user.name || user.email))
    if (!place) throw new ProblemError('forbidden', { detail: `You are not in the workspace ${wanted}. GET /api/workspaces lists yours.`, extensions: { reason: 'not_a_member' } })
    return { id: user.id, email: user.email, workspace: place.workspace.id, workspaceRole: place.role }
  }

  /** The signed-in user behind a session, before any workspace: the cookie, or the session as a Bearer. */
  const sessionUser = async (c: Context) => {
    const bearer = /^bearer\s+(.+)$/i.exec(c.req.header('authorization') ?? '')?.[1]
    // Nothing that could be a session: no trip to the database
    if (bearer ? !bearer.includes('.') : !(getCookie(c, 'account.session_token') ?? getCookie(c, '__Secure-account.session_token'))) return null
    const found = await signIn.api.getSession({ headers: c.req.raw.headers })
    if (!found || found.user.suspendedAt) return null
    return found
  }

  const of = async (c: Context) => {
    const found = await sessionUser(c)
    if (!found) return null
    c.set(FACTS as never, { sessionId: found.session.id, signedInAt: new Date(found.session.createdAt), termsVersion: found.user.termsVersion ?? null } satisfies SessionFacts as never)
    return inWorkspace(found.user, c.req.header(WORKSPACE_HEADER)?.trim())
  }

  const ofGrant = async ({ user, grant }: { user: string; grant?: string }, c: Context): Promise<UserIdentity | null> => {
    const row = grant ? await repo.appByGrant(grant) : undefined
    if (!row || row.user.id !== user || row.user.suspendedAt) return null
    c.set(FACTS as never, { termsVersion: row.user.termsVersion } satisfies SessionFacts as never)
    return { id: user, email: row.user.email, workspace: row.app.workspaceId, workspaceRole: row.role }
  }

  /** A user's own key, for `auth.users.ofKey`. */
  const ofKey = async (hash: string) => {
    const row = await repo.keyByHash(hash)
    if (!row || row.user.suspendedAt || (row.key.expiresAt && row.key.expiresAt <= new Date().toISOString())) return undefined
    return { keyId: row.key.id, scopes: row.key.scopes.split(' '), user: { id: row.user.id, email: row.user.email, workspace: row.key.workspaceId, workspaceRole: row.role } }
  }

  return { of, ofGrant, ofKey, sessionUser }
}
