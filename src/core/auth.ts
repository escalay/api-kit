/**
 * Who may call: agents and scripts with an API key (`Authorization: Bearer <key>`), people through Cloudflare Access
 * (its signed `Cf-Access-Jwt-Assertion` header, checked against the team's keys so a misrouted request without Access
 * in front is still refused). A browser app on the same host also sends Access's `CF_Authorization` cookie, the same
 * signed token, on paths that bypass the gate; it is accepted too, and writes made with it must come from the same
 * site (`Sec-Fetch-Site` / `Origin`), so another site can't post through someone's login. The service only ever holds key *hashes* (`API_KEYS=name:sha256,…`); the keys themselves
 * live in your secret store, one per client, so revoking one is removing its line.
 *
 * @example
 * const { key, hash } = mintApiKey('cli')                  // once per client: key → the secret store, `laptop:<hash>` → API_KEYS
 * app.use('*', authenticate({ realm: 'cookbook', keys: parseApiKeys(process.env.API_KEYS), access: { team: 'example', audience: process.env.ACCESS_AUD }, open: ['/llms.txt', '/api/health'] }))
 * c.get('caller') // { kind: 'key', name: 'laptop', scopes: ['read', 'write', 'admin'] } or { kind: 'person', email: '…' }
 * hasScope(c.get('caller'), 'admin') // may this caller change the service itself
 */
import { createHash, randomBytes } from 'node:crypto'
import type { Context, Hono, MiddlewareHandler } from 'hono'
import { getCookie } from 'hono/cookie'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { ProblemError, problemResponse } from './problem.js'

/**
 * What a key or an OAuth token can do: `read` for safe methods, `write` for the rest, `admin` for what the app marks
 * admin (the service itself: its settings, team, providers). The kit enforces `read` and `write` on every request; a
 * route that needs `admin` asks `hasScope`.
 */
export const SCOPES = ['read', 'write', 'admin'] as const
export type Scope = (typeof SCOPES)[number]

/** What a key made through the API, or an OAuth request that names no scope, gets: never `admin` unless asked for. */
export const DEFAULT_SCOPES = ['read', 'write'] as const satisfies readonly Scope[]

/**
 * The API reference's own OAuth client (the docs page's "Get a token"): a fixed, public id that is never registered or
 * stored. Its one redirect is this deployment's own docs page, so a code can only come back to the origin that issued it.
 *
 * @example
 * if (caller.client === DOCS_CLIENT) console.log('signed in from the API reference')
 */
export const DOCS_CLIENT = 'client_docs'

/** The paths an app with an OAuth server must leave open to anonymous callers: discovery, registration, the token endpoints, auth.md. */
export const OAUTH_OPEN_PATHS = ['/.well-known/*', '/auth.md', '/oauth/*', '/agent/identity', '/agent/identity/claim']

/** What `createAgentApi` needs from an OAuth server (`createOAuth`, the `oauth` module): mount it, check its tokens, name its metadata. */
export type OAuthServer = {
  mount: (app: Hono<any>) => void
  verify: NonNullable<AuthOptions['tokens']>
  resourceMetadataFor: (c: Context) => string
  /** The issuer's origin for a request (its `publicOrigin` when set): what publicly cached discovery documents name. Default the request's. */
  issuerOf?: (c: Context) => string
  /** Where MCP is mounted: a relay, so a `read` token may POST there. Default `/mcp`. */
  mcpPath?: string
}

/** A person's role, when the app keeps a team (`people` part): the owner may do everything, a member everything but admin. */
export type Role = 'owner' | 'member'

/**
 * An OAuth agent's `resource` is the audience its token was issued for (none on tokens from before audiences). A key's
 * `scopes`: every scope for a key from `API_KEYS`, what it was made with for a stored key (`read` and `write` when the
 * store names none).
 */
export type Caller = { kind: 'key'; name: string; keyId?: string; scopes?: string[] } | UserCaller | { kind: 'person'; email: string; role?: Role } | { kind: 'agent'; name: string; client?: string; grant?: string; scopes: string[]; owner: string; resource?: string }

/** What a user is in the workspace a request is for. */
export type WorkspaceRole = 'owner' | 'admin' | 'member'

/**
 * A signed-in user of the app (its public, not the team that runs it), as the app's `users` option answers it: a stable
 * `id` rows belong to, the verified `email`, and the workspace this request is for.
 */
export type UserIdentity = { id: string; email: string; workspace?: string; workspaceRole?: WorkspaceRole }

