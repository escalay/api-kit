/** What accounts promises, on every database it runs on. */
import { describe, expect, it } from 'vitest'
import { eq, sql } from 'drizzle-orm'
import { userKeys, users, userSessions } from '../src/accounts/index.js'
import type { Db } from '../src/index.js'
import { json, notes, notesApp, ORIGIN, type NotesApp } from './accounts-fixture.js'

type Card = { id: string; title: string }
const only = (answer: Response) => answer.status
let made = 0
/** Tests in workerd share one database: each uses addresses of its own. */
const mail = (name: string) => `${name}-${++made}-${Math.random().toString(36).slice(2, 8)}@example.com`

export const accountsContract = (where: string, database: () => Promise<Db>) => describe(`accounts on ${where}`, () => {
  const open = async (options?: Parameters<typeof notesApp>[1]) => notesApp(await database(), options)
  const note = async (at: NotesApp, headers: Record<string, string>, title: string) => json<Card>(at.call('POST', '/api/notes', headers, { title }))
  const titles = async (at: NotesApp, headers: Record<string, string>) => (await json<{ notes: Card[] }>(at.call('GET', '/api/notes', headers))).notes.map((one) => one.title)
  /** A shared workspace with its owner and one member who joined by mail. */
  const studio = async (at: NotesApp) => {
    const ana = await at.signIn(mail('ana'))
    const { id } = await json<{ id: string }>(at.call('POST', '/api/workspaces', ana.phone, { name: 'Studio' }))
    const ben = await at.signIn(mail('ben'))
    const join = async (person: { email: string; phone: Record<string, string> }, role = 'member') => {
      expect(only(await at.call('POST', `/api/workspaces/${id}/invites`, ana.phone, { email: person.email, role }))).toBe(201)
      const code = /code=(\w+)/.exec(at.mails.at(-1)!.text)![1]!
      expect(only(await at.call('POST', '/api/account/joins', person.phone, { code }))).toBe(200)
      return code
    }
    const code = await join(ben)
    const inside = (person: { phone: Record<string, string> }) => ({ ...person.phone, 'kit-workspace': id })
    return { id, ana, ben, join, code, inside }
  }

  describe('signing in', () => {
    it('makes the account with the first code, and a personal workspace with it', async () => {
      const at = await open()
      const sam = await at.signIn(mail('sam'))
      expect(sam.id).toMatch(/^usr_/)
      expect(await json(at.call('GET', '/api/account', sam.phone))).toMatchObject({ id: sam.id, email: sam.email, logins: ['email'], workspace: { id: sam.workspace, role: 'owner' }, needs: [] })
      expect((await at.signIn(sam.email)).id).toBe(sam.id)
    })

    it('keeps the code hashed, no address, and a token that is worth nothing without its signature', async () => {
      const at = await open()
      const sam = await at.signIn(mail('sam'))
      const [row] = await at.db.select().from(userSessions).where(eq(userSessions.userId, sam.id))
      expect(row!.ipAddress).toBeNull()
      expect(only(await at.call('GET', '/api/account', { authorization: `Bearer ${row!.token}` }))).toBe(401)
      expect(only(await at.call('GET', '/api/account', { authorization: `Bearer ${row!.token}.forged` }))).toBe(401)
      const to = mail('kim')
      await at.call('POST', '/auth/email-otp/send-verification-otp', { 'x-test-address': '10.9.9.9' }, { email: to, type: 'sign-in' })
      expect(JSON.stringify(await at.db.all(sql`select value from user_codes`))).not.toContain(at.codeTo(to))
    })

    it('stops a code after five wrong tries, and codes after three asks a minute', async () => {
      const at = await open()
      const email = mail('sam')
      const from = { 'x-test-address': `10.8.${made % 250}.${Math.floor(Math.random() * 250)}` }
      const ask = () => at.call('POST', '/auth/email-otp/send-verification-otp', from, { email, type: 'sign-in' })
      expect(only(await ask())).toBe(200)
      const code = at.codeTo(email)
      const wrong = code === '000000' ? '111111' : '000000'
      for (let tried = 0; tried < 5; tried++) expect(only(await at.call('POST', '/auth/sign-in/email-otp', from, { email, otp: wrong }))).toBe(400)
      expect(only(await at.call('POST', '/auth/sign-in/email-otp', from, { email, otp: code }))).not.toBe(200)
      expect([only(await ask()), only(await ask()), only(await ask())]).toEqual([200, 200, 429])
    })

    it('counts by the address the app trusts, not one the caller names', async () => {
      const at = await open()
      const from = (forged: string) => ({ 'x-test-address': '10.7.7.7', 'x-kit-address': forged, 'x-forwarded-for': forged, 'cf-connecting-ip': forged })
      const asked = []
      for (let n = 0; n < 4; n++) asked.push(only(await at.call('POST', '/auth/email-otp/send-verification-otp', from(`8.8.8.${n}`), { email: mail('x'), type: 'sign-in' })))
      expect(asked).toEqual([200, 200, 200, 429])
    })

    it('answers only what an app needs: the rest of Better Auth is a 404', async () => {
      const at = await open()
      const sam = await at.signIn(mail('sam'))
      for (const path of ['/auth/list-sessions', '/auth/delete-user', '/auth/change-email', '/auth/update-user', '/auth/sign-up/email', '/auth/get-access-token'])
        for (const method of ['GET', 'POST']) expect([path, only(await at.call(method, path, sam.phone, method === 'POST' ? {} : undefined))]).toEqual([path, 404])
      expect(only(await at.call('GET', '/auth/get-session', sam.phone))).toBe(200)
    })

    it('never replays a sign-in for an Idempotency-Key', async () => {
      const at = await open()
      const sam = await at.signIn(mail('sam'))
      await at.call('POST', '/auth/email-otp/send-verification-otp', { 'x-test-address': '10.3.3.3' }, { email: sam.email, type: 'sign-in' })
      const from = { 'x-test-address': '10.3.3.3', 'idempotency-key': 'again' }
      const body = { email: sam.email, otp: at.codeTo(sam.email) }
      expect(only(await at.call('POST', '/auth/sign-in/email-otp', from, body))).toBe(200)
      const again = await at.call('POST', '/auth/sign-in/email-otp', from, body)
      expect([again.status === 200, again.headers.get('set-auth-token')]).toEqual([false, null])
    })

    it('can be closed to new people: they get no code, and hear nothing that says so', async () => {
      let signUp: 'open' | 'invite' | 'closed' = 'open'
      const at = await open({ signUp: () => signUp })
      const { id, ana } = await studio(at)
      signUp = 'invite'
      const stranger = mail('stranger')
      expect(only(await at.call('POST', '/auth/email-otp/send-verification-otp', { 'x-test-address': '10.6.6.6' }, { email: stranger, type: 'sign-in' }))).toBe(200)
      expect(at.codeTo(stranger)).toBe('')
      const invited = mail('invited')
      await at.call('POST', `/api/workspaces/${id}/invites`, ana.phone, { email: invited })
      expect((await at.signIn(invited)).status).toBe(200)
      signUp = 'closed'
      expect((await at.signIn(ana.email)).status).toBe(200)
    })

    it('can let in only the addresses an app lists', async () => {
      const [listed, stranger] = [mail('listed'), mail('unlisted')]
      const at = await open({ signUp: (email) => (email === listed ? 'open' : 'invite') })
      const code = { type: 'sign-in' }
      expect(only(await at.call('POST', '/auth/email-otp/send-verification-otp', { 'x-test-address': '10.6.7.7' }, { ...code, email: stranger }))).toBe(200)
      expect(at.codeTo(stranger)).toBe('')
      // Written with a capital, it is still the listed address
      await at.call('POST', '/auth/email-otp/send-verification-otp', { 'x-test-address': '10.6.7.8' }, { ...code, email: `L${listed.slice(1)}` })
      const joined = await at.call('POST', '/auth/sign-in/email-otp', { 'x-test-address': '10.6.7.8' }, { email: listed, otp: at.codeTo(listed) })
      expect(only(joined)).toBe(200)
    })
  })

  describe('one user through every door', () => {
    it('is the same person in the same workspace', async () => {
      const at = await open()
      const sam = await at.signIn(mail('sam'))
      await note(at, sam.phone, 'First')
      const { key } = await json<{ key: string }>(at.call('POST', '/api/account/keys', sam.web, { name: 'ci', scopes: ['read', 'write'] }))
      const { tokens } = await at.connect(sam.web, { access: 'write' })
      const doors = { phone: sam.phone, web: sam.web, key: { authorization: `Bearer ${key}` }, app: { authorization: `Bearer ${tokens!.access_token}` } }
      for (const [door, headers] of Object.entries(doors)) expect([door, await titles(at, headers)]).toEqual([door, ['First']])
      expect(await at.tool(tokens!.access_token, 'create_note', { title: 'From an app' })).toBe('Saved From an app')
      expect(await titles(at, sam.phone)).toContain('From an app')
      expect(await at.tool(tokens!.access_token, 'whoami')).toContain(sam.email)
    })

    it('sees nothing of anyone else’s, whatever it asks for', async () => {
      const at = await open()
      const ana = await at.signIn(mail('ana'))
      const ben = await at.signIn(mail('ben'))
      const { id } = await note(at, ana.phone, 'Private')
      const { id: exported } = await json<{ id: string }>(at.call('POST', '/api/account/exports', ana.phone))
      await at.accounts.work()
      const { id: key } = await json<{ id: string }>(at.call('POST', '/api/account/keys', ana.phone, { name: 'ci' }))
      expect(await titles(at, ben.phone)).toEqual([])
      for (const [method, path] of [['GET', `/api/notes/${id}`], ['DELETE', `/api/notes/${id}`], ['GET', `/api/workspaces/${ana.workspace}`], ['GET', `/api/workspaces/${ana.workspace}/members`], ['GET', `/api/workspaces/${ana.workspace}/audit`], ['DELETE', `/api/workspaces/${ana.workspace}`], ['GET', `/api/account/exports/${exported}/file`], ['DELETE', `/api/account/keys/${key}`]] as const)
        expect([path, only(await at.call(method, path, ben.phone))]).toEqual([path, 404])
      expect(only(await at.call('GET', '/api/notes', { ...ben.phone, 'kit-workspace': ana.workspace }))).toBe(403)
      expect(await titles(at, ana.phone)).toEqual(['Private'])
    })

    it('keeps users out of everything that runs the app, and the app’s keys out of accounts', async () => {
      const at = await open()
      const sam = await at.signIn(mail('sam'))
      const { tokens } = await at.connect(sam.web, {}, 'read write admin')
      for (const headers of [sam.phone, sam.web, { authorization: `Bearer ${tokens!.access_token}` }])
        for (const path of ['/api/users', `/api/users/${sam.id}`, '/api/user-stats', '/api/user-requests', '/api/audit']) expect([path, only(await at.call('GET', path, headers))]).toEqual([path, 403])
      expect(await at.tool(tokens!.access_token, 'list_users')).toContain('not open to users')
      for (const headers of [at.admin, at.reader]) expect(only(await at.call('GET', '/api/account', headers))).toBe(403)
      expect(only(await at.call('GET', '/api/users', at.reader))).toBe(403)
    })

    it('lets only the person themselves do what matters: never a key or an app', async () => {
      const at = await open()
      const sam = await at.signIn(mail('sam'))
      const { key } = await json<{ key: string }>(at.call('POST', '/api/account/keys', sam.phone, { name: 'ci', scopes: ['read', 'write'] }))
      const { tokens } = await at.connect(sam.web)
      for (const headers of [{ authorization: `Bearer ${key}` }, { authorization: `Bearer ${tokens!.access_token}` }])
        for (const [method, path, body] of [['DELETE', '/api/account', undefined], ['POST', '/api/account/keys', { name: 'spare' }], ['GET', '/api/account/keys', undefined], ['POST', '/api/account/exports', undefined], ['DELETE', '/api/account/sessions', undefined], ['POST', '/api/workspaces', { name: 'Mine' }]] as const)
          expect([path, only(await at.call(method, path, headers, body))]).toEqual([path, 403])
    })
  })

  describe('devices, keys and connected apps', () => {
    it('starts a new connection read-only and names the requested change before enabling it', async () => {
      const at = await open()
      const person = await at.signIn(mail('confirm'))
      expect(await (await at.call('GET', '/auth.md')).text()).toContain('read-only')
      const { tokens } = await at.connect(person.web)
      expect(tokens?.scope).toBe('read')
      const response = await at.call('POST', '/api/notes', { authorization: 'Bearer ' + tokens!.access_token }, { title: 'Unapproved' })
      expect(response.status).toBe(403)
      expect(response.headers.get('www-authenticate')).toContain('scope="write"')
      const { tokens: allowed } = await at.connect(person.web, { access: 'write' })
      expect(allowed?.scope).toBe('read write')
      expect(await at.tool(allowed!.access_token, 'create_note', { title: 'Approved' })).toBe('Saved Approved')
      expect(await titles(at, person.phone)).toEqual(['Approved'])
    })

    it('keeps the approved workspace and scope when a claimed agent reconnects', async () => {
      const at = await open()
      const { id, ben } = await studio(at)
      for (const access of ['', 'write']) {
        const registered = await json<{ claim_token: string; claim: { verification_uri: string; user_code: string } }>(
          at.call('POST', '/agent/identity', {}, { type: 'service_auth', login_hint: ben.email, client_name: 'Studio helper' }),
        )
        const url = new URL(registered.claim.verification_uri)
        const screen = await at.call('GET', url.pathname + url.search, ben.web)
        const html = await screen.text()
        expect(html).toContain('choice.workspace')
        expect(html).toMatch(/name="access"[^>]*><option value="read"/)
        const approved = await at.post('/oauth/claim', { claim_attempt_token: url.searchParams.get('claim_attempt_token')!, user_code: registered.claim.user_code, 'choice.workspace': id, access }, ben.web)
        expect(approved.status).toBe(200)
        const issued = await json<{ scope: string; identity_assertion: string }>(at.post('/oauth/token', { grant_type: 'urn:workos:agent-auth:grant-type:claim', claim_token: registered.claim_token }))
        expect(issued.scope).toBe(access ? 'read write' : 'read')
        const next = await json<{ scope: string; access_token: string }>(at.post('/oauth/token', { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: issued.identity_assertion }))
        expect(next.scope).toBe(issued.scope)
        expect(await json(at.call('GET', '/api/account', { authorization: 'Bearer ' + next.access_token }))).toMatchObject({ workspace: { id } })
      }
    })

    it('are listed, and stop at once when ended', async () => {
      const at = await open()
      const sam = await at.signIn(mail('sam'))
      const old = await at.signIn(sam.email)
      const { _embedded: { sessions } } = await json<{ _embedded: { sessions: { id: string; current: boolean; device: string }[] } }>(at.call('GET', '/api/account/sessions', sam.phone))
      expect(sessions.map((one) => one.current).sort()).toEqual([false, true])
      expect(sessions[0]!.device).toBe('Safari on iPhone')
      expect(only(await at.call('DELETE', `/api/account/sessions/${sessions.find((one) => !one.current)!.id}`, sam.phone))).toBe(204)
      expect(only(await at.call('GET', '/api/account', old.phone))).toBe(401)

      const made = await json<{ id: string; key: string; scopes: string[] }>(at.call('POST', '/api/account/keys', sam.phone, { name: 'ci', expiresInDays: 30 }))
      expect(made.scopes).toEqual(['read'])
      const key = { authorization: `Bearer ${made.key}` }
      expect(only(await at.call('GET', '/api/notes', key))).toBe(200)
      expect(only(await at.call('POST', '/api/notes', key, { title: 'No' }))).toBe(403)
      expect(await (await at.call('GET', '/api/account/keys', sam.phone)).text()).not.toContain(made.key)
      await at.db.update(userKeys).set({ expiresAt: '2020-01-01T00:00:00.000Z' }).where(eq(userKeys.id, made.id))
      expect(only(await at.call('GET', '/api/notes', key))).toBe(401)

      const { tokens } = await at.connect(sam.web, { access: 'read' })
      const app = { authorization: `Bearer ${tokens!.access_token}` }
      expect(only(await at.call('POST', '/api/notes', app, { title: 'No' }))).toBe(403)
      const { _embedded: { apps } } = await json<{ _embedded: { apps: { id: string; scopes: string[] }[] } }>(at.call('GET', '/api/account/apps', sam.phone))
      expect(apps).toMatchObject([{ scopes: ['read'] }])
      expect(only(await at.call('DELETE', `/api/account/apps/${apps[0]!.id}`, sam.phone))).toBe(204)
      expect(only(await at.call('GET', '/api/notes', app))).toBe(401)
    })
  })

  describe('shared workspaces', () => {
    it('open to the address invited, once, and to nobody else', async () => {
      const at = await open()
      const { id, ana, ben, code, inside } = await studio(at)
      await note(at, inside(ana), 'Ours')
      expect(await titles(at, inside(ben))).toEqual(['Ours'])
      expect(await titles(at, ben.phone)).toEqual([])
      expect(only(await at.call('POST', '/api/account/joins', ben.phone, { code }))).toBe(404)
      const cat = await at.signIn(mail('cat'))
      await at.call('POST', `/api/workspaces/${id}/invites`, ana.phone, { email: mail('dan') })
      expect(only(await at.call('POST', '/api/account/joins', cat.phone, { code: /code=(\w+)/.exec(at.mails.at(-1)!.text)![1] }))).toBe(404)
      expect(only(await at.call('GET', '/api/notes', inside(cat)))).toBe(403)
      expect(await (await at.call('GET', `/api/workspaces/${id}/invites`, ana.phone)).text()).not.toContain('code')
    })

    it('hold each role to what it may do', async () => {
      const at = await open()
      const { id, ana, ben, join } = await studio(at)
      const cat = await at.signIn(mail('cat'))
      await join(cat, 'admin')
      const at_ = `/api/workspaces/${id}`
      for (const [method, path, body] of [['PATCH', at_, { name: 'Mine' }], ['DELETE', at_, undefined], ['POST', `${at_}/invites`, { email: mail('x') }], ['GET', `${at_}/invites`, undefined], ['GET', `${at_}/audit`, undefined], ['DELETE', `${at_}/members/${cat.id}`, undefined], ['PATCH', `${at_}/members/${ben.id}`, { role: 'admin' }]] as const)
        expect([method, path, only(await at.call(method, path, ben.phone, body))]).toEqual([method, path, 403])
      expect(only(await at.call('PATCH', at_, cat.phone, { name: 'Atelier' }))).toBe(200)
      expect(only(await at.call('POST', `${at_}/invites`, cat.phone, { email: mail('y'), role: 'admin' }))).toBe(403)
      expect(only(await at.call('DELETE', at_, cat.phone))).toBe(403)
      expect(only(await at.call('DELETE', `${at_}/members/${ana.id}`, cat.phone))).toBe(409)
      expect(only(await at.call('DELETE', `${at_}/members/${ben.id}`, cat.phone))).toBe(204)
      expect(only(await at.call('GET', at_, ben.phone))).toBe(404)
    })

    it('hand over to one owner at a time, and stop someone’s apps there when they leave', async () => {
      const at = await open()
      const { id, ana, ben, inside } = await studio(at)
      const { tokens } = await at.connect(ben.web, { 'choice.workspace': id })
      const app = { authorization: `Bearer ${tokens!.access_token}` }
      await note(at, inside(ana), 'Ours')
      expect(await titles(at, app)).toEqual(['Ours'])
      expect(only(await at.call('GET', `/api/workspaces/${ben.workspace}`, app))).toBe(404)
      expect(only(await at.call('POST', `/api/workspaces/${id}/owner`, ana.phone, { user: ben.id }))).toBe(204)
      const { _embedded: { members } } = await json<{ _embedded: { members: { id: string; role: string }[] } }>(at.call('GET', `/api/workspaces/${id}/members`, ana.phone))
      expect(Object.fromEntries(members.map((one) => [one.id, one.role]))).toEqual({ [ana.id]: 'admin', [ben.id]: 'owner' })
      expect(only(await at.call('POST', `/api/workspaces/${id}/owner`, ana.phone, { user: ana.id }))).toBe(403)
      await at.call('POST', `/api/workspaces/${id}/owner`, ben.phone, { user: ana.id })
      expect(only(await at.call('DELETE', `/api/workspaces/${id}/members/${ben.id}`, ben.phone))).toBe(204)
      expect(only(await at.call('GET', '/api/notes', app))).toBe(401)
    })

    it('refuse a workspace slipped into the approval form', async () => {
      const at = await open()
      const { id } = await studio(at)
      const eve = await at.signIn(mail('eve'))
      await expect(at.connect(eve.web, { 'choice.workspace': id })).rejects.toThrow()
      expect((await json<{ count: number }>(at.call('GET', '/api/account/apps', eve.phone))).count).toBe(0)
    })

    it('are not there at all in a personal app', async () => {
      const at = await open({ workspaces: 'personal' })
      const sam = await at.signIn(mail('sam'))
      await note(at, sam.phone, 'Mine')
      expect(await titles(at, sam.phone)).toEqual(['Mine'])
      expect(only(await at.call('GET', '/api/workspaces', sam.phone))).toBe(403)
      expect(only(await at.call('GET', '/join?code=x'))).toBe(404)
      expect((await json<{ paths: object }>(at.call('GET', '/openapi.json'))).paths).not.toHaveProperty('/api/workspaces')
    })
  })

  describe('a person’s data', () => {
    it('accepts one active export and retries only the notification after restart', async () => {
      const at = await open()
      const sam = await at.signIn(mail('copies'))
      const request = () => at.call('POST', '/api/account/exports', sam.phone)
      const answers = await Promise.all([request(), request()])
      expect(answers.map(only).sort()).toEqual([202, 409])
      const { id } = await json<Card>(answers.find((answer) => answer.status === 202)!)
      let attempts = 0
      const offline = await notesApp(at.db, { sendMail: async () => { attempts++; throw new Error('offline') } })
      await offline.accounts.work()
      expect(attempts).toBe(1)
      const file = () => at.call('GET', '/api/account/exports/' + id + '/file', sam.phone)
      const first = await (await file()).arrayBuffer()
      expect(first.byteLength).toBeGreaterThan(100)
      const recovered = await notesApp(at.db)
      await Promise.all([recovered.accounts.work(), at.accounts.work()])
      await recovered.accounts.work()
      const delivered = [...recovered.mails, ...at.mails].filter((one) => one.text.includes('/account-exports/' + id))
      expect(delivered).toHaveLength(1)
      expect(await (await file()).arrayBuffer()).toEqual(first)
      expect(await at.logged('&user=' + sam.id + '&action=export.ready')).toHaveLength(1)
    })

    it('is exported whole, in the background, for them alone', async () => {
      const at = await open()
      const { ana, ben, inside } = await studio(at)
      await note(at, ben.phone, 'Ben’s own')
      await note(at, inside(ben), 'Ben’s, shared')
      await note(at, inside(ana), 'Ana’s, shared')
      const asked = await at.call('POST', '/api/account/exports', ben.phone)
      expect(asked.status).toBe(202)
      const { id } = await json<{ id: string }>(asked)
      await at.accounts.work()
      const told = at.mails.at(-1)!
      expect([told.to, told.text]).toEqual([ben.email, expect.stringContaining(`${ORIGIN}/account-exports/${id}`)])
      const file = await at.call('GET', `/api/account/exports/${id}/file`, ben.phone)
      expect(file.headers.get('content-type')).toBe('application/zip')
      const zip = new TextDecoder().decode(await file.arrayBuffer())
      for (const there of ['README.txt', 'account.json', 'notes.json', ben.email, 'Ben’s own', 'Ben’s, shared']) expect(zip).toContain(there)
      for (const not of ['Ana’s, shared', 'never shown', ana.email]) expect(zip).not.toContain(not)
      const page = await at.call('GET', `/account-exports/${id}`)
      expect([page.status, page.headers.get('location')]).toEqual([302, `/sign-in?return_to=${encodeURIComponent(`/account-exports/${id}`)}`])
      expect(only(await at.call('GET', `/account-exports/${id}`, ben.web))).toBe(200)
      expect(only(await at.call('GET', `/account-exports/${id}`, ana.web))).toBe(404)
    })

    it('goes with them: nothing left that names them, and shared work stays unsigned', async () => {
      const files = new Map<string, Uint8Array>()
      const left: unknown[] = []
      const at = await open({ files: { put: async (key, value) => { files.set(key, value) }, get: async (key) => files.get(key) ?? null, remove: async (key) => { files.delete(key) } }, onDelete: async (user) => { left.push(user) } })
      const { id, ana, ben, inside } = await studio(at)
      await note(at, ben.phone, 'Ben’s own')
      await note(at, inside(ben), 'Ben’s, shared')
      const { key } = await json<{ key: string }>(at.call('POST', '/api/account/keys', ben.phone, { name: 'ci' }))
      const { tokens } = await at.connect(ben.web)
      await at.call('POST', '/api/account/exports', ben.phone)
      await at.accounts.work()
      expect(files.size).toBe(1)
      expect(await json(at.call('GET', '/api/account/deletion', ben.phone))).toMatchObject({ possible: true, blockedBy: [], holds: [{ name: 'notes', removed: 1, unsigned: 1 }] })
      expect(only(await at.call('DELETE', '/api/account', ben.phone))).toBe(204)

      expect(left).toEqual([{ id: ben.id, email: ben.email }])
      expect(files.size).toBe(0)
      for (const headers of [ben.phone, ben.web, { authorization: `Bearer ${key}` }, { authorization: `Bearer ${tokens!.access_token}` }]) expect(only(await at.call('GET', '/api/notes', headers))).toBe(401)
      const shared = await at.db.select().from(notes).where(eq(notes.workspaceId, id))
      expect(shared.map((one) => [one.title, one.createdBy])).toEqual([['Ben’s, shared', 'deleted']])
      for (const table of ['users', 'user_sessions', 'user_logins', 'user_apps', 'user_keys', 'user_consents', 'user_exports', 'user_requests', 'workspace_members', 'workspaces', 'audit_log', 'notes'])
        expect([table, JSON.stringify(await at.db.all(sql.raw(`select * from ${table}`))).includes(ben.id.slice(4))]).toEqual([table, false])
      expect((await at.logged('&action=user.deleted')).some((entry) => entry.actor.id === 'deleted' && entry.subject.id === 'deleted')).toBe(true)
      expect((await at.signIn(ben.email)).id).not.toBe(ben.id)
      expect((await json<{ count: number }>(at.call('GET', `/api/workspaces/${id}/members`, ana.phone))).count).toBe(1)
    })

    it('asks an owner to hand over first, and anyone to have signed in lately', async () => {
      const at = await open()
      const { id, ana, ben } = await studio(at)
      const refused = await at.call('DELETE', '/api/account', ana.phone)
      expect([refused.status, (await json<{ blockedBy: unknown }>(refused)).blockedBy]).toEqual([409, [{ id, name: 'Studio', members: 2 }]])
      await at.db.update(userSessions).set({ createdAt: new Date(Date.now() - 3 * 86_400_000) }).where(eq(userSessions.userId, ben.id))
      expect(await json(at.call('DELETE', '/api/account', ben.phone))).toMatchObject({ status: 403, reason: 'sign_in_again' })
      await at.call('POST', `/api/workspaces/${id}/owner`, ana.phone, { user: ben.id })
      expect(only(await at.call('DELETE', '/api/account', ana.phone))).toBe(204)
    })

    it('stays whole when another service fails to let go, and goes on the next try', async () => {
      let down = true
      const at = await open({ onDelete: async () => { if (down) throw new Error('the other service is down') } })
      const sam = await at.signIn(mail('sam'))
      await note(at, sam.phone, 'Mine')
      expect(only(await at.call('DELETE', '/api/account', sam.phone))).toBe(500)
      expect(await titles(at, sam.phone)).toEqual(['Mine'])
      down = false
      expect(only(await at.call('DELETE', '/api/account', sam.phone))).toBe(204)
    })

    it('finishes interrupted anonymization on the next maintenance pass', async () => {
      const at = await open()
      const person = await at.signIn(mail('interrupted'))
      const forget = at.audit.forgetUser
      at.audit.forgetUser = async () => { throw new Error('audit unavailable') }
      expect(only(await at.call('DELETE', '/api/account', person.phone))).toBe(500)
      at.audit.forgetUser = forget
      const restarted = await notesApp(at.db)
      await restarted.accounts.work()
      expect(await restarted.logged('&user=' + person.id)).toEqual([])
      expect(only(await restarted.call('GET', '/api/users/' + person.id, restarted.admin))).toBe(404)
    })

    it('comes with their consent: terms before anything else, choices that start as no', async () => {
      const at = await open({ terms: { version: '2', url: '/terms' }, consents: { research: { title: 'Help improve Notes' } } })
      const sam = await at.signIn(mail('sam'))
      expect(await json(at.call('GET', '/api/notes', sam.phone))).toMatchObject({ status: 403, reason: 'terms', terms: { version: '2' } })
      expect((await json<{ needs: string[] }>(at.call('GET', '/api/account', sam.phone))).needs).toEqual(['terms'])
      expect(only(await at.call('PUT', '/api/account/consents/terms', sam.phone, { granted: true, version: '1' }))).toBe(400)
      expect(only(await at.call('PUT', '/api/account/consents/terms', sam.phone, { granted: true, version: '2' }))).toBe(200)
      expect(only(await at.call('GET', '/api/notes', sam.phone))).toBe(200)
      const answers = async () => Object.fromEntries((await json<{ _embedded: { consents: { kind: string; granted: boolean }[] } }>(at.call('GET', '/api/account/consents', sam.phone)))._embedded.consents.map((one) => [one.kind, one.granted]))
      expect(await answers()).toEqual({ terms: true, research: false })
      await at.call('PUT', '/api/account/consents/research', sam.phone, { granted: true })
      await at.call('PUT', '/api/account/consents/research', sam.phone, { granted: false })
      expect(await answers()).toEqual({ terms: true, research: false })
      expect(only(await at.call('PUT', '/api/account/consents/terms', sam.phone, { granted: false }))).toBe(400)
    })
  })

  describe('running the app', () => {
    it('finds, suspends, restores and signs out users, and says why', async () => {
      const at = await open()
      const sam = await at.signIn(mail('sam'))
      const { key } = await json<{ key: string }>(at.call('POST', '/api/account/keys', sam.phone, { name: 'ci' }))
      const { tokens } = await at.connect(sam.web)
      const found = await json<{ _embedded: { users: { id: string }[] } }>(at.call('GET', `/api/users?q=${encodeURIComponent(sam.email.toUpperCase())}`, at.admin))
      expect(found._embedded.users.map((one) => one.id)).toEqual([sam.id])
      expect((await json<{ count: number }>(at.call('GET', '/api/users?q=%25', at.admin))).count).toBe(0)
      expect(only(await at.call('PATCH', `/api/users/${sam.id}`, at.admin, { suspended: true }))).toBe(400)
      expect(await json(at.call('PATCH', `/api/users/${sam.id}`, at.admin, { suspended: true, reason: 'Card fraud report' }))).toMatchObject({ suspended: true, suspendedReason: 'Card fraud report' })
      for (const headers of [sam.phone, sam.web, { authorization: `Bearer ${key}` }, { authorization: `Bearer ${tokens!.access_token}` }]) expect(only(await at.call('GET', '/api/notes', headers))).toBe(401)
      expect(await at.signIn(sam.email)).toMatchObject({ status: 403, code: 'ACCOUNT_SUSPENDED' })
      await at.call('PATCH', `/api/users/${sam.id}`, at.owner, { suspended: false })
      const back = await at.signIn(sam.email)
      expect(back.status).toBe(200)
      expect(only(await at.call('DELETE', `/api/users/${sam.id}/sessions`, at.admin))).toBe(204)
      expect(only(await at.call('GET', '/api/notes', back.phone))).toBe(401)
      expect((await at.logged(`&user=${sam.id}`)).map((entry) => entry.action)).toEqual(expect.arrayContaining(['user.joined', 'key.created', 'app.connected', 'user.suspended', 'user.restored', 'user.signed_out']))
      expect((await at.logged(`&action=user.suspended&subject=${sam.id}`))[0]).toMatchObject({ actor: { kind: 'key', id: 'ops' }, reason: 'Card fraud report' })
    })

    it('keeps a sole owner’s shared workspace until they explicitly remove it', async () => {
      const at = await open()
      const sam = await at.signIn(mail('sam'))
      const { id } = await json<Card>(at.call('POST', '/api/workspaces', sam.phone, { name: 'Studio' }))
      const inside = { ...sam.phone, 'kit-workspace': id }
      await note(at, inside, 'Keep me')
      for (const preview of [await at.call('GET', '/api/account/deletion', sam.phone), await at.call('DELETE', `/api/users/${sam.id}?dryRun=true`, at.admin)]) {
        expect(await preview.json()).toMatchObject({ possible: false, blockedBy: [{ id, members: 1 }] })
      }
      expect(only(await at.call('DELETE', '/api/account', sam.phone))).toBe(409)
      expect(only(await at.call('DELETE', `/api/users/${sam.id}?deleteShared=true`, at.admin))).toBe(400)
      expect(await titles(at, inside)).toEqual(['Keep me'])
      expect(only(await at.call('DELETE', `/api/workspaces/${id}`, sam.phone))).toBe(204)
      expect(only(await at.call('DELETE', '/api/account', sam.phone))).toBe(204)
    })

    it('says what deleting would do before it does it', async () => {
      const at = await open()
      const { ana } = await studio(at)
      await note(at, ana.phone, 'Mine')
      const dry = await json<{ possible: boolean; holds: unknown }>(at.call('DELETE', `/api/users/${ana.id}?dryRun=true`, at.admin))
      expect(dry).toMatchObject({ possible: false, holds: [{ name: 'notes', removed: 1, unsigned: 0 }] })
      expect(only(await at.call('GET', '/api/notes', ana.phone))).toBe(200)
      expect(only(await at.call('DELETE', `/api/users/${ana.id}`, at.admin))).toBe(409)
      expect(only(await at.call('DELETE', `/api/users/${ana.id}?deleteShared=true`, at.admin))).toBe(400)
      expect(await titles(at, ana.phone)).toEqual(['Mine'])
    })

    it('holds a key or an agent past the hourly limit, for the owner alone to approve', async () => {
      const at = await open({ hourlyLimit: 1, guards: (await import('../src/index.js')).memoryGuardStore() })
      const [one, two, three] = [await at.signIn(mail('one')), await at.signIn(mail('two')), await at.signIn(mail('three'))]
      const stop = (id: string, by: Record<string, string>) => at.call('PATCH', `/api/users/${id}`, by, { suspended: true, reason: 'Spam' })
      expect(only(await stop(one.id, at.admin))).toBe(200)
      const held = await stop(two.id, at.admin)
      const { request } = await json<{ held: true; request: string }>(held)
      expect(held.status).toBe(202)
      expect(only(await at.call('GET', '/api/notes', two.phone))).toBe(200)
      expect((await json<{ request: string }>(at.call('PATCH', `/api/users/${two.id}`, at.admin, { suspended: true, reason: 'Again' }))).request).toBe(request)
      expect(only(await stop(three.id, at.owner))).toBe(200)
      expect(only(await at.call('POST', `/api/user-requests/${request}`, at.admin, { approve: true }))).toBe(403)
      expect(only(await at.call('POST', `/api/user-requests/${request}`, at.owner, { approve: true }))).toBe(204)
      expect(only(await at.call('GET', '/api/notes', two.phone))).toBe(401)
      expect(only(await at.call('POST', `/api/user-requests/${request}`, at.owner, { approve: true }))).toBe(404)
      const gone = await at.call('DELETE', `/api/users/${one.id}`, at.admin)
      expect(gone.status).toBe(202)
      await at.call('POST', `/api/user-requests/${(await json<{ request: string }>(gone)).request}`, at.owner, { approve: false })
      expect(await at.db.select().from(users).where(eq(users.id, one.id))).toHaveLength(1)
    })

    it('keeps an approval retriable if the audit store fails', async () => {
      const at = await open({ hourlyLimit: 0 })
      const person = await at.signIn(mail('pending'))
      const held = await json<{ request: string }>(at.call('PATCH', '/api/users/' + person.id, at.admin, { suspended: true, reason: 'Spam' }))
      const approve = () => at.call('POST', '/api/user-requests/' + held.request, at.owner, { approve: true })
      const record = at.audit.recordFirst
      at.audit.recordFirst = async () => { throw new Error('audit unavailable') }
      expect(only(await approve())).toBe(500)
      at.audit.recordFirst = record
      expect(only(await approve())).toBe(204)
      expect(only(await approve())).toBe(404)
      expect(await json(at.call('GET', '/api/users/' + person.id, at.admin))).toMatchObject({ suspended: true })
    })

    it('sends a user their data without showing it to whoever asked', async () => {
      const at = await open()
      const sam = await at.signIn(mail('sam'))
      const asked = await at.call('POST', `/api/users/${sam.id}/exports`, at.admin)
      expect(asked.status).toBe(202)
      expect(await asked.text()).not.toContain('file')
      await at.accounts.work()
      expect(at.mails.at(-1)!.to).toBe(sam.email)
    })
  })

  describe('the audit log', () => {
    it('records every change by itself, with who, how and where; reads and refusals leave nothing', async () => {
      const at = await open()
      const { id, ana, ben, inside } = await studio(at)
      const { tokens } = await at.connect(ben.web, { 'choice.workspace': id, access: 'write' })
      await at.tool(tokens!.access_token, 'create_note', { title: 'Hello' })
      const { id: noteId } = await note(at, inside(ana), 'Bye')
      await at.call('DELETE', `/api/notes/${noteId}`, inside(ana))
      await at.call('DELETE', '/api/notes/none', inside(ana))
      await titles(at, inside(ana))
      const own = await json<{ _embedded: { entries: { action: string; via: string; app: string | null; actor: { id: string }; subject: { id: string } }[] } }>(at.call('GET', `/api/workspaces/${id}/audit`, ana.phone))
      expect(own._embedded.entries.slice(0, 4)).toMatchObject([
        { action: 'note.deleted', via: 'phone', actor: { id: ana.id }, subject: { id: noteId } },
        { action: 'note.created', via: 'phone', actor: { id: ana.id }, subject: { id: noteId } },
        { action: 'note.created', via: 'connected_app', actor: { id: ben.id }, app: expect.any(String) },
        { action: 'app.connected' },
      ])
      expect(JSON.stringify(own)).not.toMatch(/Hello|Bye/)
    })

    it('pages, the newest first', async () => {
      const at = await open()
      const sam = await at.signIn(mail('sam'))
      for (const title of ['a', 'b', 'c']) await note(at, sam.phone, title)
      const first = await json<{ _embedded: { entries: { subject: { id: string } }[] }; _links: { next: { href: string } } }>(at.call('GET', `/api/audit?user=${sam.id}&action=note.created&limit=2`, at.admin))
      const second = await json<typeof first>(at.call('GET', first._links.next.href.slice(ORIGIN.length), at.admin))
      expect(new Set([...first._embedded.entries, ...second._embedded.entries].map((one) => one.subject.id)).size).toBe(3)
    })
  })

  describe('the pages', () => {
    it('sign someone in, take them where they were going, and record that they accepted the terms', async () => {
      const at = await open({ terms: { version: '1', url: '/terms' }, minimumAge: 16 })
      const email = mail('sam')
      const from = { 'x-test-address': '10.5.5.5' }
      const first = await (await at.call('GET', '/sign-in?return_to=/oauth/device%3Fuser_code%3DABCD')).text()
      expect(first).toContain('value="/oauth/device?user_code=ABCD"')
      expect(first).toContain('at least 16')
      const asked = await at.post('/sign-in', { email, return_to: '/oauth/device' }, from)
      expect(asked.headers.get('cache-control')).toBe('no-store, no-transform')
      expect(await asked.text()).toContain('six-digit code')
      const missed = await at.post('/sign-in/code', { email, code: '000000', return_to: '/' }, from)
      expect([missed.status >= 400, missed.headers.get('cache-control')]).toEqual([true, 'no-store, no-transform'])
      const wrong = await at.post('/sign-in/code', { email, code: at.codeTo(email) === '000000' ? '111111' : '000000' }, from)
      expect([wrong.status, await wrong.text()]).toEqual([400, expect.stringContaining('wrong or has expired')])
      const done = await at.post('/sign-in/code', { email, code: at.codeTo(email), return_to: '/oauth/device' }, from)
      expect([done.status, done.headers.get('location')]).toEqual([303, '/oauth/device'])
      const web = { cookie: at.cookieOf(done), 'sec-fetch-site': 'same-origin' }
      expect(only(await at.call('GET', '/api/notes', web))).toBe(200)
      expect(done.headers.getSetCookie().join()).toMatch(/HttpOnly.*SameSite=Lax/i)
    })

    it('never send anyone to another site, nor take a form from one', async () => {
      const at = await open()
      for (const to of ['https://evil.test', '//evil.test', '/\\evil.test', 'javascript:alert(1)', '/%09/evil.test\n']) expect(await (await at.call('GET', `/sign-in?return_to=${encodeURIComponent(to)}`)).text()).not.toMatch(/value="(https?:|\/\/|\/\\|javascript)/)
      expect(only(await at.post('/sign-in', { email: mail('x') }, { 'sec-fetch-site': 'cross-site' }))).toBe(403)
      const sneaky = await (await at.post('/sign-in', { email: '"><script>alert(1)</script>@x' }, { 'x-test-address': '10.4.4.4' })).text()
      expect(sneaky).not.toContain('<script>')
    })

    it('take someone signed out from an app’s request, through signing in, to approving it', async () => {
      const at = await open()
      const page = await at.call('GET', '/oauth/authorize?client_id=client_1&state=x%26y')
      expect([page.status, page.headers.get('location')]).toEqual([302, `/sign-in?return_to=${encodeURIComponent('/oauth/authorize?client_id=client_1&state=x%26y')}`])
    })

    it('join a workspace from the mail', async () => {
      const at = await open()
      const { id, ana } = await studio(at)
      const cat = await at.signIn(mail('cat'))
      await at.call('POST', `/api/workspaces/${id}/invites`, ana.phone, { email: cat.email })
      const link = /https:\S+/.exec(at.mails.at(-1)!.text)![0].slice(ORIGIN.length)
      expect((await at.call('GET', link)).headers.get('location')).toContain('/sign-in?return_to=')
      expect(await (await at.call('GET', link, cat.web)).text()).toContain('Join Studio?')
      expect(only(await at.post('/join', { code: link.split('=')[1]! }, { cookie: cat.web.cookie! }))).toBe(303)
      expect(only(await at.call('GET', `/api/workspaces/${id}`, cat.phone))).toBe(200)
    })
  })
})
