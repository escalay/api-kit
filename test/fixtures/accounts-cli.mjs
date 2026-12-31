/** Run inside a generated application with its own SDK and a disposable database. */
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import { createApp } from './src/app.ts'
import { generateOAuthKey, testDb } from './src/kit/index.ts'
import { signedInUser } from './src/kit/accounts/testing.ts'
import { auditLog } from './src/kit/audit/index.ts'
import { approveSignIn } from './src/kit/testing/index.ts'
import { createCli } from './sdk/cli/engine/index.ts'

const db = await testDb()
const origin = 'http://localhost'
const secret = randomBytes(32).toString('hex')
const app = await createApp({ db, env: { PUBLIC_ORIGIN: origin, ACCOUNTS_SECRET: secret, OAUTH_SIGNING_KEY: await generateOAuthKey() } })
const me = await signedInUser(db, { secret })
const form = (path, fields, headers = {}) => app.request(path, {
  method: 'POST', headers: { ...headers, 'sec-fetch-site': 'same-origin', 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(fields),
})
const snapshot = JSON.parse(readFileSync('sdk/cli/commands.json', 'utf8'))
let output, diagnostic, time = Date.now()
let renewals = 0
const run = async (...argv) => {
  output = diagnostic = ''
  const cli = createCli({
    name: 'studio', envPrefix: 'STUDIO', version: '1.0.0', snapshot,
    fetch: async (url, init) => {
      if (String(init?.body).includes('grant_type=refresh_token')) renewals++
      return app.request(String(url), init)
    },
    io: {
      configDir: './profiles', env: {}, interactive: true, stdin: Readable.from([]),
      stdout: { write: (text) => { output += text } }, stderr: { write: (text) => { diagnostic += text } },
      now: () => time,
      sleep: async (ms) => {
        time += ms
        const code = /shows ([A-Z]{4}-[A-Z]{4})/.exec(diagnostic)?.[1]
        assert.ok(code)
        const approval = await form('/oauth/device', { user_code: code, decision: 'allow' }, me.headers)
        assert.equal(approval.status, 200)
      },
      openBrowser: async (url) => {
        const accepted = await approveSignIn(app, new URL(url).searchParams, { headers: me.headers })
        const redirect = new URL(accepted.headers.get('location'))
        assert.equal(redirect.hostname, '127.0.0.1')
        assert.equal((await fetch(redirect)).status, 200)
        return true
      },
    },
  })
  assert.equal(await cli.run(argv), 0, argv.join(' ') + ' ' + diagnostic.replace(/shows .+/, 'shows [code]'))
  return output
}

for (const mode of [[], ['--device']]) {
  await run('auth', 'login', origin, ...mode)
  assert.ok((await run('account', 'view')).includes(me.email))
  const before = renewals
  time += 2 * 3600000
  assert.ok((await run('account', 'view')).includes(me.workspace))
  assert.ok(renewals > before)
  await run('auth', 'logout')
}
const history = await db.select().from(auditLog)
assert.equal(history.filter((row) => row.action === 'app.connected').length, 2)
assert.equal(history.filter((row) => row.action === 'app.revoked' && row.workspace === me.workspace).length, 2)
assert.ok(!JSON.stringify(history).includes(me.email))

const issued = await app.request('/api/account/keys', {
  method: 'POST', headers: { ...me.headers, 'content-type': 'application/json' },
  body: JSON.stringify({ name: 'test automation', scopes: ['read', 'write'] }),
})
assert.equal(issued.status, 201)
const { id, key } = await issued.json()
assert.ok(key && id)
const headers = { authorization: 'Bearer ' + key, 'content-type': 'application/json' }
const made = await app.request('/api/recipes', { method: 'POST', headers, body: JSON.stringify({ title: 'Bread' }) })
assert.equal(made.status, 201)
const recipe = await made.json()
assert.equal(recipe.workspaceId, me.workspace)
const list = () => app.request('/mcp', {
  method: 'POST', headers: { ...headers, accept: 'application/json, text/event-stream' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_recipes', arguments: {} } }),
})
const listed = await list()
assert.equal(listed.status, 200)
assert.ok((await listed.text()).includes('Bread'))
assert.equal((await app.request('/api/account/keys/' + id, { method: 'DELETE', headers: me.headers })).status, 204)
assert.equal((await app.request('/api/recipes', { headers })).status, 401)
assert.equal((await list()).status, 401)

const html = await (await app.request('/docs', { headers: { accept: 'text/html' } })).text()
assert.match(html, /scalar/i)
assert.match(html, /openapi\.json/)
const doc = await (await app.request('/openapi.json')).json()
assert.match(doc.info.description, /workspace/)
assert.match(doc.components.securitySchemes.oauth.description, /workspace/)
assert.match(doc.components.securitySchemes.apiKey.description, /personal key/i)
const metadata = await (await app.request('/.well-known/oauth-protected-resource/mcp')).json()
assert.equal(metadata.resource, origin + '/mcp')
assert.deepEqual(metadata.authorization_servers, [origin])
const authServer = await (await app.request('/.well-known/oauth-authorization-server')).json()
assert.ok(authServer.code_challenge_methods_supported.includes('S256'))
assert.equal(authServer.issuer, origin)
assert.ok(doc.paths['/api/account/keys'].post)
assert.ok(doc.paths['/api/recipes'].get)
assert.deepEqual(doc.components.securitySchemes.oauth['x-default-scopes'], ['read'])
const flow = doc.components.securitySchemes.oauth.flows.authorizationCode
assert.equal(flow['x-usePkce'], 'SHA-256')
assert.equal(flow['x-scalar-redirect-uri'], origin + '/docs')
const verifier = randomBytes(32).toString('base64url')
const client_id = flow['x-scalar-client-id']
const redirect_uri = flow['x-scalar-redirect-uri']
const approved = await approveSignIn(app, {
  client_id, redirect_uri, response_type: 'code', state: 'test', scope: 'read write',
  code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
}, { headers: me.headers })
const back = new URL(approved.headers.get('location'))
assert.equal(back.origin + back.pathname, redirect_uri)
const tokens = await form(flow.tokenUrl, { grant_type: 'authorization_code', client_id, redirect_uri, code: back.searchParams.get('code'), code_verifier: verifier })
assert.equal(tokens.status, 200)
const session = await tokens.json()
assert.equal(session.scope, 'read')
const fromDocs = await app.request('/api/account', { headers: { authorization: 'Bearer ' + session.access_token } })
assert.equal((await fromDocs.json()).id, me.id)