/** How a user's request came in: a browser session, a session sent as a Bearer (a phone), their own key, or an app they connected. */
export type UserVia = 'web' | 'phone' | 'key' | 'connected_app'

/** A user on `c.get('caller')`. Never `admin`, whatever its scopes say; reaches only the paths `users.paths` lists. */
export type UserCaller = UserIdentity & { kind: 'user'; via: UserVia; scopes: string[]; keyId?: string; client?: string; grant?: string; app?: string }

/** The approver of a grant a user made: `user:<id>`, never an email, so it can't be read as the owner's. */
const USER_APPROVER = 'user:'

/** userApprover is the `approver` (the token's `sub`) of a sign-in a user approves. @example oauth.complete(c, ticket, { approver: userApprover(user.id) }) */
export const userApprover = (id: string) => `${USER_APPROVER}${id}`

/** approvedByUser is the user's id in an approver, or null when the owner approved. @example approvedByUser('user:usr_1') // 'usr_1' */
export const approvedByUser = (approver: string) => (approver.startsWith(USER_APPROVER) ? approver.slice(USER_APPROVER.length) : null)

/** userScopes is what a user may hand on: never `admin`. @example userScopes(['read', 'admin']) // ['read'] */
export const userScopes = (scopes: readonly string[]) => scopes.filter((scope) => scope !== 'admin')

/**
 * requireUser is the signed-in user of a request, or a 403 for everyone else (a deployment key, the team, an agent the
 * owner approved): they have no rows of their own.
 *
 * @example
 * const user = requireUser(c.get('caller'))
 * const rows = await repo.list(user.id)
 */
export const requireUser = (caller: Caller | undefined): UserCaller => {
  if (caller?.kind === 'user') return caller
  throw new ProblemError('forbidden', { detail: 'This route is for a signed-in user of the app. A deployment key, the team and their agents have no account here.', extensions: { reason: 'user_only' } })
}

/**
 * callerKey names a caller for what is kept per caller (rate limits, tasks): a stored key by its id, an OAuth agent by
 * its client and grant (never the name it gave itself), a user by id however they came in, else by name or email.
 *
 * @example
 * callerKey({ kind: 'user', id: 'usr_1', … }) // 'user:usr_1'
 */
export const callerKey = (caller: Caller | undefined): string | null => {
  if (!caller) return null
  if (caller.kind === 'user') return `user:${caller.id}`
  if (caller.kind === 'key') return caller.keyId ? `stored-key:${caller.keyId}` : `key:${caller.name}`
  if (caller.kind === 'agent') return caller.client ? `agent:${caller.client}/${caller.grant ?? '-'}` : `agent:${caller.name}`
  return `person:${caller.email}`
}

/**
 * hasScope says whether a caller may do what the scope covers. A key or an agent has its scopes (a key without any
 * recorded, from before scopes, has `read` and `write`); the owner has all; a member and a person with no role have
 * `read` and `write`.
 *
 * @example
 * if (!hasScope(c.get('caller'), 'admin')) throw new ProblemError('forbidden', { detail: 'Needs the admin scope: ask the owner.' })
 */
export const hasScope = (caller: Caller | undefined, scope: Scope): boolean => {
  if (!caller) return false
  if (caller.kind === 'person') return caller.role === 'owner' || scope !== 'admin'
  if (caller.kind === 'user' && scope === 'admin') return false
  const scopes: readonly string[] = caller.scopes ?? DEFAULT_SCOPES
  return scopes.includes(scope)
}

export const hashApiKey = (key: string) => createHash('sha256').update(key).digest('hex')

/** A new key, `<prefix>_` + 192 random bits in base64url, and the hash the service stores. */
export const mintApiKey = (prefix: string) => {
  const key = `${prefix}_${randomBytes(24).toString('base64url')}`
  return { key, hash: hashApiKey(key) }
}

/** `laptop:<sha256>,ci:<sha256>` → hash → client name. Malformed entries are refused loudly at boot. */
export const parseApiKeys = (value: string | undefined) => {
  const keys = new Map<string, string>()
  for (const entry of (value ?? '').split(',').map((part) => part.trim()).filter(Boolean)) {
    const [name, hash] = entry.split(':')
    if (!name || !hash || !/^[0-9a-f]{64}$/.test(hash)) throw new Error(`API_KEYS entry "${name ?? entry}" is not name:sha256`)
    keys.set(hash, name)
  }
  return keys
}

const SAFE = new Set(['GET', 'HEAD', 'OPTIONS'])

