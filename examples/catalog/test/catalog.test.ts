import { randomUUID } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import sharp from 'sharp'
import { createApp } from '../src/app.js'
import { hashApiKey, openDb, parseApiKeys } from '../src/kit/index.js'
import {
  approveSignIn,
  callMcp,
  connectAgent,
  examplesCheck,
  lintOpenApi,
  softAuthenticator,
  toolRoutes,
  toolsRun,
} from '../src/kit/testing/index.js'
import { scenarios } from './scenarios.js'

const check = scenarios('server')
check(['jobs', 'processing', 'object-store', 'observability'], 'renders a private object and acknowledges a queue batch', async () => {
  const { memoryObjects } = await import('../src/kit/object-store/index.js')
  const { consumeBatch } = await import('../src/kit/jobs/index.js')
  const { forgery } = await import('../src/kit/processing/index.js')
  const { observe } = await import('../src/kit/observability/index.js')
  const objects = memoryObjects()
  const key = 'incoming/sample'
  const photo = await sharp({ create: {width:5,height:5,channels:3,background:'#abcd12'} }).png().toBuffer()
  await objects.put(key,photo,'image/png')
  let ack = false, observed = false
  const sha256 = 'a'.repeat(64)
  const processor = forgery({url:'https://test.invalid',token:'test'.repeat(8),fetch:async () => Response.json({key:'processed/'+sha256+'.jpg',sha256,bytes:42,palette:[]})})
  await consumeBatch<string>({messages:[{body:{id:'test',job:key},ack(){ack=true},retry(){throw new Error('render failed')}}]},
    {consume: (entry,run) => run(entry.job,entry.id)}, async (id) => {
      expect(await objects.get(id,1024)).toHaveLength(photo.length)
      await observe({record: async () => {observed=true}},'image',() => processor.image({key:id}))
    })
  expect(ack && observed).toBe(true)
})
const publicOrigin = 'http://localhost'
const bearer = randomUUID()
const headers = { authorization: 'Bearer ' + bearer, 'content-type': 'application/json' }
const keys = parseApiKeys('owner:' + hashApiKey(bearer))
const mails: { subject: string }[] = []
const sample = async (file = ':memory:') => {
  const service = await createApp({ db: await openDb(file), publicOrigin, keys, setupCode: 'sample-setup-code', sendMail: async (mail) => void mails.push(mail) })
  const call = (path: string, method = 'GET', body?: unknown) =>
    service.app.request(new URL(path, publicOrigin).href, { method, headers, body: JSON.stringify(body) })
  return { ...service, call }
}
const image = async () =>
  'data:image/png;base64,' +
  (
    await sharp({ create: { width: 12, height: 12, channels: 3, background: '#ec512d' } })
      .png()
      .toBuffer()
  ).toString('base64')

