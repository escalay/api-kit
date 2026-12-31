/** An app with accounts, an audit log and one feature (notes) kept per workspace, and browsers, phones and agents to call it. */
import { createRoute, z } from '@hono/zod-openapi'
import { and, eq } from 'drizzle-orm'
import { sqliteTable, text } from 'drizzle-orm/sqlite-core'
import type { Context } from 'hono'
import { ACCOUNTS_OPEN_PATHS, accountTools, createAccounts, requireWorkspace, userTools, type AccountMail, type AccountsConfig } from '../src/accounts/index.js'
import { AUDIT_TAG, auditTools, createAudit, registerAudit } from '../src/audit/index.js'
import { createAgentApi, createOAuth, dbGuardStore, dbOAuthStore, generateOAuthKey, migrate, mintApiKey, newId, parseApiKeys, ProblemError, type Db } from '../src/index.js'
import { inProcess, mcpServerFactory, mcpTool, mountMcp } from '../src/mcp/index.js'
import { connectAgent } from '../src/testing/index.js'

export const ORIGIN = 'https://notes.test'
export const SECRET = 'a secret of thirty-two bytes or more, for tests'
export const notes = sqliteTable('notes', { id: text('id').primaryKey(), workspaceId: text('workspace_id').notNull(), createdBy: text('created_by').notNull(), title: text('title').notNull(), internal: text('internal') })
const NOTES = ['create table if not exists notes (id text primary key, workspace_id text not null, created_by text not null, title text not null, internal text)'] as const

const signingKey = generateOAuthKey()