/** A write sent with a cookie must come from this host: browsers say so in `Sec-Fetch-Site`, older ones in `Origin`. */
const sameSite = (c: Context) => {
  const site = c.req.header('sec-fetch-site')
  if (site) return site === 'same-origin'
  const origin = c.req.header('origin')
  return Boolean(origin) && new URL(origin!).host === new URL(c.req.url).host
}

const bearerOf = (c: Context) => {
  const header = c.req.header('authorization') ?? ''
  return /^bearer\s+/i.test(header) ? header.replace(/^bearer\s+/i, '').trim() : undefined
}

/** Checks a Cloudflare Access token against the team's published keys (cached by jose). */
export const accessVerifier = ({ team, audience }: { team: string; audience: string }) => {
  const issuer = `https://${team}.cloudflareaccess.com`
  const keys = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`))
  return async (token: string) => {
    const { payload } = await jwtVerify(token, keys, { issuer, audience })
    return typeof payload.email === 'string' ? payload.email : null
  }
}

/** The signed-in person on a page behind Access (header or cookie), for OAuth's approval pages: their email, or null. */
export const accessOwner = (access: AccessOptions) => {
  const verify = access.verify ?? accessVerifier(access)
  return async (c: Context) => {
    const assertion = c.req.header('cf-access-jwt-assertion') ?? getCookie(c, 'CF_Authorization')
    return assertion ? verify(assertion).catch(() => null) : null
  }
}

/**
 * Whether a path fits a pattern: `/llms.txt` matches itself, `/skills/x.md` matches `/skills/*`, a leading star
 * matches a suffix (`/mcp/server-card`), and a star inside a pattern is one whole path segment (`/s/*\/mcp` matches
 * `/s/alpha/mcp`, never `/s/alpha/mcp/x`).
 *
 * @example
 * matches('/oauth/token', '/oauth/*') // true
 * matches('/s/alpha/mcp', '/s/*\/mcp') // true
 */
export const matches = (path: string, pattern: string): boolean => {
  if (pattern.slice(1, -1).includes('*')) {
    const middle = pattern.replace(/^\*|\*$/g, '').split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]+')
    return new RegExp(`^${pattern.startsWith('*') ? '.*' : ''}${middle}${pattern.endsWith('*') ? '.*' : ''}$`).test(path)
  }
  return pattern.endsWith('*') ? path.startsWith(pattern.slice(0, -1)) : pattern.startsWith('*') ? path.endsWith(pattern.slice(1)) : path === pattern
}

export type AccessOptions = {
  team: string
  audience: string
  /** Replaces the JWKS check, for tests. */
  verify?: (token: string) => Promise<string | null>
  /** With a team (`people` part): an email → its role, or null to refuse someone Access let through. Without it, every Access email is let in. */
  roleOf?: (email: string) => Promise<Role | null>
}

export type AuthOptions = {
  realm: string
  keys: Map<string, string>
  /** Keys the service stores itself (made and revoked through its API): a key's hash → its name (and scopes), or undefined. Asked after `keys`. */
  storedKeys?: (hash: string) => Promise<string | { name: string; keyId?: string; scopes: string[] } | undefined>
  access?: AccessOptions
  open?: string[]
  /**
   * OAuth access tokens (`oauth.ts`): a JWT → its caller, a sentence when the token is valid but not for this request
   * (another resource: a 401 `invalid_token` that says so), or null. Keys still work beside them. Set, the 401 challenge
   * names the scopes.
   */
  tokens?: (jwt: string, c: Context) => Promise<{ kind: 'agent'; name: string; client?: string; grant?: string; scopes: string[]; owner: string; resource?: string } | { refused: string } | null>
  /** Where a 401 points (`WWW-Authenticate: … resource_metadata=`): a URL, or one per request. */
  resourceMetadata?: string | ((c: Context) => string)
  /**
   * Endpoints that POST but only relay to routes in-process (MCP, A2A): a token needs just `read` there, each route
   * checks its own scope. The same patterns as `open` (`matches`). Passed to `createAgentApi`, it replaces the default
   * (`[mcpPath, '/a2a']`), so list those too.
   *
   * @example
   * relay: ['/mcp', '/a2a', '/s/*\/mcp']
   */
  relay?: string[]
  /** A signed-in browser session (`people` part: a passkey, then a cookie): the request → its person, or null. Asked when no Bearer is sent, before Access. */
  session?: (c: Context) => Promise<{ email: string; role?: Role } | null>
  /** The app's own users, beside the owner, the team and keys. Without it, a token a user approved opens nothing. */
  users?: UsersOptions
}

