import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { dbOAuthStore, memoryOAuthStore, memoryStore, openDb, testDb } from '../src/index.js'
import { taskApp, taskStoreContract } from './a2a-store-contract.js'

taskStoreContract('memory', async () => memoryStore())
taskStoreContract('OAuth memory', async () => memoryOAuthStore())
taskStoreContract('SQLite', async () => dbOAuthStore(await testDb()))

it('treats a failed run as failed even when the status lookup answered HTTP 200', async () => {
  const { send, rpc, calls } = taskApp(memoryStore())
  const { task } = (await send('failed')).result
  expect(task.status.state).toBe('TASK_STATE_FAILED')
  expect(task.artifacts).toBeUndefined()
  expect((await rpc('GetTask', { id: task.id })).result.status.state).toBe('TASK_STATE_FAILED')
  expect(calls()).toBe(1)
})

it('limits input before running and keeps a bounded receipt for a large result', async () => {
  const store = memoryStore()
  const { send, calls, rpc } = taskApp(store, 1024)
  expect((await send('x'.repeat(4096))).error.code).toBe(-32602)
  expect(calls()).toBe(0)
  const { task } = (await send('big')).result
  expect(task.status.state).toBe('TASK_STATE_COMPLETED')
  expect(task.status.message.parts[0].text).toContain('too large')
  expect(task.artifacts).toBeUndefined()
  expect(Buffer.byteLength(JSON.stringify(await store.get('a2a-task', task.id)))).toBeLessThanOrEqual(1024)
  expect((await rpc('GetTask', { id: task.id })).result).toEqual(task)
  expect(calls()).toBe(1)
})

it('preserves concurrent sends on one legacy custom store instance', async () => {
  const { tasks: _, ...plain } = memoryStore()
  const { send, rpc } = taskApp(plain)
  await Promise.all(Array.from({ length: 8 }, (_, i) => send('test' + i)))
  const first = (await rpc('ListTasks', { pageSize: 4 })).result
  expect(first.totalSize).toBe(8)
  const second = (await rpc('ListTasks', { pageSize: 4, pageToken: first.nextPageToken })).result
  expect(new Set([...first.tasks, ...second.tasks].map((task) => task.id)).size).toBe(8)
})

it('uses an indexed, bounded SQLite query instead of loading each task by id', async () => {
  const sqlite = new DatabaseSync(':memory:')
  const prepare = sqlite.prepare.bind(sqlite)
  const selects: string[] = []
  sqlite.prepare = ((text: string) => {
    if (text.startsWith('select')) selects.push(text)
    return prepare(text)
  }) as typeof sqlite.prepare
  const { send, rpc } = taskApp(await dbOAuthStore(await openDb(sqlite)))
  for (let i = 0; i < 10; i++) await send(String(i))
  selects.length = 0
  expect((await rpc('ListTasks', { pageSize: 1 })).result.tasks).toHaveLength(1)
  expect(selects).toHaveLength(2)
  const page = selects.find((query) => query.includes('limit'))!
  const plan = prepare('explain query plan ' + page).all('key:example', 1, 2)
  expect(JSON.stringify(plan)).toContain('oauth_tasks_by_owner')
  sqlite.close()
})
