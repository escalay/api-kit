import { DatabaseSync } from 'node:sqlite'
import { z } from '@hono/zod-openapi'
import { expect, it, vi } from 'vitest'
import { createAgentApi, dbGuardStore, hashApiKey, keysRepo, KEYS_MIGRATIONS, memoryGuardStore, migrate, openDb, parseApiKeys, queueJobs, readWithin, storedKeysOf, waitFor } from '../src/index.js'
import { mcpResource, mcpServerFactory, mcpTool, mountMcp, problemText } from '../src/mcp/index.js'
import { callMcp } from '../src/testing/index.js'

const api = { title: 'Probe', version: '1.0.0', description: 'Testing limits.', tags: [], auth: { realm: 'probe', keys: parseApiKeys('tester:' + hashApiKey('test')) } }
const headers = { authorization: 'Bearer test', 'idempotency-key': 'receipt' }

it('accepts the exact limit and cancels a chunked body at the first excess byte', async () => {
  const app = createAgentApi({ ...api, bodyLimit: 4 })
  let called = 0
  app.post('/send', async (c) => { called++; return c.text(await c.req.text()) })
  const post = (body: string) => app.request('/send', { method: 'POST', headers, body })
  expect((await post('ééa')).status).toBe(413)
  expect(await (await post('éé')).text()).toBe('éé')
  expect(called).toBe(1)
  const cancel = vi.fn()
  const stream = new ReadableStream({ pull: (controller) => controller.enqueue(new Uint8Array(2)), cancel })
  expect(await readWithin(stream, 3)).toBeNull()
  expect(cancel).toHaveBeenCalledOnce()
  expect(await readWithin(null, 0)).toHaveLength(0)
})

for (const backend of ['memory', 'sqlite']) it('keeps only a compatible receipt for large replies on ' + backend, async () => {
  const store = backend === 'memory' ? memoryGuardStore() : await dbGuardStore(await openDb(':memory:'))
  const saved = vi.spyOn(store, 'save')
  const app = createAgentApi({ ...api, guards: { store, maxReplayBytes: 512 } })
  let writes = 0
  app.post('/send', (c) => { writes++; return c.text('x'.repeat(8192), 201, { 'x-private': 'value' }) })
  const post = (body: string) => app.request('/send', { method: 'POST', headers, body })
  expect(await (await post('one')).text()).toHaveLength(8192)
  const replay = await post('one')
  expect(replay.status).toBe(409)
  expect(replay.headers.get('idempotent-replayed')).toBe('true')
  expect(replay.headers.has('x-private')).toBe(false)
  expect(await replay.json()).toMatchObject({ status: 409, completed: true, originalStatus: 201 })
  expect(saved.mock.calls[0]![1]).toMatchObject({ status: 409, version: 2 })
  expect((await post('different')).status).toBe(422)
  expect(writes).toBe(1)
})

it('bounds missed key lookups and never caches a successful authorization after revocation', async () => {
  const sqlite = new DatabaseSync(':memory:')
  const db = await openDb(sqlite)
  await migrate(db, 'keys', KEYS_MIGRATIONS)
  const repo = keysRepo(db)
  const find = storedKeysOf(db, { missTtlMs: 1000, maxMisses: 1 })
  const queries = vi.spyOn(sqlite, 'prepare')
  await find('missing')
  await find('missing')
  expect(queries).toHaveBeenCalledTimes(1)
  await find('other')
  await find('missing')
  expect(queries).toHaveBeenCalledTimes(3)
  await repo.create({ id: 'existing', name: 'reader', start: 'test', hash: 'known', createdBy: 'owner', scopes: 'read', lastUsedAt: null, createdAt: new Date().toISOString() })
  expect(await find('known')).toMatchObject({ name: 'reader' })
  await repo.remove('existing')
  expect(await find('known')).toBeUndefined()
  sqlite.close()
})

it('reports a clamped delay and cancels a sleeping waiter without another lookup', async () => {
  const clamp = vi.fn()
  await queueJobs({ send: async () => undefined }, clamp).send('job', { delaySeconds: 100000 })
  expect(clamp).toHaveBeenCalledWith(100000, 43200)
  const abort = new AbortController()
  const lookup = vi.fn(async () => undefined)
  const pending = waitFor(lookup, 30, 500, { signal: abort.signal, maxPollMs: 2000 })
  await Promise.resolve()
  abort.abort()
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  expect(lookup).toHaveBeenCalledOnce()
  expect(await waitFor(async () => false, 1)).toBe(false)
})

it('reports fields and the retry interval, and bounds MCP results and multipart resources', async () => {
  expect(problemText({ title: 'Invalid', errors: [{ path: 'name', message: 'required' }] }, 400, '60')).toContain('name: required Retry-After: 60')
  const app = createAgentApi(api)
  const tool = mcpTool({ name: 'list_records', title: 'Records', description: 'List records.', input: z.object({}), call: () => ({ path: '/records' }), summarize: () => 'ok' })
  const resource = mcpResource({ name: 'record', title: 'Record', description: 'Record files.', uriTemplate: 'record://items/{id}', read: () => [{ path: '/small' }, { path: '/binary' }] })
  const factory = mcpServerFactory({
    info: { name: 'probe', version: '1.0.0' }, tools: [tool], resources: [resource], instructions: 'Records.', maxBytes: 128,
    callApi: async ({ path }) => path === '/small' ? new Response('hello') : path === '/binary' ? new Response(new Uint8Array(100)) : Response.json({ data: 'x'.repeat(256) }),
  })
  mountMcp(app, { factory, allowedHostnames: ['localhost'] })
  const ask = (method: string, params = {}) => callMcp(app, method, { bearer: 'test', params })
  expect((await ask('tools/call', { name: 'list_records', arguments: {} })).result).toMatchObject({ isError: true, _meta: { truncated: true } })
  expect((await ask('resources/read', { uri: 'record://items/1' })).result).toMatchObject({ contents: [{ text: 'hello' }], _meta: { truncated: true } })
  const discover = await ask('server/discover')
  expect((await ask('initialize')).result?.capabilities).toEqual(discover.result?.capabilities)
})
