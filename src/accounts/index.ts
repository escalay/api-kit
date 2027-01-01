/**
 * Accounts for the users of an app: sign in with a mailed code, Apple or Google; a workspace each (and shared ones, when
 * the app wants them); their devices, connected apps and API keys; a copy of their data and deleting it; and the users
 * for whoever runs the app. Better Auth does the signing in, over the app's own database; every way in (browser, phone,
 * key, connected app) is the same `user` caller.
 *
 * @example
 * const accounts = await createAccounts({ db, name: 'Notes', origin: env.PUBLIC_ORIGIN, secret: env.ACCOUNTS_SECRET, sendMail, audit })
 * const oauth = createOAuth({ name: 'Notes', signingKey, store, owner, users: accounts.oauth })
 * const app = createAgentApi({ …, oauth, auth: { realm, keys, open: ACCOUNTS_OPEN_PATHS, users: accounts.users(['/api/notes', '/api/notes/*', '/mcp']) } })
 * accounts.register(app, { oauth })
 */
import type { OpenAPIHono } from '@hono/zod-openapi'
import { createHash } from 'node:crypto'
import type { Context } from 'hono'
import type { Audit } from '../audit/index.js'
import { approvedByUser, type Caller, type UserCaller, type UsersOptions } from '../core/auth.js'
import { addressOf, neverKeep, type AddressTrust, type GuardStore } from '../core/guards.js'
import type { AgentBrand } from '../core/discovery.js'
import { mountedOf, recordMounted } from '../core/discovery.js'
import { ProblemError, problemResponse } from '../core/problem.js'
import { dbGuardStore } from '../db/guards.js'
import { migrate, type Db } from '../db/index.js'
import type { OAuthUsers } from '../oauth/index.js'
import { accountHandlers } from './handlers.js'
import { createIdentity, factsOf } from './identity.js'
import { codeMail, printMail, type SendMail } from './mail.js'
import { createPages, escape } from './pages.js'
import { createPrivacy, type FileStore, type PersonalData } from './privacy.js'
import { accountsRepo, personalWorkspaceOf } from './repo.js'
import { ACCOUNT_TAG, accountRoutes, userRoutes, USERS_TAG, WORKSPACES_TAG, workspaceRoutes } from './routes.js'
import { ACCOUNTS_MIGRATIONS } from './schema.js'
import { AUTH_BASE, createSignIn, isAuthPath, type AppleLogin, type GoogleLogin, type SignUp } from './signin.js'

export { factsOf, requireSession, requireWorkspace, WORKSPACE_HEADER, type SessionFacts } from './identity.js'
export { printMail, resendMail, type AccountMail, type SendMail } from './mail.js'
export type { FileStore, PersonalData } from './privacy.js'
export { personalWorkspaceOf } from './repo.js'
export { ACCOUNT_TAG, USERS_TAG, WORKSPACES_TAG } from './routes.js'
export * from './schema.js'
export type { AppleLogin, GoogleLogin, SignUp } from './signin.js'
export { accountTools, userTools } from './tools.js'

/** Paths anyone may open: signing in, an invite's link and an export's link. Their answers sign people in, so none is kept for an Idempotency-Key. */
export const ACCOUNTS_OPEN_PATHS = ['/auth/*', '/sign-in', '/sign-in/*', '/join', '/account-exports/*']

