import { describe, expect, it } from 'vitest'
import type { Context } from 'hono'
import { approvedByUser, callerKey, contextOf, contextOfScope, createAgentApi, createOAuth, generateOAuthKey, hasScope, memoryOAuthStore, mintApiKey, parseApiKeys, requireUser, userApprover, userScopes, type Caller, type UserIdentity } from '../src/index.js'
import { inProcess, mcpServerFactory, mcpTool, mountMcp } from '../src/mcp/index.js'
import { approveSignIn, connectAgent } from '../src/testing/index.js'
import { z } from '@hono/zod-openapi'

const ORIGIN = 'https://app.test'
const ana: UserIdentity = { id: 'usr_ana', email: 'ana@example.com', workspace: 'wsp_ana', workspaceRole: 'owner' }
const ben: UserIdentity = { id: 'usr_ben', email: 'ben@example.com', workspace: 'wsp_ben', workspaceRole: 'owner' }
const SESSIONS: Record<string, UserIdentity> = { 'ses.ana': ana, 'ses.ben': ben }

/** Who a session names: the cookie, or the same session as a Bearer. */
const sessionUser = async (c: Context) => SESSIONS[/(?:^|; )sid=([^;]+)/.exec(c.req.header('cookie') ?? '')?.[1] ?? (c.req.header('authorization') ?? '').replace(/^Bearer /, '')] ?? null

