import { describe, expect, it, vi } from 'vitest'
import { browserLogin, deviceLogin, metadataOf, refreshProfile, revokeProfile, type Profile, type ProfileStore } from '../templates/sdk/sdk/cli/engine/auth.js'
import { EXIT, mcpClient, PROTOCOL } from '../templates/sdk/sdk/cli/engine/mcp.js'

const root = 'https://catalog.example.test'
const resource = root + '/recipes/mcp'
const issuer = 'https://login.example.test/tenant'
const pointer = root + '/.well-known/oauth-protected-resource/recipes/mcp'
const authorization = {
  issuer,
  token_endpoint: issuer + '/token',
  registration_endpoint: issuer + '/clients',
  device_authorization_endpoint: issuer + '/device',
  authorization_endpoint: issuer + '/authorize',
  revocation_endpoint: issuer + '/revoke',
  authorization_response_iss_parameter_supported: true,
  code_challenge_methods_supported: ['S256'],
}
const challenge = (url = pointer) => new Response(null, { status: 401, headers: { 'www-authenticate': `Basic realm="API", Bearer realm="Catalog, Inc.", resource_metadata="${url}", scope="read"` } })
const login = { app: 'recipes', url: root + '/recipes', signal: new AbortController().signal, sleep: async () => {}, tell: () => {}, now: () => 10_000 }
const server = (overrides: Record<string, () => Response> = {}) => {
  const calls: { url: string; init?: RequestInit }[] = []
  const routes: Record<string, () => Response> = {
    [resource]: () => challenge(),
    [pointer]: () => Response.json({ resource, authorization_servers: [issuer], scopes_supported: ['read', 'write'] }),
    [issuer + '/.well-known/openid-configuration']: () => Response.json(authorization),
    [authorization.registration_endpoint]: () => Response.json({ client_id: 'sample' }),
    [authorization.device_authorization_endpoint]: () => Response.json({ device_code: 'example', user_code: 'ABCDEFGH', verification_uri: issuer + '/verify', expires_in: 60 }),
    [authorization.token_endpoint]: () => Response.json({ access_token: 'fixture', refresh_token: 'renewable', expires_in: 600 }),
    [authorization.revocation_endpoint]: () => new Response(null, { status: 200 }),
    ...overrides,
  }
  const send: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), init })
    return routes[String(input)]?.() ?? new Response(null, { status: 404 })
  }
  return { send, calls }
}

const stored = (profile: Profile): ProfileStore => ({
  file: 'fixture',
  read: () => ({ profiles: { sample: profile } }),
  write: () => {},
  locked: async (run) => run(),
})