export type AccountsConfig = {
  db: Db
  /** The app's name, in mails and on the pages. */
  name: string
  /** The one public address (`https://notes.example`): cookies, mails and Apple's and Google's checks depend on it. */
  origin: string
  /** Signs sessions: 32 random bytes or more. Changing it signs everyone out. */
  secret: string
  /** `personal` (default): one user, one workspace, nothing to share. `shared`: users also make workspaces and invite people. */
  workspaces?: 'personal' | 'shared'
  /** What a workspace is called on the pages (default `Workspace`). */
  workspaceLabel?: string
  /** Who may make an account: anyone (`open`, the default), only invited addresses, or nobody. A function is asked each time, with the address in lower case. */
  signUp?: SignUp | ((email: string) => SignUp | Promise<SignUp>)
  /** Sends the mails (`resendMail`). Left out, they are printed, which only a local address allows. */
  sendMail?: SendMail
  google?: GoogleLogin
  apple?: AppleLogin
  /** Other origins that may sign in here, such as a local web server during development. */
  trustedOrigins?: string[]
  /** The terms users must accept: a new `version` is asked again, and nothing but the account works until they do. */
  terms?: { version: string; url: string; privacyUrl?: string }
  /** The least age, said on the sign-in page: a user confirms it by going on. */
  minimumAge?: number
  /** Optional choices (`{ research: { title, description } }`): no until the user says yes, and theirs to take back. */
  consents?: Record<string, { title: string; description?: string }>
  /** What features keep about people: read for a copy of someone's data, emptied when they go. A function is asked each time. */
  personalData?: PersonalData[] | (() => PersonalData[])
  /** Where copies of people's data wait (the object-store part's stores fit). Left out: the database. */
  files?: FileStore
  /** Runs before a user is deleted: another service's records. A throw stops the deletion, to be tried again. */
  onDelete?: (user: { id: string; email: string }) => Promise<void>
  /** The app's audit log (`createAudit`). */
  audit?: Audit
  /** Where the hourly counts are kept (default the database). */
  guards?: GuardStore
  /** Suspensions and deletions an hour by keys and agents before the rest wait for the owner (default 20); false for no limit. */
  hourlyLimit?: number | false
  /** What a user's own key starts with (default `uk`). */
  keyPrefix?: string
  /** Days a session lasts unused (default 30). */
  sessionDays?: number
  /** Where people land after signing in when nothing sent them (default `/`). */
  home?: string
  brand?: AgentBrand
  /** Where a caller's address is read, for the sign-in limits (default the app's own `address`). */
  address?: AddressTrust
}

const WORKING = new WeakMap<object, () => Promise<void>>()
const isLocal = (origin: string) => ['localhost', '127.0.0.1', '[::1]'].includes(new URL(origin).hostname) || new URL(origin).hostname.endsWith('.test')

