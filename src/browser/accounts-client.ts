/**
 * The accounts part from a browser or a phone, with no framework: who is signed in, signing in and out, and every call a
 * settings or admin screen makes. In a browser the session is a cookie no script can read; on a phone give `storage`
 * (Expo's SecureStore fits as it is) and the same session travels as a token. `fetch` is for the app's own API.
 *
 * @example
 * const accounts = createAccountsClient()                                                  // the browser app beside its API
 * const accounts = createAccountsClient({ url: 'https://notes.example', storage: SecureStore }) // a phone
 * await accounts.sendCode('sam@example.com'); await accounts.verify('sam@example.com', '123456')
 * const notes = await (await accounts.fetch('/api/notes')).json()
 */

export type WorkspaceRole = 'owner' | 'admin' | 'member'
export type Account = { id: string; email: string; name: string; image: string | null; joinedAt: string; logins: string[]; workspace: { id: string; role: WorkspaceRole }; needs: 'terms'[] }
export type Device = { id: string; device: string; current: boolean; signedInAt: string; lastSeenAt: string }
export type ConnectedApp = { id: string; name: string; workspace: { id: string; name: string }; scopes: string[]; connectedAt: string; lastUsedAt: string | null }
export type UserKey = { id: string; name: string; start: string; workspace: { id: string; name: string }; scopes: string[]; createdAt: string; expiresAt: string | null; lastUsedAt: string | null }
export type Consent = { kind: string; title: string; description?: string; required: boolean; granted: boolean; version: string | null; at: string | null; /** For `terms`: what to show, and the version to accept. */ current?: { version: string; url: string; privacyUrl?: string } }
export type AccountExport = { id: string; state: 'waiting' | 'running' | 'ready' | 'failed'; requestedAt: string; readyAt: string | null; expiresAt: string | null; bytes: number | null; _links: { file?: { href: string } } }
export type Deletion = { possible: boolean; blockedBy: { id: string; name: string; members: number }[]; holds: { name: string; removed: number; unsigned: number }[] }
export type Workspace = { id: string; name: string; personal: boolean; role: WorkspaceRole; createdAt: string }
export type Member = { id: string; name: string; email: string; image: string | null; role: WorkspaceRole; joinedAt: string }
export type Invite = { id: string; email: string; role: 'admin' | 'member'; createdAt: string; expiresAt: string }
export type AuditEntry = { id: string; at: string; action: string; actor: { kind: string; id: string }; via: string; app: string | null; workspace: string | null; subject: { type: string | null; id: string | null }; changed: string[]; reason: string | null }
export type User = { id: string; email: string; name: string; joinedAt: string; suspended: boolean; suspendedAt: string | null; suspendedReason: string | null }
export type UserDetail = User & { logins: string[]; lastSeenAt: string | null; devices: number; connectedApps: number; keys: number; workspaces: { id: string; name: string; personal: boolean; role: WorkspaceRole }[] }
export type UserRequest = { id: string; action: 'suspend' | 'delete'; user: { id: string; email: string; name: string }; reason: string | null; requestedBy: string; createdAt: string }
export type Page<Item> = { items: Item[]; next: string | null }
/** What a change past the hourly limit answers: it waits for the owner. */
export type Held = { held: true; request: string; detail: string }

/** `loading` until the first answer; `offline` when none came (the account it had is kept); `terms` while they must be accepted. */
export type AccountsState = { status: 'loading' | 'signedOut' | 'signedIn' | 'terms' | 'offline'; account: Account | null }

/** A refusal: `reason` to branch on (`wrong_code`, `suspended`, `closed`, `too_many`, `sign_in_again`, `terms`, `offline`, …), `message` to show. */
export class AccountsError extends Error {
  readonly reason: string
  readonly status: number
  readonly body: Record<string, unknown>
  constructor(reason: string, message: string, status = 0, body: Record<string, unknown> = {}) { super(message); this.name = 'AccountsError'; this.reason = reason; this.status = status; this.body = body }
}

/** Where a phone keeps the session: Expo's SecureStore has these. */
export type SessionStorage = { getItemAsync: (key: string) => Promise<string | null>; setItemAsync: (key: string, value: string) => Promise<void>; deleteItemAsync: (key: string) => Promise<void> }
export type AccountsClientOptions = { /** The API's address; left out, this page's own. */ url?: string; storage?: SessionStorage; fetchImpl?: typeof fetch; /** Where the browser goes for Google or Apple (default `location.assign`). */ open?: (url: string) => void }

