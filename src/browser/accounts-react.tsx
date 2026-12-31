/**
 * React hooks over `accounts-client`, for a browser app and Expo alike, with no markup: each app draws its own screens.
 * Every list reloads after a change made through it; every change throws the client's `AccountsError`, whose `reason`
 * says what to do and whose `message` can be shown.
 *
 * @example
 * <AccountsProvider client={createAccountsClient()}>
 *   <SignedIn><App /></SignedIn>
 *   <SignedOut><SignIn /></SignedOut>
 * </AccountsProvider>
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { AccountsError, type AccountsClient, type AuditEntry, type Page, type User } from './accounts-client'

const Context = createContext<AccountsClient | null>(null)

/** Gives the hooks their client and asks once who is signed in. */
export const AccountsProvider = ({ client, children }: { client: AccountsClient; children: ReactNode }) => {
  useEffect(() => { void client.load() }, [client])
  return <Context.Provider value={client}>{children}</Context.Provider>
}

/** The client, for the app's own calls: `const { fetch } = useAccounts()`. */
export const useAccounts = () => {
  const client = useContext(Context)
  if (!client) throw new Error('Wrap the app in <AccountsProvider client={…}> to use the accounts hooks.')
  return client
}

/** Who is signed in. `workspace` changes when the user switches: put its id in the key of anything cached. */
export const useUser = () => {
  const client = useAccounts()
  const { status, account } = useSyncExternalStore(client.subscribe, client.getState, client.getState)
  return { status, user: account, workspace: account?.workspace ?? null, signOut: client.signOut, reload: client.load, update: client.updateAccount }
}

/** Shows its children to someone signed in who has accepted the terms; `terms` to someone who has yet to; `loading` until known. */
export const SignedIn = ({ children, terms = null, loading = null }: { children: ReactNode; terms?: ReactNode; loading?: ReactNode }) => {
  const { status, user } = useUser()
  if (status === 'loading') return <>{loading}</>
  if (status === 'terms') return <>{terms}</>
  return status === 'signedIn' || (status === 'offline' && user) ? <>{children}</> : null
}

/** Shows its children to someone signed out; `offline` when the first answer never came. */
export const SignedOut = ({ children, offline }: { children: ReactNode; offline?: ReactNode }) => {
  const { status, user } = useUser()
  if (status === 'offline' && !user) return <>{offline ?? children}</>
  return status === 'signedOut' ? <>{children}</> : null
}

const RESEND_SECONDS = 30
const errorOf = (error: unknown) => (error instanceof AccountsError ? error : new AccountsError('failed', 'That didn’t work. Try again.'))

/** Signing in, a step at a time: `email`, then `code`. `resendIn` counts down until another code may be asked for. */
export const useSignIn = () => {
  const client = useAccounts()
  const [step, setStep] = useState<'email' | 'code'>('email')
  const [email, setEmail] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<AccountsError | null>(null)
  const [resendIn, setResendIn] = useState(0)
  useEffect(() => {
    if (!resendIn) return
    const timer = setTimeout(() => setResendIn(resendIn - 1), 1000)
    return () => clearTimeout(timer)
  }, [resendIn])
  /** Runs one attempt at a time and keeps its refusal to show; whether it worked. */
  const attempt = async (work: () => Promise<unknown>) => {
    if (busy) return false
    setBusy(true); setError(null)
    try { await work(); return true } catch (failed) { setError(errorOf(failed)); return false } finally { setBusy(false) }
  }
  const sendCode = (to = email) => attempt(async () => { await client.sendCode(to); setEmail(to); setStep('code'); setResendIn(RESEND_SECONDS) })
  return {
    step, email, busy, error, resendIn, sendCode,
    resend: () => (resendIn ? Promise.resolve(false) : sendCode()),
    verify: (code: string) => attempt(() => client.verify(email, code)),
    signInWith: (...args: Parameters<AccountsClient['signInWith']>) => attempt(() => client.signInWith(...args)),
    back: () => { setStep('email'); setError(null) },
  }
}

/** A list and its state: only the newest load's answer counts, and what was there stays while it reloads. */
const useList = <T,>(load: (() => Promise<T>) | null, empty: T) => {
  const [data, setData] = useState(empty)
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [error, setError] = useState<AccountsError | null>(null)
  const newest = useRef(0)
  const reload = useCallback(async () => {
    const mine = ++newest.current
    if (!load) return
    try {
      const next = await load()
      if (mine === newest.current) { setData(next); setStatus('ready'); setError(null) }
    } catch (failed) {
      if (mine === newest.current) { setError(errorOf(failed)); setStatus('error') }
    }
  }, [load])
  useEffect(() => { void reload(); return () => { newest.current++ } }, [reload])
  /** A change, then the list as it is after it. */
  const then = <Args extends unknown[], R>(change: (...args: Args) => Promise<R>) => async (...args: Args) => { const result = await change(...args); await reload(); return result }
  return { data, status, error, reload, then }
}

/** The user's workspaces, which one this device works in, and moving between them. */
export const useWorkspaces = () => {
  const client = useAccounts()
  const { workspace } = useUser()
  const { data, then, ...rest } = useList(client.workspaces, [])
  return { ...rest, workspaces: data, current: data.find((one) => one.id === workspace?.id) ?? null, switchTo: client.switchWorkspace, create: then(client.createWorkspace), rename: then(client.renameWorkspace), remove: then(client.deleteWorkspace), join: then(client.join) }
}

