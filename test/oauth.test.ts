import { createHash, randomBytes } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { gunzipSync } from 'node:zlib'
import { join } from 'node:path'
import { SignJWT, decodeJwt, importJWK } from 'jose'
import { count, eq } from 'drizzle-orm'
import type { Context } from 'hono'
import { createAgentApi, createBrand, createOAuth, defineBrand, DOCS_CLIENT, generateOAuthKey, matches, memoryGuardStore, memoryOAuthStore, memoryStore, OAUTH_MIGRATIONS, oauthKeys, originOf, parseApiKeys, dbOAuthStore, openDb, rateLimit, serveGuide, testDb, type OAuthStore, type SignInAsk } from '../src/index.js'
import { ASSETS, cookbookApi } from './brand-fixture.js'
import { approveSignIn } from '../src/testing/index.js'
import { approvedCode, audOf, authorizeQuery, browserOf, callerWith, formWithTwoResources, heldTicket, joinApp, oauthApp, oauthStoreContract, refreshWith, registered, signedIn, ticketIn, typeClaim } from './oauth-store-contract.js'

const OWNER = 'owner@example.test'
const ORIGIN = 'http://localhost'

const sampleApi = async (store: OAuthStore = memoryOAuthStore()) => {
  const oauth = createOAuth({
    name: 'Sample',
    signingKey: await generateOAuthKey(),
    store,
    // The test stands in for the single sign-on: a header says who is signed in
    owner: async (c) => c.req.header('x-test-owner') ?? null,
    owners: [OWNER],
  })
  const app = createAgentApi({
    title: 'Sample', version: '1.0.0', description: 'A sample.', tags: [], auth: { realm: 'sample', keys: parseApiKeys('') }, oauth,
    discovery: { sitemap: ['/', '/llms.txt'], poppy: { name: 'Sample', apis: [{ type: 'openapi', path: '/openapi.json', description: 'The API' }], scopes: { read: { description: 'Read', changes: 'none', personalData: false } } } },
  })
  app.get('/api/v1/things', (c) => c.json({ things: [], caller: c.get('caller' as never) }))
  app.post('/api/v1/things', (c) => c.json({ saved: true }, 201))
  app.post('/mcp', (c) => c.json({ ok: true }))
  return { app, oauth }
}

