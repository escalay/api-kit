/** The accounts routes' handlers: request → repo → HAL answer. */
import type { RouteHandler } from '@hono/zod-openapi'
import { z } from '@hono/zod-openapi'
import type { Context } from 'hono'
import { auditPage, type Audit, type AuditDetail } from '../audit/index.js'
import { hasScope, hashApiKey, mintApiKey, requireUser, type Caller, type WorkspaceRole } from '../core/auth.js'
import { showOnce, type GuardStore } from '../core/guards.js'
import { linksOf, originOf } from '../core/hal.js'
import { newId, randomLetters } from '../core/ids.js'
import { ProblemError } from '../core/problem.js'
import { decodeCursor, pageOf } from '../pagination/index.js'
import { factsOf, requireSession } from './identity.js'
import { inviteMail, type SendMail } from './mail.js'
import type { Privacy } from './privacy.js'
import type { AccountsRepo } from './repo.js'
import type { AccountRoutes, UserRoutes, WorkspaceRoutes } from './routes.js'
import type { InviteRow, UserExportRow, UserRow, WorkspaceRow } from './schema.js'

const NO_STORE = { 'cache-control': 'no-store' }
const HOUR = 3_600_000
const FRESH = 24 * HOUR
const INVITE_DAYS = 7
/** Keys, workspaces and invites one user may hold: far past use, short of abuse. */
const MOST = { keys: 50, workspaces: 50, invitesAnHour: 30 }

export type HandlerConfig = {
  name: string
  origin: string
  repo: AccountsRepo
  privacy: Privacy
  guards: GuardStore
  audit?: Audit
  terms?: { version: string; url: string; privacyUrl?: string }
  consents: Record<string, { title: string; description?: string }>
  keyPrefix: string
  hourlyLimit: number | false
  sendMail: SendMail
  /** Ends OAuth grants, once the app's OAuth server is known. */
  endGrants: (grants: string[]) => Promise<void>
  removeUser: (id: string, options?: { deleteShared?: boolean; first?: () => Promise<void> }) => Promise<void>
  ownedShared: (id: string) => Promise<{ id: string; name: string; members: number }[]>
  /** Works on what waits (exports), after the answer where the runtime allows it. */
  kick: (c: Context) => void
}

const callerOf = (c: Context) => c.get('caller' as never) as Caller | undefined
/** Who a waiting change says asked: a key's name, or who approved the agent. */
const nameOf = (caller: Caller) => (caller.kind === 'person' || caller.kind === 'user' ? caller.email : caller.name)
/** A browser and what it runs on, from its user agent: enough to tell a phone from a laptop. */
const deviceOf = (agent: string | null) => {
  if (!agent) return 'Unknown device'
  const browser = [['Edg', 'Edge'], ['OPR', 'Opera'], ['Firefox', 'Firefox'], ['CriOS', 'Chrome'], ['Chrome', 'Chrome'], ['Safari', 'Safari'], ['Expo', 'App'], ['okhttp', 'App'], ['CFNetwork', 'App']].find(([mark]) => agent.includes(mark!))?.[1] ?? 'Browser'
  const system = [['iPhone', 'iPhone'], ['iPad', 'iPad'], ['Android', 'Android'], ['Mac OS', 'Mac'], ['Darwin', 'iPhone'], ['Windows', 'Windows'], ['Linux', 'Linux']].find(([mark]) => agent.includes(mark!))?.[1]
  return system ? `${browser} on ${system}` : browser
}