/** The people in a workspace (the current one unless told), and for its admins the open invites. */
export const useMembers = (id?: string) => {
  const client = useAccounts()
  const { workspace } = useUser()
  const at = id ?? workspace?.id
  const admin = workspace?.id === at && workspace?.role !== 'member'
  const load = useMemo(() => (at ? async () => ({ members: await client.members(at), invites: admin ? await client.invites(at) : [] }) : null), [client, at, admin])
  const { data, then, ...rest } = useList(load, { members: [], invites: [] } as { members: Awaited<ReturnType<AccountsClient['members']>>; invites: Awaited<ReturnType<AccountsClient['invites']>> })
  const here = at ?? ''
  return {
    ...rest, ...data,
    invite: then((input: { email: string; role?: 'admin' | 'member' }) => client.invite(here, input)),
    withdraw: then((invite: string) => client.withdrawInvite(here, invite)),
    setRole: then((member: string, role: 'admin' | 'member') => client.setRole(here, member, role)),
    remove: then((member: string) => client.removeMember(here, member)),
    handOver: then(async (member: string) => { await client.handOver(here, member); await client.load() }),
  }
}

/** Where the user is signed in. */
export const useSessions = () => {
  const client = useAccounts()
  const { data, then, ...rest } = useList(client.devices, [])
  return { ...rest, sessions: data, end: then(client.endDevice), endOthers: then(client.endOtherDevices) }
}

/** The AI apps and command lines that act for the user. */
export const useConnectedApps = () => {
  const client = useAccounts()
  const { data, then, ...rest } = useList(client.apps, [])
  return { ...rest, apps: data, disconnect: then(client.disconnectApp) }
}

/** The user's API keys. `create` answers the key itself, once: show it, the hook never keeps it. */
export const useApiKeys = () => {
  const client = useAccounts()
  const { data, then, ...rest } = useList(client.keys, [])
  return { ...rest, keys: data, create: then(client.createKey), revoke: then(client.deleteKey) }
}

/** What the user agreed to. */
export const useConsents = () => {
  const client = useAccounts()
  const { data, then, ...rest } = useList(client.consents, [])
  return { ...rest, consents: data, setConsent: then(client.setConsent) }
}

/** The terms to show when `useUser().status` is `terms`, and accepting them. */
export const useTerms = () => {
  const { consents, status, error, setConsent } = useConsents()
  const terms = consents.find((one) => one.kind === 'terms')?.current ?? null
  return { terms, status, error, accept: async () => { if (terms) await setConsent('terms', true, terms.version) } }
}

/** Copies of the user's data; looks again every five seconds while one is being made. */
export const useExport = () => {
  const client = useAccounts()
  const { data, then, reload, ...rest } = useList(client.exports, [])
  const making = data.some((one) => one.state === 'waiting' || one.state === 'running')
  useEffect(() => {
    if (!making) return
    const timer = setInterval(() => void reload(), 5000)
    return () => clearInterval(timer)
  }, [making, reload])
  return { ...rest, reload, exports: data, making, start: then(client.startExport) }
}

/** Deleting the account: `check` says what would go and what is in the way, `confirm` does it. */
export const useDeleteAccount = () => {
  const client = useAccounts()
  return { check: client.checkDeletion, confirm: client.deleteAccount }
}

/** A list read a page at a time. */
const usePages = <Item,>(read: (cursor?: string) => Promise<Page<Item>>) => {
  const { data, then, reload, ...rest } = useList(read as () => Promise<Page<Item>>, { items: [], next: null })
  const [more, setMore] = useState<Item[]>([])
  const [next, setNext] = useState<string | null>(null)
  useEffect(() => { setMore([]); setNext(data.next) }, [data])
  const loadMore = async () => { if (!next) return; const page = await read(next); setMore((had) => [...had, ...page.items]); setNext(page.next) }
  return { ...rest, then, reload, items: [...data.items, ...more], more: next !== null, loadMore }
}

/** What changed: in one workspace for its admins, or everywhere (or for one `user`) for whoever runs the app. */
export const useAudit = ({ workspace, user }: { workspace?: string; user?: string } = {}) => {
  const client = useAccounts()
  const read = useCallback((cursor?: string) => (workspace && !user ? client.workspaceAudit(workspace, { cursor }) : client.audit({ user, workspace, cursor })), [client, workspace, user])
  const { items, then: _then, ...rest } = usePages<AuditEntry>(read)
  return { ...rest, entries: items }
}

/** The app's users, for whoever runs it: search, one page after another, and what can be done to one. */
export const useAdminUsers = () => {
  const client = useAccounts()
  const [query, setQuery] = useState<{ q?: string; status?: 'active' | 'suspended' }>({})
  const read = useCallback((cursor?: string) => client.users({ ...query, cursor }), [client, query])
  const { items, then, ...rest } = usePages<User>(read)
  return {
    ...rest, users: items, query, search: setQuery, get: client.user, checkDeletion: client.checkUserDeletion,
    suspend: then((id: string, reason: string) => client.setUserStatus(id, { suspended: true, reason })),
    restore: then((id: string) => client.setUserStatus(id, { suspended: false })),
    signOut: then(client.signOutUser),
    remove: then(client.deleteUser),
  }
}

/** Suspensions and deletions that wait for the owner. */
export const useUserRequests = () => {
  const client = useAccounts()
  const { data, then, ...rest } = useList(client.userRequests, [])
  return { ...rest, requests: data, decide: then(client.decideRequest) }
}