check(['accounts', 'audit'], 'gives a visitor an account that reads prints, never the owner’s boards, and logs what they do', async () => {
  const { app, call } = await sample()
  const post = (path: string, body: unknown) => app.request(publicOrigin + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  await post('/auth/email-otp/send-verification-otp', { email: 'sam@example.com', type: 'sign-in' })
  const signedIn = await post('/auth/sign-in/email-otp', { email: 'sam@example.com', otp: mails.at(-1)!.subject.slice(0, 6) })
  const visitor = { authorization: 'Bearer ' + signedIn.headers.get('set-auth-token') }
  expect((await app.request(publicOrigin + '/api/v1/prints', { headers: visitor })).status).toBe(200)
  expect((await app.request(publicOrigin + '/api/boards', { headers: visitor })).status).toBe(403)
  expect((await app.request(publicOrigin + '/api/account', { method: 'DELETE', headers: visitor })).status).toBe(204)
  const log = await (await call('/api/audit')).json()
  expect(log._embedded.entries.map((entry: { action: string }) => entry.action)).toEqual(['user.deleted', 'user.signed_in', 'user.joined'])
})

check(
  ['core', 'brand', 'guide', 'pagination', 'web'],
  'serves the built app, its guide, and two distinct pages',
  async () => {
    const { app, call } = await sample()
    expect((await app.request('/api/v1/prints')).status).toBe(401)
    const html = await (await app.request('/app/')).text()
    expect(html).toContain('Forma')
    expect(html).toContain('/icon.svg')
    expect((await app.request(html.match(/src="(\/assets\/[^"]+.js)"/)![1]!)).status).toBe(200)
    expect(await (await app.request('/llms.txt')).text()).toContain('search_prints')
    const page = await (await call('/api/v1/prints?limit=1')).json()
    const next = await (await call(page._links.next.href)).json()
    expect(page._embedded.prints[0].id).toBe('orbit')
    expect(next._embedded.prints[0].id).toBe('current')
  },
)

check(
  ['mcp', 'testing', 'vector-search', 'vectors', 'a2a'],
  'finds the same print through REST, MCP and A2A and exercises all root tools',
  async () => {
    const { app, tools, call } = await sample()
    const spec = await (await app.request('/openapi.json')).json()
    expect(lintOpenApi(spec)).toEqual([])
    expect(examplesCheck(spec)).toEqual([])
    expect(toolRoutes(tools, spec)).toEqual([])
    const id = (await (await call('/api/boards')).json())._embedded.boards[0].id
    const args = {
      search_prints: { q: 'orange' },
      search_prints_by_image: { image: await image() },
      similar_prints: { id: 'orbit' },
      list_boards: {},
      create_board: { name: 'Spring' },
      get_board: { id },
      save_to_board: { id, ref: 'print:orbit' },
      remove_from_board: { id, ref: 'print:orbit' },
      list_features: {},
      switch_feature: { key: 'search', state: 'off', preview: true },
      get_telemetry: {},
    }
    expect(await toolsRun(tools, app, args, { headers })).toEqual([])
    const catalog = await (await call('/api/v1/search?q=orange')).json()
    expect(catalog._embedded.results[0].item.title).toBe('Solar orbit')
    const mcp = await callMcp(app, 'tools/call', {
      bearer,
      params: { name: 'search_prints', arguments: { q: 'orange' } },
    })
    expect(mcp.result?.structuredContent).toMatchObject({ _embedded: catalog._embedded })
    const a2a = await app.request('/a2a', {
      method: 'POST',
      headers: { ...headers, 'a2a-version': '1.0' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'SendMessage',
        params: { message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'orange' }] } },
      }),
    })
    expect((await a2a.json()).result.task.artifacts[0].parts[1].data._embedded).toEqual(catalog._embedded)
  },
)

check(['db', 'boards'], 'keeps a board across separate connections to the same file', async () => {
  const db = join(await mkdtemp(join(tmpdir(), 'forma-')), 'catalog.sqlite')
  const { call } = await sample(db)
  const { id } = await (await call('/api/boards', 'POST', { name: 'My board' })).json()
  const item = '/api/boards/' + id + '/items/print:orbit'
  expect((await call(item, 'PUT', {})).status).toBe(201)
  const second = await sample(db)
  expect((await (await second.call('/api/boards/' + id)).json())._embedded.items[0].item.title).toBe('Solar orbit')
  expect((await second.call(item, 'DELETE')).status).toBe(204)
  expect((await (await call('/api/boards/' + id)).json()).items).toBe(0)
})