/**
 * Signed-in users of the app. They reach `paths` only and never hold `admin`; every other route answers them 403.
 *
 * @example
 * users: {
 *   of: (c) => sessionUser(c),                                 // the session cookie, or the same session as a Bearer
 *   ofGrant: ({ user, grant }) => connectedUser(user, grant),  // an app they connected through OAuth
 *   paths: ['/api/account', '/api/notes', '/api/notes/*', '/mcp'],
 * }
 */
export type UsersOptions = {
  /** The request's session → its user, or null. Asked on `paths` before the team's session; elsewhere last, to say 403 rather than 401. */
  of: (c: Context) => Promise<UserIdentity | null>
  /** A token a user approved → that user as they are now, or null once they, the grant or its workspace are gone (401). */
  ofGrant?: (grant: { user: string; client?: string; grant?: string; scopes: string[] }, c: Context) => Promise<UserIdentity | null>
  /** A user's own API key, by its hash → its scopes and user, or undefined. Asked before `storedKeys`. */
  ofKey?: (hash: string) => Promise<{ keyId: string; scopes: string[]; user: UserIdentity } | undefined>
  /** What users may call, as patterns (`matches`): the app's routes for users, and the MCP address if they connect apps. */
  paths: string[]
}

const isJwt = (value: string) => /^[\w-]+\.[\w-]+\.[\w-]+$/.test(value)
/** A quoted-string parameter of a challenge (RFC 9110 §11.2): printable ASCII only, no quotes or backslashes. */
const quoted = (value: string) => `"${value.replace(/[^\x20-\x7e]|["\\]/g, '')}"`

