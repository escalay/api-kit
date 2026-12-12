import { createHash, randomBytes } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { createAgentApi, createOAuth, generateOAuthKey, memoryOAuthStore } from '../src/index.js'
import { approveSignIn } from '../src/testing/index.js'
import { browserLogin, deviceLogin } from '../templates/sdk/sdk/cli/engine/auth.js'

const id = 'https://reader.example/client.json'
const redirect = 'https://reader.example/callback'
const metadata = { client_id: id, client_name: 'Reader', redirect_uris: [redirect], token_endpoint_auth_method: 'none' }
const deviceGrant = 'urn:ietf:params:oauth:grant-type:device_code'
const native = { ...metadata, application_type: 'native', grant_types: ['authorization_code', 'refresh_token', deviceGrant], redirect_uris: ['http://127.0.0.1/callback'] }

const sample = async (resolve?: (client: string) => Promise<unknown>) => {
  const oauth = createOAuth({ name: 'Books', owner: async () => 'owner@example.test', signingKey: await generateOAuthKey(), store: memoryOAuthStore(), clientIdMetadata: resolve })
  const app = createAgentApi({ title: 'Books', description: 'Books.', version: '1.0.0', tags: [], auth: { realm: 'books', keys: new Map() }, oauth })
  const verifier = randomBytes(32).toString('base64url')
  const query = new URLSearchParams({ client_id: id, redirect_uri: redirect, response_type: 'code', code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'), resource: 'http://localhost/mcp' })
  return { app, verifier, query, oauth }
}

it('accepts a trusted metadata client through PKCE and checks its document again before approval', async () => {
  const resolve = vi.fn(async () => metadata)
  const { app, verifier, query } = await sample(resolve)
  expect(await (await app.request('/.well-known/oauth-authorization-server')).json()).toMatchObject({ client_id_metadata_document_supported: true })
  const consent = await approveSignIn(app, query)
  expect(resolve).toHaveBeenCalledTimes(2)
  const code = new URL(consent.headers.get('location')!).searchParams.get('code')!
  const response = await app.request('/oauth/token', {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'authorization_code', client_id: id, code, redirect_uri: redirect, code_verifier: verifier, resource: 'http://localhost/mcp' }),
  })
  expect(response.status).toBe(200)
  expect(await response.json()).toMatchObject({ token_type: 'Bearer' })
})

it('advertises no resolver by default and rejects unknown clients or invalid metadata before redirecting', async () => {
  const off = await sample()
  expect(await (await off.app.request('/.well-known/oauth-authorization-server')).json()).not.toHaveProperty('client_id_metadata_document_supported')
  const documents = [null, {}, { ...metadata, client_id: id + 'x' }, { ...metadata, redirect_uris: [] }, { ...metadata, client_name: '' }, { ...metadata, redirect_uris: [redirect + '/other'] }]
  const resolve = vi.fn(async () => documents.shift())
  const { app, query } = await sample(resolve)
  while (documents.length) {
    const response = await app.request('/oauth/authorize?' + query)
    expect(response.status).toBe(400)
    expect(response.headers.has('location')).toBe(false)
  }
  resolve.mockClear()
  for (const client of ['http://reader.example/client', 'https://reader.example', id + '#fragment']) {
    query.set('client_id', client)
    expect((await app.request('/oauth/authorize?' + query)).status).toBe(400)
  }
  expect(resolve).not.toHaveBeenCalled()
})

it('allows native metadata clients to vary only the loopback IP port', async () => {
  const { app, query } = await sample(async () => native)
  for (const uri of ['http://localhost:8926/callback', 'http://127.0.0.1:8926/other', 'http://127.0.0.1:8926/callback?test=1', 'http://127.0.0.1:8926/path/../callback', 'https://127.0.0.1:8926/callback']) {
    query.set('redirect_uri', uri)
    expect((await app.request('/oauth/authorize?' + query)).status).toBe(400)
  }
  const remote = await sample(async () => ({ ...metadata, application_type: 'native' }))
  remote.query.set('redirect_uri', 'https://reader.example:8926/callback')
  expect((await remote.app.request('/oauth/authorize?' + remote.query)).status).toBe(400)
})

it('signs in the generated CLI through both native flows against a trusted server, without dynamic registration', async () => {
  const { app } = await sample(async (client) => client === id ? native : null)
  const resource = 'http://localhost/mcp'
  const urls: string[] = []
  const send: typeof fetch = async (input, init) => {
    const url = String(input)
    urls.push(url)
    if (url.endsWith('/oauth/token')) expect(new URLSearchParams(String(init?.body)).get('resource')).toBe(resource)
    return app.request(url, init)
  }
  let code = ''
  const login = { clientId: id, app: 'reader', url: 'http://localhost', send, signal: new AbortController().signal, now: Date.now, tell: (text: string) => { code = /shows ([A-Z]{4}-[A-Z]{4})/.exec(text)?.[1] ?? '' } }
  const browser = await browserLogin({
    ...login,
    open: async (url) => {
      const request = new URL(url).searchParams
      expect(request.get('client_id')).toBe(id)
      expect(request.get('resource')).toBe(resource)
      const consent = await approveSignIn(app, request)
      expect((await fetch(consent.headers.get('location')!)).status).toBe(200)
      return true
    },
  })
  expect(browser).toMatchObject({ clientId: id, resource, accessToken: expect.any(String) })
  const device = await deviceLogin({
    ...login,
    sleep: async () => {
      expect(code).toBeTruthy()
      expect((await app.request('/oauth/device?user_code=' + code)).status).toBe(200)
      const approved = await app.request('/oauth/device', { method: 'POST', headers: { 'sec-fetch-site': 'same-origin' }, body: new URLSearchParams({ user_code: code, decision: 'allow' }) })
      expect(approved.status).toBe(200)
    },
  })
  expect(device).toMatchObject({ clientId: id, resource, accessToken: expect.any(String) })
  expect(urls.filter((url) => url.endsWith('/oauth/register'))).toEqual([])
})

it('requires a device grant and checks the metadata again at approval and collection', async () => {
  let doc: unknown = metadata
  const { app } = await sample(async () => doc)
  const start = () => app.request('/oauth/device_authorization', { method: 'POST', body: new URLSearchParams({ client_id: id }) })
  expect((await start()).status).toBe(401)
  doc = { ...native, token_endpoint_auth_methods_supported: ['client_secret_post'] }
  expect((await start()).status).toBe(401)
  doc = native
  const { device_code, user_code } = await (await start()).json()
  const accept = () => app.request('/oauth/device', { method: 'POST', headers: { 'sec-fetch-site': 'same-origin' }, body: new URLSearchParams({ user_code, decision: 'allow' }) })
  doc = null
  expect((await accept()).status).toBe(400)
  doc = native
  expect((await accept()).status).toBe(200)
  doc = null
  const token = await app.request('/oauth/token', { method: 'POST', body: new URLSearchParams({ grant_type: deviceGrant, device_code, client_id: id }) })
  expect(token.status).toBe(400)
  expect(await token.json()).toMatchObject({ error: 'invalid_grant' })
})