check(
  ['keys', 'people', 'setup'],
  'claims an owner with a test passkey, signs in, creates a key and revokes it',
  async () => {
    const { app } = await sample()
    const device = await softAuthenticator()
    const post = async (path: string, data: unknown, cookie = '') =>
      app.request(publicOrigin + path, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' },
        body: JSON.stringify(data),
      })
    const { enrolment } = await (
      await post('/api/setup/claim', { code: 'sample-setup-code', email: 'studio@example.test' })
    ).json()
    const { challengeId, options } = await (await post('/api/session/passkeys/register/options', { enrolment })).json()
    const registered = await post('/api/session/passkeys/register/verify', {
      challengeId,
      enrolment,
      response: await device.register(options, publicOrigin),
      name: 'Browser',
    })
    expect(registered.ok).toBe(true)
    const login = await (await post('/api/session/passkeys/login/options', {})).json()
    const session = await post('/api/session/passkeys/login/verify', {
      challengeId: login.challengeId,
      response: await device.login(login.options, publicOrigin),
    })
    const cookie = session.headers.get('set-cookie')!.split(';')[0]!
    const { id, key } = await (await post('/api/keys', { name: 'reader', scopes: ['read'] }, cookie)).json()
    const access = () => app.request('/api/v1/prints', { headers: { authorization: 'Bearer ' + key } })
    expect((await access()).status).toBe(200)
    expect(
      (await app.request('/api/keys/' + id, { method: 'DELETE', headers: { cookie, 'sec-fetch-site': 'same-origin' } }))
        .status,
    ).toBe(204)
    expect((await access()).status).toBe(401)
  },
)

check(['sharing', 'oauth'], 'allows a guest agent to open only the invited board', async () => {
  const { app, call } = await sample()
  const { id } = await (await call('/api/boards', 'POST', { name: 'Spring' })).json()
  const other = await (await call('/api/boards', 'POST', { name: 'Fall' })).json()
  const invitation = await (
    await call('/api/spaces/' + id + '/invites', 'POST', { label: 'Guest', scope: 'read' })
  ).json()
  const { tokens } = await connectAgent(app, {
    address: invitation.address,
    approve: (query) =>
      approveSignIn(app, query, { form: { action: '/sharing/join', fields: { code: invitation.code } } }),
  })
  expect(tokens?.scope).toBe('read')
  const guest = tokens!.access_token
  const result = await callMcp(app, 'tools/call', {
    bearer: guest,
    path: new URL(invitation.address).pathname,
    params: { name: 'view_collection', arguments: {} },
  })
  expect(result.result?.structuredContent).toMatchObject({ name: 'Spring' })
  for (const path of ['/api/boards/' + other.id, '/api/boards', '/api/keys']) {
    expect((await app.request(path, { headers: { authorization: 'Bearer ' + guest } })).status).toBe(401)
  }
})

check(
  ['streams', 'events', 'webhooks'],
  'resumes output and verifies a signed delivery inside this process',
  async () => {
    const { call } = await sample()
    const first = await (await call('/api/v1/proof/output?limit=8')).json()
    const last = await (await call('/api/v1/proof/output?offset=' + first.nextOffset)).json()
    expect(first.text + last.text).toContain('Loading the print collection')
    expect(last.eof).toBe(true)
    await expect.poll(async () => (await (await call('/api/v1/events')).json()).deliveries[0].status).toBe('delivered')
    const feed = await (await call('/api/v1/events')).json()
    expect(feed.events[0].type).toBe('proof.ready')
    expect((await (await call('/api/v1/events?after=' + feed.nextAfter)).json()).events).toEqual([])
  },
)

check(['switches', 'telemetry'], 'disables search and inspects a local-only report', async () => {
  const { call } = await sample()
  const report = await (await call('/api/telemetry')).json()
  expect(report.body.report).toEqual({ boards: '1-10' })
  expect((await call('/api/features/search', 'PATCH', { on: false })).status).toBe(200)
  expect((await call('/api/v1/search?q=orange')).status).toBe(403)
  expect((await call('/api/v1/prints')).status).toBe(200)
})

it('only starts preview sessions for the local web app', async () => {
  const { app } = await createApp({ db: await openDb(':memory:'), publicOrigin, demo: true })
  const preview = (origin: string) =>
    app.request(publicOrigin + '/local/session', { method: 'POST', headers: { origin, 'x-forma': 'preview' } })
  expect((await preview('https://example.org')).status).toBe(403)
  const local = await preview(publicOrigin)
  expect(local.status).toBe(204)
  expect(local.headers.get('set-cookie')).toContain('HttpOnly')
})