describe('MCP sign-in discovery', () => {
  it('uses the challenge, probes tenant metadata in order and binds sign-in and refresh to one resource', async () => {
    const { send, calls } = server()
    const profile = await deviceLogin({ ...login, send })
    expect(profile).toMatchObject({ resource, issuer, clientId: 'sample' })
    expect(calls.slice(0, 5).map((call) => call.url)).toEqual([
      resource, pointer, 'https://login.example.test/.well-known/oauth-authorization-server/tenant',
      'https://login.example.test/.well-known/openid-configuration/tenant', issuer + '/.well-known/openid-configuration',
    ])
    expect(JSON.parse(String(calls[5]!.init?.body))).toMatchObject({ application_type: 'native', token_endpoint_auth_method: 'none' })
    expect(new URLSearchParams(String(calls[6]!.init?.body)).get('scope')).toBe('read')
    await refreshProfile({ ...login, send, name: 'sample', store: stored(profile), stale: profile.accessToken })
    const forms = calls.filter((call) => call.url === authorization.token_endpoint || call.url === authorization.device_authorization_endpoint)
    expect(forms.map((call) => new URLSearchParams(String(call.init?.body)).get('resource'))).toEqual([resource, resource, resource])
    expect(calls.every(({ init }) => init?.redirect === 'error' && !new Headers(init.headers).has('authorization'))).toBe(true)
  })

  it('falls back to the path then the root metadata when no challenge named a document', async () => {
    const { send, calls } = server({
      [resource]: () => new Response(null, { status: 401 }),
      [pointer]: () => new Response(null, { status: 404 }),
      [root + '/.well-known/oauth-protected-resource']: () => Response.json({ resource: root, authorization_servers: [issuer] }),
    })
    expect(await metadataOf(login.url, send, login.app)).toMatchObject({ resource: root, issuer })
    expect(calls.slice(0, 3).map((call) => call.url)).toEqual([resource, pointer, root + '/.well-known/oauth-protected-resource'])
  })

  it('uses a client ID metadata document when advertised, falling back to native registration otherwise', async () => {
    const clientId = 'https://cli.example.test/recipes.json'
    const optedIn = server({ [issuer + '/.well-known/openid-configuration']: () => Response.json({ ...authorization, client_id_metadata_document_supported: true }) })
    expect((await deviceLogin({ ...login, clientId, send: optedIn.send })).clientId).toBe(clientId)
    expect(optedIn.calls.some((call) => call.url === authorization.registration_endpoint)).toBe(false)
    expect((await deviceLogin({ ...login, clientId, send: server().send })).clientId).toBe('sample')
  })

  it('selects a pre-registered issuer explicitly and rejects an empty token reply', async () => {
    const clientId = { issuer, id: 'public-client' }
    const { send, calls } = server({ [pointer]: () => Response.json({ resource, authorization_servers: ['https://other.example.test', issuer] }) })
    expect(await deviceLogin({ ...login, clientId, send })).toMatchObject({ clientId: clientId.id, issuer })
    expect(calls.some(({ url }) => url.startsWith('https://other.example.test') || url.endsWith('/clients'))).toBe(false)
    const empty = server({ [authorization.token_endpoint]: () => Response.json({}) })
    await expect(deviceLogin({ ...login, send: empty.send })).rejects.toMatchObject({ exitCode: EXIT.signIn })
  })

  it('rejects mismatched protected resources, issuers, redirects and token endpoints before use', async () => {
    for (const [location, answer] of [
      [resource, () => challenge('https://unrelated.example.test/metadata')],
      [pointer, () => Response.json({ resource: root, authorization_servers: [issuer] })],
      [pointer, () => Response.json({ resource, authorization_servers: ['http://login.example.test'] })],
      [pointer, () => Response.redirect('https://unrelated.example.test/metadata')],
      [issuer + '/.well-known/openid-configuration', () => Response.json({ ...authorization, issuer: issuer + '/' })],
      [issuer + '/.well-known/openid-configuration', () => Response.json({ ...authorization, token_endpoint: root + '/token' })],
    ] as const) {
      const { send, calls } = server({ [location]: answer })
      await expect(deviceLogin({ ...login, send })).rejects.toMatchObject({ exitCode: EXIT.signIn })
      expect(calls.some(({ url }) => url.endsWith('/clients') || url.endsWith('/token') || url.includes('unrelated'))).toBe(false)
    }
  })

  it('never sends stored credentials to an issuer that has changed', async () => {
    const profile = { url: login.url, clientId: 'sample', issuer: 'https://old.example.test', resource, refreshToken: 'offline' }
    const { send, calls } = server()
    await expect(refreshProfile({ ...login, name: 'sample', store: stored(profile), send })).rejects.toMatchObject({ exitCode: EXIT.signIn })
    await revokeProfile(profile, send, login.app)
    expect(calls.some(({ init }) => String(init?.body).includes('offline'))).toBe(false)
  })

  it('requires S256 before opening a browser and checks issuer equality on success and denial', async () => {
    const bad = server({ [issuer + '/.well-known/openid-configuration']: () => Response.json({ ...authorization, code_challenge_methods_supported: ['plain'] }) })
    const open = vi.fn(async () => true)
    await expect(browserLogin({ ...login, open, send: bad.send })).rejects.toThrow('S256')
    expect(open).not.toHaveBeenCalled()
    for (const response of [{ code: 'example' }, { error: 'access_denied', iss: issuer + '/' }, { code: 'example', iss: 'https://other.example.test' }]) {
      const { send, calls } = server()
      const open = async (url: string) => {
        const request = new URL(url).searchParams
        expect(request.get('resource')).toBe(resource)
        const callback = new URL(request.get('redirect_uri')!)
        callback.searchParams.set('state', request.get('state')!)
        for (const [key, value] of Object.entries(response)) callback.searchParams.set(key, value)
        expect((await fetch(callback)).status).toBe(400)
        return true
      }
      await expect(browserLogin({ ...login, send, open })).rejects.toThrow('issuer')
      expect(calls.some(({ url }) => url === authorization.token_endpoint)).toBe(false)
    }
  })
})

describe('modern MCP responses', () => {
  const clientFor = (fetch: typeof globalThis.fetch) => mcpClient({ url: root, fetch, signIn: 'sign in', bearer: async () => undefined })
  it('reports the supported versions from a structured protocol error, including on HTTP 400', async () => {
    for (const status of [200, 400]) {
      const client = clientFor(async () => Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32022, message: 'unsupported', data: { supported: ['2025-11-25'] } } }, { status }))
      await expect(client.listTools()).rejects.toMatchObject({ exitCode: EXIT.server, message: expect.stringContaining(PROTOCOL) })
      await expect(client.listTools()).rejects.toThrow('2025-11-25')
    }
  })

  it('reads a CRLF stream with progress events and an unrelated RPC id', async () => {
    const stream = [{ jsonrpc: '2.0', method: 'notifications/progress' }, { jsonrpc: '2.0', id: 42, result: { tools: [1] } }, { jsonrpc: '2.0', id: 1, result: { tools: [] } }]
    const client = clientFor(async () => new Response(stream.map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`).join(''), { headers: { 'content-type': 'text/event-stream' } }))
    expect(await client.listTools()).toEqual({ tools: [] })
  })

  it('rejects a JSON response for a different request and never refreshes on a forbidden call', async () => {
    const mismatch = clientFor(async () => Response.json({ jsonrpc: '2.0', id: 2, result: { tools: [] } }))
    await expect(mismatch.listTools()).rejects.toThrow('did not match')
    const refresh = vi.fn(async () => true)
    const forbidden = mcpClient({ url: root, signIn: 'sign in', bearer: async () => 'sample', refresh, fetch: async (_url, init) => {
      expect(init?.redirect).toBe('error')
      return new Response(null, { status: 403 })
    } })
    await expect(forbidden.listTools()).rejects.toMatchObject({ exitCode: EXIT.signIn })
    expect(refresh).not.toHaveBeenCalled()
  })
})