const form = (fields: Record<string, string>) => ({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() })
const json = (body: unknown, headers: Record<string, string> = {}) => ({ method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
const pkce = () => {
  const verifier = randomBytes(32).toString('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

describe('OAuth for agents', () => {
  it('publishes the metadata the discovery specs ask for', async () => {
    const { app } = await sampleApi()
    const prm = await (await app.request('/.well-known/oauth-protected-resource')).json()
    expect(prm).toMatchObject({ resource: ORIGIN, authorization_servers: [ORIGIN], scopes_supported: ['read', 'write', 'admin'], bearer_methods_supported: ['header'] })
    expect((await (await app.request('/.well-known/oauth-protected-resource/mcp')).json()).resource).toBe(`${ORIGIN}/mcp`)
    const as = await (await app.request('/.well-known/oauth-authorization-server')).json()
    expect(as).toMatchObject({ issuer: ORIGIN, jwks_uri: `${ORIGIN}/.well-known/jwks.json`, code_challenge_methods_supported: ['S256'], agent_auth: { skill: `${ORIGIN}/auth.md`, register_uri: `${ORIGIN}/agent/identity`, identity_types_supported: ['anonymous', 'service_auth'], anonymous: { credential_types_supported: ['identity_assertion'] } } })
    expect(as).toMatchObject({ device_authorization_endpoint: `${ORIGIN}/oauth/device_authorization`, grant_types_supported: expect.arrayContaining(['refresh_token', 'urn:ietf:params:oauth:grant-type:device_code']) })
    expect((await (await app.request('/.well-known/jwks.json')).json()).keys[0]).toMatchObject({ kty: 'EC', alg: 'ES256', use: 'sig' })
    expect((await (await app.request('/.well-known/jwks.json')).json()).keys[0].d).toBeUndefined()
    const md = await app.request('/auth.md')
    expect(md.headers.get('content-type')).toContain('text/markdown')
    const text = await md.text()
    expect(text).toMatch(/^# Sample auth\.md/)
    expect(text).toContain('/oauth/device_authorization')
  })

  it('names no example resource in the scopes of the OpenAPI document', async () => {
    const { app } = await sampleApi()
    const doc = await (await app.request('/openapi.json')).json()
    expect(doc.components.securitySchemes.oauth.flows.authorizationCode.scopes).toEqual({ read: 'Read everything', write: 'Make changes', admin: 'Manage the service itself: settings, team, providers' })
  })

  it('publishes a sitemap and a Personal Agent Protocol document bound to the issuer', async () => {
    const { app } = await sampleApi()
    expect(await (await app.request('/sitemap.xml')).text()).toContain(`<loc>${ORIGIN}/llms.txt</loc>`)
    expect(await (await app.request('/robots.txt')).text()).toContain(`Sitemap: ${ORIGIN}/sitemap.xml`)
    const poppy = await (await app.request('/.well-known/poppy.json')).json()
    expect(poppy).toMatchObject({ protocol_version: '1.0', organization: { name: 'Sample', domain: 'localhost' }, auth: { issuer: ORIGIN, scopes: { read: 'Read' } }, apis: [{ type: 'openapi', url: `${ORIGIN}/openapi.json` }] })
    const as = await (await app.request('/.well-known/oauth-authorization-server')).json()
    expect(as).toMatchObject({ issuer: poppy.auth.issuer, poppy_domains: ['localhost'], protected_resources: [ORIGIN, `${ORIGIN}/mcp`] })
  })

  it('points a 401 at the protected-resource metadata, per path', async () => {
    const { app } = await sampleApi()
    expect((await app.request('/api/v1/things')).headers.get('www-authenticate')).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource"`)
    expect((await app.request('/mcp', { method: 'POST' })).headers.get('www-authenticate')).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`)
    // A toolset selection keeps the path, so the resource is the same
    expect((await app.request('/mcp?tools=core,flows', { method: 'POST' })).headers.get('www-authenticate')).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`)
    expect((await app.request('/mcpx', { method: 'POST' })).headers.get('www-authenticate')).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource"`)

    // MCP mounted elsewhere: the pointer, the metadata, the listed resources and the relay follow mcpPath
    const { app: moved } = await oauthApp(memoryOAuthStore(), { mcpPath: '/ai/mcp' })
    moved.post('/ai/mcp', (c) => c.json({ ok: true }))
    expect((await moved.request('/ai/mcp', { method: 'POST' })).headers.get('www-authenticate')).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/ai/mcp"`)
    expect((await (await moved.request('/.well-known/oauth-protected-resource/ai/mcp')).json()).resource).toBe(`${ORIGIN}/ai/mcp`)
    expect((await (await moved.request('/.well-known/oauth-authorization-server')).json()).protected_resources).toEqual([ORIGIN, `${ORIGIN}/ai/mcp`])
    const { exchange } = await approvedCode(moved, { resource: `${ORIGIN}/ai/mcp`, scope: 'read' })
    const readOnly = await (await exchange()).json()
    expect(audOf(readOnly.access_token)).toBe(`${ORIGIN}/ai/mcp`)
    expect((await moved.request('/ai/mcp', { method: 'POST', headers: { authorization: `Bearer ${readOnly.access_token}` } })).status).toBe(200)
  })

  it('answers 401, never 500, when the forwarded host is no host at all', async () => {
    const { app } = await sampleApi()
    for (const host of ['exa mple.test', '[::1', 'example.test:abc']) {
      for (const [path, method, suffix] of [['/api/v1/things', 'GET', ''], ['/mcp', 'POST', '/mcp']] as const) {
        for (const authorization of [undefined, 'Bearer a.b.c']) {
          const answer = await app.request(path, { method, headers: { 'x-forwarded-host': host, ...(authorization ? { authorization } : {}) } })
          expect(answer.status, `${host} ${path} ${authorization}`).toBe(401)
          expect(answer.headers.get('www-authenticate')).toContain(`/.well-known/oauth-protected-resource${suffix}"`)
        }
      }
    }
  })

  it('runs authorization code with PKCE, refresh and revocation, with the owner approving', async () => {
    const { app } = await sampleApi()
    const registered = await app.request('/oauth/register', json({ client_name: 'Claude', redirect_uris: ['https://claude.ai/api/mcp/auth_callback'] }))
    expect(registered.status).toBe(201)
    const { client_id } = await registered.json()
    expect((await app.request('/oauth/register', json({ redirect_uris: ['javascript:alert(1)'] }))).status).toBe(400)

    const { verifier, challenge } = pkce()
    const query = new URLSearchParams({ response_type: 'code', client_id, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_challenge: challenge, code_challenge_method: 'S256', state: 's1', scope: 'read write' })
    expect((await app.request(`/oauth/authorize?${query}`)).status).toBe(401)
    const browser = browserOf(app, { 'x-test-owner': OWNER })
    const consent = await browser.request(`/oauth/authorize?${query}`)
    const html = await consent.text()
    expect(html).toContain('Allow <strong>Claude</strong>')
    const ticket = /name="ticket" value="([^"]+)"/.exec(html)![1]!
    // Another site can't approve through the owner's session
    expect((await browser.post('/oauth/authorize', { ticket, decision: 'allow' }, { 'sec-fetch-site': 'cross-site' })).status).toBe(403)
    const approved = await browser.post('/oauth/authorize', { ticket, decision: 'allow' })
    const back = new URL(approved.headers.get('location')!)
    expect(back.searchParams.get('state')).toBe('s1')
    expect(back.searchParams.get('iss')).toBe(ORIGIN)
    const code = back.searchParams.get('code')!

    expect((await app.request('/oauth/token', form({ grant_type: 'authorization_code', code, client_id, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_verifier: 'wrong' }))).status).toBe(400)
    // A code is single use, even after a failed exchange
    expect((await (await app.request('/oauth/token', form({ grant_type: 'authorization_code', code, client_id, redirect_uri: 'https://claude.ai/api/mcp/auth_callback', code_verifier: verifier }))).json()).error).toBe('invalid_grant')
  })

  it('issues tokens that work on the API, rotate, and stop working when revoked', async () => {
    const { app } = await sampleApi()
    const { client_id } = await (await app.request('/oauth/register', json({ client_name: 'Cursor', redirect_uris: ['http://localhost:7777/cb'] }))).json()
    const { verifier, challenge } = pkce()
    const query = new URLSearchParams({ response_type: 'code', client_id, redirect_uri: 'http://localhost:7777/cb', code_challenge: challenge, code_challenge_method: 'S256', scope: 'read' })
    const location = (await approveSignIn(app, query, { headers: { 'x-test-owner': OWNER } })).headers.get('location')!
    const tokens = await (await app.request('/oauth/token', form({ grant_type: 'authorization_code', code: new URL(location).searchParams.get('code')!, client_id, redirect_uri: 'http://localhost:7777/cb', code_verifier: verifier }))).json()
    expect(tokens).toMatchObject({ token_type: 'Bearer', expires_in: 3600, scope: 'read' })

    const auth = { authorization: `Bearer ${tokens.access_token}` }
    const read = await app.request('/api/v1/things', { headers: auth })
    expect(read.status).toBe(200)
    expect((await read.json()).caller).toMatchObject({ kind: 'agent', name: 'Cursor', owner: OWNER, scopes: ['read'] })
    // read alone can't change anything, but it can use MCP, which relays each call to a route that checks again
    expect((await app.request('/api/v1/things', { method: 'POST', headers: auth })).status).toBe(403)
    expect((await app.request('/mcp', { method: 'POST', headers: auth })).status).toBe(200)

    const rotated = await (await app.request('/oauth/token', form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token }))).json()
    expect(rotated.access_token).toBeTruthy()

    expect((await app.request('/oauth/revoke', form({ token: tokens.access_token }))).status).toBe(200)
    expect((await app.request('/api/v1/things', { headers: auth })).status).toBe(401)
    expect((await app.request('/api/v1/things', { headers: { authorization: `Bearer ${rotated.access_token}` } })).status).toBe(200)

    // A used refresh token sent again ends the whole grant, its access tokens at once
    expect((await app.request('/oauth/token', form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token }))).status).toBe(400)
    expect((await app.request('/api/v1/things', { headers: { authorization: `Bearer ${rotated.access_token}` } })).status).toBe(401)
  })

  it('registers an agent by auth.md and grants nothing until the owner types its code', async () => {
    const { app } = await sampleApi()
    const registration = await (await app.request('/agent/identity', json({ type: 'anonymous', client_name: 'Research bot' }))).json()
    expect(registration).toMatchObject({ registration_type: 'anonymous', pre_claim_scopes: [], post_claim_scopes: ['read', 'write'] })
    // Unclaimed, the assertion buys nothing
    expect((await (await app.request('/oauth/token', form({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: registration.identity_assertion }))).json()).error).toBe('invalid_grant')
    expect((await app.request('/agent/identity/claim', json({ claim_token: registration.claim_token, email: 'someone@else.test' }))).status).toBe(403)

    const { claim_attempt } = await (await app.request('/agent/identity/claim', json({ claim_token: registration.claim_token, email: OWNER }))).json()
    expect(claim_attempt).toMatchObject({ expires_in: 600, interval: 5 })
    const poll = () => app.request('/oauth/token', form({ grant_type: 'urn:workos:agent-auth:grant-type:claim', claim_token: registration.claim_token }))
    expect((await (await poll()).json()).error).toBe('authorization_pending')

    const attemptToken = new URL(claim_attempt.verification_uri).searchParams.get('claim_attempt_token')!
    const signedIn = { 'content-type': 'application/x-www-form-urlencoded', 'x-test-owner': OWNER, 'sec-fetch-site': 'same-origin' }
    expect(await (await app.request(`/oauth/claim?claim_attempt_token=${attemptToken}`, { headers: signedIn })).text()).toContain('Research bot')
    expect((await app.request('/oauth/claim', { ...form({ claim_attempt_token: attemptToken, user_code: '000000' === claim_attempt.user_code ? '111111' : '000000' }), headers: signedIn })).status).toBe(400)
    expect((await app.request('/oauth/claim', { ...form({ claim_attempt_token: attemptToken, user_code: claim_attempt.user_code }), headers: signedIn })).status).toBe(200)

    const granted = await (await poll()).json()
    expect(granted).toMatchObject({ token_type: 'Bearer', scope: 'read write' })
    expect((await app.request('/api/v1/things', { method: 'POST', headers: { authorization: `Bearer ${granted.access_token}` } })).status).toBe(201)
    const again = await (await app.request('/oauth/token', form({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: granted.identity_assertion }))).json()
    expect(again.access_token).toBeTruthy()
  })

  it('gives a claimed agent a refresh token that rotates, and revokes the sign-in when a used one comes back', async () => {
    const { app, oauth } = await sampleApi()
    const registration = await (await app.request('/agent/identity', json({ type: 'service_auth', login_hint: OWNER, client_name: 'Night shift' }))).json()
    const attemptToken = new URL(registration.claim.verification_uri).searchParams.get('claim_attempt_token')!
    await app.request('/oauth/claim', { ...form({ claim_attempt_token: attemptToken, user_code: registration.claim.user_code }), headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-test-owner': OWNER, 'sec-fetch-site': 'same-origin' } })
    const granted = await (await app.request('/oauth/token', form({ grant_type: 'urn:workos:agent-auth:grant-type:claim', claim_token: registration.claim_token }))).json()
    expect(granted.refresh_token).toMatch(/^rt_/)

    const refresh = (token: string) => app.request('/oauth/token', form({ grant_type: 'refresh_token', refresh_token: token }))
    const first = await (await refresh(granted.refresh_token)).json()
    expect(first).toMatchObject({ token_type: 'Bearer', scope: 'read write' })
    expect(first.refresh_token).not.toBe(granted.refresh_token)
    expect((await app.request('/api/v1/things', { headers: { authorization: `Bearer ${first.access_token}` } })).status).toBe(200)
    const second = await (await refresh(first.refresh_token)).json()
    expect(second.refresh_token).toBeTruthy()

    // A used token sent again (stolen, or a retry): refused, and so is the newest one of the same sign-in
    const replay = await (await refresh(first.refresh_token)).json()
    expect(replay).toMatchObject({ error: 'invalid_grant', error_description: expect.stringContaining('already used') })
    expect((await (await refresh(second.refresh_token)).json()).error).toBe('invalid_grant')

    // The identity assertion is part of that same sign-in, so it is refused too, never answered with a dead token
    const other = await (await app.request('/oauth/token', form({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: granted.identity_assertion }))).json()
    expect(other.error).toBe('invalid_grant')
    // Another agent's sign-in is untouched by that, and the owner's kill switch ends it
    const registration2 = await (await app.request('/agent/identity', json({ type: 'service_auth', login_hint: OWNER }))).json()
    const attempt2 = new URL(registration2.claim.verification_uri).searchParams.get('claim_attempt_token')!
    await app.request('/oauth/claim', { ...form({ claim_attempt_token: attempt2, user_code: registration2.claim.user_code }), headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-test-owner': OWNER, 'sec-fetch-site': 'same-origin' } })
    const granted2 = await (await app.request('/oauth/token', form({ grant_type: 'urn:workos:agent-auth:grant-type:claim', claim_token: registration2.claim_token }))).json()
    expect((await app.request('/api/v1/things', { headers: { authorization: `Bearer ${granted2.access_token}` } })).status).toBe(200)
    expect((await (await app.request('/oauth/token', form({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: granted2.identity_assertion }))).json()).access_token).toBeTruthy()
    await oauth.revokeClient(registration2.registration_id)
    expect((await refresh(granted2.refresh_token)).status).toBe(400)
  })

  it('revokes the whole sign-in when a refresh token is revoked, and still rotates a token stored before families', async () => {
    const store = memoryOAuthStore()
    const oauth = createOAuth({ name: 'Sample', signingKey: await generateOAuthKey(), store, owner: async () => null })
    const app = createAgentApi({ title: 'Sample', version: '1.0.0', description: 'A sample.', tags: [], auth: { realm: 'sample', keys: parseApiKeys('') }, oauth })
    const legacy = 'rt_from-an-older-kit'
    await store.put('refresh', createHash('sha256').update(legacy).digest('hex'), { client: 'c1', name: 'Old', owner: OWNER, scopes: ['read'] }, Math.floor(Date.now() / 1000) + 3600)
    const rotated = await (await app.request('/oauth/token', form({ grant_type: 'refresh_token', refresh_token: legacy }))).json()
    expect(rotated).toMatchObject({ scope: 'read', refresh_token: expect.stringMatching(/^rt_/) })
    // Revoking any token of the sign-in, even a used one, ends its newest
    expect((await app.request('/oauth/revoke', form({ token: legacy }))).status).toBe(200)
    const next = await (await app.request('/oauth/token', form({ grant_type: 'refresh_token', refresh_token: rotated.refresh_token }))).json()
    expect(next.error).toBe('invalid_grant')
  })

  describe('device authorization (RFC 8628)', () => {
    const DEVICE = 'urn:ietf:params:oauth:grant-type:device_code'
    afterEach(() => vi.useRealTimers())
    // Only Date moves: jose and the store read it, and async crypto keeps working
    const clock = () => {
      let at = Date.now()
      vi.useFakeTimers({ toFake: ['Date'], now: at })
      return (seconds: number) => vi.setSystemTime((at += seconds * 1000))
    }
    const signedIn = (owner = OWNER) => ({ 'content-type': 'application/x-www-form-urlencoded', 'x-test-owner': owner, 'sec-fetch-site': 'same-origin' })
    const start = async (app: Awaited<ReturnType<typeof sampleApi>>['app'], scope = 'read write', name = 'Terminal') => {
      const registered = await app.request('/oauth/register', json({ client_name: name, grant_types: [DEVICE] }))
      expect(registered.status).toBe(201)
      const client = await registered.json()
      expect(client.grant_types).toEqual(['refresh_token', DEVICE])
      const started = await app.request('/oauth/device_authorization', form({ client_id: client.client_id, scope }))
      expect(started.headers.get('cache-control')).toBe('no-store')
      const device = await started.json()
      const poll = () => app.request('/oauth/token', form({ grant_type: DEVICE, device_code: device.device_code, client_id: client.client_id }))
      const decide = (decision: string, code = device.user_code, owner = OWNER) => app.request('/oauth/device', { ...form({ user_code: code, decision }), headers: signedIn(owner) })
      return { client, device, poll, decide }
    }

    it('hands out a code, waits for the owner, then issues tokens once', async () => {
      const tick = clock()
      const { app } = await sampleApi()
      const { device, poll, decide } = await start(app)
      expect(device).toMatchObject({ device_code: expect.stringMatching(/^dc_/), verification_uri: `${ORIGIN}/oauth/device`, expires_in: 600, interval: 5 })
      expect(device.user_code).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/)
      expect(device.verification_uri_complete).toBe(`${ORIGIN}/oauth/device?user_code=${device.user_code}`)

      expect(await (await poll()).json()).toMatchObject({ error: 'authorization_pending' })
      // The page asks for sign-in, then shows who is asking, from the complete link, lower case and all
      expect((await app.request('/oauth/device')).status).toBe(401)
      expect(await (await app.request('/oauth/device', { headers: signedIn() })).text()).toContain('name="user_code"')
      const consent = await app.request(`/oauth/device?user_code=${device.user_code.toLowerCase()}`, { headers: signedIn() })
      expect(await consent.text()).toContain('Allow <strong>Terminal</strong>')
      // Another site can't approve through the owner's session
      expect((await app.request('/oauth/device', { ...form({ user_code: device.user_code, decision: 'allow' }), headers: { ...signedIn(), 'sec-fetch-site': 'cross-site' } })).status).toBe(403)
      expect((await decide('allow')).status).toBe(200)
      // The typed code is single use
      expect((await decide('allow')).status).toBe(400)

      tick(5)
      const tokens = await (await poll()).json()
      expect(tokens).toMatchObject({ token_type: 'Bearer', scope: 'read write', refresh_token: expect.stringMatching(/^rt_/) })
      const read = await app.request('/api/v1/things', { headers: { authorization: `Bearer ${tokens.access_token}` } })
      expect((await read.json()).caller).toMatchObject({ kind: 'agent', name: 'Terminal', owner: OWNER, scopes: ['read', 'write'] })
      // The device code is single use too
      tick(5)
      expect((await (await poll()).json()).error).toBe('invalid_grant')
    })

    it('keeps the owner’s answer when a poll lands at the same moment', async () => {
      const tick = clock()
      const inner = memoryOAuthStore()
      const during: { run?: () => unknown } = {}
      // The approval lands between a poll's read of the device row and its write
      const store: OAuthStore = {
        ...inner,
        put: async (kind, id, value, expiresAt) => {
          const run = kind === 'device' && Number(value.polledAt) > 0 ? during.run : undefined
          during.run = undefined
          if (run) await run()
          return inner.put(kind, id, value, expiresAt)
        },
      }
      const { app } = await sampleApi(store)
      const { poll, decide } = await start(app)
      during.run = () => decide('allow')
      expect((await (await poll()).json()).error).toBe('authorization_pending')
      tick(5)
      expect((await (await poll()).json()).access_token).toBeTruthy()
    })

    it('keeps only hashes of device codes, user codes and refresh tokens', async () => {
      const tick = clock()
      const inner = memoryOAuthStore()
      const kept: string[] = []
      const store: OAuthStore = { ...inner, put: async (kind, id, value, expiresAt) => (kept.push(id, JSON.stringify(value)), inner.put(kind, id, value, expiresAt)) }
      const { app } = await sampleApi(store)
      const { device, poll, decide } = await start(app)
      await decide('allow')
      tick(5)
      const tokens = await (await poll()).json()
      const rotated = await (await app.request('/oauth/token', form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token }))).json()
      const secrets = [device.device_code, device.user_code, device.user_code.replace('-', ''), tokens.refresh_token, rotated.refresh_token]
      for (const secret of secrets) expect(kept.filter((entry) => entry.includes(secret)), secret).toEqual([])
    })

    it('says access_denied when the owner says no', async () => {
      clock()
      const { app } = await sampleApi()
      const { poll, decide } = await start(app, 'read')
      const denied = await decide('deny')
      expect([denied.status, await denied.text()]).toEqual([200, expect.stringContaining('Denied')])
      expect((await (await poll()).json()).error).toBe('access_denied')
    })

    it('says slow_down to a device polling faster than the interval, and raises it', async () => {
      const tick = clock()
      const { app } = await sampleApi()
      const { poll } = await start(app)
      expect((await (await poll()).json()).error).toBe('authorization_pending')
      tick(2)
      expect(await (await poll()).json()).toMatchObject({ error: 'slow_down', interval: 10 })
      tick(6)
      expect((await (await poll()).json()).error).toBe('slow_down')
      tick(15)
      expect((await (await poll()).json()).error).toBe('authorization_pending')
    })

    it('says expired_token after ten minutes, and the code no longer opens the page', async () => {
      const tick = clock()
      const { app } = await sampleApi()
      const { poll, decide } = await start(app)
      tick(601)
      expect((await decide('allow')).status).toBe(400)
      expect((await (await poll()).json()).error).toBe('expired_token')
    })

    it('refuses an unregistered client, a stranger, and a sixth wrong code', async () => {
      clock()
      const { app } = await sampleApi()
      expect((await (await app.request('/oauth/device_authorization', form({ client_id: 'client_nope' }))).json()).error).toBe('invalid_client')
      expect((await app.request('/oauth/register', json({ client_name: 'No way back' }))).status).toBe(400)
      const { decide } = await start(app)
      // Only the owners the server names may approve
      expect((await decide('allow', undefined, 'someone@else.test')).status).toBe(403)
      for (let tries = 0; tries < 5; tries++) expect((await decide('allow', 'AAAA-AAAA')).status).toBe(400)
      expect((await decide('allow')).status).toBe(429)
    })
  })

  it('lets the owner revoke an agent outright', async () => {
    const { app, oauth } = await sampleApi()
    const registration = await (await app.request('/agent/identity', json({ type: 'service_auth', login_hint: OWNER }))).json()
    const attemptToken = new URL(registration.claim.verification_uri).searchParams.get('claim_attempt_token')!
    await app.request('/oauth/claim', { ...form({ claim_attempt_token: attemptToken, user_code: registration.claim.user_code }), headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-test-owner': OWNER, 'sec-fetch-site': 'same-origin' } })
    const granted = await (await app.request('/oauth/token', form({ grant_type: 'urn:workos:agent-auth:grant-type:claim', claim_token: registration.claim_token }))).json()
    await oauth.revokeClient(registration.registration_id)
    expect((await app.request('/api/v1/things', { headers: { authorization: `Bearer ${granted.access_token}` } })).status).toBe(401)
    expect((await app.request('/oauth/token', form({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: granted.identity_assertion }))).status).toBe(400)
  })
})

describe('OAuth for the API reference: "Get a token" on /docs with its built-in client', () => {
  const docsQuery = (redirect_uri: string, challenge: string) => new URLSearchParams({ response_type: 'code', client_id: DOCS_CLIENT, redirect_uri, code_challenge: challenge, code_challenge_method: 'S256', scope: 'read write admin', state: 's1' })
  const schemeOf = async (app: Awaited<ReturnType<typeof sampleApi>>['app'], headers: Record<string, string> = {}) => (await (await app.request('/openapi.json', { headers })).json()).components.securitySchemes.oauth

  it('names the client, PKCE, its redirect and every scope in the OpenAPI document, so nothing is typed', async () => {
    const { app } = await sampleApi()
    const scheme = await schemeOf(app)
    expect(scheme['x-default-scopes']).toEqual(['read', 'write', 'admin'])
    expect(scheme.flows.authorizationCode).toMatchObject({ 'x-scalar-client-id': 'client_docs', 'x-usePkce': 'SHA-256', 'x-scalar-redirect-uri': `${ORIGIN}/docs` })
  })

  it('signs the owner in with no registration, to a token for every route that refreshes', async () => {
    const { app } = await sampleApi()
    const { verifier, challenge } = pkce()
    const browser = browserOf(app, { 'x-test-owner': OWNER })
    const asked = await browser.request(`/oauth/authorize?${docsQuery(`${ORIGIN}/docs`, challenge)}`)
    expect(asked.headers.get('cache-control')).toBe('no-store, no-transform')
    const consent = await asked.text()
    expect(consent).toContain('Allow <strong>Sample API docs</strong>')
    expect(consent).toContain('manage the service itself')
    const back = new URL((await browser.post('/oauth/authorize', { ticket: /name="ticket" value="([^"]+)"/.exec(consent)![1]!, decision: 'allow' })).headers.get('location')!)
    expect(`${back.origin}${back.pathname}`).toBe(`${ORIGIN}/docs`)
    const tokens = await (await app.request('/oauth/token', form({ grant_type: 'authorization_code', code: back.searchParams.get('code')!, client_id: DOCS_CLIENT, redirect_uri: `${ORIGIN}/docs`, code_verifier: verifier }))).json()
    expect(tokens.scope).toBe('read write admin')
    const read = await app.request('/api/v1/things', { headers: { authorization: `Bearer ${tokens.access_token}` } })
    expect((await read.json()).caller).toMatchObject({ kind: 'agent', name: 'Sample API docs', client: 'client_docs', owner: OWNER, scopes: ['read', 'write', 'admin'] })
    const refreshed = await app.request('/oauth/token', form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: DOCS_CLIENT }))
    expect(refreshed.status).toBe(200)
  })

  it('sends its code to this deployment’s own /docs and nowhere else, PKCE required', async () => {
    const { app } = await sampleApi()
    const { challenge } = pkce()
    for (const redirect of ['https://elsewhere.example.test/docs', `${ORIGIN}/elsewhere`, `${ORIGIN}/docs/x`]) {
      const refused = await app.request(`/oauth/authorize?${docsQuery(redirect, challenge)}`, { headers: { 'x-test-owner': OWNER } })
      expect(refused.status, redirect).toBe(400)
      expect(await refused.text()).toContain('redirect_uri is not one this client registered')
    }
    const plain = docsQuery(`${ORIGIN}/docs`, challenge)
    plain.delete('code_challenge')
    expect((await app.request(`/oauth/authorize?${plain}`, { headers: { 'x-test-owner': OWNER } })).headers.get('location')).toContain('PKCE')
  })

  it('keeps the redirect on the public origin when a request forges its host', async () => {
    const PUBLIC = 'https://sample.example.test'
    const FORGED = { 'x-forwarded-host': 'elsewhere.example.test', 'x-forwarded-proto': 'https' }
    const { app } = await oauthApp(memoryOAuthStore(), { publicOrigin: PUBLIC })
    expect((await schemeOf(app, FORGED)).flows.authorizationCode['x-scalar-redirect-uri']).toBe(`${PUBLIC}/docs`)
    const { challenge } = pkce()
    const forged = await app.request(`/oauth/authorize?${docsQuery('https://elsewhere.example.test/docs', challenge)}`, { headers: { 'x-test-owner': OWNER, ...FORGED } })
    expect(forged.status).toBe(400)
  })
})

describe('OAuth callers: the client and the grant, not the name', () => {
  const claimed = async (app: Awaited<ReturnType<typeof oauthApp>>['app'], name = 'Night shift') => {
    const registration = await (await app.request('/agent/identity', json({ type: 'service_auth', login_hint: OWNER, client_name: name }))).json()
    const attemptToken = new URL(registration.claim.verification_uri).searchParams.get('claim_attempt_token')!
    await app.request('/oauth/claim', { ...form({ claim_attempt_token: attemptToken, user_code: registration.claim.user_code }), headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-test-owner': OWNER, 'sec-fetch-site': 'same-origin' } })
    const granted = await (await app.request('/oauth/token', form({ grant_type: 'urn:workos:agent-auth:grant-type:claim', claim_token: registration.claim_token }))).json()
    return { registration, granted }
  }
  const bearer = (app: Awaited<ReturnType<typeof oauthApp>>['app'], assertion: string) => app.request('/oauth/token', form({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }))
  const callerOf = async (app: Awaited<ReturnType<typeof oauthApp>>['app'], accessToken: string) => (await (await callerWith(app, accessToken)).json()).caller

  it('names an agent by its client_id and grant, with its registered name for display', async () => {
    const { app } = await oauthApp(memoryOAuthStore())
    const { client_id, tokens } = await signedIn(app, { name: 'Sample' })
    expect(await callerOf(app, tokens.access_token)).toEqual({ kind: 'agent', name: 'Sample', client: client_id, grant: expect.any(String), scopes: ['read', 'write'], owner: OWNER, resource: ORIGIN })
  })

  it('keeps two clients that register the same name apart: their rate windows and idempotency answers', async () => {
    const { app } = await oauthApp(memoryOAuthStore())
    let notes = 0
    app.use('/api/v1/notes', rateLimit({ policy: 'notes', limit: 1, windowSeconds: 60 }))
    app.post('/api/v1/notes', (c) => c.json({ count: ++notes }, 201))
    const one = await signedIn(app, { name: 'Sample' })
    const two = await signedIn(app, { name: 'Sample' })
    const callers = [await callerOf(app, one.tokens.access_token), await callerOf(app, two.tokens.access_token)]
    expect(callers[0].client).not.toBe(callers[1].client)
    expect(callers[0].grant).not.toBe(callers[1].grant)
    const post = (accessToken: string) => app.request('/api/v1/notes', { method: 'POST', headers: { authorization: `Bearer ${accessToken}`, 'idempotency-key': 'same-key', 'content-type': 'application/json' }, body: '{}' })
    const first = await post(one.tokens.access_token)
    const second = await post(two.tokens.access_token)
    expect([first.status, second.status]).toEqual([201, 201])
    expect(second.headers.get('idempotent-replayed')).toBeNull()
    expect([await first.json(), await second.json()]).toEqual([{ count: 1 }, { count: 2 }])
    expect((await app.request('/api/v1/notes', { method: 'POST', headers: { authorization: `Bearer ${one.tokens.access_token}` } })).status).toBe(429)
  })

  it('never replays the token endpoint: tokens are not kept, and a code sent twice is a real second exchange', async () => {
    const { app } = await oauthApp(memoryOAuthStore())
    const { client_id, code, verifier } = await approvedCode(app)
    const exchange = () => app.request('/oauth/token', { ...form({ grant_type: 'authorization_code', code, client_id, redirect_uri: 'http://localhost:7777/cb', code_verifier: verifier }), headers: { 'content-type': 'application/x-www-form-urlencoded', 'idempotency-key': 'exchange-1' } })
    const first = await exchange()
    expect(first.status).toBe(200)
    expect((await first.json()).access_token).toBeTruthy()
    const second = await exchange()
    expect(second.headers.get('idempotent-replayed')).toBeNull()
    const body = await second.json()
    expect(body.error).toBe('invalid_grant')
    expect(body.access_token).toBeUndefined()
  })

  it('makes a revoked client register again', async () => {
    const { app, oauth } = await oauthApp(memoryOAuthStore())
    const { client_id, tokens } = await signedIn(app)
    await oauth.revokeClient(client_id)
    expect((await callerWith(app, tokens.access_token)).status).toBe(401)
    expect((await refreshWith(app, tokens.refresh_token)).status).toBe(400)
    const query = new URLSearchParams({ response_type: 'code', client_id, redirect_uri: 'http://localhost:7777/cb', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256' })
    const page = await app.request(`/oauth/authorize?${query}`, { headers: { 'x-test-owner': OWNER } })
    expect([page.status, await page.text()]).toEqual([400, expect.stringContaining('not registered')])
    // Registering again gives a new id that works
    const again = await signedIn(app)
    expect(again.client_id).not.toBe(client_id)
    expect((await callerWith(app, again.tokens.access_token)).status).toBe(200)
  })

  it('gives a claimed agent one grant across its claim, refresh and jwt-bearer tokens', async () => {
    const { app } = await oauthApp(memoryOAuthStore())
    const { registration, granted } = await claimed(app)
    const fromClaim = await callerOf(app, granted.access_token)
    expect(fromClaim).toMatchObject({ client: registration.registration_id, grant: expect.any(String), name: 'Night shift' })
    const fromBearer = await callerOf(app, (await (await bearer(app, granted.identity_assertion)).json()).access_token)
    const fromRefresh = await callerOf(app, (await (await refreshWith(app, granted.refresh_token)).json()).access_token)
    expect([fromBearer.grant, fromRefresh.grant]).toEqual([fromClaim.grant, fromClaim.grant])
  })

  it('refuses a claimed agent’s identity assertion once its grant is revoked, never handing out a dead token', async () => {
    const { app, oauth } = await oauthApp(memoryOAuthStore())
    const replayed = await claimed(app)
    expect((await refreshWith(app, replayed.granted.refresh_token)).status).toBe(200)
    expect((await refreshWith(app, replayed.granted.refresh_token)).status).toBe(400)
    expect(await (await bearer(app, replayed.granted.identity_assertion)).json()).toMatchObject({ error: 'invalid_grant', error_description: expect.stringContaining('revoked') })

    const revoked = await claimed(app)
    await oauth.revokeGrant((await callerOf(app, revoked.granted.access_token)).grant)
    expect((await (await bearer(app, revoked.granted.identity_assertion)).json()).error).toBe('invalid_grant')
  })

  it('keeps a revoke marker longer than anything issued behind it', async () => {
    const inner = memoryOAuthStore()
    const expiries: Record<string, number> = {}
    const store: OAuthStore = { ...inner, put: async (kind, id, value, expiresAt) => ((expiries[kind] = expiresAt), inner.put(kind, id, value, expiresAt)) }
    const { app, oauth } = await oauthApp(store)
    const { client_id, tokens } = await signedIn(app)
    await oauth.revokeGrant((await callerOf(app, tokens.access_token)).grant)
    await oauth.revokeClient(client_id)
    // A code or a device approval still waiting can be collected, and its refresh token lives 30 days from then
    const latest = expiries.refresh! + 10 * 60 + 10 * 60
    expect(expiries['revoked-family']).toBeGreaterThanOrEqual(latest)
    expect(expiries['revoked-client']).toBeGreaterThanOrEqual(latest)
  })

  it('takes one approval per registration, so the claim, refresh and jwt-bearer tokens share one grant', async () => {
    const { app, oauth } = await oauthApp(memoryOAuthStore())
    const registration = await (await app.request('/agent/identity', json({ type: 'service_auth', login_hint: OWNER, client_name: 'Night shift' }))).json()
    const { claim_attempt } = await (await app.request('/agent/identity/claim', json({ claim_token: registration.claim_token }))).json()
    const type = (attempt: { verification_uri: string; user_code: string }) =>
      app.request('/oauth/claim', { ...form({ claim_attempt_token: new URL(attempt.verification_uri).searchParams.get('claim_attempt_token')!, user_code: attempt.user_code }), headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-test-owner': OWNER, 'sec-fetch-site': 'same-origin' } })
    expect((await type(registration.claim)).status).toBe(200)
    const granted = await (await app.request('/oauth/token', form({ grant_type: 'urn:workos:agent-auth:grant-type:claim', claim_token: registration.claim_token }))).json()
    const second = await type(claim_attempt)
    expect([second.status, await second.text()]).toEqual([409, expect.stringContaining('Already approved')])

    const refreshed = await (await refreshWith(app, granted.refresh_token)).json()
    const bearing = await (await bearer(app, granted.identity_assertion)).json()
    const grants = await Promise.all([granted, refreshed, bearing].map(async (one) => (await callerOf(app, one.access_token)).grant))
    expect(new Set(grants).size).toBe(1)
    await oauth.revokeGrant(grants[0])
    for (const one of [granted, refreshed, bearing]) expect((await callerWith(app, one.access_token)).status).toBe(401)
    expect((await (await refreshWith(app, refreshed.refresh_token)).json()).error).toBe('invalid_grant')
    expect((await (await bearer(app, granted.identity_assertion)).json()).error).toBe('invalid_grant')
  })

  it('tells onRevoke every way a grant ends: revoked, replayed, withdrawn, its client revoked', async () => {
    const told: unknown[] = []
    const { app, oauth } = await oauthApp(memoryOAuthStore(), {
      onRevoke: async (revoked) => void told.push(revoked),
      onGrant: async (grant) => grant.kind !== 'claim',
    })
    const grantOf = async (accessToken: string) => (await callerOf(app, accessToken)).grant as string
    const heard = () => told.splice(0)

    const byApi = await signedIn(app)
    const apiGrant = await grantOf(byApi.tokens.access_token)
    await oauth.revokeGrant(apiGrant)
    expect(heard()).toEqual([{ grant: apiGrant, reason: 'revoked' }])

    const byEndpoint = await signedIn(app)
    const endpointGrant = await grantOf(byEndpoint.tokens.access_token)
    await app.request('/oauth/revoke', form({ token: byEndpoint.tokens.refresh_token }))
    expect(heard()).toEqual([{ grant: endpointGrant, client: byEndpoint.client_id, reason: 'revoked' }])

    // A refresh token sent again, its row kept or gone
    for (const replay of [0, 1]) {
      const replayed = await signedIn(app)
      const replayedGrant = await grantOf(replayed.tokens.access_token)
      const rotated = await (await refreshWith(app, replayed.tokens.refresh_token)).json()
      if (replay) await refreshWith(app, rotated.refresh_token)
      await refreshWith(app, replay ? rotated.refresh_token : replayed.tokens.refresh_token)
      expect(heard()).toEqual([{ grant: replayedGrant, client: replayed.client_id, reason: 'replayed' }])
    }

    const code = await approvedCode(app)
    const first = await (await code.exchange()).json()
    const codeGrant = await grantOf(first.access_token)
    await code.exchange()
    expect(heard()).toEqual([{ grant: codeGrant, client: code.client_id, reason: 'replayed' }])

    // onGrant said no to a claim: its grant ends before any token
    const { registration } = await claimed(app)
    expect(heard()).toEqual([{ grant: expect.any(String), client: registration.registration_id, reason: 'withdrawn' }])

    await oauth.revokeClient(code.client_id)
    expect(heard()).toEqual([{ client: code.client_id, reason: 'client_revoked' }])
  })

  it('tells onRevoke of a code or device grant onGrant withdraws, and of an earlier refresh token revoked with no row', async () => {
    const told: unknown[] = []
    const { app } = await oauthApp(memoryOAuthStore(), { onRevoke: async (revoked) => void told.push(revoked), onGrant: async () => false })
    const code = await approvedCode(app)
    expect((await (await code.exchange()).json()).error_description).toContain('withdrawn')
    expect(told.splice(0)).toEqual([{ grant: expect.any(String), client: code.client_id, reason: 'withdrawn' }])

    const device = 'urn:ietf:params:oauth:grant-type:device_code'
    const { client_id } = await (await app.request('/oauth/register', json({ client_name: 'Terminal', grant_types: [device] }))).json()
    const { device_code, user_code } = await (await app.request('/oauth/device_authorization', form({ client_id }))).json()
    await app.request('/oauth/device', { ...form({ user_code, decision: 'allow' }), headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-test-owner': OWNER, 'sec-fetch-site': 'same-origin' } })
    expect((await (await app.request('/oauth/token', form({ grant_type: device, device_code, client_id }))).json()).error_description).toContain('withdrawn')
    expect(told.splice(0)).toEqual([{ grant: expect.any(String), client: client_id, reason: 'withdrawn' }])

    const { app: plain } = await oauthApp(memoryOAuthStore(), { onRevoke: async (revoked) => void told.push(revoked) })
    const signed = await signedIn(plain)
    const grant = (await callerOf(plain, signed.tokens.access_token)).grant
    await refreshWith(plain, signed.tokens.refresh_token)
    await plain.request('/oauth/revoke', form({ token: signed.tokens.refresh_token }))
    expect(told.splice(0)).toEqual([{ grant, client: signed.client_id, reason: 'revoked' }])
  })

  it('with the starter’s 30 seconds of grace, drops a used refresh row after it and still ends the sign-in when the token comes back', async () => {
    let at = Date.now()
    vi.useFakeTimers({ toFake: ['Date'], now: at })
    const store = memoryOAuthStore()
    const { app } = await oauthApp(store, { reuseGraceSeconds: 30 })
    const { tokens } = await signedIn(app)
    const rotated = await (await refreshWith(app, tokens.refresh_token)).json()
    // Inside the grace, a retry gets the same successor
    expect((await (await refreshWith(app, tokens.refresh_token)).json()).refresh_token).toBe(rotated.refresh_token)
    vi.setSystemTime((at += 31 * 1000))
    expect(await store.get('refresh', createHash('sha256').update(tokens.refresh_token).digest('hex'))).toBeNull()
    expect(await (await refreshWith(app, tokens.refresh_token)).json()).toMatchObject({ error: 'invalid_grant', error_description: expect.stringContaining('already used') })
    expect((await (await refreshWith(app, rotated.refresh_token)).json()).error).toBe('invalid_grant')
    expect((await callerWith(app, rotated.access_token)).status).toBe(401)
    vi.useRealTimers()
  })

  it('revokes, and answers as ever, when onRevoke throws', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { app, oauth } = await oauthApp(memoryOAuthStore(), { onRevoke: async () => { throw new Error('the log is down') } })
    const { tokens } = await signedIn(app)
    expect((await app.request('/oauth/revoke', form({ token: tokens.refresh_token }))).status).toBe(200)
    expect((await callerWith(app, tokens.access_token)).status).toBe(401)
    const other = await signedIn(app)
    await refreshWith(app, other.tokens.refresh_token)
    expect((await (await refreshWith(app, other.tokens.refresh_token)).json()).error).toBe('invalid_grant')
    await expect(oauth.revokeClient(other.client_id)).resolves.toBeUndefined()
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('onRevoke failed: the log is down'))
    errors.mockRestore()
  })

  it('uses a claimed registration’s id as the grant when it was claimed before grants', async () => {
    const store = memoryOAuthStore()
    const { app } = await oauthApp(store)
    const { registration, granted } = await claimed(app)
    const { family: _family, ...before } = (await store.get('registration', registration.registration_id))!
    await store.put('registration', registration.registration_id, before, Math.floor(Date.now() / 1000) + 3600)
    const caller = await callerOf(app, (await (await bearer(app, granted.identity_assertion)).json()).access_token)
    expect(caller).toMatchObject({ client: registration.registration_id, grant: registration.registration_id })
  })

  it('accepts an access token from before grants, known by its client', async () => {
    const store = memoryOAuthStore()
    const signingKey = await generateOAuthKey()
    const { app } = await oauthApp(store, { signingKey })
    const jti = 'jti-from-an-older-kit'
    await store.put('access', jti, { client: 'client_old' }, Math.floor(Date.now() / 1000) + 3600)
    const old = await new SignJWT({ sub: OWNER, client_id: 'client_old', name: 'Old', scope: 'read', jti })
      .setProtectedHeader({ alg: 'ES256' }).setIssuer(ORIGIN).setIssuedAt().setExpirationTime('1h').sign(await importJWK(JSON.parse(signingKey), 'ES256'))
    const caller = await callerOf(app, old)
    expect(caller).toMatchObject({ kind: 'agent', name: 'Old', client: 'client_old', scopes: ['read'] })
    expect(caller.grant).toBeUndefined()
  })

  it('still works on a store without take and markUsed, one request at a time', async () => {
    const { app } = await oauthApp(memoryStore())
    const { exchange } = await approvedCode(app)
    const tokens = await (await exchange()).json()
    expect((await callerWith(app, tokens.access_token)).status).toBe(200)
    expect((await exchange()).status).toBe(400)
    expect((await callerWith(app, tokens.access_token)).status).toBe(401)
    const { tokens: fresh } = await signedIn(app)
    const rotated = await (await refreshWith(app, fresh.refresh_token)).json()
    expect((await callerWith(app, rotated.access_token)).status).toBe(200)
    expect((await (await refreshWith(app, fresh.refresh_token)).json()).error).toBe('invalid_grant')
    expect((await callerWith(app, rotated.access_token)).status).toBe(401)

    const { registration, granted } = await claimed(app)
    expect(granted.access_token).toBeTruthy()
    const claimPoll = () => app.request('/oauth/token', form({ grant_type: 'urn:workos:agent-auth:grant-type:claim', claim_token: registration.claim_token }))
    expect((await (await claimPoll()).json()).error).toBe('expired_token')

    const device = 'urn:ietf:params:oauth:grant-type:device_code'
    const { client_id } = await (await app.request('/oauth/register', json({ client_name: 'Terminal', grant_types: [device] }))).json()
    const { device_code, user_code } = await (await app.request('/oauth/device_authorization', form({ client_id }))).json()
    await app.request('/oauth/device', { ...form({ user_code, decision: 'allow' }), headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-test-owner': OWNER, 'sec-fetch-site': 'same-origin' } })
    const devicePoll = () => app.request('/oauth/token', form({ grant_type: device, device_code, client_id }))
    expect((await (await devicePoll()).json()).access_token).toBeTruthy()
    expect((await (await devicePoll()).json()).error).toBe('invalid_grant')
  })
})

describe('OAuth audiences: each token bound to the resource it was asked for (RFC 8707, RFC 9728)', () => {
  const ALPHA = `${ORIGIN}/s/alpha/mcp`
  const BETA = `${ORIGIN}/s/beta/mcp`

  /** An app with one MCP resource per space (`/s/<name>/mcp`), the oauth README's example as written; a test header stands in for how the app knows which resource an in-process call serves (`spaceOf`), which a real app makes something no client can set. */
  const spacesApi = async () => {
    const spaceOf = (c: Context) => c.req.header('x-test-resource')
    const SPACE = /^\/s\/[a-z0-9-]+\/mcp/
    const resourceOf = (c: Context) =>
      oauth.rootOf(c) + (SPACE.exec(c.req.path)?.[0] ?? (c.req.path === oauth.mcpPath || c.req.path.startsWith(oauth.mcpPath + '/') ? oauth.mcpPath : ''))
    const oauth = createOAuth({
      name: 'Sample',
      signingKey: await generateOAuthKey(),
      store: memoryOAuthStore(),
      owner: async (c) => c.req.header('x-test-owner') ?? null,
      owners: [OWNER],
      // A pure check of the path: the kit has checked the origin, and the metadata path asks it too
      resources: (path) => /^\/s\/[a-z0-9-]+\/mcp$/.test(path),
      resourceOf,                                                  // where a 401 points (RFC 9728 §3.3)
      accepts: async (caller, c) => {
        // The path decides at an MCP address, a space's or mcpPath. Elsewhere, as in a tool's in-process /api call, the
        // path names none: only then does the app read the space the call carries (`spaceOf`)
        const root = oauth.rootOf(c)
        const here = resourceOf(c) === root ? (spaceOf(c) ?? root) : resourceOf(c)
        // An aud-less, root or mcpPath token works everywhere, as with the default
        return !caller.resource || caller.resource === root || caller.resource === root + oauth.mcpPath || caller.resource === here || `This token is for ${caller.resource}, not ${here}: connect again there.`
      },
    })
    const app = createAgentApi({ title: 'Sample', version: '1.0.0', description: 'A sample.', tags: [], auth: { realm: 'sample', keys: parseApiKeys('') }, oauth })
    app.get('/api/v1/things', (c) => c.json({ caller: c.get('caller' as never) }))
    app.post('/s/:name/mcp', async (c) => {
      // A tool calling the API in-process with the same bearer
      const inner = await app.request('/api/v1/things', { headers: { authorization: c.req.header('authorization') ?? '', 'x-test-resource': resourceOf(c) } })
      return c.json({ api: inner.status })
    })
    // The single MCP calls the API in-process too, carrying no space
    app.post('/mcp', async (c) => c.json({ api: (await app.request('/api/v1/things', { headers: { authorization: c.req.header('authorization') ?? '' } })).status }))
    return { app, oauth }
  }
  type App = Awaited<ReturnType<typeof oauthApp>>['app']
  const authorizeWith = async (app: App, resources: string[]) => {
    const { client_id } = await (await app.request('/oauth/register', json({ client_name: 'Sample', redirect_uris: ['http://localhost:7777/cb'] }))).json()
    const query = new URLSearchParams({ response_type: 'code', client_id, redirect_uri: 'http://localhost:7777/cb', code_challenge: 'x'.repeat(43), code_challenge_method: 'S256' })
    for (const resource of resources) query.append('resource', resource)
    return app.request(`/oauth/authorize?${query}`, { headers: { 'x-test-owner': OWNER } })
  }
  const refusedAtAuthorize = async (app: App, resource: string) => {
    const page = await authorizeWith(app, [resource])
    expect([page.status, page.headers.get('location')], resource).toEqual([400, null])
    expect(await page.text(), resource).toContain('invalid_target')
  }
  const audienceFor = async (app: App, resource: string) => audOf((await (await (await approvedCode(app, { resource })).exchange({ resource })).json()).access_token)

  it('lets a token asked for one resource work there, in-process calls included, and nowhere else', async () => {
    const { app } = await spacesApi()
    const { exchange } = await approvedCode(app, { resource: ALPHA })
    const tokens = await (await exchange({ resource: ALPHA })).json()
    expect(audOf(tokens.access_token)).toBe(ALPHA)
    const auth = { authorization: `Bearer ${tokens.access_token}` }
    const here = await app.request('/s/alpha/mcp', { method: 'POST', headers: auth })
    expect([here.status, await here.json()]).toEqual([200, { api: 200 }])
    const there = await app.request('/s/beta/mcp', { method: 'POST', headers: auth })
    expect(there.status).toBe(401)
    expect(there.headers.get('www-authenticate')).toContain('error="invalid_token"')
    expect(there.headers.get('www-authenticate')).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/s/beta/mcp"`)
    expect((await there.json()).detail).toContain(`This token is for ${ALPHA}`)
    expect((await app.request('/api/v1/things', { headers: auth })).status).toBe(401)
    // A root token is the app's to accept in every space
    const { tokens: root } = await signedIn(app)
    expect(audOf(root.access_token)).toBe(ORIGIN)
    expect(await (await app.request('/s/beta/mcp', { method: 'POST', headers: { authorization: `Bearer ${root.access_token}` } })).json()).toEqual({ api: 200 })
  })

  it('lets a read token POST to every space’s MCP when auth.relay names them with a pattern', async () => {
    const withRelay = async (relay?: string[]) => {
      const oauth = createOAuth({ name: 'Sample', signingKey: await generateOAuthKey(), store: memoryOAuthStore(), owner: async (c) => c.req.header('x-test-owner') ?? null, owners: [OWNER], resources: (path) => /^\/s\/[a-z]+\/mcp(\/x)?$/.test(path), resourceOf: (c) => `${originOf(c)}${c.req.path}` })
      const app = createAgentApi({ title: 'Sample', version: '1.0.0', description: 'A sample.', tags: [], auth: { realm: 'sample', keys: parseApiKeys(''), ...(relay ? { relay } : {}) }, oauth })
      app.post('/s/:name/mcp', (c) => c.json({ ok: true }))
      app.post('/s/:name/mcp/x', (c) => c.json({ ok: true }))
      const post = async (path: string) => {
        const { exchange } = await approvedCode(app, { resource: `${ORIGIN}${path}`, scope: 'read' })
        return (await app.request(path, { method: 'POST', headers: { authorization: `Bearer ${(await (await exchange()).json()).access_token}` } })).status
      }
      return post
    }
    const relayed = await withRelay(['/s/*/mcp'])
    expect(await relayed('/s/alpha/mcp')).toBe(200)
    // A star inside a pattern is one path segment
    expect(await relayed('/s/alpha/mcp/x')).toBe(403)
    expect(await (await withRelay())('/s/alpha/mcp')).toBe(403)
  })

  it('reads a star inside a pattern as one path segment, and the old forms as before', () => {
    expect(matches('/s/alpha/mcp', '/s/*/mcp')).toBe(true)
    for (const path of ['/s/alpha/mcp/x', '/s//mcp', '/s/a/b/mcp', '/s/alpha/mcpx']) expect(matches(path, '/s/*/mcp'), path).toBe(false)
    expect(matches('/s/alpha/mcp/x', '/s/*/mcp/*')).toBe(true)
    expect(matches('/s/a.b/mcp', '/s/*/mcp')).toBe(true)
    expect(matches('/s/alpha/mcp', '/s/*.b/mcp')).toBe(false)
    expect([matches('/oauth/token', '/oauth/*'), matches('/oauth', '/oauth/*'), matches('/mcp/server-card', '*/server-card'), matches('/llms.txt', '/llms.txt'), matches('/llms.txt', '/llms.txt/')]).toEqual([true, false, true, true, false])
  })

  it('lets the path decide the space when it names one, so a client setting the in-process carrier gets nothing', async () => {
    const { app } = await spacesApi()
    const { exchange } = await approvedCode(app, { resource: ALPHA })
    const auth = { authorization: `Bearer ${(await (await exchange()).json()).access_token}` }
    const forged = await app.request('/s/beta/mcp', { method: 'POST', headers: { ...auth, 'x-test-resource': ALPHA } })
    expect(forged.status).toBe(401)
    expect((await forged.json()).detail).toContain(`not ${BETA}`)
  })

  it('with spaces, takes a token asked for /mcp at /mcp, its in-process /api call included, and everywhere else on the origin', async () => {
    const { app } = await spacesApi()
    const { exchange } = await approvedCode(app, { resource: `${ORIGIN}/mcp` })
    const auth = { authorization: `Bearer ${(await (await exchange({ resource: `${ORIGIN}/mcp` })).json()).access_token}` }
    const here = await app.request('/mcp', { method: 'POST', headers: auth })
    expect([here.status, await here.json()]).toEqual([200, { api: 200 }])
    expect((await app.request('/api/v1/things', { headers: auth })).status).toBe(200)
    expect(await (await app.request('/s/alpha/mcp', { method: 'POST', headers: auth })).json()).toEqual({ api: 200 })
    // The /mcp path outranks the carrier: a space's token is refused there, pointed at /mcp's metadata
    const { exchange: alpha } = await approvedCode(app, { resource: ALPHA })
    const refused = await app.request('/mcp', { method: 'POST', headers: { authorization: `Bearer ${(await (await alpha()).json()).access_token}`, 'x-test-resource': ALPHA } })
    expect(refused.status).toBe(401)
    expect(refused.headers.get('www-authenticate')).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`)
  })

  it('with resources and no accepts, takes a token at its own resource and refuses it at another and at /api, in-process calls included', async () => {
    const resourceOf = (c: Context) => `${originOf(c)}${/^\/s\/[a-z]+\/mcp/.exec(c.req.path)?.[0] ?? (c.req.path === '/mcp' || c.req.path.startsWith('/mcp/') ? '/mcp' : '')}`
    const { app } = await oauthApp(memoryOAuthStore(), { resources: (path) => /^\/s\/[a-z]+\/mcp$/.test(path), resourceOf })
    app.post('/s/:name/mcp', async (c) => c.json({ api: (await app.request('/api/v1/things', { headers: { authorization: c.req.header('authorization') ?? '' } })).status }))
    const { exchange } = await approvedCode(app, { resource: ALPHA })
    const auth = { authorization: `Bearer ${(await (await exchange()).json()).access_token}` }
    const here = await app.request('/s/alpha/mcp', { method: 'POST', headers: auth })
    // The in-process /api call has lost the space's path: only the app's own accepts can let it in
    expect([here.status, await here.json()]).toEqual([200, { api: 401 }])
    for (const [path, method] of [['/s/beta/mcp', 'POST'], ['/api/v1/things', 'GET'], ['/mcp', 'POST']] as const) {
      const refused = await app.request(path, { method, headers: auth })
      expect([refused.status, refused.headers.get('www-authenticate')], path).toEqual([401, expect.stringContaining('error="invalid_token"')])
    }
    // The default still takes a root token at every resource
    const { tokens: root } = await signedIn(app)
    expect((await app.request('/s/beta/mcp', { method: 'POST', headers: { authorization: `Bearer ${root.access_token}` } })).status).toBe(200)
    // And an mcpPath token, which in-process calls carry to the whole origin
    const { tokens: mcp } = await signedIn(app, { resource: `${ORIGIN}/mcp` })
    expect(audOf(mcp.access_token)).toBe(`${ORIGIN}/mcp`)
    expect(await (await app.request('/s/beta/mcp', { method: 'POST', headers: { authorization: `Bearer ${mcp.access_token}` } })).json()).toEqual({ api: 200 })
  })

  it('never widens a token to the root for a forwarded host with a path in it, on refresh, issuing or use', async () => {
    const resourceOf = (c: Context) => `${originOf(c)}${/^\/s\/[a-z]+\/mcp/.exec(c.req.path)?.[0] ?? ''}`
    const { app } = await oauthApp(memoryOAuthStore(), { resources: (path) => /^\/s\/[a-z]+\/mcp$/.test(path), resourceOf })
    app.post('/s/:name/mcp', (c) => c.json({ ok: true }))
    const refusedElsewhere = async (accessToken: string, headers: Record<string, string>) => {
      for (const [path, method] of [['/s/beta/mcp', 'POST'], ['/api/v1/things', 'GET'], ['/mcp', 'POST']] as const)
        expect((await app.request(path, { method, headers: { ...headers, authorization: `Bearer ${accessToken}` } })).status, `${path} ${JSON.stringify(headers)}`).toBe(401)
    }
    const { tokens } = await signedIn(app, { resource: ALPHA })
    let refreshToken = tokens.refresh_token
    // Each forged host, if taken, makes the root `http://localhost/s/alpha`, and ALPHA its root + mcpPath
    for (const host of ['localhost/s/alpha', 'localhost/s/alpha?', 'localhost/s/alpha#', 'x@localhost/s/alpha', 'localhost\\s\\alpha']) {
      const forged = { 'x-forwarded-host': host }
      const refreshed = await app.request('/oauth/token', { ...form({ grant_type: 'refresh_token', refresh_token: refreshToken }), headers: { 'content-type': 'application/x-www-form-urlencoded', ...forged } })
      const next = (await refreshed.json()) as { access_token: string; refresh_token: string }
      refreshToken = next.refresh_token
      expect([decodeJwt(next.access_token).iss, audOf(next.access_token)], host).toEqual([ORIGIN, ALPHA])
      await refusedElsewhere(next.access_token, forged)
      expect((await app.request('/s/alpha/mcp', { method: 'POST', headers: { ...forged, authorization: `Bearer ${next.access_token}` } })).status, host).toBe(200)
      // Issued under the forged host from the start: the resource it asks for stays one space's, and the forged root is no resource
      const query = new URLSearchParams({ response_type: 'code', client_id: await registered(app), redirect_uri: 'http://localhost:7777/cb', code_challenge: createHash('sha256').update('v'.repeat(43)).digest('base64url'), code_challenge_method: 'S256', resource: ALPHA })
      const approved = await approveSignIn(app, query, { headers: { 'x-test-owner': OWNER, ...forged } })
      const code = new URL(approved.headers.get('location')!).searchParams.get('code')!
      const exchanged = await app.request('/oauth/token', { ...form({ grant_type: 'authorization_code', code, client_id: query.get('client_id')!, code_verifier: 'v'.repeat(43) }), headers: { 'content-type': 'application/x-www-form-urlencoded', ...forged } })
      const issued = ((await exchanged.json()) as { access_token: string }).access_token
      expect([decodeJwt(issued).iss, audOf(issued)], host).toEqual([ORIGIN, ALPHA])
      await refusedElsewhere(issued, forged)
      const asked = await app.request(`/oauth/authorize?${new URLSearchParams({ ...Object.fromEntries(query), resource: `${ORIGIN}/s/alpha` })}`, { headers: { 'x-test-owner': OWNER, ...forged } })
      expect(asked.status, host).toBe(400)
    }
  })

  it('refuses a resource the server does not issue for with invalid_target: a page at authorize, JSON at the token endpoints', async () => {
    const { app } = await spacesApi()
    await refusedAtAuthorize(app, `${ORIGIN}/s/alpha/files`)
    const { exchange } = await approvedCode(app, { resource: ALPHA })
    const other = await exchange({ resource: BETA })
    expect([other.status, (await other.json()).error]).toEqual([400, 'invalid_target'])
    // Refused before anything is written: the code still works for its own resource
    expect(audOf((await (await exchange({ resource: ALPHA })).json()).access_token)).toBe(ALPHA)
    const device = 'urn:ietf:params:oauth:grant-type:device_code'
    const { client_id } = await (await app.request('/oauth/register', json({ client_name: 'Terminal', grant_types: [device] }))).json()
    const started = await app.request('/oauth/device_authorization', form({ client_id, resource: `${ORIGIN}/s/alpha/files` }))
    expect([started.status, (await started.json()).error]).toEqual([400, 'invalid_target'])
  })

  it('with resources set, refuses a resource on another origin whatever resources says; without it, gives the root', async () => {
    const { app } = await oauthApp(memoryOAuthStore(), { resources: () => true })
    const elsewhere = ['https://example.test/s/alpha/mcp', 'http://localhost.example.test/mcp', 'http://localhost:8080/mcp', 'https://localhost/mcp']
    for (const resource of elsewhere) await refusedAtAuthorize(app, resource)
    const { app: plain } = await oauthApp(memoryOAuthStore())
    for (const resource of elsewhere) expect(await audienceFor(plain, resource), resource).toBe(ORIGIN)
  })

  it('refuses a resource with a query, a user part, a fragment, dot segments or encoded dots, or one that is not an http URL', async () => {
    const malformed = [`${ALPHA}?x=1`, `${ALPHA}?`, `${ALPHA}#top`, `${ALPHA}#`, 'http://someone@localhost/s/alpha/mcp', 'http://:secret@localhost/s/alpha/mcp', `${ORIGIN}/s/beta/../alpha/mcp`,
      `${ORIGIN}/s/beta/%2e%2e/alpha/mcp`, `${ORIGIN}/s/alpha/%2E/mcp`, `${ORIGIN}/s/al%2epha/mcp`, `${ORIGIN}\\s\\alpha\\mcp`, '/s/alpha/mcp', 'ftp://localhost/s/alpha/mcp', '']
    const { app } = await oauthApp(memoryOAuthStore(), { resources: () => true })
    for (const resource of malformed) await refusedAtAuthorize(app, resource)
    // Without resources nothing is refused: the grant gets the root, as a client that asks for nothing does
    const { app: plain } = await oauthApp(memoryOAuthStore())
    for (const resource of malformed) expect(await audienceFor(plain, resource), resource).toBe(ORIGIN)
  })

  it('reads an upper-case scheme or host, a default port and a trailing slash as the same resource, never a path in another case', async () => {
    const { app } = await oauthApp(memoryOAuthStore())
    for (const resource of ['HTTP://LOCALHOST/mcp/', 'http://localhost:80/mcp', 'http://Localhost/mcp']) expect(await audienceFor(app, resource), resource).toBe(`${ORIGIN}/mcp`)
    expect(await audienceFor(app, 'http://localhost/')).toBe(ORIGIN)
    const { exchange } = await approvedCode(app, { resource: `${ORIGIN}/mcp` })
    expect((await (await exchange({ resource: `${ORIGIN}/MCP` })).json()).error).toBe('invalid_target')
  })

  it('without resources, gives a resource the app does not describe the root, which works as before', async () => {
    const { app } = await sampleApi()
    const { exchange } = await approvedCode(app, { resource: ALPHA })
    const tokens = await (await exchange({ resource: ALPHA })).json()
    expect(audOf(tokens.access_token)).toBe(ORIGIN)
    for (const [path, method] of [['/api/v1/things', 'GET'], ['/api/v1/things', 'POST'], ['/mcp', 'POST']] as const)
      expect((await app.request(path, { method, headers: { authorization: `Bearer ${tokens.access_token}` } })).status, path).toBeLessThan(300)
  })

  it('refuses a resource at the token endpoint other than the code’s, and a code bound to one needs it sent no more', async () => {
    const { app } = await sampleApi()
    const { exchange } = await approvedCode(app, { resource: `${ORIGIN}/mcp` })
    expect((await (await exchange({ resource: ORIGIN })).json()).error).toBe('invalid_target')
    expect(audOf((await (await exchange()).json()).access_token)).toBe(`${ORIGIN}/mcp`)
  })

  it('refuses more than one resource at authorize', async () => {
    const { app } = await sampleApi()
    const page = await authorizeWith(app, [ORIGIN, `${ORIGIN}/mcp`])
    expect([page.status, await page.text()]).toEqual([400, expect.stringContaining('Send one resource')])
  })

  it('refuses more than one resource, or one not sent as a string, at device_authorization and the token endpoint, before anything is written', async () => {
    const { app } = await sampleApi()
    const twice = (path: string, fields: Record<string, string>) =>
      app.request(path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `${new URLSearchParams(fields)}&resource=${encodeURIComponent(ORIGIN)}&resource=${encodeURIComponent(`${ORIGIN}/mcp`)}` })
    const refused = async (answer: Response) => [answer.status, (await answer.json()).error]
    const device = 'urn:ietf:params:oauth:grant-type:device_code'
    const { client_id: deviceClient } = await (await app.request('/oauth/register', json({ client_name: 'Terminal', grant_types: [device] }))).json()
    expect(await refused(await twice('/oauth/device_authorization', { client_id: deviceClient }))).toEqual([400, 'invalid_target'])
    expect(await refused(await app.request('/oauth/device_authorization', json({ client_id: deviceClient, resource: [`${ORIGIN}/mcp`] })))).toEqual([400, 'invalid_target'])
    const { client_id, verifier, code, exchange } = await approvedCode(app, { resource: `${ORIGIN}/mcp` })
    const fields = { grant_type: 'authorization_code', code, client_id, code_verifier: verifier }
    expect(await refused(await twice('/oauth/token', fields))).toEqual([400, 'invalid_target'])
    expect(await refused(await app.request('/oauth/token', json({ ...fields, resource: [`${ORIGIN}/mcp`] })))).toEqual([400, 'invalid_target'])
    // The code was not spent by either refusal
    const tokens = await (await exchange({ resource: `${ORIGIN}/mcp` })).json()
    expect(audOf(tokens.access_token)).toBe(`${ORIGIN}/mcp`)
    expect(await refused(await twice('/oauth/token', { grant_type: 'refresh_token', refresh_token: tokens.refresh_token }))).toEqual([400, 'invalid_target'])
    expect(await refused(await app.request('/oauth/token', json({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, resource: [`${ORIGIN}/mcp`] })))).toEqual([400, 'invalid_target'])
    expect(audOf((await (await refreshWith(app, tokens.refresh_token, `${ORIGIN}/mcp`)).json()).access_token)).toBe(`${ORIGIN}/mcp`)
  })

  it('binds a device grant to the resource asked for at device_authorization', async () => {
    const { app } = await sampleApi()
    const device = 'urn:ietf:params:oauth:grant-type:device_code'
    const { client_id } = await (await app.request('/oauth/register', json({ client_name: 'Terminal', grant_types: [device] }))).json()
    const { device_code, user_code } = await (await app.request('/oauth/device_authorization', form({ client_id, resource: `${ORIGIN}/mcp` }))).json()
    await app.request('/oauth/device', { ...form({ user_code, decision: 'allow' }), headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-test-owner': OWNER, 'sec-fetch-site': 'same-origin' } })
    const poll = (resource?: string) => app.request('/oauth/token', form({ grant_type: device, device_code, client_id, ...(resource ? { resource } : {}) }))
    expect((await (await poll(ORIGIN)).json()).error).toBe('invalid_target')
    const tokens = await (await poll(`${ORIGIN}/mcp`)).json()
    expect(audOf(tokens.access_token)).toBe(`${ORIGIN}/mcp`)
    expect(audOf((await (await refreshWith(app, tokens.refresh_token)).json()).access_token)).toBe(`${ORIGIN}/mcp`)
  })

  it('binds a claimed agent to the root across its claim, refresh and jwt-bearer tokens, and leaves one claimed before audiences aud-less', async () => {
    const store = memoryOAuthStore()
    const { app } = await oauthApp(store)
    const claim = async () => {
      const registration = await (await app.request('/agent/identity', json({ type: 'service_auth', login_hint: OWNER, client_name: 'Night shift' }))).json()
      const claim_attempt_token = new URL(registration.claim.verification_uri).searchParams.get('claim_attempt_token')!
      await app.request('/oauth/claim', { ...form({ claim_attempt_token, user_code: registration.claim.user_code }), headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-test-owner': OWNER, 'sec-fetch-site': 'same-origin' } })
      return registration
    }
    const tokensOf = async (registration: { claim_token: string }) => {
      const granted = await (await app.request('/oauth/token', form({ grant_type: 'urn:workos:agent-auth:grant-type:claim', claim_token: registration.claim_token }))).json()
      const refreshed = await (await refreshWith(app, granted.refresh_token, `${ORIGIN}/mcp`)).json()
      const bearing = await (await app.request('/oauth/token', form({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: granted.identity_assertion }))).json()
      return [granted, refreshed, bearing].map((one) => audOf(one.access_token))
    }
    expect(await tokensOf(await claim())).toEqual([ORIGIN, ORIGIN, ORIGIN])
    // Two resources: refused for a registration bound to the root, before its claim token is taken; ignored for one from before audiences
    const CLAIM = 'urn:workos:agent-auth:grant-type:claim'
    const bound = await claim()
    expect((await (await app.request('/oauth/token', formWithTwoResources({ grant_type: CLAIM, claim_token: bound.claim_token }))).json()).error).toBe('invalid_target')
    const boundTokens = await (await app.request('/oauth/token', form({ grant_type: CLAIM, claim_token: bound.claim_token }))).json()
    expect(audOf(boundTokens.access_token)).toBe(ORIGIN)
    expect((await (await app.request('/oauth/token', formWithTwoResources({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: boundTokens.identity_assertion }))).json()).error).toBe('invalid_target')
    const unbound = await claim()
    const { audience: _bound, ...unboundRow } = (await store.get('registration', unbound.registration_id))!
    await store.put('registration', unbound.registration_id, unboundRow, Math.floor(Date.now() / 1000) + 3600)
    const claimedTwice = await (await app.request('/oauth/token', formWithTwoResources({ grant_type: CLAIM, claim_token: unbound.claim_token }))).json()
    const bearingTwice = await (await app.request('/oauth/token', formWithTwoResources({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: claimedTwice.identity_assertion }))).json()
    expect([claimedTwice.error, bearingTwice.error]).toEqual([undefined, undefined])
    expect([audOf(claimedTwice.access_token), audOf(bearingTwice.access_token)]).toEqual([undefined, undefined])
    const before = await claim()
    const { audience: _audience, ...row } = (await store.get('registration', before.registration_id))!
    await store.put('registration', before.registration_id, row, Math.floor(Date.now() / 1000) + 3600)
    expect(await tokensOf(before)).toEqual([undefined, undefined, undefined])
    // Registered before audiences and claimed after: its grant was made at registration, so it stays aud-less too
    const registered = await (await app.request('/agent/identity', json({ type: 'service_auth', login_hint: OWNER, client_name: 'Late shift' }))).json()
    const { audience: _unclaimed, ...unclaimed } = (await store.get('registration', registered.registration_id))!
    await store.put('registration', registered.registration_id, unclaimed, Math.floor(Date.now() / 1000) + 3600)
    const claim_attempt_token = new URL(registered.claim.verification_uri).searchParams.get('claim_attempt_token')!
    await app.request('/oauth/claim', { ...form({ claim_attempt_token, user_code: registered.claim.user_code }), headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-test-owner': OWNER, 'sec-fetch-site': 'same-origin' } })
    expect(await tokensOf(registered)).toEqual([undefined, undefined, undefined])
  })

  it('refuses a token for another resource under the default accepts, and takes one without aud or for the origin or MCP', async () => {
    const store = memoryOAuthStore()
    const signingKey = await generateOAuthKey()
    const { app } = await oauthApp(store, { signingKey })
    const tokenFor = async (aud?: string) => {
      const jti = `jti-${randomBytes(6).toString('hex')}`
      await store.put('access', jti, { client: 'client_one' }, Math.floor(Date.now() / 1000) + 3600)
      return new SignJWT({ sub: OWNER, client_id: 'client_one', name: 'One', scope: 'read', jti, ...(aud ? { aud } : {}) })
        .setProtectedHeader({ alg: 'ES256' }).setIssuer(ORIGIN).setIssuedAt().setExpirationTime('1h').sign(await importJWK(JSON.parse(signingKey), 'ES256'))
    }
    for (const aud of [undefined, ORIGIN, `${ORIGIN}/mcp`]) expect((await callerWith(app, await tokenFor(aud))).status, aud).toBe(200)
    const elsewhere = await callerWith(app, await tokenFor(ALPHA))
    expect(elsewhere.status).toBe(401)
    expect(elsewhere.headers.get('www-authenticate')).toContain('error="invalid_token"')
    expect((await elsewhere.json()).detail).toContain(ALPHA)
  })

  it('says an app’s refusal in the problem, and only its printable ASCII in the header', async () => {
    const sentence = 'This token isn’t for here.\r\nConnect again.'
    const { app } = await oauthApp(memoryOAuthStore(), { accepts: async () => sentence })
    const { tokens } = await signedIn(app)
    const refused = await callerWith(app, tokens.access_token)
    expect(refused.status).toBe(401)
    expect((await refused.json()).detail).toBe(sentence)
    expect(refused.headers.get('www-authenticate')).toContain('error_description="This token isnt for here.Connect again."')
  })

  it('points the 401 at a path-scoped MCP at that path’s metadata, whose resource is the URL asked (RFC 9728 §3.3)', async () => {
    const { app } = await spacesApi()
    const pointer = /resource_metadata="([^"]+)"/.exec((await app.request('/s/alpha/mcp', { method: 'POST' })).headers.get('www-authenticate')!)![1]!
    expect(pointer).toBe(`${ORIGIN}/.well-known/oauth-protected-resource/s/alpha/mcp`)
    expect((await (await app.request(new URL(pointer).pathname)).json()).resource).toBe(ALPHA)
  })

  it('serves metadata for a resource that cannot be granted only when resources is not set', async () => {
    const { app } = await spacesApi()
    expect((await app.request('/.well-known/oauth-protected-resource/s/alpha/files')).status).toBe(404)
    expect((await app.request('/.well-known/oauth-protected-resource/s/alpha/mcp/..')).status).toBe(404)
    for (const path of ['', '/mcp', '/s/alpha/mcp']) expect((await app.request(`/.well-known/oauth-protected-resource${path}`)).status, path).toBe(200)
    const { app: plain } = await sampleApi()
    expect((await (await plain.request('/.well-known/oauth-protected-resource/s/alpha/files')).json()).resource).toBe(`${ORIGIN}/s/alpha/files`)
  })
})

describe('OAuth approvals: the app decides who approves a sign-in', () => {
  type App = Awaited<ReturnType<typeof oauthApp>>['app']
  afterEach(() => vi.useRealTimers())
  const exchangeAt = (app: App, location: string | null, client_id: string, extra: Record<string, string> = {}) =>
    app.request('/oauth/token', form({ grant_type: 'authorization_code', code: new URL(location!).searchParams.get('code')!, client_id, code_verifier: 'v'.repeat(43), ...extra }))
  const cookieOf = (answer: Response) => answer.headers.getSetCookie().find((line) => /^(__Host-)?oauth_ticket=/.test(line))

  it('runs the oauth README’s invite example as written', async () => {
    const escape = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)
    const signingKey = await generateOAuthKey()
    const store = memoryOAuthStore()
    const owner = async (c: Context) => c.req.header('x-test-owner') ?? null

    // The invites the owner made, each for one person (an app keeps them in its database)
    const INVITES = new Map([['garden-42', 'owner@example.test']])
    const invitePage = (ask: SignInAsk, note = '') => `<!doctype html><meta name="referrer" content="same-origin"><title>Join Sample</title>
<p>${escape(ask.client.name)} asks to use Sample (${escape(ask.resource)}) and returns to ${ask.onThisComputer ? 'an app on this computer' : escape(ask.redirectHost)}. ${note}</p>
<form method="post" action="/join"><input type="hidden" name="ticket" value="${ask.ticket}"><input name="invite" aria-label="Invite code"><button>Join</button></form>`

    const oauth = createOAuth({
      name: 'Sample', signingKey, store, owner,
      approve: async (c, ask) => c.html(invitePage(ask)),                                          // every sign-in starts at the app's page
      onGrant: async (grant) => grant.kind !== 'code' || INVITES.delete(grant.data?.invite ?? ''),  // spent with the first token
    })
    const app = createAgentApi({ title: 'Sample', version: '1.0.0', description: 'A sample.', tags: [], auth: { realm: 'sample', keys: parseApiKeys(''), open: ['/join'] }, oauth })
    app.post('/join', async (c) => {
      const body = await c.req.parseBody()
      const ticket = String(body.ticket ?? '')
      const ask = await oauth.ticketOf(c, ticket)
      if (!ask) return c.html((await oauth.answeredOf(c, ticket)) === 'approved' ? '<p>Already approved: return to your app.</p>' : '<p>This sign-in expired: start again from your app.</p>', 400)
      const holder = INVITES.get(String(body.invite ?? ''))
      if (!holder) return c.html(invitePage(ask, 'That invite code is not one of ours.'), 400)
      return oauth.complete(c, ask.ticket, { approver: holder, scopes: ['read'], data: { invite: String(body.invite) } })
    })

    app.get('/api/v1/things', (c) => c.json({ caller: c.get('caller' as never) }))
    const client_id = await registered(app)
    const browser = browserOf(app)
    const page = await browser.request(`/oauth/authorize?${authorizeQuery(client_id, { resource: `${ORIGIN}/mcp` })}`)
    const html = await page.text()
    expect(html).toContain(`Sample asks to use Sample (${ORIGIN}/mcp) and returns to an app on this computer.`)
    expect(html).toContain('<meta name="referrer" content="same-origin">')
    expect((await browser.post('/join', { ticket: ticketIn(html), invite: 'garden-1' })).status).toBe(400)
    const joined = await browser.post('/join', { ticket: ticketIn(html), invite: 'garden-42' })
    // Posted again from this browser (a double click, a tab brought back): it went through; from another, it expired
    const again = await browser.post('/join', { ticket: ticketIn(html), invite: 'garden-42' })
    expect([again.status, again.headers.get('location'), await again.text()]).toEqual([400, null, expect.stringContaining('Already approved')])
    expect(await (await browserOf(app).post('/join', { ticket: ticketIn(html), invite: 'garden-42' })).text()).toContain('This sign-in expired')
    const tokens = await (await exchangeAt(app, joined.headers.get('location'), client_id)).json()
    expect(tokens.scope).toBe('read')
    expect((await (await callerWith(app, tokens.access_token)).json()).caller).toMatchObject({ owner: OWNER, client: client_id, scopes: ['read'], resource: `${ORIGIN}/mcp` })
    // Spent: the same invite opens nothing a second time
    const second = ticketIn(await (await browser.request(`/oauth/authorize?${authorizeQuery(client_id)}`)).text())
    expect((await browser.post('/join', { ticket: second, invite: 'garden-42' })).status).toBe(400)
  })

  it('lets an app approve at its own page, and the client gets a code with state and iss', async () => {
    const { app, heard, asks } = await joinApp(memoryOAuthStore())
    const client_id = await registered(app, 'Sample client', 'https://client.example.test/callback')
    const browser = browserOf(app, { referer: 'https://client.example.test/settings', 'sec-fetch-site': 'cross-site' })
    const query = authorizeQuery(client_id, { redirect_uri: 'https://client.example.test/callback', resource: `${ORIGIN}/mcp`, scope: 'read write', state: 'abc' })
    const page = await browser.request(`/oauth/authorize?${query}`)
    expect([page.status, page.headers.get('location')]).toEqual([200, null])
    expect(cookieOf(page)).toMatch(/^oauth_ticket=[\w-]{32,};/)
    expect(asks).toEqual([{
      ticket: ticketIn(await page.text()),
      client: { id: client_id, name: 'Sample client', redirectUris: ['https://client.example.test/callback'] },
      redirectUri: 'https://client.example.test/callback',
      redirectHost: 'client.example.test',
      onThisComputer: false,
      scopes: ['read', 'write'],
      resource: `${ORIGIN}/mcp`,
      named: true,
      expiresAt: expect.any(Number),
      state: 'abc',
      arrival: { site: 'cross-site', referrerOrigin: 'https://client.example.test' },
    }])
    const done = await browser.post('/join', { ticket: asks[0]!.ticket, invite: 'garden-42' })
    expect(done.status).toBe(302)
    const back = new URL(done.headers.get('location')!)
    expect([back.origin + back.pathname, back.searchParams.get('state'), back.searchParams.get('iss')]).toEqual(['https://client.example.test/callback', 'abc', ORIGIN])
    const tokens = await (await exchangeAt(app, done.headers.get('location'), client_id, { redirect_uri: 'https://client.example.test/callback' })).json()
    const caller = (await (await callerWith(app, tokens.access_token)).json()).caller
    expect(caller).toMatchObject({ owner: OWNER, client: client_id, scopes: ['read', 'write'], resource: `${ORIGIN}/mcp` })
    expect(heard).toEqual([{ kind: 'code', grant: caller.grant, client: { id: client_id, name: 'Sample client' }, approver: OWNER, scopes: ['read', 'write'], resource: `${ORIGIN}/mcp`, data: { invite: 'garden-42' } }])
    // Refresh never asks onGrant again
    expect((await refreshWith(app, tokens.refresh_token)).status).toBe(200)
    expect(heard).toHaveLength(1)
  })

  it('needs the browser that opened the ticket to complete it', async () => {
    const { app } = await joinApp(memoryOAuthStore())
    const opener = browserOf(app)
    const ticket = ticketIn(await (await opener.request(`/oauth/authorize?${authorizeQuery(await registered(app))}`)).text())
    // Another browser (its own ticket cookie) and one with none
    const other = browserOf(app)
    await other.request(`/oauth/authorize?${authorizeQuery(await registered(app))}`)
    for (const browser of [other, browserOf(app)]) {
      const answer = await browser.post('/join/direct', { ticket, invite: 'garden-42' })
      expect([answer.status, answer.headers.get('location')]).toEqual([403, null])
      expect((await browser.post('/join', { ticket, invite: 'garden-42' })).status).toBe(400)
    }
    expect((await opener.post('/join', { ticket, invite: 'garden-42' })).headers.get('location')).toContain('code=')
  })

  it('refuses a cross-site, same-site-sibling or originless approval, on the kit’s page and at complete alike', async () => {
    const refusedHeaders: Record<string, string>[] = [{ 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }, { 'sec-fetch-site': 'none' }, {}, { origin: 'null' }, { origin: 'http://localhost.example.test' }, { origin: 'http://sub.localhost' }, { origin: 'https://localhost' }]
    const { app } = await joinApp(memoryOAuthStore(), { approve: async (c, ask) => (ask.state === 'kit' ? null : c.html(`<input name="ticket" value="${ask.ticket}">`)) })
    const client_id = await registered(app)
    const browser = browserOf(app, { 'x-test-owner': OWNER })
    for (const headers of refusedHeaders) {
      const kit = ticketIn(await (await browser.request(`/oauth/authorize?${authorizeQuery(client_id, { state: 'kit' })}`)).text())
      const own = ticketIn(await (await browser.request(`/oauth/authorize?${authorizeQuery(client_id)}`)).text())
      for (const [path, ticket] of [['/oauth/authorize', kit], ['/join/direct', own]] as const) {
        const answer = await browser.post(path, { ticket, decision: 'allow', invite: 'garden-42' }, headers)
        expect([answer.status, answer.headers.get('location')], `${path} ${JSON.stringify(headers)}`).toEqual([403, null])
      }
      // Refused before anything was spent: the same tickets still go through from this site
      expect((await browser.post('/oauth/authorize', { ticket: kit, decision: 'allow' }, { origin: ORIGIN })).headers.get('location')).toContain('code=')
      expect((await browser.post('/join/direct', { ticket: own, invite: 'garden-42' }, { origin: 'HTTP://LOCALHOST:80' })).headers.get('location')).toContain('code=')
    }
  })

  it('makes one code when complete is called twice: the second finds the ticket spent', async () => {
    const { app } = await joinApp(memoryOAuthStore())
    const client_id = await registered(app)
    const browser = browserOf(app)
    const ticket = ticketIn(await (await browser.request(`/oauth/authorize?${authorizeQuery(client_id)}`)).text())
    const first = await browser.post('/join/direct', { ticket, invite: 'garden-42' })
    const second = await browser.post('/join/direct', { ticket, invite: 'garden-42' })
    expect([first.status, second.status, second.headers.get('location')]).toEqual([302, 400, null])
    expect(await second.text()).toContain('Already approved')
    expect((await browser.post('/join', { ticket, invite: 'garden-42' })).status).toBe(400)
  })

  it('refuses a blank approver before the ticket is spent', async () => {
    const { app } = await joinApp(memoryOAuthStore())
    const browser = browserOf(app)
    const ticket = ticketIn(await (await browser.request(`/oauth/authorize?${authorizeQuery(await registered(app))}`)).text())
    for (const approver of ['', '  ']) {
      const refused = await browser.post('/join/direct', { ticket, approver })
      expect([refused.status, refused.headers.get('location'), await refused.text()]).toEqual([400, null, expect.stringContaining('needs an approver')])
    }
    expect((await browser.post('/join/direct', { ticket, approver: OWNER })).headers.get('location')).toContain('code=')
  })

  it('stores no ticket for a stranger the app’s approve sends to the owner’s sign-in', async () => {
    const store = memoryOAuthStore()
    const tickets: string[] = []
    const { app } = await joinApp(store, { approve: async (_c, ask) => (tickets.push(ask.ticket), null) })
    const answer = await app.request(`/oauth/authorize?${authorizeQuery(await registered(app))}`)
    expect([answer.status, cookieOf(answer)]).toEqual([401, undefined])
    expect(await answer.text()).toContain('Sign in first')
    expect(tickets).toHaveLength(1)
    expect(await store.get('consent', tickets[0]!)).toBeNull()
  })

  it('lets an approval narrow the scopes, never widen them, and a refresh keeps it read-only', async () => {
    const { app } = await joinApp(memoryOAuthStore())
    const client_id = await registered(app)
    const browser = browserOf(app)
    const open = async (scope: string) => ticketIn(await (await browser.request(`/oauth/authorize?${authorizeQuery(client_id, { scope })}`)).text())
    const narrowed = await browser.post('/join', { ticket: await open('read write'), invite: 'garden-42', scopes: 'read' })
    const tokens = await (await exchangeAt(app, narrowed.headers.get('location'), client_id)).json()
    expect(tokens.scope).toBe('read')
    const rotated = await (await refreshWith(app, tokens.refresh_token)).json()
    expect(rotated.scope).toBe('read')
    expect((await app.request('/api/v1/things', { method: 'POST', headers: { authorization: `Bearer ${rotated.access_token}` } })).status).toBe(403)
    // Wider than asked, or nothing at all: refused, and the ticket is still there to answer properly
    const readOnly = await open('read')
    for (const scopes of ['read write', 'admin', ' ']) {
      const refused = await browser.post('/join', { ticket: readOnly, invite: 'garden-42', scopes })
      expect([refused.status, refused.headers.get('location')], scopes).toEqual([400, null])
    }
    expect((await browser.post('/join', { ticket: readOnly, invite: 'garden-42' })).headers.get('location')).toContain('code=')
    // An empty list passed by the app is refused too
    const { app: own, oauth } = await oauthApp(memoryOAuthStore(), { approve: async (c, ask) => c.html(`<input name="ticket" value="${ask.ticket}">`) }, { open: ['/none'] })
    own.post('/none', async (c) => oauth.complete(c, String((await c.req.parseBody()).ticket ?? ''), { approver: OWNER, scopes: [] }))
    const ownBrowser = browserOf(own)
    const ticket = ticketIn(await (await ownBrowser.request(`/oauth/authorize?${authorizeQuery(await registered(own))}`)).text())
    const none = await ownBrowser.post('/none', { ticket })
    expect([none.status, none.headers.get('location')]).toEqual([400, null])
  })

  it('completes a sign-in that asked only for unknown scopes on the kit’s page, as before approvals: a token with no scopes', async () => {
    const { app } = await oauthApp(memoryOAuthStore())
    const client_id = await registered(app)
    const owner = browserOf(app, { 'x-test-owner': OWNER })
    const page = await owner.request(`/oauth/authorize?${authorizeQuery(client_id, { scope: 'delete' })}`)
    expect(page.status).toBe(200)
    const allowed = await owner.post('/oauth/authorize', { ticket: ticketIn(await page.text()), decision: 'allow' })
    expect([allowed.status, allowed.headers.get('location')]).toEqual([302, expect.stringContaining('code=')])
    const tokens = await (await exchangeAt(app, allowed.headers.get('location'), client_id)).json()
    expect(tokens.scope).toBe('')
    // A token with no scopes reads nothing
    expect((await callerWith(app, tokens.access_token)).status).toBe(403)
  })

  it('grants read and write when no scope is asked for, and admin only when asked for and allowed', async () => {
    const { app } = await oauthApp(memoryOAuthStore())
    const client_id = await registered(app)
    const owner = browserOf(app, { 'x-test-owner': OWNER })
    const signIn = async (scope?: string) => {
      const page = await owner.request(`/oauth/authorize?${authorizeQuery(client_id, scope ? { scope } : {})}`)
      const text = await page.text()
      const allowed = await owner.post('/oauth/authorize', { ticket: ticketIn(text), decision: 'allow' })
      return { text, tokens: await (await exchangeAt(app, allowed.headers.get('location'), client_id)).json() }
    }
    const plain = await signIn()
    expect(plain.tokens.scope).toBe('read write')
    expect(plain.text).not.toContain('manage the service')
    const admin = await signIn('read write admin')
    expect(admin.tokens.scope).toBe('read write admin')
    expect(admin.text).toContain('manage the service itself')
  })

  it('hands onGrant the data, and false spends the code and issues nothing', async () => {
    const { app, heard } = await joinApp(memoryOAuthStore())
    const client_id = await registered(app)
    const browser = browserOf(app)
    const ticket = ticketIn(await (await browser.request(`/oauth/authorize?${authorizeQuery(client_id)}`)).text())
    const location = (await browser.post('/join', { ticket, invite: 'not-an-invite' })).headers.get('location')
    const refused = await (await exchangeAt(app, location, client_id)).json()
    expect(refused).toMatchObject({ error: 'invalid_grant', error_description: expect.stringContaining('withdrawn') })
    expect(refused.access_token).toBeUndefined()
    expect(heard.map((grant) => [grant.kind, grant.data])).toEqual([['code', { invite: 'not-an-invite' }]])
    expect((await (await exchangeAt(app, location, client_id)).json()).error).toBe('invalid_grant')
    expect(heard).toHaveLength(1)
  })

  it('asks onGrant for the device and claim grants, once each, and false issues nothing', async () => {
    const device = 'urn:ietf:params:oauth:grant-type:device_code'
    const CLAIM = 'urn:workos:agent-auth:grant-type:claim'
    const BEARER = 'urn:ietf:params:oauth:grant-type:jwt-bearer'
    for (const allowed of [true, false]) {
      const heard: { kind: string; approver: string; resource?: string; grant: string }[] = []
      const { app } = await oauthApp(memoryOAuthStore(), { onGrant: async (grant) => (heard.push(grant), allowed) })
      const { client_id } = await (await app.request('/oauth/register', json({ client_name: 'Terminal', grant_types: [device] }))).json()
      const { device_code, user_code } = await (await app.request('/oauth/device_authorization', form({ client_id }))).json()
      await browserOf(app, { 'x-test-owner': OWNER }).post('/oauth/device', { user_code, decision: 'allow' })
      const poll = () => app.request('/oauth/token', form({ grant_type: device, device_code, client_id }))
      const polls = await Promise.all([poll(), poll(), poll()])
      const bodies = await Promise.all(polls.map((answer) => answer.json()))
      expect(bodies.filter((body) => body.access_token)).toHaveLength(allowed ? 1 : 0)
      if (!allowed) expect(bodies.map((body) => body.error_description).join(' ')).toContain('withdrawn')
      expect(heard).toMatchObject([{ kind: 'device', approver: OWNER, resource: ORIGIN, client: { id: client_id, name: 'Terminal' } }])

      // An anonymous agent holds its assertion from the start: it buys no token before the claim is collected
      const registration = await (await app.request('/agent/identity', json({ type: 'anonymous', client_name: 'Night shift' }))).json()
      const { claim_attempt } = await (await app.request('/agent/identity/claim', json({ claim_token: registration.claim_token, email: OWNER }))).json()
      expect((await typeClaim(app, claim_attempt)).status).toBe(200)
      const bearing = () => app.request('/oauth/token', form({ grant_type: BEARER, assertion: registration.identity_assertion }))
      expect((await (await bearing()).json()).error).toBe('invalid_grant')
      const claimPoll = () => app.request('/oauth/token', form({ grant_type: CLAIM, claim_token: registration.claim_token }))
      const claimed = await Promise.all([claimPoll(), claimPoll()])
      const claimBodies = await Promise.all(claimed.map((answer) => answer.json()))
      expect(claimBodies.filter((body) => body.access_token)).toHaveLength(allowed ? 1 : 0)
      expect(heard.map((grant) => grant.kind)).toEqual(['device', 'claim'])
      expect(heard[1]).toMatchObject({ approver: OWNER, client: { id: registration.registration_id, name: 'Night shift' } })
      // Collected and allowed, the assertion works from then on without asking again; withdrawn, it never does
      const after = await (await bearing()).json()
      expect(Boolean(after.access_token)).toBe(allowed)
      if (allowed) expect((await refreshWith(app, claimBodies.find((body) => body.refresh_token).refresh_token)).status).toBe(200)
      expect(heard).toHaveLength(2)
    }
  })

  it('with approve set, answers a bad request with a page, never a redirect', async () => {
    const { app, asks } = await joinApp(memoryOAuthStore(), { resources: (path) => path === '/s/alpha/mcp' })
    const client_id = await registered(app)
    for (const extra of <Record<string, string>[]>[{ response_type: 'token' }, { code_challenge: '' }, { code_challenge_method: 'plain' }, { resource: `${ORIGIN}/s/beta/mcp` }, { resource: 'https://elsewhere.example.test/s/alpha/mcp' }, { redirect_uri: 'https://elsewhere.example.test/cb' }, { client_id: 'client_nope' }]) {
      const answer = await app.request(`/oauth/authorize?${authorizeQuery(client_id, extra)}`)
      expect([answer.status, answer.headers.get('location')], JSON.stringify(extra)).toEqual([400, null])
      expect(await answer.text()).not.toContain('<a ')
    }
    expect(asks).toEqual([])
    // Without approve the kit keeps today's order: the owner first, then an error the client may hear at its redirect
    const { app: plain } = await oauthApp(memoryOAuthStore())
    const plainClient = await registered(plain)
    expect((await plain.request(`/oauth/authorize?${authorizeQuery(plainClient, { response_type: 'token' })}`)).status).toBe(401)
    expect((await plain.request(`/oauth/authorize?${authorizeQuery(plainClient, { response_type: 'token' })}`, { headers: { 'x-test-owner': OWNER } })).status).toBe(302)
  })

  it('falls back to the owner’s page when approve answers null, and never lets a ticket from the app’s page be approved there', async () => {
    const { app } = await joinApp(memoryOAuthStore(), { approve: async (c, ask) => (ask.resource === ORIGIN ? null : c.html(`<input name="ticket" value="${ask.ticket}">`)) })
    const client_id = await registered(app)
    expect((await app.request(`/oauth/authorize?${authorizeQuery(client_id)}`)).status).toBe(401)
    const owner = browserOf(app, { 'x-test-owner': OWNER })
    const page = await owner.request(`/oauth/authorize?${authorizeQuery(client_id)}`)
    expect(await page.clone().text()).toContain('Allow <strong>Sample</strong>')
    expect((await owner.post('/oauth/authorize', { ticket: ticketIn(await page.text()), decision: 'allow' })).headers.get('location')).toContain('code=')
    const appTicket = ticketIn(await (await owner.request(`/oauth/authorize?${authorizeQuery(client_id, { resource: `${ORIGIN}/mcp` })}`)).text())
    const refused = await owner.post('/oauth/authorize', { ticket: appTicket, decision: 'allow' })
    expect([refused.status, refused.headers.get('location')]).toEqual([403, null])
  })

  it('without approve, refuses a hand-made approval that lacks the ticket cookie, or comes from another owner', async () => {
    const { app } = await oauthApp(memoryOAuthStore(), { owners: [OWNER, 'second@example.test'] })
    const client_id = await registered(app)
    const owner = browserOf(app, { 'x-test-owner': OWNER })
    const ticket = ticketIn(await (await owner.request(`/oauth/authorize?${authorizeQuery(client_id)}`)).text())
    const bare = await app.request('/oauth/authorize', { ...form({ ticket, decision: 'allow' }), headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-test-owner': OWNER, 'sec-fetch-site': 'same-origin' } })
    expect([bare.status, bare.headers.get('location')]).toEqual([403, null])
    const someoneElse = await owner.post('/oauth/authorize', { ticket, decision: 'allow' }, { 'sec-fetch-site': 'same-origin', 'x-test-owner': 'second@example.test' })
    expect(someoneElse.headers.get('location')).toBeNull()
    expect((await owner.post('/oauth/authorize', { ticket, decision: 'allow' })).headers.get('location')).toContain('code=')
  })

  it('sets the ticket cookie with the __Host- prefix over https, and reads only that name there', async () => {
    const { app } = await oauthApp(memoryOAuthStore())
    const client_id = await registered(app)
    const https = browserOf(app, { 'x-test-owner': OWNER, 'x-forwarded-proto': 'https', 'x-forwarded-host': 'example.test' })
    const page = await https.request(`/oauth/authorize?${authorizeQuery(client_id)}`)
    const cookie = cookieOf(page)!
    expect(cookie).toMatch(/^__Host-oauth_ticket=[\w-]{32,}; /)
    for (const part of ['Max-Age=600', 'Path=/', 'HttpOnly', 'Secure', 'SameSite=Lax']) expect(cookie).toContain(part)
    expect(cookie).not.toContain('Domain')
    const ticket = ticketIn(await page.text())
    const nonce = /=([^;]+)/.exec(cookie)![1]!
    // The same value under the plain name, which a sibling host could set, is not the ticket's browser
    const plainName = await app.request('/oauth/authorize', { ...form({ ticket, decision: 'allow' }), headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-test-owner': OWNER, 'x-forwarded-proto': 'https', 'x-forwarded-host': 'example.test', 'sec-fetch-site': 'same-origin', cookie: `oauth_ticket=${nonce}` } })
    expect(plainName.status).toBe(403)
    expect((await https.post('/oauth/authorize', { ticket, decision: 'allow' })).headers.get('location')).toContain('code=')
    // Over http, no prefix and no Secure
    const http = cookieOf(await browserOf(app, { 'x-test-owner': OWNER }).request(`/oauth/authorize?${authorizeQuery(client_id)}`))!
    expect(http).toMatch(/^oauth_ticket=/)
    expect(http).not.toContain('Secure')
  })

  it('completes two sign-ins opened in one browser, the second opened in the first’s ninth minute', async () => {
    let at = Date.now()
    vi.useFakeTimers({ toFake: ['Date'], now: at })
    const { app } = await oauthApp(memoryOAuthStore())
    const client_id = await registered(app)
    const browser = browserOf(app, { 'x-test-owner': OWNER })
    const firstPage = await browser.request(`/oauth/authorize?${authorizeQuery(client_id, { state: 'one' })}`)
    const first = ticketIn(await firstPage.clone().text())
    vi.setSystemTime((at += 8.5 * 60 * 1000))
    const secondPage = await browser.request(`/oauth/authorize?${authorizeQuery(client_id, { state: 'two' })}`)
    // The same nonce, its life renewed: neither sign-in breaks the other
    expect(/=([^;]+)/.exec(cookieOf(secondPage)!)![1]).toBe(/=([^;]+)/.exec(cookieOf(firstPage)!)![1])
    expect(cookieOf(secondPage)).toContain('Max-Age=600')
    vi.setSystemTime((at += 60 * 1000))
    expect(new URL((await browser.post('/oauth/authorize', { ticket: first, decision: 'allow' })).headers.get('location')!).searchParams.get('state')).toBe('one')
    vi.setSystemTime((at += 8 * 60 * 1000))
    expect(new URL((await browser.post('/oauth/authorize', { ticket: ticketIn(await secondPage.text()), decision: 'allow' })).headers.get('location')!).searchParams.get('state')).toBe('two')
  })

  it('lets an app decide a sign-in later: the ticket lives ticketTtl, and the asker’s browser completes it once decided', async () => {
    let at = Date.now()
    vi.useFakeTimers({ toFake: ['Date'], now: at })
    // The app's own table: each waiting ask, and who approved it once the owner decided
    const decisions = new Map<string, { approver?: string }>()
    const { app, oauth } = await oauthApp(memoryOAuthStore(), {
      ticketTtl: 24 * 3600,
      approve: async (c, ask) => (decisions.set(ask.ticket, {}), c.html(`<p>Waiting for the owner.</p><form method="post" action="/join/finish"><input type="hidden" name="ticket" value="${ask.ticket}"></form>`)),
    }, { open: ['/join/status', '/join/finish'] })
    // The waiting page polls the status, then submits its form from the asker's browser once the owner decided
    app.get('/join/status', (c) => c.json({ decided: Boolean(decisions.get(c.req.query('ticket') ?? '')?.approver) }))
    app.post('/join/finish', async (c) => {
      const ticket = String((await c.req.parseBody()).ticket ?? '')
      const approver = decisions.get(ticket)?.approver
      return approver ? oauth.complete(c, ticket, { approver }) : c.html('<p>Still waiting for the owner.</p>', 409)
    })
    const client_id = await registered(app)
    const browser = browserOf(app)
    const page = await browser.request(`/oauth/authorize?${authorizeQuery(client_id)}`)
    expect(cookieOf(page)).toContain('Max-Age=86400')
    const ticket = ticketIn(await page.text())
    expect(await (await browser.request(`/join/status?ticket=${ticket}`)).json()).toEqual({ decided: false })
    expect((await browser.post('/join/finish', { ticket })).status).toBe(409)
    // The owner decides three hours later
    vi.setSystemTime((at += 3 * 3600 * 1000))
    decisions.set(ticket, { approver: OWNER })
    expect(await (await browser.request(`/join/status?ticket=${ticket}`)).json()).toEqual({ decided: true })
    const done = await browser.post('/join/finish', { ticket })
    expect(new URL(done.headers.get('location')!).searchParams.get('code')).toBeTruthy()
    expect((await exchangeAt(app, done.headers.get('location'), client_id)).status).toBe(200)

    // Past its life, a decision comes too late
    const late = ticketIn(await (await browser.request(`/oauth/authorize?${authorizeQuery(client_id)}`)).text())
    vi.setSystemTime((at += 24 * 3600 * 1000 + 1000))
    decisions.set(late, { approver: OWNER })
    const expired = await browser.post('/join/finish', { ticket: late })
    expect([expired.status, expired.headers.get('location'), await expired.text()]).toEqual([400, null, expect.stringContaining('This approval expired')])

    // Without ticketTtl, ten minutes as before
    const { app: plain } = await joinApp(memoryOAuthStore())
    const owner = browserOf(plain)
    const opened = await owner.request(`/oauth/authorize?${authorizeQuery(await registered(plain))}`)
    expect(cookieOf(opened)).toContain('Max-Age=600')
    const short = ticketIn(await opened.text())
    vi.setSystemTime((at += 601 * 1000))
    expect(await (await owner.post('/join', { ticket: short, invite: 'garden-42' })).text()).toContain('This sign-in expired')
  })

  it('refuses a ticket decided after its unused client lapsed, though the ticket still lives', async () => {
    let at = Date.now()
    vi.useFakeTimers({ toFake: ['Date'], now: at })
    const store = memoryOAuthStore()
    const { app } = await joinApp(store, { ticketTtl: 2 * 24 * 3600 })
    const client_id = await registered(app)
    // A client registered six days ago opens a ticket of two days: the client lapses on its seventh
    vi.setSystemTime((at += 6 * 24 * 3600 * 1000))
    const browser = browserOf(app)
    const ticket = ticketIn(await (await browser.request(`/oauth/authorize?${authorizeQuery(client_id)}`)).text())
    vi.setSystemTime((at += 24 * 3600 * 1000 + 1000))
    expect(await store.get('client', client_id)).toBeNull()
    expect(await store.get('consent', ticket)).not.toBeNull()
    // ticketOf answers null; complete answers the page that says to add the connection again
    const late = await browser.post('/join', { ticket, invite: 'garden-42' })
    expect([late.status, late.headers.get('location'), await late.text()]).toEqual([400, null, expect.stringContaining('This sign-in expired')])
    const direct = await browser.post('/join/direct', { ticket, invite: 'garden-42' })
    expect([direct.status, direct.headers.get('location'), await direct.text()]).toEqual([400, null, expect.stringContaining('Remove this connection in your app and add it again.')])
  })

  describe('holding a ticket for a decision made later (holdTicket)', () => {
    const maxAgeOf = (answer: Response) => Number(/Max-Age=(\d+)/.exec(cookieOf(answer) ?? '')?.[1])

    it('lets an app hold one ticket for the owner’s decision while other pages keep ten minutes', async () => {
      let at = Date.now()
      vi.useFakeTimers({ toFake: ['Date'], now: at })
      // The app's own table: each waiting ask, and who approved it once the owner decided
      const decisions = new Map<string, { approver?: string }>()
      const { app, oauth } = await oauthApp(memoryOAuthStore(), {
        approve: async (c, ask) => c.html(`<p>Ask to join?</p><form method="post" action="/ask"><input type="hidden" name="ticket" value="${ask.ticket}"><button>Ask</button></form>`),
      }, { open: ['/ask', '/ask/state', '/ask/continue'] })
      // Asking holds the ticket for a day: the waiting page carries the cookie that lives as long
      app.post('/ask', async (c) => {
        const ticket = String((await c.req.parseBody()).ticket ?? '')
        const held = await oauth.holdTicket(c, ticket, 24 * 3600)
        if (!held) return c.html('<p>This sign-in expired: start again from your app.</p>', 400)
        decisions.set(ticket, {})
        return c.html(`<p>Waiting for the owner.</p><form method="post" action="/ask/continue"><input type="hidden" name="ticket" value="${ticket}"></form>`, 200, { 'set-cookie': held.cookie })
      })
      app.post('/ask/state', async (c) => {
        const ticket = String((await c.req.parseBody()).ticket ?? '')
        return (await oauth.ticketOf(c, ticket)) ? c.json({ decided: Boolean(decisions.get(ticket)?.approver) }) : c.json(null, 400)
      })
      app.post('/ask/continue', async (c) => {
        const ticket = String((await c.req.parseBody()).ticket ?? '')
        const approver = decisions.get(ticket)?.approver
        return approver ? oauth.complete(c, ticket, { approver }) : c.html('<p>Still waiting for the owner.</p>', 409)
      })
      const client_id = await registered(app)
      const browser = browserOf(app)
      const page = await browser.request(`/oauth/authorize?${authorizeQuery(client_id)}`)
      expect(maxAgeOf(page)).toBe(600)
      const ticket = ticketIn(await page.text())
      const waiting = await browser.post('/ask', { ticket })
      expect(maxAgeOf(waiting)).toBe(24 * 3600)
      expect(await (await browser.post('/ask/state', { ticket })).json()).toEqual({ decided: false })
      expect((await browser.post('/ask/continue', { ticket })).status).toBe(409)
      // The owner decides twenty hours later, long after a page's ten minutes
      vi.setSystemTime((at += 20 * 3600 * 1000))
      decisions.set(ticket, { approver: OWNER })
      expect(await (await browser.post('/ask/state', { ticket })).json()).toEqual({ decided: true })
      const done = await browser.post('/ask/continue', { ticket })
      expect((await exchangeAt(app, done.headers.get('location'), client_id)).status).toBe(200)

      // A page not held keeps ten minutes
      const unheld = ticketIn(await (await browser.request(`/oauth/authorize?${authorizeQuery(client_id)}`)).text())
      vi.setSystemTime((at += 601 * 1000))
      expect((await browser.post('/ask', { ticket: unheld })).status).toBe(400)
    })

    // Probe T3: a waiting ticket evicted by newer ones under the kit's own limit
    it('keeps a held ask through maxUnusedTickets newer tickets from one address, and an unheld one goes as before', async () => {
      const redirect = 'https://client-c.example.test/cb'
      const store = memoryOAuthStore()
      const { app } = await joinApp(store, { maxUnusedTickets: 5, resources: (path) => /^\/s\/[a-z0-9-]+\/mcp$/.test(path) })
      const client_id = await registered(app, 'Sample', redirect)
      const at = { redirect_uri: redirect, resource: `${ORIGIN}/s/soups/mcp` }
      const newer = async () => {
        for (let n = 0; n < 5; n++) await app.request(`/oauth/authorize?${authorizeQuery(client_id, at)}`)
      }
      const browser = browserOf(app)
      const waiting = await heldTicket(app, browser, client_id, at)
      await newer()
      expect(await store.get('consent', waiting)).not.toBeNull()
      expect((await browser.post('/join', { ticket: waiting, invite: 'garden-42' })).headers.get('location')).toContain('code=')
      expect(await (await browser.post('/join', { ticket: waiting, invite: 'garden-42' })).text()).toContain('Already approved')

      const unheld = ticketIn(await (await browser.request(`/oauth/authorize?${authorizeQuery(client_id, at)}`)).text())
      await newer()
      expect(await store.get('consent', unheld)).toBeNull()
      expect(await (await browser.post('/join', { ticket: unheld, invite: 'garden-42' })).text()).toContain('This sign-in expired')
    })

    it('keeps a held ask through 10 000 newer tickets under the default cap, and an unheld one goes', async () => {
      const store = memoryOAuthStore()
      const { app } = await joinApp(store)
      const client_id = await registered(app)
      const browser = browserOf(app)
      // Held a minute: by expiry the oldest of all, so only the hold keeps it
      const waiting = ticketIn(await (await browser.request(`/oauth/authorize?${authorizeQuery(client_id)}`)).text())
      expect((await browser.post('/join/hold', { ticket: waiting, seconds: '60' })).status).toBe(200)
      const unheld = ticketIn(await (await browser.request(`/oauth/authorize?${authorizeQuery(client_id)}`)).text())
      // 10 000 newer waiting tickets written straight to the store, then a few real sign-ins trim past the cap
      for (let n = 0; n < 10_000; n++) await store.put('consent', `consent_newer-${n}`, { used: false }, Math.floor(Date.now() / 1000) + 600)
      for (let n = 0; n < 3; n++) await app.request(`/oauth/authorize?${authorizeQuery(client_id)}`)
      expect(await store.get('consent', unheld)).toBeNull()
      expect((await browser.post('/join', { ticket: waiting, invite: 'garden-42' })).headers.get('location')).toContain('code=')
    })

    it('holds tickets outside the cap: as many as the app holds stay, and an ordinary sign-in still opens and completes', async () => {
      const store = memoryOAuthStore()
      const { app } = await joinApp(store, { maxUnusedTickets: 2 })
      const client_id = await registered(app)
      const held = []
      for (let n = 0; n < 3; n++) {
        const browser = browserOf(app)
        held.push({ browser, ticket: await heldTicket(app, browser, client_id) })
      }
      const browser = browserOf(app)
      const ordinary = ticketIn(await (await browser.request(`/oauth/authorize?${authorizeQuery(client_id)}`)).text())
      expect((await browser.post('/join', { ticket: ordinary, invite: 'garden-42' })).status).toBe(302)
      for (const { browser, ticket } of held) expect((await browser.post('/join', { ticket, invite: 'garden-42' })).status).toBe(302)
    })

    it('gives null for a ticket another browser opened, one answered, expired or unknown', async () => {
      let at = Date.now()
      vi.useFakeTimers({ toFake: ['Date'], now: at })
      const { app } = await joinApp(memoryOAuthStore())
      const client_id = await registered(app)
      const browser = browserOf(app)
      const open = async () => ticketIn(await (await browser.request(`/oauth/authorize?${authorizeQuery(client_id)}`)).text())
      const holdIn = async (from: ReturnType<typeof browserOf>, ticket: string) => (await from.post('/join/hold', { ticket })).json()

      expect(await holdIn(browserOf(app), await open())).toBeNull()
      const answered = await open()
      await browser.post('/join', { ticket: answered, invite: 'garden-42' })
      expect(await holdIn(browser, answered)).toBeNull()
      expect(await holdIn(browser, 'consent_unknown')).toBeNull()
      const lapsed = await open()
      vi.setSystemTime((at += 601 * 1000))
      expect(await holdIn(browser, lapsed)).toBeNull()
    })

    it('moves the expiry when held again, and never sets the cookie shorter than a page’s life', async () => {
      let at = Date.now()
      vi.useFakeTimers({ toFake: ['Date'], now: at })
      const { app } = await joinApp(memoryOAuthStore())
      const browser = browserOf(app)
      const ticket = ticketIn(await (await browser.request(`/oauth/authorize?${authorizeQuery(await registered(app))}`)).text())
      const first = await browser.post('/join/hold', { ticket })
      expect([await first.json(), maxAgeOf(first)]).toEqual([{ expiresAt: Math.floor(at / 1000) + 24 * 3600 }, 24 * 3600])
      // Twenty hours on, a day again: it lives past the first day's end
      vi.setSystemTime((at += 20 * 3600 * 1000))
      const again = await browser.post('/join/hold', { ticket, seconds: String(24 * 3600) })
      expect((await again.json()).expiresAt).toBe(Math.floor(at / 1000) + 24 * 3600)
      vi.setSystemTime((at += 10 * 3600 * 1000))
      expect((await browser.post('/join', { ticket, invite: 'garden-42' })).headers.get('location')).toContain('code=')

      // A minute's hold leaves the cookie a page's ten minutes: other tickets in this browser keep theirs
      const other = browserOf(app)
      const short = ticketIn(await (await other.request(`/oauth/authorize?${authorizeQuery(await registered(app))}`)).text())
      const minute = await other.post('/join/hold', { ticket: short, seconds: '60' })
      expect([(await minute.json()).expiresAt, maxAgeOf(minute)]).toEqual([Math.floor(at / 1000) + 60, 600])
    })

    it('never shortens a held ticket’s cookie when the same browser opens another sign-in', async () => {
      let at = Date.now()
      vi.useFakeTimers({ toFake: ['Date'], now: at })
      const { app } = await joinApp(memoryOAuthStore())
      const client_id = await registered(app)
      const browser = browserOf(app)
      const held = await heldTicket(app, browser, client_id)
      // Two hours later the asker's app opens the sign-in again: the cookie keeps the held ticket's remaining life
      vi.setSystemTime((at += 2 * 3600 * 1000))
      const second = await browser.request(`/oauth/authorize?${authorizeQuery(client_id)}`)
      expect(maxAgeOf(second)).toBe(22 * 3600)
      // and the new page still lives ten minutes
      const page = ticketIn(await second.text())
      vi.setSystemTime((at += 601 * 1000))
      expect(await (await browser.post('/join', { ticket: page, invite: 'garden-42' })).text()).toContain('This sign-in expired')
      expect((await browser.post('/join', { ticket: held, invite: 'garden-42' })).headers.get('location')).toContain('code=')
      // Once the held life is over, a sign-in sets a page's ten minutes again
      vi.setSystemTime((at += 22 * 3600 * 1000))
      expect(maxAgeOf(await browser.request(`/oauth/authorize?${authorizeQuery(client_id)}`))).toBe(600)
    })

    it('refuses a held ticket whose unused client lapsed with the page that says to add it again', async () => {
      let at = Date.now()
      vi.useFakeTimers({ toFake: ['Date'], now: at })
      const store = memoryOAuthStore()
      const { app } = await joinApp(store)
      const client_id = await registered(app)
      // A client registered six days ago: two held days outlive it
      vi.setSystemTime((at += 6 * 24 * 3600 * 1000))
      const browser = browserOf(app)
      const ticket = ticketIn(await (await browser.request(`/oauth/authorize?${authorizeQuery(client_id)}`)).text())
      expect((await browser.post('/join/hold', { ticket, seconds: String(2 * 24 * 3600) })).status).toBe(200)
      vi.setSystemTime((at += 24 * 3600 * 1000 + 1000))
      expect(await store.get('client', client_id)).toBeNull()
      expect(await store.get('consent', ticket)).not.toBeNull()
      expect(await (await browser.post('/join', { ticket, invite: 'garden-42' })).text()).toContain('This sign-in expired')
      const direct = await browser.post('/join/direct', { ticket, invite: 'garden-42' })
      expect([direct.status, direct.headers.get('location'), await direct.text()]).toEqual([400, null, expect.stringContaining('Remove this connection in your app and add it again.')])
    })

    it('holds on a store without hold, one request at a time', async () => {
      let at = Date.now()
      vi.useFakeTimers({ toFake: ['Date'], now: at })
      const { app } = await joinApp(memoryStore())
      const browser = browserOf(app)
      const client_id = await registered(app)
      const ticket = await heldTicket(app, browser, client_id)
      // A shorter hold after it in this browser keeps the day
      const short = ticketIn(await (await browser.request(`/oauth/authorize?${authorizeQuery(client_id)}`)).text())
      expect(maxAgeOf(await browser.post('/join/hold', { ticket: short, seconds: '60' }))).toBe(24 * 3600)
      vi.setSystemTime((at += 3600 * 1000))
      expect((await browser.post('/join', { ticket, invite: 'garden-42' })).headers.get('location')).toContain('code=')
      expect((await browser.post('/join/hold', { ticket })).status).toBe(400)
    })

    it('takes a hold of a minute to a week, in whole seconds', async () => {
      const { oauth } = await joinApp(memoryOAuthStore())
      for (const wrong of [0, 59, 1.5, Number.NaN, 7 * 24 * 3600 + 1]) await expect(oauth.holdTicket({} as Context, 'consent_x', wrong), String(wrong)).rejects.toThrow(/holdTicket: seconds/)
    })
  })

  it('lets complete bind an invite’s grant to its space when the client named none, and its token works nowhere else', async () => {
    const ALPHA = `${ORIGIN}/s/alpha/mcp`
    const BETA = `${ORIGIN}/s/beta/mcp`
    const resourceOf = (c: Context) => `${originOf(c)}${/^\/s\/[a-z]+\/mcp/.exec(c.req.path)?.[0] ?? ''}`
    const { app, oauth } = await oauthApp(memoryOAuthStore(), {
      resources: (path) => /^\/s\/[a-z]+\/mcp$/.test(path),
      resourceOf,
      approve: async (c, ask) => c.html(`<form method="post" action="/join"><input type="hidden" name="ticket" value="${ask.ticket}"></form>`),
    }, { open: ['/join'] })
    app.post('/s/:name/mcp', (c) => c.json({ ok: true }))
    // The invite names its space: the grant is bound to it, whatever the client asked
    app.post('/join', async (c) => {
      const body = await c.req.parseBody()
      return oauth.complete(c, String(body.ticket), { approver: OWNER, resource: String(body.resource) })
    })
    const client_id = await registered(app)
    const browser = browserOf(app)
    const open = async (extra: Record<string, string> = {}) => ticketIn(await (await browser.request(`/oauth/authorize?${authorizeQuery(client_id, extra)}`)).text())
    const mcpAt = (path: string, token: string) => app.request(path, { method: 'POST', headers: { authorization: `Bearer ${token}` } })

    const ticket = await open()
    const joined = await browser.post('/join', { ticket, resource: ALPHA })
    const tokens = await (await exchangeAt(app, joined.headers.get('location'), client_id)).json()
    expect(audOf(tokens.access_token)).toBe(ALPHA)
    expect((await mcpAt('/s/alpha/mcp', tokens.access_token)).status).toBe(200)
    expect((await mcpAt('/s/beta/mcp', tokens.access_token)).status).toBe(401)
    // The app chose the audience, so a resource the client sends on refresh is not held against it, and it stays
    const rotated = await (await refreshWith(app, tokens.refresh_token, ORIGIN)).json()
    expect(audOf(rotated.access_token)).toBe(ALPHA)

    // A resource the server does not issue for is a page, and the ticket stays live
    const kept = await open()
    for (const wrong of [`${ORIGIN}/s/alpha/files`, 'https://elsewhere.example.test/s/alpha/mcp', 'not a url']) {
      const refused = await browser.post('/join', { ticket: kept, resource: wrong })
      expect([refused.status, refused.headers.get('location'), await refused.text()], wrong).toEqual([400, null, expect.stringContaining('invalid_target')])
    }
    expect((await browser.post('/join', { ticket: kept, resource: ALPHA })).headers.get('location')).toContain('code=')

    // A client that named its resource keeps it: the same one is fine, another is refused
    const asked = await open({ resource: BETA })
    expect(await (await browser.post('/join', { ticket: asked, resource: ALPHA })).text()).toContain('invalid_target')
    const same = await browser.post('/join', { ticket: asked, resource: `${BETA}/` })
    expect(audOf((await (await exchangeAt(app, same.headers.get('location'), client_id, { resource: BETA })).json()).access_token)).toBe(BETA)
  })

  it('warns once at start when approve opens the sign-in page without limits or publicOrigin', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const keyed = { name: 'Sample', signingKey: await generateOAuthKey(), store: memoryOAuthStore(), owner: async () => null }
    const approve = async () => null
    const limits = { store: memoryGuardStore() }
    for (const config of [{ approve }, { approve, limits }, { approve, publicOrigin: 'https://sample.example.test' }]) {
      warned.mockClear()
      createOAuth({ ...keyed, ...config })
      expect(warned, JSON.stringify(Object.keys(config))).toHaveBeenCalledTimes(1)
      expect(warned).toHaveBeenCalledWith(expect.stringContaining('createOAuth: approve'))
    }
    warned.mockClear()
    createOAuth({ ...keyed, approve, limits, publicOrigin: 'https://sample.example.test' })
    createOAuth(keyed)
    expect(warned).not.toHaveBeenCalled()
    warned.mockRestore()
  })

  it('takes a ticket life of a minute to a week, in whole seconds', async () => {
    const keyed = { name: 'Sample', signingKey: await generateOAuthKey(), store: memoryOAuthStore(), owner: async () => null }
    for (const wrong of [0, 59, 1.5, Number.NaN, 7 * 24 * 3600 + 1]) expect(() => createOAuth({ ...keyed, ticketTtl: wrong }), String(wrong)).toThrow(/ticketTtl/)
    for (const right of [60, 7 * 24 * 3600]) expect(() => createOAuth({ ...keyed, ticketTtl: right })).not.toThrow()
  })

  it('refuses a claim or device approval posted with no Sec-Fetch-Site and no matching Origin', async () => {
    const { app } = await oauthApp(memoryOAuthStore())
    const registration = await (await app.request('/agent/identity', json({ type: 'service_auth', login_hint: OWNER, client_name: 'Night shift' }))).json()
    const claim_attempt_token = new URL(registration.claim.verification_uri).searchParams.get('claim_attempt_token')!
    const device = 'urn:ietf:params:oauth:grant-type:device_code'
    const { client_id } = await (await app.request('/oauth/register', json({ client_name: 'Terminal', grant_types: [device] }))).json()
    const { user_code } = await (await app.request('/oauth/device_authorization', form({ client_id }))).json()
    const owner = browserOf(app, { 'x-test-owner': OWNER })
    for (const headers of <Record<string, string>[]>[{}, { origin: 'http://localhost.example.test' }, { 'sec-fetch-site': 'same-site' }]) {
      expect((await owner.post('/oauth/claim', { claim_attempt_token, user_code: registration.claim.user_code }, headers)).status, JSON.stringify(headers)).toBe(403)
      expect((await owner.post('/oauth/device', { user_code, decision: 'allow' }, headers)).status, JSON.stringify(headers)).toBe(403)
    }
    expect((await owner.post('/oauth/claim', { claim_attempt_token, user_code: registration.claim.user_code }, { origin: ORIGIN })).status).toBe(200)
    expect((await owner.post('/oauth/device', { user_code, decision: 'allow' }, { origin: ORIGIN })).status).toBe(200)
  })

  it('sends a referrer policy on every kit page with a form, so its POST carries the real Origin', async () => {
    const REFERRER = '<meta name="referrer" content="same-origin">'
    const { app } = await oauthApp(memoryOAuthStore())
    const owner = browserOf(app, { 'x-test-owner': OWNER })
    const registration = await (await app.request('/agent/identity', json({ type: 'service_auth', login_hint: OWNER, client_name: 'Night shift' }))).json()
    const device = 'urn:ietf:params:oauth:grant-type:device_code'
    const { client_id } = await (await app.request('/oauth/register', json({ client_name: 'Terminal', grant_types: [device] }))).json()
    const { user_code } = await (await app.request('/oauth/device_authorization', form({ client_id }))).json()
    const pages = {
      consent: await owner.request(`/oauth/authorize?${authorizeQuery(await registered(app))}`),
      claim: await owner.request(new URL(registration.claim.verification_uri).pathname + new URL(registration.claim.verification_uri).search),
      deviceCode: await owner.request('/oauth/device'),
      deviceConsent: await owner.request(`/oauth/device?user_code=${user_code}`),
      deviceConfirm: await owner.post('/oauth/device', { user_code }),
      deviceWrongCode: await owner.post('/oauth/device', { user_code: 'WXYZ-WXYZ' }),
    }
    for (const [name, answer] of Object.entries(pages)) {
      const html = await answer.text()
      expect(html, name).toContain('<form method="post"')
      expect(html, name).toContain(REFERRER)
      // The header stays strict; the page's own policy is what its form POST follows
      expect(answer.headers.get('referrer-policy'), name).toBe('no-referrer')
    }
  })

  it('refuses an approval POST with no Sec-Fetch-Site and Origin null, and takes one with the issuer’s Origin', async () => {
    // A browser sends Origin: null from a page served with no-referrer and no policy of its own; over plain http at a
    // non-loopback address it may send no Sec-Fetch-Site either, so only the page's referrer policy lets it through
    const { app } = await joinApp(memoryOAuthStore(), { approve: async (c, ask) => (ask.state === 'kit' ? null : c.html(`<input name="ticket" value="${ask.ticket}">`)) })
    const owner = browserOf(app, { 'x-test-owner': OWNER })
    const posts = async () => {
      const registration = await (await app.request('/agent/identity', json({ type: 'service_auth', login_hint: OWNER, client_name: 'Night shift' }))).json()
      const claim_attempt_token = new URL(registration.claim.verification_uri).searchParams.get('claim_attempt_token')!
      const { client_id } = await (await app.request('/oauth/register', json({ client_name: 'Terminal', grant_types: ['urn:ietf:params:oauth:grant-type:device_code'] }))).json()
      const { user_code } = await (await app.request('/oauth/device_authorization', form({ client_id }))).json()
      const signIn = await registered(app)
      const kit = ticketIn(await (await owner.request(`/oauth/authorize?${authorizeQuery(signIn, { state: 'kit' })}`)).text())
      const own = ticketIn(await (await owner.request(`/oauth/authorize?${authorizeQuery(signIn)}`)).text())
      return [
        ['/oauth/authorize', { ticket: kit, decision: 'allow' }],
        ['/join/direct', { ticket: own, invite: 'garden-42' }],
        ['/oauth/claim', { claim_attempt_token, user_code: registration.claim.user_code }],
        ['/oauth/device', { user_code, decision: 'allow' }],
      ] as const
    }
    for (const [path, fields] of await posts()) {
      expect((await owner.post(path, fields, { origin: 'null' })).status, path).toBe(403)
      const taken = await owner.post(path, fields, { origin: ORIGIN })
      expect(taken.status, path).toBe(path === '/oauth/authorize' || path === '/join/direct' ? 302 : 200)
    }
  })

  it('tells a person at authorize with an unknown or expired client id to add the connection again', async () => {
    for (const options of [{}, { approve: async () => null }]) {
      const { app } = await oauthApp(memoryOAuthStore(), options)
      const page = await app.request(`/oauth/authorize?${authorizeQuery('client_gone')}`, { headers: { 'x-test-owner': OWNER } })
      expect([page.status, page.headers.get('location')]).toEqual([400, null])
      const text = await page.text()
      expect(text).toContain('not registered')
      expect(text).toContain('Remove this connection in your app and add it again.')
    }
  })

  it('names what is asked for on the kit’s consent page, and where it returns: a host, a scheme, or an app on this computer', async () => {
    const { app } = await oauthApp(memoryOAuthStore(), { resources: (path) => path === '/s/alpha/mcp' })
    const owner = browserOf(app, { 'x-test-owner': OWNER })
    const pageFor = async (redirect: string, extra: Record<string, string> = {}) =>
      (await owner.request(`/oauth/authorize?${authorizeQuery(await registered(app, 'Sample', redirect), { redirect_uri: redirect, ...extra })}`)).text()
    expect(await pageFor('https://client.example.test/cb', { resource: `${ORIGIN}/s/alpha/mcp` })).toContain('<code>Sample: /s/alpha/mcp</code>')
    expect(await pageFor('https://client.example.test/cb', { resource: `${ORIGIN}/mcp` })).toContain('<code>Sample: /mcp</code>')
    expect(await pageFor('https://client.example.test/cb')).toContain('all of Sample')
    const hosted = await pageFor('https://client.example.test/cb')
    expect(hosted).toContain('<code>client.example.test</code>')
    expect(hosted).not.toContain('this computer')
    expect(await pageFor('http://127.0.0.1:33418/cb')).toContain('an app on this computer (<code>127.0.0.1:33418</code>)')
    const scheme = await pageFor('sample-app://oauth/callback')
    expect(scheme).toContain('It sends you back to <code>sample-app:</code>.')
    expect(scheme).not.toContain('this computer')
  })

  // The attack review's probe T1, with fixture schemes: a browser-launching or made-up scheme read as this computer
  it('counts only a loopback http redirect as this computer, in the ask and on the kit’s consent page', async () => {
    const returns: [string, string, boolean][] = [
      ['http://127.0.0.1:33418/cb', '127.0.0.1:33418', true],
      ['http://localhost/cb', 'localhost', true],
      ['http://[::1]:8080/cb', '[::1]:8080', true],
      ['http://LOCALHOST:9/cb', 'localhost:9', true],
      ['https://localhost/cb', 'localhost', false],
      ['sample-app:/cb', 'sample-app:', false],
      ['evil-app://cb', 'evil-app:', false],
      ['sample-browser:https://evil.example/cb', 'sample-browser:', false],
      ['sample-browsers://evil.example/cb', 'sample-browsers:', false],
    ]
    const { app, asks } = await joinApp(memoryOAuthStore(), { resources: (path) => /^\/s\/[a-z0-9-]+\/mcp$/.test(path) })
    const kit = await oauthApp(memoryOAuthStore())
    const owner = browserOf(kit.app, { 'x-test-owner': OWNER })
    for (const [redirect, host, onThisComputer] of returns) {
      const opened = await browserOf(app).request(`/oauth/authorize?${authorizeQuery(await registered(app, 'Sample', redirect), { redirect_uri: redirect, resource: `${ORIGIN}/s/soups/mcp` })}`)
      expect([opened.status, asks.at(-1)?.redirectHost, asks.at(-1)?.onThisComputer], redirect).toEqual([200, host, onThisComputer])
      const consent = await (await owner.request(`/oauth/authorize?${authorizeQuery(await registered(kit.app, 'Sample', redirect), { redirect_uri: redirect })}`)).text()
      expect(consent, redirect).toContain(onThisComputer ? `It sends you back to an app on this computer (<code>${host}</code>).` : `It sends you back to <code>${host}</code>.`)
    }
  })

  // The attack review's probe T4: a client that named the root can't be bound to a space by the app's choice
  it('says in the ask whether the client named its resource, which complete then keeps', async () => {
    const SPACE = `${ORIGIN}/s/soups/mcp`
    const asks: SignInAsk[] = []
    const { app, oauth } = await oauthApp(memoryOAuthStore(), { resources: (path) => /^\/s\/[a-z0-9-]+\/mcp$/.test(path), approve: async (c, ask) => (asks.push(ask), c.html(`<form method="post" action="/join"><input type="hidden" name="ticket" value="${ask.ticket}"></form>`)) }, { open: ['/join'] })
    app.post('/join', async (c) => oauth.complete(c, String((await c.req.parseBody()).ticket), { approver: 'invite:1', resource: SPACE }))
    const client_id = await registered(app)
    const open = async (extra: Record<string, string>) => {
      const browser = browserOf(app)
      const ticket = ticketIn(await (await browser.request(`/oauth/authorize?${authorizeQuery(client_id, extra)}`)).text())
      return { named: asks.at(-1)!.named, join: () => browser.post('/join', { ticket }) }
    }
    const root = await open({ resource: ORIGIN })
    const mcp = await open({ resource: `${ORIGIN}/mcp` })
    const space = await open({ resource: SPACE })
    const none = await open({})
    expect([root.named, mcp.named, space.named, none.named]).toEqual([true, true, true, false])
    const refused = await root.join()
    expect([refused.status, await refused.text()]).toEqual([400, expect.stringContaining(`The client asked for ${ORIGIN}, not ${SPACE}.`)])
    expect((await space.join()).status).toBe(302)
    expect((await none.join()).status).toBe(302)

    // Without `resources`, a resource the server does not describe gets the root and binds nothing: not named
    const loose = await joinApp(memoryOAuthStore())
    await browserOf(loose.app).request(`/oauth/authorize?${authorizeQuery(await registered(loose.app), { resource: `${ORIGIN}/elsewhere` })}`)
    expect(loose.asks.at(-1)).toMatchObject({ resource: ORIGIN, named: false })
  })

  it('carries the ticket’s expiry in the ask, the same through ticketOf', async () => {
    const asks: SignInAsk[] = []
    const { app, oauth } = await oauthApp(memoryOAuthStore(), { ticketTtl: 3600, approve: async (c, ask) => (asks.push(ask), c.html(`<input type="hidden" name="ticket" value="${ask.ticket}">`)) }, { open: ['/peek'] })
    app.post('/peek', async (c) => c.json(await oauth.ticketOf(c, String((await c.req.parseBody()).ticket))))
    const browser = browserOf(app)
    const before = Math.floor(Date.now() / 1000)
    const ticket = ticketIn(await (await browser.request(`/oauth/authorize?${authorizeQuery(await registered(app))}`)).text())
    const after = Math.floor(Date.now() / 1000)
    expect(asks[0]!.expiresAt).toBeGreaterThanOrEqual(before + 3600)
    expect(asks[0]!.expiresAt).toBeLessThanOrEqual(after + 3600)
    expect((await (await browser.post('/peek', { ticket })).json()).expiresAt).toBe(asks[0]!.expiresAt)
  })

  // The attack review's race.mts as written: a slow onGrant, and the same code exchanged again 10 ms later
  it('leaves no live row when a client retries its token request during a slow onGrant', async () => {
    const events: string[] = []
    const members = new Map<string, string>()
    const oauth = createOAuth({
      name: 'Sample', signingKey: await generateOAuthKey(), store: memoryOAuthStore(),
      owner: async () => null,
      resources: (path) => /^\/s\/[a-z0-9-]+\/mcp$/.test(path),
      approve: async (c, ask) => c.html(`<input type="hidden" name="ticket" value="${ask.ticket}">`),
      // The part's shape: claim, then a slow member insert
      onGrant: async (grant) => { events.push('onGrant starts'); await new Promise((done) => setTimeout(done, 50)); members.set(grant.grant, 'active'); events.push('member row written active'); return true },
      onRevoke: async (r) => { events.push(`onRevoke ${r.reason}: row ${r.grant && members.has(r.grant) ? 'found, ended' : 'not found'}`); if (r.grant && members.has(r.grant)) members.set(r.grant, 'ended') },
      accepts: async () => true,
    })
    const app = createAgentApi({ title: 'Sample', version: '1.0.0', description: 'A sample.', tags: [], auth: { realm: 'sample', keys: parseApiKeys(''), open: ['/join'] }, oauth })
    app.post('/join', async (c) => oauth.complete(c, String((await c.req.parseBody()).ticket), { approver: 'invite:1', data: { sharing: 'invite' } }))
    const redirect = 'https://client.example.test/cb'
    const client = (await (await app.request('/oauth/register', json({ client_name: 'App', redirect_uris: [redirect] }))).json()) as { client_id: string }
    const verifier = randomBytes(32).toString('base64url')
    const page = await app.request(`/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: client.client_id, redirect_uri: redirect, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', resource: 'http://localhost/s/soups/mcp' })}`)
    const ticket = /name="ticket" value="([^"]+)"/.exec(await page.text())![1]!
    const cookie = page.headers.getSetCookie().map((line) => line.split(';')[0]).join('; ')
    const joined = await app.request('/join', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'sec-fetch-site': 'same-origin', cookie }, body: new URLSearchParams({ ticket }).toString() })
    const code = new URL(joined.headers.get('location')!).searchParams.get('code')!
    const exchange = () => app.request('/oauth/token', form({ grant_type: 'authorization_code', code, client_id: client.client_id, code_verifier: verifier }))
    // A client that retries its token request while the first is still in onGrant
    const first = exchange()
    await new Promise((done) => setTimeout(done, 10))
    const second = exchange()
    const [a, b] = await Promise.all([first, second])
    expect([a.status, b.status]).toEqual([400, 400])
    expect([(await a.json()).access_token, (await b.json()).access_token]).toEqual([undefined, undefined])
    expect(events).toEqual(['onGrant starts', 'onRevoke replayed: row not found', 'member row written active', 'onRevoke withdrawn: row found, ended'])
    expect([...members.values()]).toEqual(['ended'])
  })

  describe('approveSignIn on an app’s own page', () => {
    /** An app whose sign-in page is `pageOf(ask)`; `/join` and `/leave` complete as the owner, and keep what was posted. */
    const ownPage = async (pageOf: (ask: SignInAsk) => string) => {
      const posted: Record<string, unknown>[] = []
      const { app, oauth } = await oauthApp(memoryOAuthStore(), { approve: async (c, ask) => c.html(pageOf(ask)) }, { open: ['/join', '/leave'] })
      for (const path of ['/join', '/leave'])
        app.post(path, async (c) => {
          const body = await c.req.parseBody()
          posted.push({ path, ...body })
          return oauth.complete(c, String(body.ticket), { approver: OWNER })
        })
      const verifier = 'v'.repeat(43)
      const query = authorizeQuery(await registered(app))
      return { app, posted, query, exchange: (answer: Response) => app.request('/oauth/token', form({ grant_type: 'authorization_code', code: new URL(answer.headers.get('location')!).searchParams.get('code')!, client_id: query.get('client_id')!, code_verifier: verifier })) }
    }

    it('posts the one form whose action is named: its hidden inputs, the fields given, the ticket cookie, same-origin', async () => {
      const { app, posted, query, exchange } = await ownPage((ask) => `<!doctype html><title>Join</title>
<form method="get" action="/search"><input type="hidden" name="q" value="soups"></form>
<form method="POST" action="/join"><input type="hidden" name="ticket" value="${ask.ticket}"><input value="soups &amp; bakes" name="note" type="hidden"><input name="code" aria-label="Code"><button>Join</button></form>
<form method="post" action="/leave"><input type="hidden" name="ticket" value="${ask.ticket}"><button>Not now</button></form>`)
      const answer = await approveSignIn(app, query, { form: { action: '/join', fields: { code: 'BDKM-QXTW' } } })
      expect(answer.status).toBe(302)
      expect(posted).toEqual([{ path: '/join', ticket: expect.stringMatching(/^consent_/), note: 'soups & bakes', code: 'BDKM-QXTW' }])
      expect((await exchange(answer)).status).toBe(200)
    })

    it('throws, naming the forms it saw, when no form or two post to the action, and for an action that is no path here', async () => {
      const two = await ownPage((ask) => `<form method="post" action="/join"><input type="hidden" name="ticket" value="${ask.ticket}"></form><form method="post" action="/join"><input type="hidden" name="ticket" value="${ask.ticket}"></form>`)
      await expect(approveSignIn(two.app, two.query, { form: { action: '/join' } })).rejects.toThrow('approveSignIn: 2 forms post to /join, so which one is ambiguous (the page’s forms: post /join, post /join)')
      const other = await ownPage((ask) => `<form method="get" action="/join"></form><form method="post" action="https://evil.example/join"><input type="hidden" name="ticket" value="${ask.ticket}"></form>`)
      await expect(approveSignIn(other.app, other.query, { form: { action: '/join' } })).rejects.toThrow('approveSignIn: no form posts to /join (the page’s forms: get /join, post https://evil.example/join)')
      await expect(approveSignIn(other.app, other.query, { form: { action: 'https://evil.example/join' } })).rejects.toThrow('approveSignIn: form.action must be a path on the app (/join), not https://evil.example/join')
      await expect(approveSignIn(other.app, other.query, { form: { action: '//evil.example/join' } })).rejects.toThrow('approveSignIn: form.action must be a path on the app (/join), not //evil.example/join')
      expect(two.posted).toEqual([])
      expect(other.posted).toEqual([])
    })

    it('reads a numeric reference no character has as a browser does (U+FFFD), so the error still names the forms', async () => {
      const malformed = await ownPage((ask) => `<form method="post" action="/join?from=&#x110000;&#0;&#xD800;&#99999999999;"><input type="hidden" name="ticket" value="${ask.ticket}"></form>`)
      await expect(approveSignIn(malformed.app, malformed.query, { form: { action: '/join' } })).rejects.toThrow('approveSignIn: no form posts to /join (the page’s forms: post /join?from=����)')
      expect(malformed.posted).toEqual([])
    })
  })

  describe('the brand on the kit’s own pages', () => {
    const BRAND = defineBrand({ name: 'sample', title: 'Sample Notes', description: 'Notes for agents.', accent: '#2563eb' })
    const brandedApp = async (brand = true) => {
      const oauth = createOAuth({ name: 'Sample', signingKey: await generateOAuthKey(), store: memoryOAuthStore(), owner: async (c) => c.req.header('x-test-owner') ?? null, owners: [OWNER] })
      return createAgentApi({ title: 'Sample', version: '1.0.0', description: 'A sample.', tags: [], auth: { realm: 'sample', keys: parseApiKeys('') }, oauth, ...(brand ? { brand: createBrand(BRAND, ASSETS) } : {}) })
    }
    const pagesOf = async (app: App) => {
      const { client_id } = await (await app.request('/oauth/register', json({ client_name: 'Sample', redirect_uris: ['http://localhost:7777/cb'], logo_uri: 'https://tracker.example.test/logo.png' }))).json()
      const owner = browserOf(app, { 'x-test-owner': OWNER })
      const consent = await (await owner.request(`/oauth/authorize?${authorizeQuery(client_id)}`)).text()
      const signIn = await (await app.request(`/oauth/authorize?${authorizeQuery(client_id)}`)).text()
      const error = await (await owner.request(`/oauth/authorize?${authorizeQuery('client_gone')}`)).text()
      const device = await (await owner.request('/oauth/device')).text()
      const expired = await (await owner.post('/oauth/authorize', { ticket: 'consent_gone', decision: 'allow' })).text()
      return { consent, signIn, error, device, expired }
    }

    it('carries the app’s brand: head tags, icon, name and accent, and never a client’s logo_uri', async () => {
      for (const [name, html] of Object.entries(await pagesOf(await brandedApp()))) {
        expect(html, name).toContain('<link rel="icon" href="/icon.svg" type="image/svg+xml">')
        expect(html, name).toContain('<meta name="theme-color" content="#2563eb">')
        expect(html, name).toContain('<img src="/icon.svg"')
        expect(html, name).toContain('Sample Notes')
        expect(html, name).toContain('--accent:#2563eb')
        expect(html, name).not.toContain('tracker.example.test')
      }
    })

    it('keeps today’s look without a brand', async () => {
      for (const [name, html] of Object.entries(await pagesOf(await brandedApp(false)))) {
        for (const absent of ['<link rel="icon"', 'theme-color', '<img', '--accent', 'tracker.example.test']) expect(html, name).not.toContain(absent)
      }
    })
  })
})

describe('OAuth open endpoints: one public origin, lifetimes, caps and limits for sign-ins by anyone', () => {
  const PUBLIC = 'https://sample.example.test'
  const FORGED = { 'x-forwarded-host': 'elsewhere.example.test', 'x-forwarded-proto': 'https' }
  const REDIRECT = 'http://localhost:7777/cb'
  const VERIFIER = 'v'.repeat(43)
  const DAY = 24 * 3600
  const DEVICE = 'urn:ietf:params:oauth:grant-type:device_code'
  const nowSeconds = () => Math.floor(Date.now() / 1000)
  afterEach(() => vi.useRealTimers())
  // Only Date moves: jose and the stores read it, and async crypto keeps working
  const clock = () => {
    let at = Date.now()
    vi.useFakeTimers({ toFake: ['Date'], now: at })
    return (seconds: number) => vi.setSystemTime((at += seconds * 1000))
  }
  type App = Awaited<ReturnType<typeof oauthApp>>['app']
  const ownerForm = { 'content-type': 'application/x-www-form-urlencoded', 'x-test-owner': OWNER, 'sec-fetch-site': 'same-origin' }
  /** A device client the owner approved, its first token collected. */
  const deviceSignedIn = async (app: App) => {
    const { client_id } = await (await app.request('/oauth/register', json({ client_name: 'Terminal', grant_types: [DEVICE] }))).json()
    const { device_code, user_code } = await (await app.request('/oauth/device_authorization', form({ client_id }))).json()
    await app.request('/oauth/device', { ...form({ user_code, decision: 'allow' }), headers: ownerForm })
    expect((await app.request('/oauth/token', form({ grant_type: DEVICE, device_code, client_id }))).status).toBe(200)
    return client_id as string
  }
  const authorizePage = (app: App, client_id: string, headers: Record<string, string> = {}) => app.request(`/oauth/authorize?${authorizeQuery(client_id)}`, { headers: { 'x-test-owner': OWNER, ...headers } })
  const deviceStart = (app: App, client_id: string, headers: Record<string, string> = {}) => app.request('/oauth/device_authorization', { ...form({ client_id }), headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers } })
  const register = (app: App, headers: Record<string, string> = {}) => app.request('/oauth/register', json({ client_name: 'Sample', redirect_uris: [REDIRECT] }, headers))

  it('a forged x-forwarded-host changes no document, iss or check when publicOrigin is set', async () => {
    const store = memoryOAuthStore()
    const { app } = await oauthApp(store, { publicOrigin: PUBLIC })
    for (const headers of [{}, FORGED]) {
      const as = await app.request('/.well-known/oauth-authorization-server', { headers })
      expect(as.headers.get('cache-control')).toBe('public, max-age=300')
      expect(await as.json()).toMatchObject({ issuer: PUBLIC, token_endpoint: `${PUBLIC}/oauth/token`, protected_resources: [PUBLIC, `${PUBLIC}/mcp`], agent_auth: { skill: `${PUBLIC}/auth.md` } })
      const prm = await app.request('/.well-known/oauth-protected-resource/mcp', { headers })
      expect(prm.headers.get('cache-control')).toBe('public, max-age=300')
      expect(await prm.json()).toMatchObject({ resource: `${PUBLIC}/mcp`, authorization_servers: [PUBLIC] })
      const md = await app.request('/auth.md', { headers })
      expect(md.headers.get('cache-control')).toBe('public, max-age=300')
      const text = await md.text()
      expect(text).toContain(`${PUBLIC}/oauth/register`)
      expect(text).not.toContain('elsewhere.example.test')
      expect((await app.request('/api/v1/things', { headers })).headers.get('www-authenticate')).toContain(`resource_metadata="${PUBLIC}/.well-known/oauth-protected-resource"`)
    }

    // A sign-in made through the forged host: the resource is checked against the public origin, and iss is it
    const signIn = async (resource: string) => {
      const client_id = await registered(app)
      const answer = await approveSignIn(app, authorizeQuery(client_id, { resource }), { headers: { ...FORGED, 'x-test-owner': OWNER } })
      const back = new URL(answer.headers.get('location')!)
      expect(back.searchParams.get('iss')).toBe(PUBLIC)
      const exchanged = await app.request('/oauth/token', { ...form({ grant_type: 'authorization_code', code: back.searchParams.get('code')!, client_id, redirect_uri: REDIRECT, code_verifier: VERIFIER }), headers: { 'content-type': 'application/x-www-form-urlencoded', ...FORGED } })
      return (await exchanged.json()) as { access_token: string }
    }
    const tokens = await signIn(`${PUBLIC}/mcp`)
    expect(decodeJwt(tokens.access_token)).toMatchObject({ iss: PUBLIC, aud: `${PUBLIC}/mcp` })
    // The forged host's MCP is not this server's: the grant gets the public root
    expect(audOf((await signIn('https://elsewhere.example.test/mcp')).access_token)).toBe(PUBLIC)
    // verify checks the issuer against the public origin, whatever host the request names
    for (const headers of [{}, FORGED]) expect((await app.request('/api/v1/things', { headers: { ...headers, authorization: `Bearer ${tokens.access_token}` } })).status).toBe(200)

    // The same-origin rule compares Origin with the public origin, never the forged host
    const browser = browserOf(app, { ...FORGED, 'x-test-owner': OWNER })
    const page = await browser.request(`/oauth/authorize?${authorizeQuery(await registered(app))}`)
    expect(page.headers.get('set-cookie')).toMatch(/^__Host-oauth_ticket=.*; Secure/)
    const ticket = ticketIn(await page.text())
    expect((await browser.post('/oauth/authorize', { ticket, decision: 'allow' }, { origin: 'https://elsewhere.example.test' })).status).toBe(403)
    expect((await browser.post('/oauth/authorize', { ticket, decision: 'allow' }, { origin: PUBLIC })).status).toBe(302)

    // The device and claim links point at the public origin
    const { client_id } = await (await app.request('/oauth/register', json({ client_name: 'Terminal', grant_types: [DEVICE] }))).json()
    expect((await (await deviceStart(app, client_id, FORGED)).json()).verification_uri).toBe(`${PUBLIC}/oauth/device`)
    const agent = await (await app.request('/agent/identity', json({ type: 'service_auth', login_hint: OWNER }, FORGED))).json()
    expect(agent.claim.verification_uri.startsWith(`${PUBLIC}/oauth/claim?`)).toBe(true)

    // The Personal Agent Protocol document names the same issuer
    const oauth = createOAuth({ name: 'Sample', signingKey: await generateOAuthKey(), store, owner: async () => null, publicOrigin: PUBLIC })
    const withPoppy = createAgentApi({ title: 'Sample', version: '1.0.0', description: 'A sample.', tags: [], auth: { realm: 'sample', keys: parseApiKeys('') }, oauth, discovery: { poppy: { name: 'Sample' } } })
    expect((await (await withPoppy.request('/.well-known/poppy.json', { headers: FORGED })).json()).auth.issuer).toBe(PUBLIC)

    // One origin, canonical, with no path
    const keyed = { name: 'Sample', signingKey: await generateOAuthKey(), store, owner: async () => null }
    const canonicalApp = (await oauthApp(store, { publicOrigin: 'HTTPS://Sample.Example.test:443/' })).app
    expect(await (await canonicalApp.request('/.well-known/oauth-authorization-server')).json()).toMatchObject({ issuer: PUBLIC })
    for (const wrong of ['https://sample.example.test/app', 'sample.example.test', 'https://sample.example.test/?x=1']) expect(() => createOAuth({ ...keyed, publicOrigin: wrong }), wrong).toThrow(/publicOrigin/)
    // oauth.publicOrigin: the pinned origin, canonical, or undefined
    expect([createOAuth({ ...keyed, publicOrigin: 'HTTPS://Sample.Example.test:443/' }).publicOrigin, createOAuth(keyed).publicOrigin]).toEqual([PUBLIC, undefined])
  })

  it('a forged x-forwarded-host reaches no publicly cached discovery document when publicOrigin is set', async () => {
    const oauth = createOAuth({ name: 'Cookbook', signingKey: await generateOAuthKey(), store: memoryOAuthStore(), owner: async () => null, publicOrigin: PUBLIC })
    const app = await cookbookApi({ oauth, discovery: { sitemap: ['/llms.txt'], poppy: { name: 'Cookbook', apis: [{ type: 'openapi', path: '/openapi.json', description: 'The API' }] } } })
    const documents = ['/.well-known/api-catalog', '/robots.txt', '/sitemap.xml', '/.well-known/poppy.json', '/.well-known/ai-catalog.json', '/.well-known/agent-card.json', '/mcp/server-card', '/.well-known/mcp/server-card.json', '/.well-known/agent-skills/index.json']
    for (const path of documents) {
      const answer = await app.request(path, { headers: FORGED })
      expect([answer.status, answer.headers.get('cache-control')], path).toEqual([200, 'public, max-age=3600'])
      expect(await answer.text(), path).not.toContain('elsewhere.example.test')
    }
    const poppy = await (await app.request('/.well-known/poppy.json', { headers: FORGED })).json()
    expect(poppy).toMatchObject({ organization: { domain: 'sample.example.test' }, auth: { issuer: PUBLIC }, apis: [{ url: `${PUBLIC}/openapi.json` }] })
    expect(await (await app.request('/.well-known/api-catalog', { headers: FORGED })).text()).toContain(`${PUBLIC}/api`)
    // A skill's index entry and its archive, rendered for the public origin
    const guided = createAgentApi({ title: 'Cookbook', version: '1.0.0', description: 'Recipes.', tags: [], auth: { realm: 'cookbook', keys: parseApiKeys('') }, oauth })
    serveGuide(guided, { files: { 'llms.txt': '# Cookbook\n', 'skills/recipes/SKILL.md': '---\nname: recipes\ndescription: Use when finding recipes at {{origin}}.\n---\n\n# Recipes at {{origin}}\n', 'skills/recipes/references/soups.md': '# Soups at {{origin}}\n' }, vars: () => ({}), full: ['llms.txt'] })
    const index = await (await guided.request('/.well-known/agent-skills/index.json', { headers: FORGED })).json()
    expect(index.skills).toMatchObject([{ name: 'recipes', description: `Use when finding recipes at ${PUBLIC}.`, url: `${PUBLIC}/.well-known/agent-skills/recipes.tar.gz` }])
    const archive = await guided.request('/.well-known/agent-skills/recipes.tar.gz', { headers: FORGED })
    expect(archive.headers.get('cache-control')).toBe('public, max-age=3600')
    const unpacked = gunzipSync(new Uint8Array(await archive.arrayBuffer())).toString('utf8')
    expect(unpacked).toContain(`# Recipes at ${PUBLIC}`)
    expect(unpacked).not.toContain('elsewhere.example.test')
    // Without publicOrigin, each request's origin, as before
    const plain = await cookbookApi({ oauth: createOAuth({ name: 'Cookbook', signingKey: await generateOAuthKey(), store: memoryOAuthStore(), owner: async () => null }) })
    expect(await (await plain.request('/.well-known/api-catalog', { headers: FORGED })).text()).toContain('https://elsewhere.example.test/api')
  })

  it('without publicOrigin the metadata is no-store', async () => {
    const { app } = await oauthApp(memoryOAuthStore())
    for (const path of ['/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/mcp', '/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp', '/auth.md'])
      expect((await app.request(path)).headers.get('cache-control'), path).toBe('no-store')
    // The keys name no origin, so a shared cache may keep them
    expect((await app.request('/.well-known/jwks.json')).headers.get('cache-control')).toBe('public, max-age=300')
  })

  it('a registration never used lapses in a week; one used by a code or a device lives a year', async () => {
    const tick = clock()
    const store = memoryOAuthStore()
    const { app } = await oauthApp(store)
    const unused = await registered(app)
    const byCode = (await signedIn(app)).client_id
    const byDevice = await deviceSignedIn(app)
    // A client registered before registrations lapsed: no `used` flag, a year's life
    await store.put('client', 'client_before', { name: 'Before', redirectUris: [REDIRECT] }, nowSeconds() + 365 * DAY)
    tick(7 * DAY - 60)
    expect((await authorizePage(app, unused)).status).toBe(200)
    tick(120)
    const lapsed = await authorizePage(app, unused)
    expect(lapsed.status).toBe(400)
    expect(await lapsed.text()).toContain('Remove this connection in your app and add it again.')
    tick(350 * DAY)
    expect((await authorizePage(app, byCode)).status).toBe(200)
    expect((await deviceStart(app, byDevice)).status).toBe(200)
    expect((await authorizePage(app, 'client_before')).status).toBe(200)
    // A year from its first use, the used one lapses too
    tick(15 * DAY)
    expect((await authorizePage(app, byCode)).status).toBe(400)
  })

  it('a code approved before its unused registration lapsed still works after, and the client is not made again', async () => {
    const tick = clock()
    const { app } = await oauthApp(memoryOAuthStore())
    const client_id = await registered(app)
    tick(7 * DAY - 60)
    // An approval after the lapse is refused: the client is read again
    const browser = browserOf(app, { 'x-test-owner': OWNER })
    const late = ticketIn(await (await browser.request(`/oauth/authorize?${authorizeQuery(client_id)}`)).text())
    const approved = await approveSignIn(app, authorizeQuery(client_id), { headers: { 'x-test-owner': OWNER } })
    const code = new URL(approved.headers.get('location')!).searchParams.get('code')!
    tick(120)
    expect((await browser.post('/oauth/authorize', { ticket: late, decision: 'allow' }, { origin: ORIGIN })).status).toBe(400)
    const exchanged = await app.request('/oauth/token', form({ grant_type: 'authorization_code', code, client_id, redirect_uri: REDIRECT, code_verifier: VERIFIER }))
    expect(exchanged.status).toBe(200)
    const { refresh_token } = await exchanged.json()
    expect((await app.request('/oauth/token', form({ grant_type: 'refresh_token', refresh_token }))).status).toBe(200)
    expect(await (await authorizePage(app, client_id)).text()).toContain('Remove this connection in your app and add it again.')
  })

  it('past the cap a new registration evicts the oldest unused one', async () => {
    const tick = clock()
    const store = memoryOAuthStore()
    const { app } = await oauthApp(store, { maxUnusedClients: 3 })
    const used = (await signedIn(app)).client_id
    await store.put('client', 'client_before', { name: 'Before', redirectUris: [REDIRECT] }, nowSeconds() + 365 * DAY)
    const ids: string[] = []
    for (let n = 0; n < 4; n++) {
      ids.push(await registered(app))
      tick(1)
    }
    expect(await Promise.all(ids.map(async (id) => Boolean(await store.get('client', id))))).toEqual([false, true, true, true])
    // A used client and one from before the cap are never evicted
    expect(await store.get('client', used)).not.toBeNull()
    expect(await store.get('client', 'client_before')).not.toBeNull()
    expect(await (await authorizePage(app, ids[0]!)).text()).toContain('Remove this connection in your app and add it again.')
  })

  it('takes only a whole number of rows, zero or more, as a cap', async () => {
    const keyed = { name: 'Sample', signingKey: await generateOAuthKey(), store: memoryOAuthStore(), owner: async () => null }
    for (const wrong of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY]) {
      expect(() => createOAuth({ ...keyed, maxUnusedClients: wrong }), String(wrong)).toThrow(/maxUnusedClients/)
      expect(() => createOAuth({ ...keyed, maxUnusedTickets: wrong }), String(wrong)).toThrow(/maxUnusedTickets/)
    }
    expect(() => createOAuth({ ...keyed, maxUnusedClients: 0, maxUnusedTickets: 3 })).not.toThrow()
  })

  it('a burst of registrations is pruned and never stops a new one', async () => {
    const tick = clock()
    const db = await testDb()
    const store = await dbOAuthStore(db)
    const { app } = await oauthApp(store, { maxUnusedClients: 5 })
    const rowsOf = async (kind: string) => (await db.select({ n: count() }).from(oauthKeys).where(eq(oauthKeys.kind, kind)))[0]!.n
    for (let n = 0; n < 30; n++) expect((await register(app)).status).toBe(201)
    expect(await rowsOf('client')).toBe(5)
    const burst = await Promise.all(Array.from({ length: 10 }, () => register(app)))
    expect(burst.map((answer) => answer.status)).toEqual(Array(10).fill(201))
    expect((await register(app)).status).toBe(201)
    expect(await rowsOf('client')).toBe(5)

    // Expired rows leave the table on a write, at most once a minute
    await store.put('code', 'stale', { used: false }, nowSeconds() + 5)
    tick(10)
    await register(app)
    expect(await rowsOf('code')).toBe(1)
    tick(60)
    await register(app)
    expect(await rowsOf('code')).toBe(0)
  })

  it('caps stored consent tickets like unused registrations: past the cap the oldest open one goes', async () => {
    const tick = clock()
    const { app } = await joinApp(memoryOAuthStore(), { maxUnusedTickets: 2 })
    const client_id = await registered(app)
    const opened: { browser: ReturnType<typeof browserOf>; ticket: string }[] = []
    for (let n = 0; n < 3; n++) {
      const browser = browserOf(app)
      const ticket = ticketIn(await (await browser.request(`/oauth/authorize?${authorizeQuery(client_id)}`)).text())
      opened.push({ browser, ticket })
      tick(1)
    }
    const join = ({ browser, ticket }: { browser: ReturnType<typeof browserOf>; ticket: string }) => browser.post('/join', { ticket, invite: 'garden-42' })
    const evicted = await join(opened[0]!)
    expect([evicted.status, await evicted.text()]).toEqual([400, '<p>This sign-in expired: start again from your app.</p>'])
    expect((await join(opened[2]!)).status).toBe(302)
    // An answered ticket is not open: it never takes a place under the cap
    const browser = browserOf(app)
    const ticket = ticketIn(await (await browser.request(`/oauth/authorize?${authorizeQuery(client_id)}`)).text())
    expect((await join(opened[1]!)).status).toBe(302)
    expect((await join({ browser, ticket })).status).toBe(302)
  })

  it('the open endpoints are limited per trusted address, and token-endpoint junk never refuses a right code', async () => {
    const limits = { store: memoryGuardStore(), address: { header: 'x-forwarded-for' } }
    const { app } = await oauthApp(memoryOAuthStore(), { limits })
    // One proxy that appends: the last value is the address
    const from = (address: string) => ({ 'x-forwarded-for': `198.51.100.7, ${address}` })
    const refusedFor = async (answer: Response) => {
      expect(answer.status).toBe(429)
      expect(Number(answer.headers.get('retry-after'))).toBeGreaterThan(0)
      return answer
    }

    // Registrations, by /oauth/register and /agent/identity alike: 20 an hour per address
    for (let n = 0; n < 10; n++) expect((await register(app, from('203.0.113.1'))).status).toBe(201)
    for (let n = 0; n < 10; n++) expect((await app.request('/agent/identity', json({ type: 'anonymous' }, from('203.0.113.1')))).status).toBe(200)
    expect((await (await refusedFor(await register(app, from('203.0.113.1')))).json()).error).toBe('too_many_requests')
    await refusedFor(await app.request('/agent/identity', json({ type: 'anonymous' }, from('203.0.113.1'))))
    expect((await register(app, from('203.0.113.2'))).status).toBe(201)
    // IPv6 counts by its /64
    for (let n = 1; n <= 20; n++) expect((await register(app, from(`2001:db8:1:2::${n}`))).status).toBe(201)
    await refusedFor(await register(app, from('2001:db8:1:2:ffff::1')))
    expect((await register(app, from('2001:db8:1:3::1'))).status).toBe(201)

    // Device authorization: 20 an hour
    const { client_id: device } = await (await app.request('/oauth/register', json({ client_name: 'Terminal', grant_types: [DEVICE] }))).json()
    for (let n = 0; n < 20; n++) expect((await deviceStart(app, device, from('203.0.113.3'))).status).toBe(200)
    await refusedFor(await deviceStart(app, device, from('203.0.113.3')))

    // The token endpoint counts misses only, after the lookup: 30 a minute
    const right = await approvedCode(app)
    const junk = (n: number) => app.request('/oauth/token', { ...form({ grant_type: 'authorization_code', code: `code_junk${n}`, client_id: right.client_id, code_verifier: VERIFIER }), headers: { 'content-type': 'application/x-www-form-urlencoded', ...from('203.0.113.4') } })
    for (let n = 0; n < 25; n++) expect((await (await junk(n)).json()).error).toBe('invalid_grant')
    for (let n = 0; n < 5; n++) expect((await (await app.request('/oauth/token', { ...form({ grant_type: 'refresh_token', refresh_token: `rt_junk${n}` }), headers: { 'content-type': 'application/x-www-form-urlencoded', ...from('203.0.113.4') } })).json()).error).toBe('invalid_grant')
    await refusedFor(await junk(99))
    const exchanged = await app.request('/oauth/token', { ...form({ grant_type: 'authorization_code', code: right.code, client_id: right.client_id, redirect_uri: REDIRECT, code_verifier: right.verifier }), headers: { 'content-type': 'application/x-www-form-urlencoded', ...from('203.0.113.4') } })
    expect(exchanged.status).toBe(200)
    // A pending device poll is no miss
    const { device_code } = await (await deviceStart(app, device, from('203.0.113.5'))).json()
    for (let n = 0; n < 35; n++) expect((await app.request('/oauth/token', { ...form({ grant_type: DEVICE, device_code, client_id: device }), headers: { 'content-type': 'application/x-www-form-urlencoded', ...from('203.0.113.5') } })).status).toBe(400)

    // The sign-in page an app opens to anyone (approve): 60 a minute, then a 429 page
    const { app: open } = await joinApp(memoryOAuthStore(), { limits: { store: memoryGuardStore(), address: { header: 'x-forwarded-for' } } })
    const client_id = await registered(open)
    for (let n = 0; n < 60; n++) expect((await open.request(`/oauth/authorize?${authorizeQuery(client_id)}`, { headers: from('203.0.113.6') })).status).toBe(200)
    const page = await refusedFor(await open.request(`/oauth/authorize?${authorizeQuery(client_id)}`, { headers: from('203.0.113.6') }))
    expect(page.headers.get('content-type')).toContain('text/html')
    expect((await open.request(`/oauth/authorize?${authorizeQuery(client_id)}`, { headers: from('203.0.113.7') })).status).toBe(200)

    // Without limits (the default), nothing is counted
    const { app: unlimited } = await oauthApp(memoryOAuthStore())
    for (let n = 0; n < 25; n++) expect((await register(unlimited, from('203.0.113.1'))).status).toBe(201)
  })

  it('the owner is never counted against an address bucket', async () => {
    const { app } = await oauthApp(memoryOAuthStore(), { limits: { store: memoryGuardStore(), address: { header: 'x-forwarded-for' } } })
    const shared = { 'x-forwarded-for': '203.0.113.8' }
    const client_id = await registered(app)
    // Someone on the owner's address fills its buckets
    for (let n = 0; n < 60; n++) expect((await app.request(`/oauth/authorize?${authorizeQuery(client_id)}`, { headers: shared })).status).toBe(401)
    expect((await app.request(`/oauth/authorize?${authorizeQuery(client_id)}`, { headers: shared })).status).toBe(429)
    for (let n = 0; n < 20; n++) await register(app, shared)
    expect((await register(app, shared)).status).toBe(429)
    // The owner, signed in on that address, still signs in, registers and approves
    for (let n = 0; n < 5; n++) expect((await authorizePage(app, client_id, shared)).status).toBe(200)
    expect((await register(app, { ...shared, 'x-test-owner': OWNER })).status).toBe(201)
    const approved = await approveSignIn(app, authorizeQuery(client_id), { headers: { ...shared, 'x-test-owner': OWNER } })
    expect(approved.status).toBe(302)
  })

  it('limits group IPv6 by its /64 only from a named source, as a Workers app names cf-connecting-ip', async () => {
    const from = (address: string) => ({ 'cf-connecting-ip': address })
    // Named, as on Workers: two addresses in one /64 share a bucket
    const { app: named } = await oauthApp(memoryOAuthStore(), { limits: { store: memoryGuardStore(), address: { header: 'cf-connecting-ip' } } })
    for (let n = 0; n < 20; n++) expect((await register(named, from('2001:db8:5:6::1'))).status).toBe(201)
    expect((await register(named, from('2001:db8:5:6::2'))).status).toBe(429)
    expect((await register(named, from('2001:db8:5:7::1'))).status).toBe(201)
    // Unnamed, the default read takes the header as sent: each address of that /64 counts on its own
    const { app: unnamed } = await oauthApp(memoryOAuthStore(), { limits: { store: memoryGuardStore() } })
    for (let n = 0; n < 20; n++) expect((await register(unnamed, from('2001:db8:5:6::1'))).status).toBe(201)
    expect((await register(unnamed, from('2001:db8:5:6::1'))).status).toBe(429)
    expect((await register(unnamed, from('2001:db8:5:6::2'))).status).toBe(201)
  })

  it('claim calls count in the registration bucket, and the owner is never counted', async () => {
    const { app } = await oauthApp(memoryOAuthStore(), { limits: { store: memoryGuardStore(), address: { header: 'x-forwarded-for' } } })
    const registration = await (await app.request('/agent/identity', json({ type: 'anonymous', client_name: 'Night shift' }, { 'x-forwarded-for': '203.0.113.20' }))).json()
    const claim = (headers: Record<string, string>) => app.request('/agent/identity/claim', json({ claim_token: registration.claim_token, email: OWNER }, headers))
    const shared = { 'x-forwarded-for': '203.0.113.21' }
    // Each call writes a claim attempt: 20 an hour per address, with registrations
    for (let n = 0; n < 20; n++) expect((await claim(shared)).status).toBe(200)
    const refused = await claim(shared)
    expect(refused.status).toBe(429)
    expect((await refused.json()).error).toBe('too_many_requests')
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0)
    expect((await register(app, shared)).status).toBe(429)
    expect((await claim({ 'x-forwarded-for': '203.0.113.22' })).status).toBe(200)
    // The owner on that address is never counted
    for (let n = 0; n < 5; n++) expect((await claim({ ...shared, 'x-test-owner': OWNER })).status).toBe(200)
  })
})

oauthStoreContract('memory', async () => memoryOAuthStore())
oauthStoreContract('database (node:sqlite)', async () => dbOAuthStore(await testDb()))

describe('OAuth store in the database', () => {
  it('keeps what was issued across a restart and forgets what expired', async () => {
    const file = join(await mkdtemp(join(tmpdir(), 'oauth-')), 'state.sqlite')
    const later = Math.floor(Date.now() / 1000) + 3600
    const first = await dbOAuthStore(await openDb(`file:${file}`))
    await first.put('client', 'c1', { name: 'Claude' }, later)
    await first.put('code', 'old', { used: false }, Math.floor(Date.now() / 1000) - 1)
    await first.put('client', 'c2', { name: 'Gone' }, later)
    await first.delete('client', 'c2')
    const restarted = await dbOAuthStore(await openDb(`file:${file}`))
    expect(await restarted.get('client', 'c1')).toEqual({ name: 'Claude' })
    expect(await restarted.get('code', 'old')).toBeNull()
    expect(await restarted.get('client', 'c2')).toBeNull()
    expect(new DatabaseSync(file).prepare('select count(*) as n from oauth').get()).toEqual({ n: 1 })
  })

  it('indexes expiry, also in a database 1.29.0 made, whose rows still read', async () => {
    const file = join(await mkdtemp(join(tmpdir(), 'oauth-')), 'state.sqlite')
    const before = new DatabaseSync(file)
    before.exec("create table kit_migrations (feature text not null, step integer not null, applied_at text not null, primary key (feature, step)); insert into kit_migrations values ('oauth', 1, '2026-11-23')")
    before.exec(OAUTH_MIGRATIONS[0])
    before.prepare('insert into oauth values (?, ?, ?, ?)').run('client', 'client_before', JSON.stringify({ name: 'Before', redirectUris: [] }), Math.floor(Date.now() / 1000) + 3600)
    const store = await dbOAuthStore(await openDb(`file:${file}`))
    expect(await store.get('client', 'client_before')).toEqual({ name: 'Before', redirectUris: [] })
    const plan = new DatabaseSync(file).prepare('explain query plan delete from oauth where expires_at <= ?').all(0)
    expect(JSON.stringify(plan)).toContain('oauth_expires_at')
  })

  it('reads no row’s JSON to trim a kind that is within its cap', async () => {
    const sqlite = new DatabaseSync(':memory:')
    const asked: string[] = []
    const watched = { exec: (query: string) => sqlite.exec(query), prepare: (query: string) => (asked.push(query), sqlite.prepare(query)) }
    const store = await dbOAuthStore(await openDb(watched as unknown as DatabaseSync))
    for (const id of ['a', 'b']) await store.put('client', id, { used: false }, Math.floor(Date.now() / 1000) + 600)
    asked.length = 0
    await store.trim!('client', 5)
    expect(asked.filter((query) => query.includes('json_extract'))).toEqual([])
    await store.trim!('client', 1)
    expect(asked.filter((query) => query.includes('json_extract')).length).toBeGreaterThan(0)
    expect(await store.get('client', 'a')).toBeNull()
  })
})
