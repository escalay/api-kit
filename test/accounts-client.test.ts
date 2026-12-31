/** The accounts client against the real routes, in Node: happy-dom hides the cookies a browser's sign-in rests on. */
import { describe, expect, it, vi } from 'vitest'
import { AccountsError, createAccountsClient } from '../src/browser/accounts-client.js'
import { openDb } from '../src/index.js'
import { browserFetch, phone } from './accounts-clients.js'
import { notesApp, ORIGIN } from './accounts-fixture.js'

const open = async (options?: Parameters<typeof notesApp>[1]) => notesApp(await openDb(':memory:'), options)

describe('the client', () => {
  it('only offers providers configured for browser sign-in and the selected workspace mode', async () => {
    const shared = await open({ google: { clientIds: ['client'], clientSecret: 'fixture' }, apple: { bundleId: 'native-only' } })
    const personal = await open({ workspaces: 'personal' })
    expect(await createAccountsClient({ fetchImpl: browserFetch(shared) }).options()).toEqual({ providers: ['google'], shared: true })
    expect(await createAccountsClient({ fetchImpl: browserFetch(personal) }).options()).toEqual({ providers: [], shared: false })
  })
  it('writes the first note after a mailed invite in the joined workspace', async () => {
    const at = await open()
    const sam = await at.signIn('sam@example.com')
    const studio = await (await at.call('POST', '/api/workspaces', sam.phone, { name: 'Studio' })).json()
    const guest = await at.signIn('guest@example.com')
    await at.call('POST', '/api/workspaces/' + studio.id + '/invites', sam.phone, { email: guest.email })
    const code = /code=(\w+)/.exec(at.mails.at(-1)!.text)![1]!
    const joined = await at.post('/join', { code }, guest.web)
    expect(joined.status).toBe(303)
    vi.stubGlobal('document', { cookie: joined.headers.getSetCookie().map((line) => line.split(';')[0]).join('; ') })
    try {
      const client = createAccountsClient({ fetchImpl: (async (path: string, init: RequestInit) => {
        const headers = new Headers(init.headers)
        for (const [key, value] of Object.entries(guest.web)) headers.set(key, value)
        return at.app.request(ORIGIN + path, { ...init, headers })
      }) as typeof fetch })
      await client.load()
      const saved = await client.fetch('/api/notes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'First' }) })
      expect((await saved.json()).workspaceId).toBe(studio.id)
    } finally { vi.unstubAllGlobals() }
  })
  it('signs a phone in, remembers it across a restart, and forgets it on signing out', async () => {
    const at = await open()
    const { kept, start } = phone(at)
    const first = start()
    expect((await first.load()).status).toBe('signedOut')
    await first.sendCode(' Sam@Example.com ')
    expect((await first.verify('sam@example.com', at.codeTo('sam@example.com'))).status).toBe('signedIn')
    await first.fetch('/api/notes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"title":"From a phone"}' })
    const again = start()
    expect(await again.load()).toMatchObject({ status: 'signedIn', account: { email: 'sam@example.com' } })
    expect(await (await again.fetch('/api/notes')).json()).toMatchObject({ notes: [{ title: 'From a phone' }] })
    await again.signOut()
    expect(await at.logged('&action=user.signed_out')).toHaveLength(1)
    expect([again.getState().status, kept.size]).toEqual(['signedOut', 0])
    expect((await start().load()).status).toBe('signedOut')
  })

  it('says what went wrong in words an app can show and a reason it can branch on', async () => {
    let signUp: 'open' | 'closed' = 'open'
    const at = await open({ signUp: () => signUp, terms: { version: '2', url: '/terms' } })
    const client = phone(at).start()
    await client.sendCode('sam@example.com')
    const code = at.codeTo('sam@example.com')
    await expect(client.verify('sam@example.com', code === '000000' ? '111111' : '000000')).rejects.toMatchObject({ reason: 'wrong_code' })
    expect((await client.verify('sam@example.com', code)).status).toBe('terms')
    const terms = (await client.consents()).find((one) => one.kind === 'terms')!
    expect(terms.current).toEqual({ version: '2', url: '/terms' })
    await client.setConsent('terms', true, terms.current!.version)
    expect(client.getState().status).toBe('signedIn')
    await at.call('PATCH', `/api/users/${client.getState().account!.id}`, at.admin, { suspended: true, reason: 'Spam' })
    expect((await client.fetch('/api/notes')).status).toBe(401)
    expect(client.getState().status).toBe('signedOut')
    await client.sendCode('sam@example.com')
    await expect(client.verify('sam@example.com', at.codeTo('sam@example.com'))).rejects.toMatchObject({ reason: 'suspended' })
    signUp = 'closed'
    const lost = createAccountsClient({ url: ORIGIN, fetchImpl: (async () => { throw new TypeError('no network') }) as typeof fetch })
    expect((await lost.load()).status).toBe('offline')
    await expect(lost.sendCode('a@b.co')).rejects.toBeInstanceOf(AccountsError)
  })
  it('signs a browser in without a script ever seeing the token, and out again', async () => {
    const at = await open()
    const answers: string[] = []
    const real = browserFetch(at)
    const client = createAccountsClient({ fetchImpl: (async (path: string, init: RequestInit) => {
      const answer = await real(path, init)
      answers.push(JSON.stringify([...answer.headers].filter(([name]) => name !== 'set-cookie')) + (await answer.clone().text()))
      return answer
    }) as typeof fetch })
    await client.sendCode('sam@example.com')
    expect((await client.verify('sam@example.com', at.codeTo('sam@example.com'))).status).toBe('signedIn')
    await (await client.fetch('/auth/get-session')).json()
    expect(answers.length).toBeGreaterThan(3)
    expect(answers.join('\n')).not.toMatch(/token/i)
    await client.signOut()
    expect((await client.load()).status).toBe('signedOut')
  })

  it('goes back to the user’s own workspace when the one it remembered is gone', async () => {
    const at = await open()
    const { start } = phone(at)
    const client = start()
    await client.sendCode('ana@example.com'); await client.verify('ana@example.com', at.codeTo('ana@example.com'))
    const own = client.getState().account!.workspace.id
    const studio = await client.createWorkspace('Studio')
    await client.switchWorkspace(studio.id)
    const elsewhere = start()
    expect((await elsewhere.load()).account!.workspace.id).toBe(studio.id)
    await elsewhere.deleteWorkspace(studio.id)
    expect((await client.load()).account!.workspace.id).toBe(own)
  })
})

describe('MCP from a browser', () => {
  it('is taken from the app’s own address and no other', async () => {
    const at = await open()
    const from = async (origin: string) => (await at.call('POST', '/mcp', { ...at.admin, origin, accept: 'application/json, text/event-stream' }, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status
    expect([await from(ORIGIN), await from('https://evil.example')]).toEqual([200, 403])
  })
})