export const accountHandlers = (config: HandlerConfig) => {
  const { repo, privacy, audit, terms, consents: choices, origin: appOrigin } = config
  const describe = (c: Context, detail: Partial<AuditDetail>) => audit?.describe(c, detail)
  const list = <Item>(c: Context, path: string, name: string, items: Item[]) => ({ count: items.length, _links: linksOf(originOf(c), { self: path }), _embedded: { [name]: items } }) as never

  // ── A user's own account ──

  const accountCard = async (c: Context) => {
    const caller = requireUser(callerOf(c))
    const user = (await repo.user(caller.id))!
    const logins = await repo.logins(user.id)
    return {
      id: user.id, email: user.email, name: user.name, image: user.image, joinedAt: user.createdAt.toISOString(),
      logins: ['email', ...new Set(logins.map(({ provider }) => provider).filter((provider) => provider === 'apple' || provider === 'google'))],
      workspace: { id: caller.workspace!, role: caller.workspaceRole! },
      needs: terms && user.termsVersion !== terms.version ? ['terms' as const] : [],
      _links: linksOf(originOf(c), { self: '/api/account', sessions: '/api/account/sessions', apps: '/api/account/apps', keys: '/api/account/keys', consents: '/api/account/consents', exports: '/api/account/exports', deletion: '/api/account/deletion' }),
    }
  }
  const account: RouteHandler<AccountRoutes['account']> = async (c) => c.json(await accountCard(c), 200, NO_STORE)
  const updateAccount: RouteHandler<AccountRoutes['updateAccount']> = async (c) => {
    const { id } = requireSession(c)
    const change = c.req.valid('json')
    describe(c, { action: 'account.updated', subject: { type: 'user', id }, changed: Object.keys(change) })
    if (Object.keys(change).length) await repo.updateUser(id, change)
    return c.json(await accountCard(c), 200, NO_STORE)
  }

  const deletionOf = async (c: Context, id: string, self: string) => {
    const blockedBy = (await config.ownedShared(id)).filter((one) => one.members > 1)
    return { possible: !blockedBy.length, blockedBy, holds: await privacy.countOf(id), _links: linksOf(originOf(c), { self }) }
  }
  const deletion: RouteHandler<AccountRoutes['deletion']> = async (c) => c.json(await deletionOf(c, requireSession(c).id, '/api/account/deletion'), 200, NO_STORE)
  const deleteAccount: RouteHandler<AccountRoutes['deleteAccount']> = async (c) => {
    const { id } = requireSession(c)
    const signedInAt = factsOf(c)?.signedInAt
    if (!signedInAt || Date.now() - signedInAt.getTime() > FRESH) throw new ProblemError('forbidden', { detail: 'Sign in again first: deleting an account needs a sign-in from the last 24 hours.', extensions: { reason: 'sign_in_again' } })
    await config.removeUser(id, { first: async () => { await audit?.recordFirst(c, { action: 'user.deleted', subject: { type: 'user', id }, workspace: null }) } })
    return c.body(null, 204)
  }

  const devices: RouteHandler<AccountRoutes['devices']> = async (c) => {
    const { id } = requireSession(c)
    const current = factsOf(c)?.sessionId
    const rows = await repo.sessions(id)
    return c.json(list(c, '/api/account/sessions', 'sessions', rows.map((row) => ({ id: row.id, device: deviceOf(row.userAgent), current: row.id === current, signedInAt: row.createdAt.toISOString(), lastSeenAt: row.lastSeenAt.toISOString() }))), 200, NO_STORE)
  }
  const signOutOthers: RouteHandler<AccountRoutes['signOutOthers']> = async (c) => {
    const { id } = requireSession(c)
    describe(c, { action: 'session.ended', subject: { id: 'others' } })
    await repo.endSessions(id, { except: factsOf(c)?.sessionId })
    return c.body(null, 204)
  }
  const signOutDevice: RouteHandler<AccountRoutes['signOutDevice']> = async (c) => {
    const session = c.req.valid('param').id
    if (!(await repo.endSessions(requireSession(c).id, { only: session }))) throw new ProblemError('not_found', { detail: `No session ${session}. GET /api/account/sessions lists yours.` })
    return c.body(null, 204)
  }

  const apps: RouteHandler<AccountRoutes['apps']> = async (c) => {
    const rows = await repo.apps(requireSession(c).id)
    return c.json(list(c, '/api/account/apps', 'apps', rows.map(({ app, workspace }) => ({ id: app.grantId, name: app.name, workspace: { id: app.workspaceId, name: workspace }, scopes: app.scopes.split(' '), connectedAt: app.createdAt, lastUsedAt: app.lastUsedAt }))), 200, NO_STORE)
  }
  const disconnect: RouteHandler<AccountRoutes['disconnect']> = async (c) => {
    const { id: user } = requireSession(c)
    const grant = c.req.valid('param').id
    if (!(await repo.grantsOf({ userId: user })).includes(grant)) throw new ProblemError('not_found', { detail: 'No such connection. GET /api/account/apps lists yours.' })
    await config.endGrants([grant])
    return c.body(null, 204)
  }

  const keyCard = (key: Awaited<ReturnType<AccountsRepo['keys']>>[number]['key'], workspace: string) => ({ id: key.id, name: key.name, start: key.start, workspace: { id: key.workspaceId, name: workspace }, scopes: key.scopes.split(' '), createdAt: key.createdAt, expiresAt: key.expiresAt, lastUsedAt: key.lastUsedAt })
  const keys: RouteHandler<AccountRoutes['keys']> = async (c) => c.json(list(c, '/api/account/keys', 'keys', (await repo.keys(requireSession(c).id)).map(({ key, workspace }) => keyCard(key, workspace))), 200, NO_STORE)
  const createKey: RouteHandler<AccountRoutes['createKey']> = async (c) => {
    const user = requireSession(c)
    const { name, scopes = ['read' as const], expiresInDays } = c.req.valid('json')
    if ((await repo.keys(user.id)).length >= MOST.keys) throw new ProblemError('conflict', { detail: `You have ${MOST.keys} keys: delete one you don’t use first.` })
    const { key, hash } = mintApiKey(config.keyPrefix)
    const now = Date.now()
    const row = { id: newId('uky'), userId: user.id, workspaceId: user.workspace!, name, hash, start: key.slice(0, config.keyPrefix.length + 5), scopes: (['read', 'write'] as const).filter((scope) => scopes.includes(scope)).join(' '), createdAt: new Date(now).toISOString(), expiresAt: expiresInDays ? new Date(now + expiresInDays * 24 * HOUR).toISOString() : null, lastUsedAt: null }
    await repo.addKey(row)
    describe(c, { action: 'key.created' })
    showOnce(c, `This Idempotency-Key already made the key ${name}. The key itself was shown once, in that answer. Lost it? Delete it (DELETE /api/account/keys/${row.id}) and make another.`)
    const place = await repo.member(user.workspace!, user.id)
    return c.json({ ...keyCard(row, place!.workspace.name), key }, 201, { location: `/api/account/keys/${row.id}`, ...NO_STORE })
  }
  const removeKey: RouteHandler<AccountRoutes['removeKey']> = async (c) => {
    if (!(await repo.removeKey(requireSession(c).id, c.req.valid('param').id))) throw new ProblemError('not_found', { detail: 'No such key. GET /api/account/keys lists yours.' })
    describe(c, { action: 'key.deleted' })
    return c.body(null, 204)
  }

  const consentCards = async (userId: string) => {
    const rows = await repo.consents(userId)
    const kinds = [...(terms ? [{ kind: 'terms', title: 'Terms', description: undefined, required: true }] : []), ...Object.entries(choices).map(([kind, one]) => ({ kind, ...one, required: false }))]
    return kinds.map((one) => {
      const last = rows.find((row) => row.kind === one.kind)
      return { kind: one.kind, title: one.title, ...(one.description ? { description: one.description } : {}), required: one.required, granted: Boolean(last?.granted) && (one.kind !== 'terms' || last?.version === terms!.version), version: last?.version ?? null, at: last?.at ?? null, ...(one.kind === 'terms' ? { current: terms! } : {}) }
    })
  }
  const consents: RouteHandler<AccountRoutes['consents']> = async (c) => c.json(list(c, '/api/account/consents', 'consents', await consentCards(requireSession(c).id)), 200, NO_STORE)
  const setConsent: RouteHandler<AccountRoutes['setConsent']> = async (c) => {
    const { id } = requireSession(c)
    const { kind } = c.req.valid('param')
    const { granted, version } = c.req.valid('json')
    if (kind === 'terms' ? !terms : !Object.hasOwn(choices, kind)) throw new ProblemError('not_found', { detail: `Nothing called ${kind} to agree to. GET /api/account/consents lists what there is.` })
    if (kind === 'terms') {
      if (!granted) throw new ProblemError('bad_request', { detail: 'The terms can’t be taken back while the account exists. To leave, delete the account.' })
      if (version !== terms!.version) throw new ProblemError('bad_request', { detail: `The current terms are version ${terms!.version}: show those, then send that version.` })
      await repo.updateUser(id, { termsVersion: version })
    }
    await repo.addConsent(id, kind, granted, version ?? null)
    describe(c, { action: granted ? 'consent.given' : 'consent.withdrawn' })
    return c.json((await consentCards(id)).find((one) => one.kind === kind)!, 200, NO_STORE)
  }

  const exportCard = (row: UserExportRow) => ({ id: row.id, state: row.state, requestedAt: row.createdAt, readyAt: row.readyAt, expiresAt: row.expiresAt, bytes: row.bytes })
  const exportWithLinks = (c: Context, row: UserExportRow) => ({ ...exportCard(row), _links: linksOf(originOf(c), { self: '/api/account/exports', file: row.state === 'ready' ? `/api/account/exports/${row.id}/file` : null }) })
  /** One at a time: a second ask while one is being made is told so. */
  const startFor = async (c: Context, userId: string) => {
    if ((await repo.exports(userId)).some((row) => row.state === 'waiting' || row.state === 'running')) throw new ProblemError('conflict', { detail: 'A copy is being made already: a mail says when it is ready.' })
    const row = await repo.addExport(userId)
    config.kick(c)
    return row
  }
  const exports: RouteHandler<AccountRoutes['exports']> = async (c) => c.json(list(c, '/api/account/exports', 'exports', (await repo.exports(requireSession(c).id)).map((row) => exportWithLinks(c, row))), 200, NO_STORE)
  const startExport: RouteHandler<AccountRoutes['startExport']> = async (c) => {
    const row = await startFor(c, requireSession(c).id)
    describe(c, { action: 'export.requested', subject: { id: row.id } })
    return c.json(exportWithLinks(c, row), 202, NO_STORE)
  }
  /** A user's export as a download, or null when it isn't theirs, isn't ready or has expired. */
  const fileFor = async (userId: string, id: string) => {
    const row = await repo.export(id)
    const bytes = row && row.userId === userId ? await privacy.readExport(row) : null
    return bytes && new Response(bytes as Uint8Array<ArrayBuffer>, { headers: { 'content-type': 'application/zip', 'content-disposition': `attachment; filename="${config.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'account'}-data.zip"`, ...NO_STORE } })
  }
  const exportFile: RouteHandler<AccountRoutes['exportFile']> = async (c) => {
    const file = await fileFor(requireSession(c).id, c.req.valid('param').id)
    if (!file) throw new ProblemError('not_found', { detail: 'That copy isn’t ready or has expired: ask for a new one.' })
    return file as never
  }

  // ── Workspaces ──

  const cardOf = (c: Context, workspace: WorkspaceRow, role: WorkspaceRole) => ({ id: workspace.id, name: workspace.name, personal: workspace.personal, role, createdAt: workspace.createdAt, _links: linksOf(originOf(c), { self: `/api/workspaces/${workspace.id}`, members: `/api/workspaces/${workspace.id}/members` }) })
  const RANK = { member: 1, admin: 2, owner: 3 } as const
  /** The caller's place in the workspace a path names, or a 404 that doesn't say whether it exists. */
  const placeIn = async (c: Context, id: string, least: WorkspaceRole = 'member', person = least !== 'member') => {
    const user = person ? requireSession(c) : requireUser(callerOf(c))
    // A key or a connected app is for one workspace, whatever else its user is in
    const reach = user.via === 'web' || user.via === 'phone' || user.workspace === id
    const place = reach ? await repo.member(id, user.id) : undefined
    if (!place) throw new ProblemError('not_found', { detail: `No workspace ${id} of yours. GET /api/workspaces lists them.` })
    if (RANK[place.role] < RANK[least]) throw new ProblemError('forbidden', { detail: `Only ${least === 'owner' ? 'the owner' : 'an admin or the owner'} of the workspace can do this.` })
    describe(c, { workspace: id })
    return { user, ...place }
  }
  const sharedOnly = (workspace: WorkspaceRow, what: string) => { if (workspace.personal) throw new ProblemError('conflict', { detail: `This is a personal workspace: ${what}` }) }

  const workspaces: RouteHandler<WorkspaceRoutes['list']> = async (c) => {
    const user = requireUser(callerOf(c))
    const rows = (await repo.workspacesOf(user.id)).filter(({ workspace }) => user.via === 'web' || user.via === 'phone' || workspace.id === user.workspace)
    return c.json(list(c, '/api/workspaces', 'workspaces', rows.map(({ workspace, role }) => cardOf(c, workspace, role))), 200, NO_STORE)
  }
  const createWorkspace: RouteHandler<WorkspaceRoutes['create']> = async (c) => {
    const user = requireSession(c)
    if ((await repo.workspacesOf(user.id)).length >= MOST.workspaces) throw new ProblemError('conflict', { detail: `You are in ${MOST.workspaces} workspaces already: leave or delete one first.` })
    const id = await repo.createWorkspace(user.id, c.req.valid('json').name)
    describe(c, { workspace: id })
    return c.json(cardOf(c, (await repo.member(id, user.id))!.workspace, 'owner'), 201, { location: `/api/workspaces/${id}`, ...NO_STORE })
  }
  const getWorkspace: RouteHandler<WorkspaceRoutes['get']> = async (c) => { const { workspace, role } = await placeIn(c, c.req.valid('param').id); return c.json(cardOf(c, workspace, role), 200, NO_STORE) }
  const rename: RouteHandler<WorkspaceRoutes['rename']> = async (c) => {
    const { workspace, role } = await placeIn(c, c.req.valid('param').id, 'admin')
    const { name } = c.req.valid('json')
    await repo.renameWorkspace(workspace.id, name)
    describe(c, { changed: ['name'] })
    return c.json(cardOf(c, { ...workspace, name }, role), 200, NO_STORE)
  }
  const removeWorkspace: RouteHandler<WorkspaceRoutes['remove']> = async (c) => {
    const { workspace } = await placeIn(c, c.req.valid('param').id, 'owner')
    sharedOnly(workspace, 'it goes with your account.')
    await config.endGrants(await repo.grantsOf({ workspaceId: workspace.id }))
    await privacy.eraseWorkspace(workspace.id)
    return c.body(null, 204)
  }
  const members: RouteHandler<WorkspaceRoutes['members']> = async (c) => { const { workspace } = await placeIn(c, c.req.valid('param').id); return c.json(list(c, `/api/workspaces/${workspace.id}/members`, 'members', await repo.members(workspace.id)), 200, NO_STORE) }
  const setRole: RouteHandler<WorkspaceRoutes['setRole']> = async (c) => {
    const { id, user } = c.req.valid('param')
    await placeIn(c, id, 'owner')
    const target = await repo.member(id, user)
    if (!target || target.role === 'owner') throw new ProblemError('not_found', { detail: target ? 'To change who owns the workspace, hand it over (POST …/owner).' : 'Nobody with that id is in this workspace.' })
    await repo.setRole(id, user, c.req.valid('json').role)
    describe(c, { action: 'member.role_changed', changed: ['role'] })
    return c.body(null, 204)
  }
  const removeMember: RouteHandler<WorkspaceRoutes['removeMember']> = async (c) => {
    const { id, user } = c.req.valid('param')
    const me = await placeIn(c, id, 'member', true)
    const target = await repo.member(id, user)
    if (!target) throw new ProblemError('not_found', { detail: 'Nobody with that id is in this workspace.' })
    if (target.role === 'owner') throw new ProblemError('conflict', { detail: 'The owner can’t leave or be removed: hand the workspace over first, or delete it.' })
    if (user !== me.user.id && RANK[me.role] <= RANK[target.role]) throw new ProblemError('forbidden', { detail: 'Admins remove members; only the owner removes an admin.' })
    // Their apps in this workspace stop too; their keys find no membership
    const theirs = new Set(await repo.grantsOf({ userId: user }))
    await config.endGrants((await repo.grantsOf({ workspaceId: id })).filter((grant) => theirs.has(grant)))
    await repo.removeMember(id, user)
    describe(c, { action: user === me.user.id ? 'member.left' : 'member.removed' })
    return c.body(null, 204)
  }
  const handOver: RouteHandler<WorkspaceRoutes['handOver']> = async (c) => {
    const { workspace, user } = await placeIn(c, c.req.valid('param').id, 'owner')
    sharedOnly(workspace, 'it can’t be handed over.')
    const to = c.req.valid('json').user
    if (to === user.id) throw new ProblemError('bad_request', { detail: 'You own it already: name another member.' })
    if (!(await repo.handOver(workspace.id, user.id, to))) throw new ProblemError('conflict', { detail: 'Not handed over: that person is not in the workspace, or it changed hands meanwhile.' })
    describe(c, { action: 'workspace.handed_over', subject: { type: 'user', id: to } })
    return c.body(null, 204)
  }
  const inviteCard = (row: InviteRow) => ({ id: row.id, email: row.email, role: row.role, createdAt: row.createdAt, expiresAt: row.expiresAt })
  const invites: RouteHandler<WorkspaceRoutes['invites']> = async (c) => { const { workspace } = await placeIn(c, c.req.valid('param').id, 'admin'); return c.json(list(c, `/api/workspaces/${workspace.id}/invites`, 'invites', (await repo.invites(workspace.id)).map(inviteCard)), 200, NO_STORE) }
  const invite: RouteHandler<WorkspaceRoutes['invite']> = async (c) => {
    const { workspace, user, role: mine } = await placeIn(c, c.req.valid('param').id, 'admin')
    sharedOnly(workspace, 'make a shared one to invite people.')
    const { email: typed, role } = c.req.valid('json')
    const email = typed.toLowerCase()
    if (role === 'admin' && mine !== 'owner') throw new ProblemError('forbidden', { detail: 'Only the owner can invite someone as an admin.' })
    const now = Date.now()
    if ((await config.guards.count(`account-invites ${user.id}`, HOUR, now)).used > MOST.invitesAnHour) throw new ProblemError('too_many_requests', { detail: `At most ${MOST.invitesAnHour} invites an hour.`, headers: { 'retry-after': '3600' } })
    if ((await repo.members(workspace.id)).some((one) => one.email === email)) throw new ProblemError('conflict', { detail: `${email} is in this workspace already.` })
    const code = randomLetters(32)
    const row: InviteRow = { id: newId('inv'), workspaceId: workspace.id, email, role, codeHash: hashApiKey(code), createdAt: new Date(now).toISOString(), expiresAt: new Date(now + INVITE_DAYS * 24 * HOUR).toISOString() }
    await repo.invite(row)
    const me = await repo.user(user.id)
    try {
      await config.sendMail(inviteMail(config.name, email, me?.name || user.email, workspace.name, `${appOrigin}/join?code=${code}`))
    } catch {
      await repo.removeInvite(workspace.id, row.id)
      throw new ProblemError('upstream', { detail: 'The invite could not be mailed, so none was made. Try again in a minute.' })
    }
    describe(c, { action: 'member.invited', subject: { type: 'invite', id: row.id } })
    return c.json(inviteCard(row), 201, NO_STORE)
  }
  const removeInvite: RouteHandler<WorkspaceRoutes['removeInvite']> = async (c) => {
    const { id, invite: inviteId } = c.req.valid('param')
    await placeIn(c, id, 'admin')
    if (!(await repo.removeInvite(id, inviteId))) throw new ProblemError('not_found', { detail: 'No such open invite.' })
    describe(c, { action: 'invite.withdrawn' })
    return c.body(null, 204)
  }
  /** Joins with an invite's code; the same refusal for a wrong, used, expired or another person's code. */
  const joinWith = async (user: { id: string; email: string }, code: string) => {
    const found = await repo.inviteByCode(hashApiKey(code.trim()))
    if (!found || found.invite.email !== user.email.toLowerCase() || !(await repo.join(found.invite, user.id))) return null
    return (await repo.member(found.workspace.id, user.id))!
  }
  const join: RouteHandler<WorkspaceRoutes['join']> = async (c) => {
    const user = requireSession(c)
    const place = await joinWith(user, c.req.valid('json').code)
    if (!place) throw new ProblemError('not_found', { detail: `This invite doesn’t work: it was used, taken back or has expired, or it was sent to another address than ${user.email}.` })
    describe(c, { action: 'member.joined', subject: { type: 'user', id: user.id }, workspace: place.workspace.id })
    return c.json(cardOf(c, place.workspace, place.role), 200, NO_STORE)
  }
  const workspaceAudit: RouteHandler<WorkspaceRoutes['audit']> = async (c) => {
    const { workspace } = await placeIn(c, c.req.valid('param').id, 'admin')
    if (!audit) throw new ProblemError('not_found', { detail: 'This app keeps no audit log.' })
    return c.json((await auditPage(c, audit, c.req.valid('query'), { workspace: workspace.id })) as never, 200, NO_STORE)
  }

  // ── The users, for whoever runs the app ──

  const operator = (c: Context) => {
    const caller = callerOf(c)
    if (!caller || !hasScope(caller, 'admin')) throw new ProblemError('forbidden', { detail: 'Users are for whoever runs the app: this needs the owner, or a key or agent with the admin scope.' })
    return caller
  }
  const missing = (id: string) => new ProblemError('not_found', { detail: `No user ${id}. GET /api/users finds them.` })
  const userCard = (c: Context, row: UserRow) => ({ id: row.id, email: row.email, name: row.name, joinedAt: row.createdAt.toISOString(), suspended: Boolean(row.suspendedAt), suspendedAt: row.suspendedAt?.toISOString() ?? null, suspendedReason: row.suspendedReason, _links: linksOf(originOf(c), { self: `/api/users/${row.id}`, audit: audit ? { path: `/api/audit?user=${row.id}` } : null }) })
  const userDetail = async (c: Context, row: UserRow) => {
    const [logins, sessions, apps, keys, places] = await Promise.all([repo.logins(row.id), repo.sessions(row.id), repo.apps(row.id), repo.keys(row.id), repo.workspacesOf(row.id)])
    return { ...userCard(c, row), logins: ['email', ...new Set(logins.map(({ provider }) => provider).filter((provider) => provider === 'apple' || provider === 'google'))], lastSeenAt: sessions[0]?.lastSeenAt.toISOString() ?? null, devices: sessions.length, connectedApps: apps.length, keys: keys.length, workspaces: places.map(({ workspace, role }) => ({ id: workspace.id, name: workspace.name, personal: workspace.personal, role })) }
  }
  /** Past the hourly limit an operator who is no person waits for the owner: the request they are given, or null to go on. */
  const heldFor = async (caller: Caller, action: 'suspend' | 'delete', userId: string, reason: string | null) => {
    if (config.hourlyLimit === false || caller.kind === 'person') return null
    const { used } = await config.guards.count('account-changes', HOUR, Date.now())
    if (used <= config.hourlyLimit) return null
    const row = await repo.addRequest({ action, userId, reason, requestedBy: nameOf(caller) })
    return { held: true as const, request: row.id, detail: `More than ${config.hourlyLimit} suspensions and deletions in an hour: this one waits for the owner, who approves it signed in (POST /api/user-requests/${row.id}).` }
  }
  const suspend = async (id: string, reason: string | null) => {
    await repo.updateUser(id, { suspendedAt: new Date(), suspendedReason: reason })
    await repo.endSessions(id)
  }

  const users: RouteHandler<UserRoutes['list']> = async (c) => {
    operator(c)
    const { q, status, limit, cursor } = c.req.valid('query')
    const scope = { path: '/api/users', sortBy: 'id', order: 'desc' as const, filter: JSON.stringify([q, status]) }
    const rows = await repo.users({ q, status, before: decodeCursor(cursor, z.object({ id: z.string() }), scope)?.id, limit })
    const items = rows.slice(0, limit)
    return c.json(pageOf({ origin: originOf(c), path: '/api/users', scope, query: { q, status, limit }, name: 'users', items: items.map((row) => userCard(c, row)), next: rows.length > limit ? { id: items.at(-1)!.id } : null }) as never, 200, NO_STORE)
  }
  const user: RouteHandler<UserRoutes['get']> = async (c) => {
    operator(c)
    const row = await repo.user(c.req.valid('param').id)
    if (!row) throw missing(c.req.valid('param').id)
    // Looking someone up is worth knowing about, unlike any other read
    await audit?.recordFirst(c, { action: 'user.viewed', subject: { type: 'user', id: row.id } })
    return c.json(await userDetail(c, row), 200, NO_STORE)
  }
  const setStatus: RouteHandler<UserRoutes['setStatus']> = async (c) => {
    const caller = operator(c)
    const { id } = c.req.valid('param')
    const { suspended, reason = null } = c.req.valid('json')
    const row = await repo.user(id)
    if (!row) throw missing(id)
    if (suspended && !reason) throw new ProblemError('bad_request', { detail: 'Say why in `reason`: it is kept in the audit log, and whoever restores them needs it.' })
    if (suspended !== Boolean(row.suspendedAt)) {
      const held = suspended ? await heldFor(caller, 'suspend', id, reason) : null
      if (held) { describe(c, { action: 'user.suspension_held', subject: { type: 'user', id }, reason }); return c.json(held, 202, NO_STORE) }
      await audit?.recordFirst(c, { action: suspended ? 'user.suspended' : 'user.restored', subject: { type: 'user', id }, reason })
      if (suspended) await suspend(id, reason)
      else await repo.updateUser(id, { suspendedAt: null, suspendedReason: null })
    } else audit?.omit(c)
    return c.json(await userDetail(c, (await repo.user(id))!), 200, NO_STORE)
  }
  const signOut: RouteHandler<UserRoutes['signOut']> = async (c) => {
    operator(c)
    const { id } = c.req.valid('param')
    if (!(await repo.user(id))) throw missing(id)
    await repo.endSessions(id)
    describe(c, { action: 'user.signed_out', subject: { type: 'user', id } })
    return c.body(null, 204)
  }
  const removeUser: RouteHandler<UserRoutes['remove']> = async (c) => {
    const caller = operator(c)
    const { id } = c.req.valid('param')
    const { dryRun, deleteShared } = c.req.valid('query')
    if (!(await repo.user(id))) throw missing(id)
    if (dryRun === 'true') { audit?.omit(c); return c.json(await deletionOf(c, id, `/api/users/${id}`), 200, NO_STORE) }
    // Before the limit counts it: one that can't go through anyway takes no place
    if (deleteShared !== 'true') await assertFree(id)
    // The owner approves a deletion as it was asked: shared workspaces are named again there
    const held = await heldFor(caller, 'delete', id, null)
    if (held) { describe(c, { action: 'user.deletion_held', subject: { type: 'user', id } }); return c.json(held, 202, NO_STORE) }
    await config.removeUser(id, { deleteShared: deleteShared === 'true', first: async () => { await audit?.recordFirst(c, { action: 'user.deleted', subject: { type: 'user', id } }) } })
    return c.body(null, 204)
  }
  const assertFree = async (id: string) => {
    const blockedBy = (await config.ownedShared(id)).filter((one) => one.members > 1)
    if (blockedBy.length) throw new ProblemError('conflict', { detail: `They own shared workspaces: ${blockedBy.map((one) => one.name).join(', ')}. Each must be handed over or deleted first.`, extensions: { blockedBy } })
  }
  const exportUser: RouteHandler<UserRoutes['export']> = async (c) => {
    operator(c)
    const { id } = c.req.valid('param')
    if (!(await repo.user(id))) throw missing(id)
    const row = await startFor(c, id)
    describe(c, { action: 'export.requested', subject: { type: 'user', id } })
    return c.json(exportCard(row), 202, NO_STORE)
  }
  const stats: RouteHandler<UserRoutes['stats']> = async (c) => { operator(c); return c.json({ ...(await repo.stats()), _links: linksOf(originOf(c), { self: '/api/user-stats' }) }, 200, NO_STORE) }
  const requests: RouteHandler<UserRoutes['requests']> = async (c) => {
    operator(c)
    const rows = await repo.requests()
    return c.json(list(c, '/api/user-requests', 'requests', rows.map(({ request, email, name }) => ({ id: request.id, action: request.action, user: { id: request.userId, email, name }, reason: request.reason, requestedBy: request.requestedBy, createdAt: request.createdAt }))), 200, NO_STORE)
  }
  const decide: RouteHandler<UserRoutes['decide']> = async (c) => {
    if (operator(c).kind !== 'person') throw new ProblemError('forbidden', { detail: 'Only the owner, signed in, can approve or refuse: a key or an agent can’t approve what it asked for.' })
    const { id } = c.req.valid('param')
    const { approve } = c.req.valid('json')
    const found = (await repo.requests()).find(({ request }) => request.id === id)
    if (!found) throw new ProblemError('not_found', { detail: 'No such request: it was decided already, or its user is gone.' })
    if (approve && found.request.action === 'delete') await assertFree(found.request.userId)
    const request = await repo.takeRequest(id)
    if (!request) throw new ProblemError('not_found', { detail: 'Decided meanwhile.' })
    const subject = { type: 'user', id: request.userId }
    if (!approve) { describe(c, { action: 'user_request.refused', subject }); return c.body(null, 204) }
    if (request.action === 'suspend') {
      await audit?.recordFirst(c, { action: 'user.suspended', subject, reason: request.reason })
      await suspend(request.userId, request.reason)
    } else await config.removeUser(request.userId, { first: async () => { await audit?.recordFirst(c, { action: 'user.deleted', subject, reason: request.reason }) } })
    return c.body(null, 204)
  }

  return {
    account: { account, updateAccount, deletion, deleteAccount, devices, signOutOthers, signOutDevice, apps, disconnect, keys, createKey, removeKey, consents, setConsent, exports, startExport, exportFile },
    workspaces: { list: workspaces, create: createWorkspace, get: getWorkspace, rename, remove: removeWorkspace, members, setRole, removeMember, handOver, invites, invite, removeInvite, join, audit: workspaceAudit },
    users: { list: users, get: user, setStatus, signOut, remove: removeUser, export: exportUser, stats, requests, decide },
    fileFor, joinWith, assertFree,
  }
}