export const notesApp = async (db: Db, options: Partial<AccountsConfig> = {}) => {
  const mails: AccountMail[] = []
  const ops = mintApiKey('ops')
  const reader = mintApiKey('rd')
  await migrate(db, 'notes', NOTES)
  const audit = await createAudit(db)
  const accounts = await createAccounts({
    db, audit, name: 'Notes', origin: ORIGIN, secret: SECRET, workspaces: 'shared',
    sendMail: async (mail) => { mails.push(mail) }, address: { header: 'x-test-address' },
    personalData: [{ name: 'notes', about: 'Notes you wrote', table: notes, workspace: notes.workspaceId, author: notes.createdBy, omit: ['internal'] }],
    ...options,
  })
  const oauth = createOAuth({ name: 'Notes', signingKey: await signingKey, store: await dbOAuthStore(db), publicOrigin: ORIGIN, owner: async (c) => c.req.header('x-test-owner') ?? null, users: accounts.oauth })
  const app = createAgentApi({
    title: 'Notes', version: '1.0.0', description: 'Notes.', tags: [...accounts.tags, AUDIT_TAG], oauth,
    auth: {
      realm: 'notes', keys: parseApiKeys(`ops:${ops.hash}`), open: ACCOUNTS_OPEN_PATHS, users: accounts.users(['/api/notes', '/api/notes/*', '/mcp']),
      storedKeys: async (hash) => (hash === reader.hash ? { name: 'reader', keyId: 'key_reader', scopes: ['read', 'write'] } : undefined),
      session: async (c) => { const owner = c.req.header('x-test-owner'); return owner ? { email: owner, role: 'owner' as const } : null },
    },
    guards: { store: await dbGuardStore(db) },
  })
  app.use('*', audit.writes(app))
  accounts.register(app, { oauth })
  registerAudit(app, { audit })

  const Note = z.object({ id: z.string(), title: z.string() }).openapi('Note')
  const answer = { description: 'Notes.', content: { 'application/json': { schema: z.any() } } }
  const params = z.object({ id: z.string() })
  app.openapi(createRoute({ method: 'get', path: '/api/notes', operationId: 'listNotes', responses: { 200: answer } }), async (c) => c.json({ notes: await db.select().from(notes).where(eq(notes.workspaceId, requireWorkspace(c).workspace)) }, 200))
  app.openapi(createRoute({ method: 'post', path: '/api/notes', operationId: 'createNote', request: { body: { content: { 'application/json': { schema: Note.pick({ title: true }) } } } }, responses: { 201: answer } }), async (c) => {
    const { id: createdBy, workspace } = requireWorkspace(c)
    const row = { id: newId('note'), workspaceId: workspace, createdBy, title: c.req.valid('json').title, internal: 'never shown' }
    await db.insert(notes).values(row)
    return c.json(row, 201, { location: `/api/notes/${row.id}` })
  })
  const mine = async (c: Context, id: string) => {
    const row = (await db.select().from(notes).where(and(eq(notes.workspaceId, requireWorkspace(c).workspace), eq(notes.id, id))))[0]
    if (!row) throw new ProblemError('not_found')
    return row
  }
  app.openapi(createRoute({ method: 'get', path: '/api/notes/{id}', operationId: 'getNote', request: { params }, responses: { 200: answer } }), async (c) => c.json(await mine(c, c.req.valid('param').id), 200))
  app.openapi(createRoute({ method: 'delete', path: '/api/notes/{id}', operationId: 'deleteNote', request: { params }, responses: { 204: { description: 'Gone.' } } }), async (c) => {
    const row = await mine(c, c.req.valid('param').id)
    await db.delete(notes).where(eq(notes.id, row.id))
    return c.body(null, 204)
  })
  mountMcp(app, { allowedHostnames: ['localhost'], factory: mcpServerFactory({ info: { name: 'notes', version: '1.0.0' }, instructions: '', callApi: inProcess(app), tools: [
    mcpTool({ name: 'list_notes', title: 'Notes', description: 'Your notes.', input: z.object({}), call: () => ({ path: '/api/notes' }), summarize: (json: { notes: { title: string }[] }) => json.notes.map((note) => note.title).join(', ') || 'None.' }),
    mcpTool({ name: 'create_note', title: 'New note', description: 'Saves a note.', input: z.object({ title: z.string() }), call: (body) => ({ path: '/api/notes', method: 'POST', body }), summarize: (json: { title: string }) => `Saved ${json.title}` }),
    ...accountTools(), ...userTools(), ...auditTools(),
  ] }) })

  // Tests in workerd share one database, sign-in limits included: addresses of this app's own
  const net = `10.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`
  let address = 0
  type Headers = Record<string, string>
  const call = (method: string, path: string, headers: Headers = {}, body?: unknown) => app.request(ORIGIN + path, { method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const post = (path: string, fields: Headers, headers: Headers = {}) => app.request(ORIGIN + path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'sec-fetch-site': 'same-origin', ...headers }, body: new URLSearchParams(fields).toString() })
  const codeTo = (email: string) => /^\d{6}/.exec([...mails].reverse().find((mail) => mail.to === email && /^\d{6} is/.test(mail.subject))?.subject ?? '')?.[0] ?? ''
  const cookieOf = (answer: Response) => answer.headers.getSetCookie().map((line) => line.split(';')[0]).join('; ')

  /** Signs in through the API, as an app's own screens do: both forms of the session. */
  const signIn = async (email: string) => {
    const from = { 'x-test-address': `${net}.${++address}`, 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 20_0) Safari/605' }
    await call('POST', '/auth/email-otp/send-verification-otp', from, { email, type: 'sign-in' })
    const answer = await call('POST', '/auth/sign-in/email-otp', from, { email, otp: codeTo(email) })
    const said = (await answer.clone().json()) as { user?: { id: string }; code?: string }
    const phone: Headers = { authorization: `Bearer ${answer.headers.get('set-auth-token')}` }
    const web: Headers = { cookie: cookieOf(answer), 'sec-fetch-site': 'same-origin' }
    return { status: answer.status, code: said.code, id: said.user?.id ?? '', email, phone, web, workspace: (said.user?.id ?? '').replace('usr_', 'wsp_') }
  }
  /** Connects an AI app the way a browser does, choosing on the form. */
  const connect = (web: Headers, choose: Headers = {}, scope?: string) => connectAgent(app, { address: `${ORIGIN}/mcp`, approve: async (query) => {
    const asked = new URLSearchParams(query as unknown as Headers)
    if (scope) asked.set('scope', scope)
    const page = await app.request(`${ORIGIN}/oauth/authorize?${asked}`, { headers: web })
    const html = await page.text()
    const ticket = /name="ticket" value="([^"]+)"/.exec(html)?.[1]
    if (!ticket) return new Response(html, page)
    return post('/oauth/authorize', { ticket, decision: 'allow', ...choose }, { ...web, cookie: [web.cookie, cookieOf(page)].filter(Boolean).join('; ') })
  } })
  const tool = async (token: string, name: string, args: unknown = {}) => {
    const answer = await call('POST', '/mcp', { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' }, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
    const body = await answer.text()
    return (JSON.parse(/^data: (.*)$/m.exec(body)?.[1] ?? body) as { result: { content: { text: string }[] } }).result.content.map((one) => one.text).join('\n')
  }
  const admin: Headers = { authorization: `Bearer ${ops.key}` }
  const owner: Headers = { 'x-test-owner': 'owner@example.com', 'sec-fetch-site': 'same-origin' }
  const logged = async (query = '') => ((await (await call('GET', `/api/audit?limit=200${query}`, admin)).json()) as { _embedded: { entries: { action: string; actor: { kind: string; id: string }; via: string; app: string | null; workspace: string | null; subject: { id: string | null }; reason: string | null }[] } })._embedded.entries
  return { app, db, accounts, audit, mails, call, post, codeTo, cookieOf, signIn, connect, tool, admin, owner, reader: { authorization: `Bearer ${reader.key}` } as Headers, logged }
}
export type NotesApp = Awaited<ReturnType<typeof notesApp>>
export const json = async <T = Record<string, never>>(answer: Response | Promise<Response>) => (await (await answer).json()) as T