const setup = async ({ users = true, owners }: { users?: boolean; owners?: string[] } = {}) => {
  const ops = mintApiKey('ops')
  const personal = mintApiKey('me')
  const left = new Set<string>()
  let writes = 0
  const oauth = createOAuth({
    name: 'Notes', signingKey: await generateOAuthKey(), store: memoryOAuthStore(), publicOrigin: ORIGIN, owners,
    owner: async (c) => c.req.header('x-test-owner') ?? null,
    users: { of: sessionUser },
  })
  const app = createAgentApi({
    title: 'Notes', version: '1.0.0', description: 'Notes.', tags: [], oauth,
    auth: {
      realm: 'notes', keys: parseApiKeys(`ops:${ops.hash}`),
      session: async (c) => (c.req.header('x-test-member') ? { email: 'team@example.com', role: 'member' as const } : null),
      ...(users ? { users: {
        of: sessionUser,
        ofKey: async (hash: string) => (hash === personal.hash ? { keyId: 'key_1', scopes: ['read', 'admin'], user: ana } : undefined),
        ofGrant: async ({ user }: { user: string }) => (left.has(user) ? null : [ana, ben].find((one) => one.id === user) ?? null),
        paths: ['/api/notes', '/api/notes/*', '/mcp'],
      } } : {}),
    },
  })
  const who = (c: Context) => c.get('caller' as never) as Caller
  app.get('/api/notes', (c) => c.json({ rowsOf: requireUser(who(c)).id, caller: who(c), admin: hasScope(who(c), 'admin') }))
  app.post('/api/notes', (c) => c.json({ id: `note_${++writes}`, rowsOf: requireUser(who(c)).id }, 201))
  app.get('/api/settings', (c) => c.json({ caller: who(c) }))
  mountMcp(app, { allowedHostnames: ['app.test'], factory: mcpServerFactory({
    info: { name: 'notes', version: '1.0.0' }, instructions: '', callApi: inProcess(app),
    tools: [
      mcpTool({ name: 'list_notes', title: 'Notes', description: 'Your notes.', input: z.object({}), call: () => ({ path: '/api/notes' }), summarize: (json: { rowsOf: string }) => `rows of ${json.rowsOf}` }),
      mcpTool({ name: 'read_settings', title: 'Settings', description: 'The settings.', input: z.object({}), call: () => ({ path: '/api/settings' }), summarize: () => 'the settings' }),
    ],
  }) })
  const get = (path: string, headers: Record<string, string> = {}) => app.request(ORIGIN + path, { headers })
  const post = (path: string, headers: Record<string, string> = {}) => app.request(ORIGIN + path, { method: 'POST', headers })
  const connect = (cookie: string, scope?: string) => connectAgent(app, { address: `${ORIGIN}/mcp`, approve: (query) => {
    const asked = new URLSearchParams(query as unknown as Record<string, string>)
    if (scope) asked.set('scope', scope)
    return approveSignIn(app, asked, { headers: { cookie } })
  } })
  const tool = async (token: string, name: string) => (await app.request(`${ORIGIN}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } }) })).text()
  return { app, get, post, connect, tool, left, ops: ops.key, personal: personal.key }
}
const bearer = (token: string) => ({ authorization: `Bearer ${token}` })

describe('users of the app', () => {
  it('are the same user through a cookie, a phone session, their own key and an app they connected', async () => {
    const { get, connect, personal } = await setup()
    const { tokens } = await connect('sid=ses.ana')
    const doors = { web: { cookie: 'sid=ses.ana' }, phone: bearer('ses.ana'), key: bearer(personal), connected_app: bearer(tokens!.access_token) }
    for (const [via, headers] of Object.entries(doors)) {
      const answer = await get('/api/notes', headers)
      expect([via, answer.status]).toEqual([via, 200])
      expect(await answer.json()).toMatchObject({ rowsOf: 'usr_ana', admin: false, caller: { kind: 'user', via, workspace: 'wsp_ana', workspaceRole: 'owner' } })
    }
  })

  it('reach only the paths listed for them, and are told so with a 403', async () => {
    const { get, connect, personal } = await setup()
    const { tokens } = await connect('sid=ses.ana')
    for (const headers of [{ cookie: 'sid=ses.ana' }, bearer('ses.ana'), bearer(personal), bearer(tokens!.access_token)])
      expect((await get('/api/settings', headers)).status).toBe(403)
    expect((await get('/api/settings')).status).toBe(401)
    expect((await get('/api/notes', { cookie: 'sid=nobody' })).status).toBe(401)
  })

  it('leave the deployment key and the team as they were, and those have no rows of their own', async () => {
    const { get, ops } = await setup()
    expect((await get('/api/settings', bearer(ops))).status).toBe(200)
    expect(await (await get('/api/settings', { 'x-test-member': '1' })).json()).toMatchObject({ caller: { kind: 'person', role: 'member' } })
    expect((await get('/api/notes', bearer(ops))).status).toBe(403)
    expect((await get('/api/notes', { 'x-test-member': '1' })).status).toBe(403)
  })

  it('write with a cookie only from this site; a phone session needs no such header', async () => {
    const { post, personal } = await setup()
    expect((await post('/api/notes', { cookie: 'sid=ses.ana' })).status).toBe(403)
    expect((await post('/api/notes', { cookie: 'sid=ses.ana', 'sec-fetch-site': 'cross-site' })).status).toBe(403)
    expect((await post('/api/notes', { cookie: 'sid=ses.ana', 'sec-fetch-site': 'same-origin' })).status).toBe(201)
    expect((await post('/api/notes', bearer('ses.ana'))).status).toBe(201)
    expect((await post('/api/notes', bearer(personal))).status).toBe(403) // a key with read only
  })

  it('replay an Idempotency-Key per user and workspace, never across them', async () => {
    const { post } = await setup()
    const send = (session: string) => post('/api/notes', { ...bearer(session), 'idempotency-key': 'same' })
    const first = await (await send('ses.ana')).json()
    expect(await (await send('ses.ana')).json()).toEqual(first)
    expect(await (await send('ses.ben')).json()).toMatchObject({ rowsOf: 'usr_ben' })
    SESSIONS['ses.ana2'] = { ...ana, workspace: 'wsp_studio' }
    expect(((await (await send('ses.ana2')).json()) as { id: string }).id).not.toBe((first as { id: string }).id)
  })
})

describe('a user approving an app', () => {
  it('lets it act as them over HTTP and MCP, and as nobody else', async () => {
    const { get, connect, tool } = await setup()
    for (const [cookie, user] of [['sid=ses.ana', 'usr_ana'], ['sid=ses.ben', 'usr_ben']] as const) {
      const token = (await connect(cookie)).tokens!.access_token
      expect(await (await get('/api/notes', bearer(token))).json()).toMatchObject({ rowsOf: user })
      expect(await tool(token, 'list_notes')).toContain(`rows of ${user}`)
      expect(await tool(token, 'read_settings')).toContain('not open to users')
    }
  })

  it('never hands on admin, asked for with the rest or alone, now or after a refresh', async () => {
    const { app, get, connect } = await setup()
    const { tokens, page } = await connect('sid=ses.ana', 'read write admin')
    expect(page.status).toBe(302)
    expect(tokens!.scope).toBe('read')
    expect(await (await get('/api/notes', bearer(tokens!.access_token))).json()).toMatchObject({ admin: false })
    const alone = await connect('sid=ses.ana', 'admin')
    expect(alone.tokens).toBeNull()
    expect(alone.html).toContain('not admin')
    const again = await app.request(`${ORIGIN}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokens!.refresh_token!, client_id: JSON.parse(atob(tokens!.access_token.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'))).client_id }).toString() })
    expect(((await again.json()) as { scope: string }).scope).toBe('read')
  })

  it('still lets the owner grant admin', async () => {
    const { app } = await setup()
    const { tokens } = await connectAgent(app, { address: `${ORIGIN}/mcp`, approve: (query) => approveSignIn(app, { ...Object.fromEntries(new URLSearchParams(query as unknown as Record<string, string>)), scope: 'read admin' }, { headers: { 'x-test-owner': 'owner@example.com' } }) })
    expect(tokens!.scope).toBe('read admin')
  })

  it('ends when the user is gone, and opens nothing in an app without users', async () => {
    const { get, connect, left } = await setup()
    const token = (await connect('sid=ses.ana')).tokens!.access_token
    left.add('usr_ana')
    expect((await get('/api/notes', bearer(token))).status).toBe(401)
    const without = await setup({ users: false })
    const stray = (await without.connect('sid=ses.ana')).tokens!.access_token
    for (const path of ['/api/notes', '/api/settings']) expect((await without.get(path, bearer(stray))).status).toBe(401)
  })

  it('connects a device with a typed code, without admin, even when owners are named', async () => {
    const { app, get } = await setup({ owners: ['owner@example.com'] })
    const form = (path: string, fields: Record<string, string>, headers = {}) => app.request(ORIGIN + path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(fields).toString() })
    const client = (await (await app.request(`${ORIGIN}/oauth/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Notes CLI', grant_types: ['urn:ietf:params:oauth:grant-type:device_code'], token_endpoint_auth_method: 'none' }) })).json()) as { client_id: string }
    const start = async (scope: string) => (await (await form('/oauth/device_authorization', { client_id: client.client_id, scope })).json()) as { device_code: string; user_code: string }
    const signedIn = { cookie: 'sid=ses.ana', 'sec-fetch-site': 'same-origin' }
    const device = await start('read write admin')
    const shown = await app.request(`${ORIGIN}/oauth/device?user_code=${device.user_code}`, { headers: { cookie: 'sid=ses.ana' } })
    const formHtml = await shown.text()
    expect(formHtml).toContain('ana@example.com')
    expect(formHtml).toMatch(/name="access"[^>]*><option value="read"/)
    expect((await form('/oauth/device', { user_code: device.user_code, decision: 'allow' }, signedIn)).status).toBe(200)
    const tokens = (await (await form('/oauth/token', { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: device.device_code, client_id: client.client_id })).json()) as { access_token: string; scope: string }
    expect(tokens.scope).toBe('read')
    const explicit = await start('read write admin')
    expect((await form('/oauth/device', { user_code: explicit.user_code, decision: 'allow', access: 'write' }, signedIn)).status).toBe(200)
    const granted = await form('/oauth/token', { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: explicit.device_code, client_id: client.client_id })
    expect(await granted.json()).toMatchObject({ scope: 'read write' })
    const writeOnly = await start('write')
    expect((await form('/oauth/device', { user_code: writeOnly.user_code, decision: 'allow' }, signedIn)).status).toBe(403)
    expect(await (await get('/api/notes', bearer(tokens.access_token))).json()).toMatchObject({ rowsOf: 'usr_ana', caller: { via: 'connected_app', app: 'Notes CLI' } })
    expect((await form('/oauth/device', { user_code: (await start('admin')).user_code, decision: 'allow' }, signedIn)).status).toBe(403)
  })
})

describe('what is kept per caller', () => {
  const user: Caller = { kind: 'user', ...ana, via: 'web', scopes: ['read', 'write', 'admin'] }
  it('names a user by id, and never reads one as an admin', () => {
    expect(callerKey(user)).toBe('user:usr_ana')
    expect(callerKey(undefined)).toBeNull()
    expect(hasScope(user, 'admin')).toBe(false)
    expect(contextOf(user)).toEqual({ targetingKey: 'user:usr_ana', kind: 'user', user: 'usr_ana', workspace: 'wsp_ana' })
    expect(contextOfScope('user:usr_ana')).toEqual({ targetingKey: 'user:usr_ana', kind: 'user', user: 'usr_ana' })
    expect(approvedByUser(userApprover('usr_ana'))).toBe('usr_ana')
    expect(approvedByUser('owner@example.com')).toBeNull()
    expect(userScopes(['read', 'admin'])).toEqual(['read'])
  })
})

describe('what a user chooses as they approve', () => {
  const app = async () => {
    const heard: unknown[] = []
    const oauth = createOAuth({
      name: 'Notes', signingKey: await generateOAuthKey(), store: memoryOAuthStore(), publicOrigin: ORIGIN, owner: async (c) => c.req.header('x-test-owner') ?? null,
      onGrant: async (grant) => (heard.push(['the app', grant.data, grant.scopes]), true),
      users: {
        of: sessionUser,
        signIn: (c) => c.redirect(`/sign-in?return_to=${encodeURIComponent(new URL(c.req.url).pathname)}`),
        fields: async (_c, user) => `<input name="choice.workspace" value="${user.id}">`,
        onGrant: async (grant) => (heard.push(['users', grant.data, grant.scopes]), true),
      },
    })
    const app = createAgentApi({ title: 'Notes', version: '1.0.0', description: 'Notes.', tags: [], oauth, auth: { realm: 'notes', keys: parseApiKeys('') } })
    mountMcp(app, { allowedHostnames: ['app.test'], factory: mcpServerFactory({ info: { name: 'notes', version: '1.0.0' }, instructions: '', callApi: inProcess(app), tools: [] }) })
    return { app, heard }
  }
  /** Approves as a browser does, with the form's own fields. */
  const approve = (at: Awaited<ReturnType<typeof app>>['app'], headers: Record<string, string>, fields: Record<string, string>) => connectAgent(at, { address: `${ORIGIN}/mcp`, approve: async (query) => {
    const page = await at.request(`/oauth/authorize?${new URLSearchParams(query as unknown as Record<string, string>)}`, { headers })
    const html = await page.text()
    const ticket = /name="ticket" value="([^"]+)"/.exec(html)?.[1]
    if (!ticket) return new Response(html, page)
    const cookie = [headers.cookie, ...page.headers.getSetCookie().map((line) => line.split(';')[0])].filter(Boolean).join('; ')
    return at.request('/oauth/authorize', { method: 'POST', headers: { ...headers, cookie, 'sec-fetch-site': 'same-origin', 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ ticket, decision: 'allow', ...fields }).toString() })
  } })

  it('defaults new approvals to read and preserves explicit write access across refresh', async () => {
    const at = await app()
    for (const access of ['', 'read', 'unknown', 'write']) {
      const { tokens } = await approve(at.app, { cookie: 'sid=ses.ana' }, access ? { access } : {})
      const scope = access === 'write' ? 'read write' : 'read'
      expect(tokens?.scope).toBe(scope)
      const renewed = await at.app.request('/oauth/token', {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokens!.refresh_token! }).toString(),
      })
      expect(await renewed.json()).toMatchObject({ scope })
    }
  })

  it('reaches the users’ own onGrant, and may give the app less than it asked for', async () => {
    const at = await app()
    const { tokens } = await approve(at.app, { cookie: 'sid=ses.ana' }, { 'choice.workspace': 'wsp_studio', access: 'read' })
    expect(tokens!.scope).toBe('read')
    expect(at.heard).toEqual([['users', { workspace: 'wsp_studio' }, ['read']]])
  })

  it('is asked of users only: the owner’s form can’t slip data in', async () => {
    const at = await app()
    await approve(at.app, { 'x-test-owner': 'owner@example.com' }, { 'choice.workspace': 'wsp_studio', access: 'read' })
    expect(at.heard).toEqual([['the app', undefined, ['read', 'write']]])
  })

  it('sends someone signed out to the app’s sign-in page, and back', async () => {
    const { app: at } = await app()
    const page = await at.request('/oauth/device', { redirect: 'manual' })
    expect([page.status, page.headers.get('location')]).toEqual([302, '/sign-in?return_to=%2Foauth%2Fdevice'])
  })
})