const TOKEN = 'account.session'
const CHOSEN = 'account.workspace'
const SAID: Record<string, [string, string]> = {
  ACCOUNT_SUSPENDED: ['suspended', 'This account is suspended. Contact the people who run the app.'],
  SIGN_UP_CLOSED: ['closed', 'New accounts are closed. If you were invited, use the address the invite went to.'],
  INVALID_OTP: ['wrong_code', 'That code is wrong. Check it and try again.'],
  OTP_EXPIRED: ['wrong_code', 'That code has expired. Ask for another.'],
  TOO_MANY_ATTEMPTS: ['wrong_code', 'That code was tried too often. Ask for another.'],
}

export const createAccountsClient = ({ url = '', storage, fetchImpl = (...args) => fetch(...args), open = (to) => location.assign(to) }: AccountsClientOptions = {}) => {
  const base = url.replace(/\/$/, '')
  let state: AccountsState = { status: 'loading', account: null }
  let token: string | null = null
  let workspace: string | null = null
  const listeners = new Set<() => void>()
  const set = (next: AccountsState) => { state = next; for (const hear of listeners) hear() }
  const browser = () => (storage ? null : (globalThis as { localStorage?: Storage }).localStorage ?? null)
  /** What this device remembered, read once, before the first call. */
  const remembered = (async () => {
    token = (await storage?.getItemAsync(TOKEN)) ?? null
    workspace = (await storage?.getItemAsync(CHOSEN)) ?? null
    if (!storage && typeof document !== 'undefined') {
      const joined = /(?:^|; *)kit_joined=(wsp_[a-z0-9]+)(?:;|$)/.exec(document.cookie)?.[1]
      if (joined) {
        workspace = joined
        document.cookie = 'kit_joined=; Path=/; Max-Age=0; SameSite=Lax'
        try { browser()?.setItem(CHOSEN, joined) } catch { /* use it in this tab */ }
      }
    }
    try { workspace ??= browser()?.getItem(CHOSEN) ?? null } catch { /* storage switched off: the personal workspace */ }
  })()
  const choose = async (id: string | null) => {
    workspace = id
    if (storage) await (id ? storage.setItemAsync(CHOSEN, id) : storage.deleteItemAsync(CHOSEN))
    else try { if (id) browser()?.setItem(CHOSEN, id); else browser()?.removeItem(CHOSEN) } catch { /* only not remembered */ }
  }
  const keep = async (value: string | null) => { token = value; if (storage) await (value ? storage.setItemAsync(TOKEN, value) : storage.deleteItemAsync(TOKEN)) }

  const send = async (path: string, init: RequestInit = {}) => {
    await remembered
    const headers = new Headers(init.headers)
    if (token) headers.set('authorization', `Bearer ${token}`)
    if (workspace) headers.set('kit-workspace', workspace)
    try {
      return await fetchImpl(base + path, { ...init, headers, credentials: storage ? 'omit' : base ? 'include' : 'same-origin' })
    } catch {
      throw new AccountsError('offline', 'No connection. Check it and try again.')
    }
  }
  const signedOut = async () => { await keep(null); await choose(null); set({ status: 'signedOut', account: null }) }

  /** Asks who is signed in. Call it when the app starts; the hooks do. */
  const load = async (): Promise<AccountsState> => {
    try {
      let answer = await send('/api/account')
      // The workspace remembered here is gone, or they were removed from it: back to their own
      if (answer.status === 403 && workspace) { await choose(null); answer = await send('/api/account') }
      // The owner of the app, signed in to run it, is no user of it
      const stranger = answer.status === 403 && ((await answer.clone().json().catch(() => ({}))) as { reason?: string }).reason === 'user_only'
      if (answer.status === 401 || stranger) await signedOut()
      else if (!answer.ok) set({ status: state.account ? state.status : 'offline', account: state.account })
      else {
        const account = (await answer.json()) as Account
        set({ status: account.needs.includes('terms') ? 'terms' : 'signedIn', account })
        // Reading it renews the browser's cookie, which a call to the API can't
        if (!storage) void send('/auth/get-session').catch(() => undefined)
      }
    } catch {
      set({ status: 'offline', account: state.account })
    }
    return state
  }

  /** `fetch` for the app's own API: as this user, in this workspace. A session that ended signs the app out. */
  const call = async (path: string, init?: RequestInit) => {
    const answer = await send(path, init)
    if (answer.status === 401 && state.status !== 'signedOut') await signedOut()
    if (answer.status === 403 && state.status === 'signedIn' && ((await answer.clone().json().catch(() => ({}))) as { reason?: string }).reason === 'terms') set({ ...state, status: 'terms' })
    return answer
  }
  const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const answer = await call(path, { method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }) })
    if (answer.status === 204) return undefined as T
    const said = (await answer.json().catch(() => ({}))) as Record<string, unknown>
    if (!answer.ok) throw new AccountsError(String(said.reason ?? said.code ?? 'failed'), String(said.detail ?? 'That didn’t work. Try again.'), answer.status, said)
    return said as T
  }
  const list = async <T>(path: string, name: string): Promise<T[]> => (await api<{ _embedded: Record<string, T[]> }>('GET', path))._embedded[name]!
  const page = async <T>(path: string, name: string, query: Record<string, string | number | undefined>): Promise<Page<T>> => {
    const search = new URLSearchParams(Object.entries(query).filter(([, value]) => value !== undefined && value !== '').map(([key, value]) => [key, String(value)]))
    const body = await api<{ _embedded: Record<string, T[]>; _links: { next?: { href: string } } }>('GET', `${path}${search.size ? `?${search}` : ''}`)
    return { items: body._embedded[name]!, next: body._links.next ? new URL(body._links.next.href).searchParams.get('cursor') : null }
  }

  const auth = async (path: string, body: unknown) => {
    const answer = await send(`/auth${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    const said = (await answer.json().catch(() => ({}))) as { code?: string; url?: string }
    if (answer.ok) return { answer, said }
    if (answer.status === 429) throw new AccountsError('too_many', 'Too many tries. Wait a minute, then try again.', 429)
    const [reason, message] = SAID[said.code ?? ''] ?? (answer.status >= 500 ? ['failed', 'That didn’t work. Try again in a minute.'] : ['refused', 'That didn’t work. Check it and try again.'])
    throw new AccountsError(reason, message, answer.status)
  }
  const arrived = async (answer: Response) => {
    await choose(null)
    if (storage) await keep(answer.headers.get('set-auth-token'))
    return load()
  }

  const at = (id: string) => `/api/workspaces/${encodeURIComponent(id)}`
  const user = (id: string) => `/api/users/${encodeURIComponent(id)}`
  return {
    getState: () => state,
    options: () => api<{ providers: ('apple' | 'google')[]; shared: boolean }>('GET', '/sign-in/options'),
    subscribe: (hear: () => void) => { listeners.add(hear); return () => { listeners.delete(hear) } },
    load,
    fetch: call,

    sendCode: async (email: string) => { await auth('/email-otp/send-verification-otp', { email: email.trim().toLowerCase(), type: 'sign-in' }) },
    verify: async (email: string, code: string) => arrived((await auth('/sign-in/email-otp', { email: email.trim().toLowerCase(), otp: code.replace(/\s/g, '') })).answer),
    /** On a phone, with the token the system's sheet gave; in a browser without one, by going to the provider and back to `returnTo`. */
    signInWith: async (provider: 'apple' | 'google', { idToken, nonce, returnTo }: { idToken?: string; nonce?: string; returnTo?: string } = {}) => {
      if (idToken) return arrived((await auth('/sign-in/social', { provider, idToken: { token: idToken, ...(nonce ? { nonce } : {}) } })).answer)
      const { said } = await auth('/sign-in/social', { provider, callbackURL: returnTo ?? location.pathname, errorCallbackURL: returnTo ?? location.pathname, disableRedirect: true })
      open(said.url!)
      return state
    },
    signOut: async () => { await send('/auth/sign-out', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).catch(() => undefined); await signedOut() },

    updateAccount: async (change: { name?: string; image?: string | null }) => { const account = await api<Account>('PATCH', '/api/account', change); set({ ...state, account }); return account },
    devices: () => list<Device>('/api/account/sessions', 'sessions'),
    endDevice: (id: string) => api<void>('DELETE', `/api/account/sessions/${encodeURIComponent(id)}`),
    endOtherDevices: () => api<void>('DELETE', '/api/account/sessions'),
    apps: () => list<ConnectedApp>('/api/account/apps', 'apps'),
    disconnectApp: (id: string) => api<void>('DELETE', `/api/account/apps/${encodeURIComponent(id)}`),
    keys: () => list<UserKey>('/api/account/keys', 'keys'),
    /** The key is in this answer only. */
    createKey: (input: { name: string; scopes?: ('read' | 'write')[]; expiresInDays?: number }) => api<UserKey & { key: string }>('POST', '/api/account/keys', input),
    deleteKey: (id: string) => api<void>('DELETE', `/api/account/keys/${encodeURIComponent(id)}`),
    consents: () => list<Consent>('/api/account/consents', 'consents'),
    setConsent: async (kind: string, granted: boolean, version?: string) => { const consent = await api<Consent>('PUT', `/api/account/consents/${encodeURIComponent(kind)}`, { granted, ...(version ? { version } : {}) }); if (kind === 'terms') await load(); return consent },
    exports: () => list<AccountExport>('/api/account/exports', 'exports'),
    startExport: () => api<AccountExport>('POST', '/api/account/exports'),
    checkDeletion: () => api<Deletion>('GET', '/api/account/deletion'),
    deleteAccount: async () => { await api<void>('DELETE', '/api/account'); await signedOut() },

    workspaces: () => list<Workspace>('/api/workspaces', 'workspaces'),
    /** Works in another workspace from now on, on this device; null for the user's own. */
    switchWorkspace: async (id: string | null) => { await choose(id); return load() },
    createWorkspace: (name: string) => api<Workspace>('POST', '/api/workspaces', { name }),
    renameWorkspace: (id: string, name: string) => api<Workspace>('PATCH', at(id), { name }),
    deleteWorkspace: async (id: string) => { await api<void>('DELETE', at(id)); if (workspace === id) { await choose(null); await load() } },
    members: (id: string) => list<Member>(`${at(id)}/members`, 'members'),
    setRole: (id: string, member: string, role: 'admin' | 'member') => api<void>('PATCH', `${at(id)}/members/${encodeURIComponent(member)}`, { role }),
    removeMember: async (id: string, member: string) => { await api<void>('DELETE', `${at(id)}/members/${encodeURIComponent(member)}`); if (member === state.account?.id && workspace === id) { await choose(null); await load() } },
    handOver: (id: string, member: string) => api<void>('POST', `${at(id)}/owner`, { user: member }),
    invites: (id: string) => list<Invite>(`${at(id)}/invites`, 'invites'),
    invite: (id: string, input: { email: string; role?: 'admin' | 'member' }) => api<Invite>('POST', `${at(id)}/invites`, input),
    withdrawInvite: (id: string, invite: string) => api<void>('DELETE', `${at(id)}/invites/${encodeURIComponent(invite)}`),
    join: async (code: string) => { const joined = await api<Workspace>('POST', '/api/account/joins', { code }); await choose(joined.id); await load(); return joined },
    workspaceAudit: (id: string, query: { cursor?: string; limit?: number } = {}) => page<AuditEntry>(`${at(id)}/audit`, 'entries', query),

    users: (query: { q?: string; status?: 'active' | 'suspended'; cursor?: string; limit?: number } = {}) => page<User>('/api/users', 'users', query),
    user: (id: string) => api<UserDetail>('GET', user(id)),
    setUserStatus: (id: string, change: { suspended: boolean; reason?: string }) => api<UserDetail | Held>('PATCH', user(id), change),
    signOutUser: (id: string) => api<void>('DELETE', `${user(id)}/sessions`),
    checkUserDeletion: (id: string) => api<Deletion>('DELETE', `${user(id)}?dryRun=true`),
    deleteUser: (id: string) => api<Held | undefined>('DELETE', user(id)),
    userRequests: () => list<UserRequest>('/api/user-requests', 'requests'),
    decideRequest: (id: string, approve: boolean) => api<void>('POST', `/api/user-requests/${encodeURIComponent(id)}`, { approve }),
    audit: (query: { app?: string; user?: string; workspace?: string; action?: string; cursor?: string; limit?: number } = {}) => page<AuditEntry>('/api/audit', 'entries', query),
  }
}

export type AccountsClient = ReturnType<typeof createAccountsClient>
