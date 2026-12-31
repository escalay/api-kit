/**
 * Suggested screens over the `accounts-react` hooks, as a shadcn block:
 *
 *   SignInForm      an email, then the code from the mail; Google and Apple when the app has them
 *   TermsForm       the terms to accept before anything else works
 *   AccountPanel    name, devices, connected apps, keys, choices, a copy of your data, deleting the account
 *   WorkspacePanel  which workspace this device works in, its people and invites (shared workspaces only)
 *   UsersPanel      the app's users for whoever runs it: find, suspend, restore, delete, and what waits for the owner
 *
 * Needs the shadcn `button` and `input`, and an AccountsProvider above. Copy it, restyle it or skip it.
 *
 * @example
 * <SignedIn terms={<TermsForm />}><AccountPanel /></SignedIn>
 * <SignedOut><SignInForm appName="Notes" providers={['google']} /></SignedOut>
 */
import { useId, useState, type FormEvent, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import { AccountsError, type Deletion, type User, type WorkspaceRole } from './accounts-client'
import { useAdminUsers, useApiKeys, useAudit, useConnectedApps, useConsents, useDeleteAccount, useExport, useMembers, useSessions, useSignIn, useTerms, useUser, useUserRequests, useWorkspaces } from './accounts-react'

const BADGE = 'rounded-sm border px-1.5 py-px text-[0.65rem] font-medium tracking-wide uppercase text-muted-foreground'
const MUTED = 'wrap-anywhere text-sm text-muted-foreground'
const SELECT = 'h-9 max-w-full min-w-0 rounded-md border bg-background px-2 text-sm'
const day = (at: string | null) => (at ? new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : 'never')
/** Someone who signed up with a code has no name until they give one. */
const nameOf = (one: { name: string; email: string }) => one.name || one.email
const list = (words: string[]) => words.join(', ')
const PROVIDER_NAMES = { google: 'Google', apple: 'Apple' } as const
const ROLE_NAMES: Record<WorkspaceRole, string> = { owner: 'Owner', admin: 'Admin', member: 'Member' }

/** One change at a time, its failure kept as a sentence until the next. Whether it worked. */
const useChange = () => {
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const run = async (change: () => Promise<unknown>) => {
    setPending(true)
    setFailure(null)
    try {
      await change()
      return true
    } catch (caught) {
      setFailure(caught instanceof AccountsError ? caught.message : 'That didn’t work. Try again.')
      return false
    } finally {
      setPending(false)
    }
  }
  return { pending, failure, run }
}
const submitting = (work: () => unknown) => (event: FormEvent) => {
  event.preventDefault()
  void work()
}

const Failure = ({ text }: { text: string | null | undefined }) => (text ? <p role="alert" className="text-sm text-destructive">{text}</p> : null)

const Section = ({ title, about, action, children }: { title: string; about?: string; action?: ReactNode; children?: ReactNode }) => (
  <section aria-label={title} className="grid min-w-0 grid-cols-1 gap-3">
    <div className="flex min-w-0 items-start justify-between gap-4 [&>button]:shrink-0 [&>button]:whitespace-nowrap">
      <div className="grid min-w-0 gap-0.5">
        <h3 className="font-medium">{title}</h3>
        {about && <p className={MUTED}>{about}</p>}
      </div>
      {action}
    </div>
    {children}
  </section>
)

/** A bordered list, or the words for an empty one, once it is known to be. */
const Rows = ({ label, empty = '', status = 'ready', children }: { label: string; empty?: string; status?: 'loading' | 'ready' | 'error'; children: ReactNode[] }) =>
  children.length ? <ul aria-label={label} className="divide-y rounded-lg border px-4">{children}</ul> : <p className={MUTED}>{status === 'ready' ? empty : status === 'loading' ? 'Loading…' : 'This could not be loaded.'}</p>

const Row = ({ title, badge, about, action, below }: { title: string; badge?: string; about: string; action?: ReactNode; below?: ReactNode }) => (
  <li className="grid gap-2 py-3">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <span className="grid min-w-0 gap-0.5">
        <span className="flex flex-wrap items-center gap-2 font-medium">
          <span className="truncate">{title}</span>
          {badge && <span className={BADGE}>{badge}</span>}
        </span>
        <span className={cn(MUTED, 'truncate')}>{about}</span>
      </span>
      {action && <span className="flex max-w-full flex-wrap gap-2">{action}</span>}
    </div>
    {below}
  </li>
)

/** Asks before something that can't be undone. */
const Confirm = ({ text, yes, pending, onYes, onNo }: { text: ReactNode; yes: string; pending: boolean; onYes: () => void; onNo: () => void }) => (
  <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-muted p-3 text-sm">
    <span className="min-w-0">{text}</span>
    <span className="flex gap-2">
      <Button size="sm" variant="ghost" onClick={onNo}>Cancel</Button>
      <Button size="sm" variant="destructive" disabled={pending} onClick={onYes}>{yes}</Button>
    </span>
  </div>
)

/** Signing in or up: the same form, as the app does not say which an address is. */
export const SignInForm = ({ appName, providers = [], className }: { appName: string; providers?: ('google' | 'apple')[]; className?: string }) => {
  const { step, email, busy, error, resendIn, sendCode, resend, verify, signInWith, back } = useSignIn()
  const [address, setAddress] = useState('')
  const [code, setCode] = useState('')
  const field = useId()
  if (step === 'code')
    return (
      <form className={cn('grid w-full max-w-sm gap-3', className)} onSubmit={submitting(() => verify(code))}>
        <h2 className="text-lg font-semibold">Check your mail</h2>
        <label htmlFor={field} className={MUTED}>{`Type the 6 digits we sent to ${email}.`}</label>
        <Input id={field} value={code} inputMode="numeric" autoComplete="one-time-code" maxLength={7} autoFocus onChange={(event) => setCode(event.target.value)} />
        <Failure text={error?.message} />
        <Button type="submit" disabled={busy || code.replace(/\D/g, '').length < 6}>Sign in</Button>
        <span className="flex justify-between">
          <Button type="button" size="sm" variant="ghost" onClick={() => { setCode(''); back() }}>Other address</Button>
          <Button type="button" size="sm" variant="ghost" disabled={busy || resendIn > 0} onClick={() => void resend()}>{resendIn > 0 ? `New code in ${resendIn} s` : 'Send a new code'}</Button>
        </span>
      </form>
    )
  return (
    <form className={cn('grid w-full max-w-sm gap-3', className)} onSubmit={submitting(() => sendCode(address))}>
      <h2 className="text-lg font-semibold">{`Sign in to ${appName}`}</h2>
      {providers.map((provider) => (
        <Button key={provider} type="button" variant="outline" disabled={busy} onClick={() => void signInWith(provider)}>{`Continue with ${PROVIDER_NAMES[provider]}`}</Button>
      ))}
      <label htmlFor={field} className={MUTED}>We mail you a code. New here? This makes your account.</label>
      <Input id={field} type="email" value={address} placeholder="you@example.com" autoComplete="email" onChange={(event) => setAddress(event.target.value)} />
      <Failure text={error?.message} />
      <Button type="submit" disabled={busy || !address.includes('@')}>Continue</Button>
    </form>
  )
}

/** The app's current terms, to accept before anything else works. */
export const TermsForm = ({ className }: { className?: string }) => {
  const { terms, error, accept } = useTerms()
  const { signOut } = useUser()
  const { pending, failure, run } = useChange()
  return (
    <section aria-label="Terms" className={cn('grid w-full max-w-sm gap-3', className)}>
      <h2 className="text-lg font-semibold">Before you go on</h2>
      {terms && (
        <p className="text-sm">
          Please read the <a className="underline" href={terms.url} target="_blank" rel="noreferrer">terms</a>
          {terms.privacyUrl && <> and the <a className="underline" href={terms.privacyUrl} target="_blank" rel="noreferrer">privacy policy</a></>}.
        </p>
      )}
      <Failure text={failure ?? error?.message} />
      <Button disabled={!terms || pending} onClick={() => void run(accept)}>I agree</Button>
      <Button variant="ghost" onClick={() => void signOut()}>Sign out</Button>
    </section>
  )
}

const Profile = () => {
  const { user, update, signOut } = useUser()
  const [name, setName] = useState(user?.name ?? '')
  const { pending, failure, run } = useChange()
  const field = useId()
  return (
    <Section title="You" about={user?.email} action={<Button size="sm" variant="outline" onClick={() => void signOut()}>Sign out</Button>}>
      <form className="flex items-end gap-2" onSubmit={submitting(() => run(() => update({ name: name.trim() })))}>
        <span className="grid flex-1 gap-1.5">
          <label htmlFor={field} className="text-sm">Name</label>
          <Input id={field} value={name} autoComplete="name" onChange={(event) => setName(event.target.value)} />
        </span>
        <Button type="submit" variant="outline" disabled={pending || !name.trim() || name.trim() === user?.name}>Save</Button>
      </form>
      <Failure text={failure} />
    </Section>
  )
}

const Devices = () => {
  const { sessions, status, end, endOthers } = useSessions()
  const { pending, failure, run } = useChange()
  return (
    <Section title="Devices" about="Where you are signed in." action={sessions.length > 1 && <Button size="sm" variant="outline" disabled={pending} onClick={() => void run(endOthers)}>Sign out the others</Button>}>
      <Rows label="Devices" status={status}>
        {sessions.map((one) => <Row key={one.id} title={one.device} badge={one.current ? 'This one' : undefined} about={`Last used ${day(one.lastSeenAt)}`} action={!one.current && <Button size="sm" variant="ghost" disabled={pending} onClick={() => void run(() => end(one.id))}>Sign out</Button>} />)}
      </Rows>
      <Failure text={failure} />
    </Section>
  )
}

const Apps = () => {
  const { apps, status, disconnect } = useConnectedApps()
  const { pending, failure, run } = useChange()
  return (
    <Section title="Connected apps" about="AI apps and command lines that act for you.">
      <Rows label="Connected apps" empty="None yet." status={status}>
        {apps.map((one) => <Row key={one.id} title={one.name} about={`${one.scopes.includes('write') ? 'Reads and changes' : 'Reads'} ${one.workspace.name}, last used ${day(one.lastUsedAt)}`} action={<Button size="sm" variant="ghost" disabled={pending} onClick={() => void run(() => disconnect(one.id))}>Disconnect</Button>} />)}
      </Rows>
      <Failure text={failure} />
    </Section>
  )
}

const Keys = () => {
  const { keys, status, create, revoke } = useApiKeys()
  const [name, setName] = useState('')
  const [write, setWrite] = useState(false)
  const [made, setMade] = useState<string | null>(null)
  const { pending, failure, run } = useChange()
  const make = () => run(async () => { setMade((await create({ name: name.trim(), scopes: write ? ['read', 'write'] : ['read'] })).key); setName('') })
  return (
    <Section title="API keys" about="For your own scripts, in this workspace.">
      <form className="flex flex-wrap items-center gap-2" onSubmit={submitting(make)}>
        <Input className="min-w-0 basis-full sm:min-w-40 sm:flex-1" aria-label="What the key is for" value={name} placeholder="Backup job" onChange={(event) => setName(event.target.value)} />
        <select aria-label="What it may do" className={SELECT} value={write ? 'write' : 'read'} onChange={(event) => setWrite(event.target.value === 'write')}>
          <option value="read">Read</option>
          <option value="write">Read and change</option>
        </select>
        <Button type="submit" variant="outline" disabled={pending || !name.trim()}>Make a key</Button>
      </form>
      {made && (
        <div role="status" className="grid gap-2 rounded-lg border bg-muted/50 p-4 text-sm">
          <p className="font-medium">Copy it now. It is shown only this once.</p>
          <code className="break-all rounded-md bg-background p-3 font-mono text-xs">{made}</code>
          <span className="flex gap-2">
            <Button size="sm" variant="outline" onClick={() => void navigator.clipboard?.writeText(made).catch(() => undefined)}>Copy</Button>
            <Button size="sm" onClick={() => setMade(null)}>Done</Button>
          </span>
        </div>
      )}
      <Rows label="API keys" empty="No keys." status={status}>
        {keys.map((one) => <Row key={one.id} title={one.name} about={`${one.start}…, ${one.scopes.includes('write') ? 'reads and changes' : 'reads'}, last used ${day(one.lastUsedAt)}`} action={<Button size="sm" variant="ghost" disabled={pending} onClick={() => void run(() => revoke(one.id))}>Delete</Button>} />)}
      </Rows>
      <Failure text={failure} />
    </Section>
  )
}

const Choices = () => {
  const { consents, setConsent } = useConsents()
  const { pending, failure, run } = useChange()
  const optional = consents.filter((one) => !one.required)
  if (!optional.length) return null
  return (
    <Section title="Your choices">
      {optional.map((one) => (
        <label key={one.kind} className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-0.5" checked={one.granted} disabled={pending} onChange={(event) => void run(() => setConsent(one.kind, event.target.checked))} />
          <span className="grid">
            {one.title}
            {one.description && <span className="text-muted-foreground">{one.description}</span>}
          </span>
        </label>
      ))}
      <Failure text={failure} />
    </Section>
  )
}

const DATA_WORDS = { waiting: 'Being made. We mail you when it is ready.', running: 'Being made. We mail you when it is ready.', failed: 'That one failed. Ask again.' } as const

const Data = () => {
  const { exports, making, start } = useExport()
  const { pending, failure, run } = useChange()
  const last = exports[0]
  const file = last?._links.file?.href
  return (
    <Section title="Your data" about="A zip of everything the app holds about you." action={<Button size="sm" variant="outline" disabled={pending || making} onClick={() => void run(start)}>Ask for a copy</Button>}>
      {last && (last.state === 'ready' ? file && <p className="text-sm"><a className="underline" href={new URL(file).pathname}>Download</a>{` until ${day(last.expiresAt)}`}</p> : <p role="status" className={MUTED}>{DATA_WORDS[last.state]}</p>)}
      <Failure text={failure} />
    </Section>
  )
}

/** What deleting would do, in a sentence. */
const deletionLine = ({ possible, blockedBy, holds }: Deletion) =>
  possible
    ? `This deletes the account${holds.some((one) => one.removed) ? ` and what is in it (${list(holds.filter((one) => one.removed).map((one) => `${one.name}: ${one.removed}`))})` : ''}, at once and for good.`
    : `First hand over or delete ${list(blockedBy.map((one) => one.name))}.`

const DeleteAccount = () => {
  const { check, confirm } = useDeleteAccount()
  const [asked, setAsked] = useState<Deletion | null>(null)
  const { pending, failure, run } = useChange()
  return (
    <Section title="Delete account" about="There is no undo." action={!asked && <Button size="sm" variant="outline" disabled={pending} onClick={() => void run(async () => setAsked(await check()))}>Delete…</Button>}>
      {asked && (asked.possible
        ? <Confirm text={deletionLine(asked)} yes="Delete my account" pending={pending} onYes={() => void run(confirm)} onNo={() => setAsked(null)} />
        : <><p role="alert" className="text-sm">{deletionLine(asked)}</p><Button disabled={pending} onClick={() => void run(async () => setAsked(await check()))}>Check again</Button></>)}
      <Failure text={failure} />
    </Section>
  )
}

/** Everything a user can do with their own account. */
export const AccountPanel = ({ className }: { className?: string }) => (
  <div className={cn('grid min-w-0 grid-cols-1 gap-8', className)}>
    <Profile />
    <Devices />
    <Apps />
    <Keys />
    <Choices />
    <Data />
    <DeleteAccount />
  </div>
)

const People = () => {
  const { user, workspace } = useUser()
  const { members, invites, invite, withdraw, setRole, remove, handOver, status, error } = useMembers()
  const [email, setEmail] = useState('')
  const [asked, setAsked] = useState<string | null>(null)
  const { pending, failure, run } = useChange()
  const owner = workspace?.role === 'owner'
  const mayRemove = (one: { id: string; role: WorkspaceRole }) => one.role !== 'owner' && (one.id === user?.id || owner || (workspace?.role === 'admin' && one.role === 'member'))
  return (
    <>
      <Section title="People">
        <Rows label="People" status={status}>
          {members.map((one) => (
            <Row
              key={one.id}
              title={nameOf(one)}
              badge={ROLE_NAMES[one.role]}
              about={one.email}
              action={<>
                {owner && one.role !== 'owner' && (
                  <select aria-label={`What ${nameOf(one)} may do`} className={SELECT} value={one.role} disabled={pending} onChange={(event) => { const role = event.target.value; void run(() => (role === 'owner' ? handOver(one.id) : setRole(one.id, role as 'admin' | 'member'))) }}>
                    <option value="member">Member</option>
                    <option value="admin">Admin</option>
                    <option value="owner">Make owner</option>
                  </select>
                )}
                {mayRemove(one) && <Button size="sm" variant="ghost" disabled={pending} onClick={() => setAsked(one.id)}>{one.id === user?.id ? 'Leave' : 'Remove'}</Button>}
              </>}
              below={asked === one.id && <Confirm text={one.id === user?.id ? 'Leave this workspace? You lose what is in it.' : `Remove ${nameOf(one)}? What they made stays.`} yes={one.id === user?.id ? 'Leave' : 'Remove'} pending={pending} onNo={() => setAsked(null)} onYes={() => void run(() => remove(one.id)).then((worked) => worked && setAsked(null))} />}
            />
          ))}
        </Rows>
        <Failure text={failure ?? error?.message} />
      </Section>
      {workspace?.role !== 'member' && (
        <Section title="Invites">
          <form className="flex items-center gap-2" onSubmit={submitting(() => run(async () => { await invite({ email: email.trim() }); setEmail('') }))}>
            <Input type="email" aria-label="Whom to invite" value={email} placeholder="sam@example.com" onChange={(event) => setEmail(event.target.value)} />
            <Button type="submit" variant="outline" disabled={pending || !email.includes('@')}>Invite</Button>
          </form>
          {invites.length > 0 && (
            <Rows label="Invites">
              {invites.map((one) => <Row key={one.id} title={one.email} about={`Open until ${day(one.expiresAt)}`} action={<Button size="sm" variant="ghost" disabled={pending} onClick={() => void run(() => withdraw(one.id))}>Take back</Button>} />)}
            </Rows>
          )}
        </Section>
      )}
    </>
  )
}

/** The workspace this device works in, and its people. `label` is the app's word for one ("Studio", "Household"). */
export const WorkspacePanel = ({ label = 'Workspace', className }: { label?: string; className?: string }) => {
  const { workspaces, current, switchTo, create } = useWorkspaces()
  const [name, setName] = useState('')
  const { pending, failure, run } = useChange()
  return (
    <div className={cn('grid min-w-0 grid-cols-1 gap-8', className)}>
      <Section title={label} action={
        <select aria-label={`Current ${label.toLowerCase()}`} className={SELECT} value={current?.id ?? ''} disabled={pending} onChange={(event) => void run(() => switchTo(event.target.value))}>
          {workspaces.map((one) => <option key={one.id} value={one.id}>{one.personal ? `${one.name} (yours)` : one.name}</option>)}
        </select>
      }>
        <form className="flex items-center gap-2" onSubmit={submitting(() => run(async () => { const made = await create(name.trim()); setName(''); await switchTo(made.id) }))}>
          <Input aria-label={`New ${label.toLowerCase()}`} value={name} placeholder="Name a new one to share" onChange={(event) => setName(event.target.value)} />
          <Button type="submit" variant="outline" className="shrink-0 whitespace-nowrap" disabled={pending || !name.trim()}>Make it</Button>
        </form>
        <Failure text={failure} />
      </Section>
      {current && !current.personal && <People key={current.id} />}
    </div>
  )
}

const AccountHistory = ({ user }: { user: string }) => {
  const { entries, error, status, more, loadMore } = useAudit({ user })
  return (
    <div className="grid gap-2">
      <Failure text={error?.message} />
      <Rows label="Account history" status={status} empty="No activity yet.">
        {entries.map((entry) => <Row key={entry.id} title={entry.action} about={day(entry.at) + ', ' + entry.via} />)}
      </Rows>
      {more && <Button size="sm" onClick={() => void loadMore()}>More history</Button>}
    </div>
  )
}

/** The app's users, for its owner or an admin signed in with a key; names and addresses only, never what they made. */
export const UsersPanel = ({ className }: { className?: string }) => {
  const { users, status, error, search, more, loadMore, suspend, restore, signOut, remove, checkDeletion, reload } = useAdminUsers()
  const waiting = useUserRequests()
  const [detail, setDetail] = useState<{ id: string; kind: 'history' | 'devices' } | null>(null)
  const [words, setWords] = useState('')
  const [reason, setReason] = useState('')
  const [asked, setAsked] = useState<{ user: User; deletion: Deletion | null } | null>(null)
  const [said, setSaid] = useState<string | null>(null)
  const { pending, failure, run } = useChange()
  /** A change past the hourly limit waits: said, and shown in the list that waits. */
  const change = (work: () => Promise<unknown>) => run(async () => {
    const answer = (await work()) as { held?: boolean; detail?: string } | undefined
    setSaid(answer?.held ? (answer.detail ?? 'It waits for the owner.') : null)
    setAsked(null)
    setReason('')
    await waiting.reload()
  })
  const question = asked && (asked.deletion
    ? <Confirm text={deletionLine(asked.deletion)} yes="Delete" pending={pending || !asked.deletion.possible} onNo={() => setAsked(null)} onYes={() => void change(() => remove(asked.user.id))} />
    : (
      <form className="flex flex-wrap items-center gap-2 rounded-md bg-muted p-3" onSubmit={submitting(() => change(() => suspend(asked.user.id, reason.trim())))}>
        <Input className="min-w-40 flex-1" aria-label="Why" value={reason} placeholder="Why, for the audit log" autoFocus onChange={(event) => setReason(event.target.value)} />
        <Button type="button" size="sm" variant="ghost" onClick={() => setAsked(null)}>Cancel</Button>
        <Button type="submit" size="sm" variant="destructive" disabled={pending || !reason.trim()}>Suspend</Button>
      </form>
    ))
  return (
    <div className={cn('grid min-w-0 grid-cols-1 gap-8', className)}>
      {waiting.requests.length > 0 && (
        <Section title="Waiting for you" about="Past the hourly limit for keys and agents.">
          <Rows label="Waiting for you">
            {waiting.requests.map((one) => <Row key={one.id} title={`${one.action === 'delete' ? 'Delete' : 'Suspend'} ${one.user.email}`} about={`Asked by ${one.requestedBy}${one.reason ? `: ${one.reason}` : ''}`} action={<>
              <Button size="sm" variant="ghost" disabled={pending} onClick={() => void run(async () => { await waiting.decide(one.id, false) })}>Refuse</Button>
              <Button size="sm" variant="destructive" disabled={pending} onClick={() => void run(async () => { await waiting.decide(one.id, true); await reload() })}>Approve</Button>
            </>} />)}
          </Rows>
        </Section>
      )}
      <Section title="Users">
        <form className="flex items-center gap-2" onSubmit={submitting(() => search({ q: words.trim() || undefined }))}>
          <Input type="search" aria-label="Find users" value={words} placeholder="Part of a name or address" onChange={(event) => setWords(event.target.value)} />
          <Button type="submit" variant="outline">Find</Button>
        </form>
        {said && <p role="status" className="text-sm">{said}</p>}
        <Failure text={failure ?? error?.message} />
        {status !== 'error' && (
          <Rows label="Users" empty="Nobody matches." status={status}>
            {users.map((one) => (
              <Row
                key={one.id}
                title={nameOf(one)}
                badge={one.suspended ? 'Suspended' : undefined}
                about={`${one.email}, joined ${day(one.joinedAt)}${one.suspendedReason ? `, ${one.suspendedReason}` : ''}`}
                action={<>
                  <Button size="sm" variant="ghost" onClick={() => { setAsked(null); setDetail({ id: one.id, kind: 'history' }) }}>History</Button>
                  <Button size="sm" variant="ghost" onClick={() => { setAsked(null); setDetail({ id: one.id, kind: 'devices' }) }}>Sign out devices</Button>
                  {one.suspended
                    ? <Button size="sm" variant="ghost" disabled={pending} onClick={() => void change(() => restore(one.id))}>Restore</Button>
                    : <Button size="sm" variant="ghost" disabled={pending} onClick={() => setAsked({ user: one, deletion: null })}>Suspend</Button>}
                  <Button size="sm" variant="ghost" disabled={pending} onClick={() => void run(async () => setAsked({ user: one, deletion: await checkDeletion(one.id) }))}>Delete</Button>
                </>}
                below={asked?.user.id === one.id ? question : detail?.id === one.id && (detail.kind === 'history'
                  ? <AccountHistory key={one.id} user={one.id} />
                  : <Confirm text={`Sign ${nameOf(one)} out on all devices?`} yes="Confirm sign-out" pending={pending} onNo={() => setDetail(null)} onYes={() => void run(async () => { await signOut(one.id); setDetail(null) })} />)}
              />
            ))}
          </Rows>
        )}
        {more && <Button size="sm" variant="ghost" className="justify-self-start" onClick={() => void run(loadMore)}>Show more</Button>}
      </Section>
    </div>
  )
}