export const createAccounts = async (config: AccountsConfig) => {
  const { db, name, audit, terms } = config
  const origin = new URL(config.origin).origin
  const shared = config.workspaces === 'shared'
  if (config.secret.length < 32) throw new Error('createAccounts: `secret` must be 32 characters or more (openssl rand -base64 32).')
  if (!config.sendMail && !isLocal(origin)) throw new Error('createAccounts: give `sendMail` (resendMail): sign-in codes are only printed on a local address.')
  if (new URL(origin).protocol !== 'https:' && !isLocal(origin)) throw new Error(`createAccounts: ${origin} is not https: sessions would travel in the open.`)
  const sendMail = config.sendMail ?? printMail
  await migrate(db, 'accounts', ACCOUNTS_MIGRATIONS)
  const repo = accountsRepo(db)
  const guards = config.guards ?? (await dbGuardStore(db))
  const personalData = () => (typeof config.personalData === 'function' ? config.personalData() : (config.personalData ?? []))
  const privacy = createPrivacy({ db, repo, name, origin, personalData, files: config.files, sendMail, audit })

  const signIn = createSignIn({
    db, repo, name, origin, secret: config.secret, sessionDays: config.sessionDays ?? 30, trustedOrigins: config.trustedOrigins, google: config.google, apple: config.apple,
    signUp: (email) => (typeof config.signUp === 'function' ? config.signUp(email) : (config.signUp ?? 'open')),
    sendCode: (email, code) => sendMail(codeMail(name, email, code)),
    onSignedUp: async (user) => {
      await repo.ensurePersonal(user.id, user.name || user.email.split('@')[0]!)
      await audit?.record({ action: 'user.joined', subject: { type: 'user', id: user.id } }, asUser(user.id))
    },
    onSignedIn: async (userId) => { await audit?.record({ action: 'user.signed_in', subject: { type: 'user', id: userId } }, asUser(userId)) },
  })
  const asUser = (id: string): UserCaller => ({ kind: 'user', id, email: '', via: 'web', scopes: [], workspace: personalWorkspaceOf(id) })
  const identity = createIdentity({ repo, signIn })

  // ── The app's OAuth server: who approves, and what is kept of each approval ──

  let endGrant: ((grant: string) => Promise<unknown>) | undefined
  const endGrants = async (grants: string[]) => {
    for (const grant of grants) {
      await endGrant?.(grant)
      await repo.removeApps({ grantId: grant })
    }
  }
  const here = (c: Context) => new URL(c.req.url).pathname + new URL(c.req.url).search
  const oauth: OAuthUsers = {
    of: async (c) => {
      const found = await identity.sessionUser(c)
      return found ? { id: found.user.id, email: found.user.email } : null
    },
    signIn: (c) => c.redirect(`/sign-in?return_to=${encodeURIComponent(here(c))}`),
    fields: async (_c, user) => {
      const places = shared ? await repo.workspacesOf(user.id) : []
      if (places.length < 2) return ''
      return `<label style="width:100%">${escape(config.workspaceLabel ?? 'Workspace')} <select name="choice.workspace" style="font:inherit;padding:8px;border-radius:8px;max-width:100%">${places.map(({ workspace }) => `<option value="${escape(workspace.id)}">${escape(workspace.name)}</option>`).join('')}</select></label>`
    },
    onGrant: async (grant) => {
      const userId = approvedByUser(grant.approver)
      if (userId === null) return true
      const workspaceId = grant.data?.workspace ?? personalWorkspaceOf(userId)
      const user = await repo.user(userId)
      // The form was the browser's to change: only a workspace they are in, and only while they may come in
      if (!user || user.suspendedAt || !(await repo.member(workspaceId, userId))) return false
      await repo.addApp({ grantId: grant.grant, userId, workspaceId, clientId: grant.client.id, name: grant.client.name.slice(0, 80), scopes: grant.scopes.join(' '), createdAt: new Date().toISOString(), lastUsedAt: null })
      await audit?.record({ action: 'app.connected', subject: { type: 'app', id: grant.grant }, workspace: workspaceId }, { ...asUser(userId), via: 'connected_app', app: grant.client.name })
      return true
    },
    onRevoke: async ({ grant, client, reason }) => {
      if (!grant && !client) return
      const ended = await repo.removeApps(grant ? { grantId: grant } : { clientId: client })
      for (const app of ended) await audit?.record({
        action: 'app.revoked', subject: { type: 'user', id: app.userId }, workspace: app.workspaceId, reason,
      })
    },
  }

  // ── Leaving ──

  const ownedShared = async (id: string) => {
    const owned = (await repo.workspacesOf(id)).filter(({ workspace, role }) => role === 'owner' && !workspace.personal)
    return Promise.all(owned.map(async ({ workspace }) => ({ id: workspace.id, name: workspace.name, members: await repo.memberCount(workspace.id) })))
  }
  /** Deletes a user and what is theirs. Every step can run twice: what a failure leaves, trying again finishes; the user goes last. */
  const removeUser = async (id: string, { first }: { first?: () => Promise<void> } = {}) => {
    const user = await repo.user(id)
    if (!user) return
    await handle.assertFree(id)
    if (!user.deleting) {
      if (config.onDelete) {
        await audit?.record({ action: 'user.deletion_requested', subject: { type: 'user', id } })
        await config.onDelete({ id, email: user.email })
      }
      await handle.assertFree(id)
      if (first) await first()
      else await audit?.record({ action: 'user.deleted', subject: { type: 'user', id } })
      await repo.updateUser(id, { deleting: true, suspendedAt: new Date() })
    }
    // Nothing of theirs works from here on
    await repo.endSessions(id)
    await endGrants(await repo.grantsOf({ userId: id }))
    await privacy.eraseWorkspace(personalWorkspaceOf(id))
    await privacy.unsign(id)
    for (const row of await repo.exports(id)) await privacy.removeFile(row)
    await audit?.forgetUser(id, personalWorkspaceOf(id))
    await repo.removeUser(id)
  }

  // ── Work after the answer ──

  let working: Promise<void> | null = null
  /** Makes the exports that wait, one at a time. */
  const build = () => (working ??= (async () => { while (await privacy.buildNext()); })().finally(() => { working = null }))
  /**
   * The app's housekeeping: waiting exports, and what expired (sessions, codes, invites, exports, old audit entries).
   * Run it on a schedule, every few minutes on Node, from the `scheduled` handler on Workers.
   */
  const work = async () => {
    for (const { id } of await repo.deleting()) await removeUser(id)
    await build()
    await privacy.notifyReady()
    await privacy.dropExpired()
    await repo.sweep()
    await audit?.prune()
  }

  const handle = accountHandlers({ name, origin, repo, privacy, guards, audit, terms, consents: config.consents ?? {}, keyPrefix: config.keyPrefix ?? 'uk', hourlyLimit: config.hourlyLimit ?? 20, sendMail, endGrants, removeUser, ownedShared })

  /** `auth.users`: the account's own routes, and the app's that users may call. */
  const users = (paths: string[] = []): UsersOptions => ({ of: identity.of, ofGrant: identity.ofGrant, ofKey: identity.ofKey, paths: ['/api/account', '/api/account/*', ...(shared ? ['/api/workspaces', '/api/workspaces/*'] : []), ...paths] })

  // ── Signing in ──

  /** A caller's address as an IP Better Auth will count: its own where it is one, else one made from it (a /64, `local`). */
  const countedAddress = (c: Context) => {
    const digest = createHash('sha256').update(addressOf(c, config.address)).digest('hex')
    return `fd${digest.slice(0, 2)}:${digest.slice(2, 6)}:${digest.slice(6, 10)}:${digest.slice(10, 14)}::1`
  }
  /** Asks Better Auth as this caller, through its handler, so its limits count. */
  const ask = (c: Context, path: string, body: unknown) => {
    const headers = new Headers({ 'content-type': 'application/json', origin, 'x-kit-address': countedAddress(c) })
    for (const one of ['cookie', 'user-agent']) { const value = c.req.header(one); if (value) headers.set(one, value) }
    return signIn.handler(new Request(`${origin}${AUTH_BASE}${path}`, { method: 'POST', headers, body: JSON.stringify(body) }))
  }
  /** Only a place on this site, so a link to the sign-in page can't send anyone elsewhere after it. */
  const safeReturn = (to: string | undefined) => {
    const home = config.home ?? '/'
    if (!to || !to.startsWith('/') || !URL.canParse(to, origin)) return home
    const url = new URL(to, origin)
    return url.origin === origin ? url.pathname + url.search : home
  }
  const providers = [...(config.apple?.clientId && config.apple.clientSecret ? ['apple' as const] : []), ...(config.google?.clientSecret ? ['google' as const] : [])]
  /** Going on past the sign-in page's words is accepting the terms. */
  const acceptTerms = async (userId: string) => {
    const user = terms && (await repo.user(userId))
    if (!terms || !user || user.termsVersion === terms.version) return
    await repo.updateUser(userId, { termsVersion: terms.version })
    await repo.addConsent(userId, 'terms', true, terms.version)
  }
  /** The session leaves in the cookie, and to a phone in `set-auth-token`: never where a page's script could read it. */
  const sealed = async (answer: Response, browser: boolean) => {
    const headers = new Headers(answer.headers)
    headers.set('cache-control', 'no-store')
    headers.delete('content-length')
    if (browser) { headers.delete('set-auth-token'); headers.delete('access-control-expose-headers') }
    if (!answer.headers.get('content-type')?.includes('json')) return new Response(answer.body, { status: answer.status, headers })
    const said = (await answer.json()) as { token?: string; session?: { token?: string } } | null
    if (said) { delete said.token; if (said.session) delete said.session.token }
    return new Response(JSON.stringify(said), { status: answer.status, headers })
  }
  const withCookies = (answer: Response, from: Response) => {
    const out = new Response(answer.body, answer)
    for (const cookie of from.headers.getSetCookie()) out.headers.append('set-cookie', cookie)
    return out
  }

  const register = (app: OpenAPIHono, { oauth: server }: { oauth?: { revokeGrant: (grant: string) => Promise<unknown> } } = {}) => {
    WORKING.set(app, work)
    recordMounted(app, { hostname: new URL(origin).hostname })
    endGrant = server?.revokeGrant
    const pages = createPages({ name, brand: config.brand ?? mountedOf(app).brand, terms, minimumAge: config.minimumAge })
    /** A form posted from another site signs nobody in or out. */
    const fromHere = (c: Context) => {
      const site = c.req.header('sec-fetch-site')
      return site ? site === 'same-origin' : c.req.header('origin') === origin
    }
    const form = async (c: Context) => Object.fromEntries(Object.entries(await c.req.parseBody()).map(([key, value]) => [key, typeof value === 'string' ? value : '']))
    const elsewhere = (c: Context) => pages.say(c, 'Start again', 'This form came from another page. Open the sign-in page and try again.', 403, '<p><a href="/sign-in">Sign in</a></p>')

    app.use('*', async (c, next) => {
      const caller = c.get('caller' as never) as Caller | undefined
      if (terms && caller?.kind === 'user' && !c.req.path.startsWith('/api/account')) {
        const facts = factsOf(c)
        if (facts && facts.termsVersion !== terms.version) return problemResponse(c, 'forbidden', { detail: 'The terms changed or were never accepted: show them, then PUT /api/account/consents/terms.', extensions: { reason: 'terms', terms } })
      }
      return next()
    })

    for (const path of ACCOUNTS_OPEN_PATHS) app.use(path, async (c, next) => { neverKeep(c); await next() })

    app.on(['GET', 'POST'], `${AUTH_BASE}/*`, async (c) => {
      if (!isAuthPath(c.req.path)) throw new ProblemError('not_found', { detail: 'No such sign-in route. GET /api/account and its links have the rest.' })
      const request = new Request(c.req.raw)
      request.headers.set('x-kit-address', countedAddress(c))
      const leaving = audit && c.req.path === '/auth/sign-out' && c.req.method === 'POST' ? await identity.sessionUser(c) : null
      const response = await signIn.handler(request)
      if (leaving && response.ok) {
        const id = leaving.user.id
        const via = c.req.header('authorization') ? 'phone' : 'web'
        await audit?.record({ action: 'user.signed_out', subject: { type: 'user', id } }, { ...asUser(id), via })
      }
      return sealed(response, c.req.header('sec-fetch-site') !== undefined || c.req.header('origin') !== undefined)
    })

    app.get('/sign-in/options', (c) => c.json({ providers, shared }, 200, { 'cache-control': 'no-store' }))
    app.get('/sign-in', async (c) => {
      const returnTo = safeReturn(c.req.query('return_to'))
      if (await identity.sessionUser(c)) return c.redirect(returnTo)
      return pages.email(c, { returnTo, providers, note: c.req.query('error') ? 'That didn’t work. Try again, or use a code.' : undefined })
    })
    app.post('/sign-in', async (c) => {
      if (!fromHere(c)) return elsewhere(c)
      const { email = '', return_to } = await form(c)
      const returnTo = safeReturn(return_to)
      const answer = await ask(c, '/email-otp/send-verification-otp', { email: email.trim().toLowerCase(), type: 'sign-in' })
      if (answer.status === 429) return pages.email(c, { returnTo, providers, email, note: 'Too many codes asked for. Wait a minute, then try again.' }, 429)
      if (!answer.ok) return pages.email(c, { returnTo, providers, email, note: answer.status >= 500 ? 'The mail could not be sent. Try again in a minute.' : 'That doesn’t look like an email address.' }, 400)
      return pages.code(c, { returnTo, email: email.trim().toLowerCase() })
    })
    app.post('/sign-in/code', async (c) => {
      if (!fromHere(c)) return elsewhere(c)
      const { email = '', code = '', return_to } = await form(c)
      const returnTo = safeReturn(return_to)
      const answer = await ask(c, '/sign-in/email-otp', { email, otp: code.replace(/\s/g, '') })
      const said = (await answer.clone().json().catch(() => ({}))) as { code?: string; message?: string; user?: { id: string } }
      if (answer.status === 429) return pages.code(c, { returnTo, email, note: 'Too many tries. Wait a minute, then try again.' }, 429)
      if (!answer.ok || !said.user) {
        const told = said.code === 'ACCOUNT_SUSPENDED' || said.code === 'SIGN_UP_CLOSED' ? said.message : 'That code is wrong or has expired. Check it, or ask for another.'
        return pages.code(c, { returnTo, email, note: told }, 400)
      }
      await acceptTerms(said.user.id)
      return withCookies(c.redirect(returnTo, 303), answer)
    })
    app.post('/sign-in/:provider{apple|google}', async (c) => {
      if (!fromHere(c)) return elsewhere(c)
      const provider = c.req.param('provider') as 'apple' | 'google'
      const returnTo = safeReturn((await form(c)).return_to)
      const answer = providers.includes(provider) ? await ask(c, '/sign-in/social', { provider, callbackURL: `/sign-in/done?return_to=${encodeURIComponent(returnTo)}`, errorCallbackURL: '/sign-in', disableRedirect: true }) : null
      const { url } = answer?.ok ? ((await answer.clone().json()) as { url?: string }) : {}
      if (!answer || !url) return pages.email(c, { returnTo, providers, note: 'That didn’t work. Try again, or use a code.' }, 400)
      return withCookies(c.redirect(url, 303), answer)
    })
    app.get('/sign-in/done', async (c) => {
      const found = await identity.sessionUser(c)
      if (found) await acceptTerms(found.user.id)
      return c.redirect(found ? safeReturn(c.req.query('return_to')) : '/sign-in?error=1')
    })

    app.get('/account-exports/:id', async (c) => {
      const found = await identity.sessionUser(c)
      if (!found) return c.redirect(`/sign-in?return_to=${encodeURIComponent(c.req.path)}`)
      return (await handle.fileFor(found.user.id, c.req.param('id'))) ?? pages.say(c, 'This copy is gone', `It was removed after seven days, or it belongs to another account than ${found.user.email}. You can ask for a new one in your account.`, 404)
    })

    const on = accountRoutes()
    const own = handle.account
    app.openapi(on.account, own.account); app.openapi(on.updateAccount, own.updateAccount); app.openapi(on.deletion, own.deletion); app.openapi(on.deleteAccount, own.deleteAccount)
    app.openapi(on.devices, own.devices); app.openapi(on.signOutOthers, own.signOutOthers); app.openapi(on.signOutDevice, own.signOutDevice)
    app.openapi(on.apps, own.apps); app.openapi(on.disconnect, own.disconnect)
    app.openapi(on.keys, own.keys); app.openapi(on.createKey, own.createKey); app.openapi(on.removeKey, own.removeKey)
    app.openapi(on.consents, own.consents); app.openapi(on.setConsent, own.setConsent)
    app.openapi(on.exports, own.exports); app.openapi(on.startExport, own.startExport); app.openapi(on.exportFile, own.exportFile)

    if (shared) {
      const at = workspaceRoutes()
      const w = handle.workspaces
      app.openapi(at.list, w.list); app.openapi(at.create, w.create); app.openapi(at.get, w.get); app.openapi(at.rename, w.rename); app.openapi(at.remove, w.remove)
      app.openapi(at.members, w.members); app.openapi(at.setRole, w.setRole); app.openapi(at.removeMember, w.removeMember); app.openapi(at.handOver, w.handOver)
      app.openapi(at.invites, w.invites); app.openapi(at.invite, w.invite); app.openapi(at.removeInvite, w.removeInvite); app.openapi(at.join, w.join)
      if (audit) app.openapi(at.audit, w.audit)

      app.get('/join', async (c) => {
        const found = await identity.sessionUser(c)
        if (!found) return c.redirect(`/sign-in?return_to=${encodeURIComponent(here(c))}`)
        const code = c.req.query('code') ?? ''
        const invite = await repo.inviteByCode(createHash('sha256').update(code).digest('hex'))
        if (!invite || invite.invite.email !== found.user.email.toLowerCase()) return pages.say(c, 'This invite doesn’t work', `It was used, taken back or has expired, or it was sent to another address than ${found.user.email}.`, 404)
        return pages.join(c, { code, workspace: invite.workspace.name, email: found.user.email })
      })
      app.post('/join', async (c) => {
        const found = fromHere(c) ? await identity.sessionUser(c) : null
        if (!found) return elsewhere(c)
        const place = await handle.joinWith(found.user, (await form(c)).code ?? '')
        if (!place) return pages.say(c, 'This invite doesn’t work', 'It was used, taken back or has expired.', 404)
        await audit?.record({ action: 'member.joined', subject: { type: 'user', id: found.user.id }, workspace: place.workspace.id }, asUser(found.user.id))
        c.header('Set-Cookie', `kit_joined=${place.workspace.id}; Path=/; Max-Age=120; SameSite=Lax${origin.startsWith('https:') ? '; Secure' : ''}`, { append: true })
        return c.redirect(config.home ?? '/', 303)
      })
    }

    const ops = userRoutes()
    const u = handle.users
    app.openapi(ops.list, u.list); app.openapi(ops.get, u.get); app.openapi(ops.setStatus, u.setStatus); app.openapi(ops.signOut, u.signOut); app.openapi(ops.remove, u.remove)
    app.openapi(ops.export, u.export); app.openapi(ops.stats, u.stats); app.openapi(ops.requests, u.requests); app.openapi(ops.decide, u.decide)
  }

  /** For `createAgentApi`'s `tags`: Workspaces only where there are any to share. */
  const tags = [ACCOUNT_TAG, ...(shared ? [WORKSPACES_TAG] : []), USERS_TAG]

  return { register, oauth, users, tags, work, userOf: identity.of, removeUser, personalData }
}

export type Accounts = Awaited<ReturnType<typeof createAccounts>>

/** The housekeeping of an app's accounts, for a scheduled handler that has only the app; nothing where accounts are off. */
export const accountsWork = async (app: object) => { await WORKING.get(app)?.() }
