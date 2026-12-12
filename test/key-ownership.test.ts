import { z } from '@hono/zod-openapi'
import { expect, it } from 'vitest'
import { createAgentApi, dbGuardStore, hashApiKey, holderOf, isAdmin, parseApiKeys, registerKeys, storedKeysOf, testDb } from '../src/index.js'
import { mountA2A } from '../src/a2a/index.js'
import { inProcess, mcpServerFactory, mcpTool, mountMcp, TASKS_EXTENSION } from '../src/mcp/index.js'
import { sharerOf } from '../src/sharing/index.js'

it('does not elevate a stored key when the deployment adds a key with its name', () => {
  const caller = { kind: 'key' as const, keyId: 'key_existing', name: 'owner', scopes: ['read', 'write'] }
  const fixedKeys = ['owner']
  expect(isAdmin(caller, fixedKeys)).toBe(false)
  expect(() => holderOf(caller, fixedKeys)).toThrow('Keys made through the API')
  expect(sharerOf(caller, { fixedKeys, owner: null, root: 'https://example.test', mcpPath: '/mcp' })).toBeNull()
})

it('separates retained tasks and writes when an issued key name is reused', async () => {
  const db = await testDb()
  const keys = parseApiKeys('owner:' + hashApiKey('test-owner'))
  const app = createAgentApi({
    title: 'Reports', version: '1.0.0', description: 'Reports.', tags: [],
    auth: { realm: 'reports', keys, storedKeys: storedKeysOf(db) },
    guards: { store: await dbGuardStore(db) },
  })
  await registerKeys(app, { db, fixedKeys: [...keys.values()] })
  let writes = 0
  app.post('/work', (c) => c.json({ number: ++writes }))
  app.get('/reports', (c) => c.json({ status: 'running' }, 202, { location: '/runs/1' }))
  app.get('/runs/1', (c) => c.json({ status: 'running' }))
  const tool = mcpTool({
    name: 'report', title: 'Report', description: 'Start a report.', input: z.object({ name: z.string() }),
    call: () => ({ path: '/reports' }), summarize: () => 'Ready.',
  })
  const info = { name: 'reports', version: '1.0.0', description: 'Reports.' }
  const callApi = inProcess(app)
  mountMcp(app, { factory: mcpServerFactory({ info, tools: [tool], instructions: 'Reports.', callApi, waitMs: 0 }), allowedHostnames: ['localhost'] })
  mountA2A(app, { info, skills: [{ tool, text: 'name', tags: ['reports'] }], callApi, waitMs: 0 })
  const post = (key: string, path: string, body: object, headers = {}) => app.request(path, {
    method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  })
  const make = async () => (await post('test-owner', '/api/keys', { name: 'reader' })).json() as Promise<{ key: string; id: string }>
  const rpc = async (key: string, method: string, params: Record<string, unknown>) => {
    const mcp = method.includes('/')
    const version = '2026-07-28'
    const meta = { 'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': { extensions: { [TASKS_EXTENSION]: {} } } }
    const response = await post(key, mcp ? '/mcp' : '/a2a', { jsonrpc: '2.0', id: 1, method, params: mcp ? { ...params, _meta: meta } : params }, mcp
      ? { 'mcp-method': method, 'mcp-name': String(params.name ?? params.taskId), 'mcp-protocol-version': version, accept: 'application/json, text/event-stream' }
      : { 'a2a-version': '1.0' })
    return response.json()
  }
  const write = async (key: string) => (await post(key, '/work', {}, { 'idempotency-key': 'first' })).json()
  const first = await make()
  const { taskId } = (await rpc(first.key, 'tools/call', { name: 'report', arguments: { name: 'weather' } })).result
  expect(taskId).toBeTruthy()
  const message = { messageId: 'original', role: 'ROLE_USER', parts: [{ text: 'weather' }] }
  const { id } = (await rpc(first.key, 'SendMessage', { message })).result.task
  expect((await rpc(first.key, 'ListTasks', {})).result.totalSize).toBe(1)
  expect(await write(first.key)).toEqual({ number: 1 })
  expect(await write(first.key)).toEqual({ number: 1 })
  expect((await app.request('/api/keys/' + first.id, { method: 'DELETE', headers: { authorization: 'Bearer test-owner' } })).status).toBe(204)
  const second = await make()
  expect(second.id).not.toEqual(first.id)
  expect((await rpc(second.key, 'ListTasks', {})).result.totalSize).toBe(0)
  expect((await rpc(second.key, 'GetTask', { id })).error.code).toBe(-32001)
  expect((await rpc(second.key, 'tasks/get', { taskId })).error.code).toBe(-32602)
  expect(await write(second.key)).toEqual({ number: 2 })
})