export const authenticate = ({ realm, keys, storedKeys, access, open = [], tokens, resourceMetadata, relay = [], session, users }: AuthOptions): MiddlewareHandler => {
  const verifyAccess = access?.verify ?? (access?.audience ? accessVerifier(access) : null)
  return async (c, next) => {
    if (c.req.method === 'OPTIONS' || open.some((pattern) => matches(c.req.path, pattern))) return next()
    const key = bearerOf(c)
    const hash = key ? hashApiKey(key) : undefined
    const metadataOf = () => (typeof resourceMetadata === 'function' ? resourceMetadata(c) : resourceMetadata)
    // read covers what a caller can look at; anything that changes state needs write
    const neededOf = () => (SAFE.has(c.req.method) || relay.some((pattern) => matches(c.req.path, pattern)) ? 'read' : 'write')
    const lacking = (needed: string, what: string) => {
      const metadata = metadataOf()
      const challenge = [`Bearer realm="${realm}"`, 'error="insufficient_scope"', `scope="${needed}"`, ...(metadata ? [`resource_metadata="${metadata}"`] : [])].join(', ')
      return problemResponse(c, 'forbidden', { detail: `This ${what} lacks the ${needed} scope: ${what === 'token' ? 'authorize again asking for it' : 'ask the owner for a key that has it'}.`, headers: { 'www-authenticate': challenge } })
    }
    const forUsers = Boolean(users?.paths.some((pattern) => matches(c.req.path, pattern)))
    /** Lets a user on: only on their paths, within their scopes, and with a cookie only from this site. */
    const admitUser = (user: UserIdentity, how: Pick<UserCaller, 'via' | 'keyId' | 'client' | 'grant' | 'app'>, granted: readonly string[] = DEFAULT_SCOPES) => {
      if (!forUsers) return problemResponse(c, 'forbidden', { detail: 'This route is not open to users of the app.' })
      const caller: UserCaller = { kind: 'user', ...user, ...how, scopes: userScopes(granted) }
      const needed = neededOf()
      if (!hasScope(caller, needed)) return lacking(needed, how.via === 'key' ? 'key' : 'token')
      if (how.via === 'web' && !SAFE.has(c.req.method) && !sameSite(c)) return problemResponse(c, 'forbidden', { detail: 'A write signed in with the session cookie must come from this site.' })
      c.set('caller' as never, caller satisfies Caller as never)
      return next()
    }
    const fixed = hash ? keys.get(hash) : undefined
    if (fixed) {
      c.set('caller' as never, { kind: 'key', name: fixed, scopes: [...SCOPES] } satisfies Caller as never)
      return next()
    }
    // An OAuth token is never a stored key: it skips the lookups
    const own = hash && !isJwt(key!) ? await users?.ofKey?.(hash) : undefined
    if (own) return admitUser(own.user, { via: 'key', keyId: own.keyId }, own.scopes)
    const stored = hash && !isJwt(key!) ? await storedKeys?.(hash) : undefined
    if (stored) {
      const caller = typeof stored === 'string' ? { kind: 'key' as const, name: stored } : { kind: 'key' as const, name: stored.name, keyId: stored.keyId, scopes: stored.scopes }
      const needed = neededOf()
      if (!hasScope(caller, needed)) return lacking(needed, 'key')
      c.set('caller' as never, caller satisfies Caller as never)
      return next()
    }
    /** The Bearer challenge: the metadata pointer, and with OAuth on, the scopes to ask for. */
    const challengeOf = (params: string[]) => {
      const metadata = metadataOf()
      return [`Bearer realm="${realm}"`, ...params, ...(metadata ? [`resource_metadata="${metadata}"`] : []), ...(tokens ? [`scope="${DEFAULT_SCOPES.join(' ')}"`] : [])].join(', ')
    }
    const agent = key && tokens && isJwt(key) ? await tokens(key, c) : null
    // A valid token for another resource: invalid_token with the reason, pointing at this request's metadata
    if (agent && 'refused' in agent)
      return problemResponse(c, 'unauthorized', { detail: agent.refused, headers: { 'www-authenticate': challengeOf(['error="invalid_token"', `error_description=${quoted(agent.refused)}`]) } })
    const approver = agent && approvedByUser(agent.owner)
    if (agent && approver !== null) {
      // Fails closed: a user's token is never read as the owner's agent, even in an app that has no users
      const user = await users?.ofGrant?.({ user: approver, client: agent.client, grant: agent.grant, scopes: agent.scopes }, c)
      if (user && user.id === approver) return admitUser(user, { via: 'connected_app', client: agent.client, grant: agent.grant, app: agent.name }, agent.scopes)
      return problemResponse(c, 'unauthorized', { detail: 'This connection has ended: its user left, or removed it. Connect again.', headers: { 'www-authenticate': challengeOf(['error="invalid_token"']) } })
    }
    if (agent) {
      const needed = neededOf()
      if (!agent.scopes.includes(needed)) return lacking(needed, 'token')
      c.set('caller' as never, agent satisfies Caller as never)
      return next()
    }
    const userHere = forUsers && !isJwt(key ?? '') ? await users!.of(c) : null
    if (userHere) return admitUser(userHere, { via: key ? 'phone' : 'web' })
    const person = !key && session ? await session(c) : null
    if (person) {
      // The session is a cookie: like Access's, a write made with it must come from this site
      if (!SAFE.has(c.req.method) && !sameSite(c)) return problemResponse(c, 'forbidden', { detail: 'A write signed in with the session cookie must come from this site.' })
      c.set('caller' as never, { kind: 'person', ...person } satisfies Caller as never)
      return next()
    }
    const header = c.req.header('cf-access-jwt-assertion')
    const cookie = header ? undefined : getCookie(c, 'CF_Authorization')
    const assertion = header ?? cookie
    if (!key && assertion && verifyAccess) {
      const email = await verifyAccess(assertion).catch(() => null)
      if (email && cookie && !SAFE.has(c.req.method) && !sameSite(c))
        return problemResponse(c, 'forbidden', { detail: 'A write signed in with the Access cookie must come from this site.' })
      if (email && access?.roleOf) {
        const role = await access.roleOf(email.toLowerCase())
        if (!role) return problemResponse(c, 'forbidden', { detail: `${email} passed Cloudflare Access but is not on this deployment's team: ask its owner to add you.` })
        c.set('caller' as never, { kind: 'person', email, role } satisfies Caller as never)
        return next()
      }
      if (email) {
        c.set('caller' as never, { kind: 'person', email } satisfies Caller as never)
        return next()
      }
    }
    // Signed in, on a route that is not theirs: 403 says so, where a 401 would send them to sign in again
    const userElsewhere = users && !forUsers && !isJwt(key ?? '') ? await users.of(c) : null
    if (userElsewhere) return admitUser(userElsewhere, { via: key ? 'phone' : 'web' })
    const challenge = challengeOf(key ? ['error="invalid_token"'] : [])
    const howToGetOne = tokens ? ' Or get a token yourself: OAuth from the resource metadata in WWW-Authenticate, or /auth.md.' : ''
    return problemResponse(c, 'unauthorized', {
      detail: key ? `This token or API key is not valid (expired, revoked, mistyped, or for another service).${howToGetOne}` : `Send an API key: \`Authorization: Bearer <key>\`. Keys are issued per client; ask the owner for one.${howToGetOne}`,
      headers: { 'www-authenticate': challenge },
    })
  }
}
