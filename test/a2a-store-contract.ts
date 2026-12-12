import { z } from '@hono/zod-openapi'
import { describe, expect, it } from 'vitest'
import { mountA2A } from '../src/a2a/index.js'
import { createAgentApi, hashApiKey, parseApiKeys, type KeyValueStore } from '../src/index.js'
import { inProcess, mcpTool } from '../src/mcp/index.js'

const TASK = 'a2a-task'
const active = 'TASK_STATE_WORKING'
const done = 'TASK_STATE_COMPLETED'
const cancelled = 'TASK_STATE_CANCELED'
const completed = [done, cancelled]
const expires = () => Math.floor(Date.now() / 1000) + 3600
const row = (id: string, owner: string, state: string, time: string) => ({
  owner, created: Date.now(), skill: 'lookup', args: {},
  task: { id, contextId: 'old', metadata: { skill: 'lookup' }, status: { state, timestamp: time } },
})

/** A2A over a fixed test catalog. */
export const taskApp = (store: KeyValueStore, maxTaskBytes?: number) => {
  const who = 'person' + crypto.randomUUID()
  const token = 'a2a-test'
  const other = 'other-test'
  const app = createAgentApi({ title: 'Tasks', version: '1', description: 'Tasks.', tags: [], auth: { realm: 'tasks', keys: parseApiKeys(`${who}:${hashApiKey(token)},other:${hashApiKey(other)}`) } })
  let calls = 0
  app.get('/api/notes', (c) => {
    calls++
    const q = c.req.query('q')
    if (q === 'failed') return c.json({ status: 'running' }, 202, { location: '/api/runs/one' })
    return c.json({ q: q === 'big' ? 'x'.repeat(4096) : q })
  })
  app.get('/api/runs/one', (c) => c.json({ status: 'failed', detail: 'The job failed.' }))
  const tool = mcpTool({ name: 'lookup', title: 'Lookup', description: 'Looks up a word.', input: z.object({ q: z.string() }), call: ({ q }) => ({ path: '/api/notes', query: { q } }), summarize: () => 'OK' })
  mountA2A(app, { info: { name: 'Notes', description: 'Notes.', version: '1' }, skills: [{ tool, text: 'q', tags: [] }], callApi: inProcess(app), store, maxTaskBytes })
  const rpc = async (method: string, params: object, key = token) => {
    const response = await app.request('/a2a', { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'a2a-version': '1.0' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
    expect(response.status).toBe(200)
    return response.json()
  }
  const send = (text: string) => rpc('SendMessage', { message: { role: 'ROLE_USER', messageId: crypto.randomUUID(), parts: [{ text }] } })
  return { owner: 'key:' + who, rpc, send, other, calls: () => calls }
}

/** The same A2A invariants on each store. */
export const taskStoreContract = (name: string, make: () => Promise<KeyValueStore>) => describe(`A2A task list on ${name}`, () => {
  it('lists every concurrent send, without using the old array or reading other owners', async () => {
    const store = await make()
    const { send, rpc, owner, other } = taskApp(store)
    const messages = await Promise.all(Array.from({ length: 8 }, (_, i) => send('item' + i)))
    const ids = messages.map((message) => message.result.task.id).sort()
    expect(new Set(ids).size).toBe(8)
    expect(await store.get('a2a-tasks', owner)).toBeNull()
    const listed = (await rpc('ListTasks', {})).result
    expect(listed.totalSize).toBe(8)
    expect(listed.tasks.map((task: { id: string }) => task.id).sort()).toEqual(ids)
    expect(listed.tasks[0]).not.toHaveProperty('artifacts')
    expect(listed.tasks[0]).not.toHaveProperty('history')
    const again = (await rpc('ListTasks', { includeArtifacts: true, historyLength: 1 })).result
    expect(again.tasks[0].artifacts).toHaveLength(1)
    expect(again.tasks[0].history).toHaveLength(1)
    expect((await rpc('ListTasks', {}, other)).result.tasks).toEqual([])
    expect((await rpc('GetTask', { id: ids[0] }, other)).error.code).toBe(-32001)
  })

  it('finds old rows by status timestamp, breaks ties and refuses a token from a different list', async () => {
    const store = await make()
    const { owner, rpc, other } = taskApp(store)
    const first = '2026-01-02T03:04:05.001Z'
    const second = '2026-01-02T03:04:05.002Z'
    const prefix = crypto.randomUUID()
    for (const [id, state, time] of [['a', done, first], ['b', done, first], ['c', done, second], ['d', active, second]] as const) {
      await store.put(TASK, prefix + id, row(prefix + id, owner, state, time), expires())
    }
    await store.put(TASK, prefix + 'expired', row(prefix + 'expired', owner, done, second), 1)
    const query = { pageSize: 2, status: done, contextId: 'old', statusTimestampAfter: first }
    const page = (await rpc('ListTasks', query)).result
    expect(page.totalSize).toBe(3)
    expect(page.tasks.map((task: { id: string }) => task.id)).toEqual([prefix + 'c', prefix + 'b'])
    const pageToken = page.nextPageToken
    expect(pageToken).toBeTruthy()
    await store.put(TASK, prefix + 'new', row(prefix + 'new', owner, done, second), expires())
    const rest = (await rpc('ListTasks', { ...query, pageToken })).result
    expect(rest.tasks.map((task: { id: string }) => task.id)).toEqual([prefix + 'a'])
    expect(rest.nextPageToken).toBe('')
    expect((await rpc('ListTasks', { ...query, pageToken }, other)).error.code).toBe(-32602)
    expect((await rpc('ListTasks', { ...query, pageToken, status: active })).error.code).toBe(-32602)
    expect((await rpc('ListTasks', { ...query, statusTimestampAfter: second })).result.totalSize).toBe(2)
    for (const invalid of [{ pageSize: 101 }, { pageSize: 0 }, { historyLength: -1 }, { pageToken: 'invalid' }, { statusTimestampAfter: 'yesterday' }]) {
      expect((await rpc('ListTasks', invalid)).error.code).toBe(-32602)
    }
  })

  it('preserves the first terminal write across two racing writers', async () => {
    const tasks = (await make()).tasks!
    const working = row(crypto.randomUUID(), 'owner', active, new Date().toISOString())
    const finish = (state: string) => tasks.save(row(working.task.id, working.owner, state, new Date().toISOString()), expires(), completed)
    await tasks.save(working, expires(), completed)
    const [one, two] = await Promise.all([finish(done), finish(cancelled)])
    expect(one).toEqual(two)
    expect(completed).toContain(one.task.status.state)
    expect(await tasks.save(working, expires(), completed)).toEqual(one)
  })
})
