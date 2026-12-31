/**
 * For an app's tests: a user signed in without a mail, and what the accounts routes' examples need to work as the docs
 * show them. Never imported by the app itself.
 *
 * @example
 * const app = await createApp({ db, env: { ACCOUNTS_SECRET, PUBLIC_ORIGIN: 'https://api.test', … } })
 * const sam = await signedInUser(db, { secret: ACCOUNTS_SECRET })
 * await app.request('/api/recipes', { headers: sam.headers })
 */
import { getTableName } from 'drizzle-orm'
import type { PersonalData } from './privacy.js'
import { hashApiKey } from '../core/auth.js'
import { newId } from '../core/ids.js'
import type { Db } from '../db/index.js'
import { accountsRepo } from './repo.js'
import { userExports, users, userSessions, type UserRow } from './schema.js'

const DAY = 86_400_000

/**
 * Lists workspace tables missing from personalData and tools missing from product playbooks.
 * @example expect(featureGaps(FEATURES, guideFiles(GUIDE_DIR))).toEqual([])
 */
export const featureGaps = (features: readonly { name: string; migrations: readonly string[]; tools: readonly { name: string }[]; userPaths?: readonly string[]; personalData?: readonly PersonalData[] }[], guide: Map<string, string>) => {
  const books = [...guide].filter(([path]) => path.includes('/references/')).map(([, text]) => text).join('\n')
  const gaps: string[] = []
  for (const feature of features) {
    const tables = new Set(feature.personalData?.map(({ table }) => getTableName(table)))
    const workspace = feature.userPaths || feature.personalData
    for (const sql of feature.migrations) {
      for (const [, table, columns] of sql.matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?["`]?([\w]+)["`]?\s*\(([^;]+)/gi)) {
        if ((workspace || /\bworkspace_id\b/i.test(columns!)) && !tables.has(table!)) gaps.push(`${feature.name}: ${table} has no personalData entry`)
      }
    }
    if (!workspace) continue
    if (!feature.userPaths?.length) gaps.push(`${feature.name}: missing userPaths`)
    for (const { name } of feature.tools) if (!books.includes('`' + name + '`')) gaps.push(`${feature.name}: ${name} has no playbook`)
  }
  return gaps
}

/** A session's token as Better Auth hands it out: signed with the app's secret. */
const signed = async (token: string, secret: string) => {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(token))
  return `${token}.${btoa(String.fromCharCode(...new Uint8Array(mac)))}`
}

/** signedInUser makes the user with this address, when there is none, and signs them in on a new device. */
export const signedInUser = async (db: Db, { secret, email = 'sam@example.com', name = email.split('@')[0]! }: { secret: string; email?: string; name?: string }) => {
  const repo = accountsRepo(db)
  const at = new Date()
  if (!(await repo.userByEmail(email))) await db.insert(users).values({ id: newId('usr'), email, name, emailVerified: true, createdAt: at, updatedAt: at })
  const user = (await repo.userByEmail(email)) as UserRow
  const home = (await repo.ensurePersonal(user.id, name))!
  const session = newId('ses')
  const token = newId('tok')
  await db.insert(userSessions).values({ id: session, token, userId: user.id, expiresAt: new Date(at.getTime() + 30 * DAY), userAgent: null, ipAddress: null, createdAt: at, updatedAt: at })
  return { id: user.id, email, workspace: home.workspace.id, session, headers: { authorization: `Bearer ${await signed(token, secret)}` } }
}

export type SignedInUser = Awaited<ReturnType<typeof signedInUser>>
type RequestApp = { request: (path: string, init?: RequestInit) => Response | Promise<Response> }

/** callersOf sends each request as whoever its route is for: `user` on the users' own paths, the caller given on the rest. */
export const callersOf = <App extends RequestApp>(app: App, user: SignedInUser, paths: readonly string[] = []): App => {
  const own = ['/api/account', '/api/account/*', '/api/workspaces', '/api/workspaces/*', ...paths].filter((path) => path !== '/mcp')
  const forUser = (path: string) => { const at = new URL(path, 'https://api.test').pathname; return own.some((one) => (one.endsWith('/*') ? at.startsWith(one.slice(0, -1)) : at === one)) }
  const request = (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers)
    if (headers.has('authorization') && forUser(path)) headers.set('authorization', user.headers.authorization)
    return app.request(path, { ...init, headers })
  }
  return new Proxy(app, { get: (target, property, receiver) => (property === 'request' ? request : Reflect.get(target, property, receiver)) })
}

const termsOf = async (app: RequestApp, user: SignedInUser) =>
  ((await (await app.request('/api/account/consents', { headers: user.headers })).json()) as { _embedded: { consents: { current?: { version: string } }[] } })._embedded.consents.find((one) => one.current)?.current
/** acceptTerms accepts the app's terms as they are now, when it has any: until then only the account works. */
export const acceptTerms = async (app: RequestApp, user: SignedInUser) => {
  const terms = await termsOf(app, user)
  if (terms) await app.request('/api/account/consents/terms', { method: 'PUT', headers: { ...user.headers, 'content-type': 'application/json' }, body: JSON.stringify({ granted: true, version: terms.version }) })
}

/** accountsExamples makes what each accounts route's example names, for `examplesRun`: spread it into its options. It reads from the app whether it has shared workspaces and terms. */
export const accountsExamples = async (app: RequestApp, db: Db, { secret, user }: { secret: string; user: SignedInUser }) => {
  const repo = accountsRepo(db)
  const read = async <Body>(path: string) => (await (await app.request(path, { headers: user.headers })).json()) as Body
  const shared = '/api/workspaces' in (await read<{ paths: object }>('/openapi.json')).paths
  const terms = await termsOf(app, user)
  const at = new Date().toISOString()
  const later = new Date(Date.now() + 7 * DAY).toISOString()
  const other = await signedInUser(db, { secret, email: 'mia@example.com' })
  const gone = await signedInUser(db, { secret, email: 'lee@example.com' })
  const elsewhere = await signedInUser(db, { secret, email: user.email })
  const join = async (workspaceId: string, code: string, email: string) => {
    const invite = { id: newId('inv'), workspaceId, email, role: 'member' as const, codeHash: hashApiKey(code), createdAt: at, expiresAt: later }
    await repo.invite(invite)
    return invite
  }
  const sharedPlaces = async () => {
    const studio = await repo.createWorkspace(user.id, 'Studio')
    await repo.join(await join(studio, newId('code'), other.email), other.id)
    const invite = await join(studio, newId('code'), 'ada@example.com')
    // Handed over by its owner, so it is not the one the other examples need them to own
    const handed = await repo.createWorkspace(user.id, 'Archive')
    await repo.join(await join(handed, newId('code'), other.email), other.id)
    // The code in the join example
    await join(await repo.createWorkspace(other.id, 'Bakery'), 'k3m9…', user.email)
    return { id: studio, user: other.id, invite: invite.id, handed }
  }
  const place = shared ? await sharedPlaces() : { id: '', user: '', invite: '', handed: '' }
  const grant = { grantId: newId('grt'), userId: user.id, workspaceId: user.workspace, clientId: 'example', name: 'Claude', scopes: 'read', createdAt: at, lastUsedAt: null }
  await repo.addApp(grant)
  const key = { id: newId('uky'), userId: user.id, workspaceId: user.workspace, name: 'Backup job', hash: hashApiKey(newId('key')), start: 'uk_3fa9', scopes: 'read', createdAt: at, expiresAt: null, lastUsedAt: null }
  await repo.addKey(key)
  const copy = newId('exp')
  await db.insert(userExports).values({ id: copy, userId: user.id, state: 'ready', createdAt: at, readyAt: at, expiresAt: later, bytes: 0 })
  return {
    paramsFor: {
      '/api/account/sessions/{id}': { id: elsewhere.session },
      '/api/account/apps/{id}': { id: grant.grantId },
      '/api/account/keys/{id}': { id: key.id },
      '/api/account/exports/{id}/file': { id: copy },
      '/api/workspaces/{id}': place,
      '/api/workspaces/{id}/members': place,
      '/api/workspaces/{id}/members/{user}': place,
      '/api/workspaces/{id}/owner': { id: place.handed },
      '/api/workspaces/{id}/invites': place,
      '/api/workspaces/{id}/invites/{invite}': place,
      '/api/workspaces/{id}/audit': place,
      '/api/users/{id}': { id: gone.id },
      '/api/users/{id}/sessions': { id: gone.id },
      '/api/users/{id}/exports': { id: gone.id },
      '/api/user-requests/{id}': { id: 'usq_none' },
    } as Record<string, Record<string, string>>,
    /** A member's id and the app's own terms, which no example can know. */
    bodies: {
      'POST /api/workspaces/{id}/owner': { type: 'application/json', body: JSON.stringify({ user: other.id }) },
      ...(terms ? { 'PUT /api/account/consents/{kind}': { type: 'application/json', body: JSON.stringify({ granted: true, version: terms.version }) } } : {}),
    },
    // The owner in person decides, never a key
    expect: { 'POST /api/user-requests/{id}': 403, ...(shared ? { 'DELETE /api/account': 409 } : {}), ...(terms ? {} : { 'PUT /api/account/consents/{kind}': 404 }) } as Record<string, number>,
  }
}
