import { z } from '@hono/zod-openapi'
import { describe, expect, it } from 'vitest'
import { boards, boardItems, boardsRepo, boardTools, BOARDS_MIGRATIONS, registerBoards } from '../src/boards/index.js'
import { createBoardsClient } from '../src/browser/boards-client.js'
import { createAgentApi, hashApiKey, migrate, parseApiKeys, testDb, type Caller } from '../src/index.js'

const headers = (key: string) => ({ authorization: `Bearer ${key}`, 'content-type': 'application/json' })
const api = () => createAgentApi({
  title: 'Boards', version: '1.0.0', description: 'Private collections.', tags: [{ name: 'Boards', description: 'Boards.' }],
  auth: { realm: 'test', keys: parseApiKeys(['alice', 'bob', 'denied'].map(name => `${name}:${hashApiKey(name)}`).join(',')) },
})
const config = {
  ownerOf: async (caller: Caller) => caller.kind === 'key' && caller.name !== 'denied' ? caller.name : null,
  item: z.object({ ref: z.string() }).openapi('Print', { description: 'One print.' }),
  refExample: 'print:a',
  itemOf: (ref: string) => ({ ref }),
  suggestions: (refs: string[]) => refs.map(ref => ({ ref })),
  pageSize: 1,
}

describe('boards with app-defined owners', () => {
  it('makes an existing board private only after the app assigns it, once', async () => {
    const db = await testDb()
    await migrate(db, 'boards', BOARDS_MIGRATIONS.slice(0, 1))
    const old = 'old'
    await db.run("insert into boards (id,name,created_at,updated_at) values ('old','Legacy','a','a')")
    await expect(registerBoards(api(), { db, ...config })).rejects.toThrow('assignOwner')
    const repo = boardsRepo(db)
    expect(await repo.assignOwner(old, 'alice')).toBe(true)
    expect(await repo.assignOwner(old, 'bob')).toBe(false)
    expect(await repo.get(old)).toBeUndefined()
    const app = api()
    await registerBoards(app, { db, ...config })
    expect(await (await app.request('/api/boards/old', { headers: headers('alice') })).json()).toMatchObject({ name: 'Legacy' })
    expect((await app.request('/api/boards/old', { headers: headers('bob') })).status).toBe(404)
  })

  it('scopes every read, write, membership lookup and suggestion to the authenticated owner', async () => {
    const db = await testDb()
    const app = api()
    await registerBoards(app, { db, ...config })
    const alice = createBoardsClient({ fetchImpl: (url, init) => Promise.resolve(app.request(String(url), init)), headers: headers('alice') })
    const { id } = await alice.create('Private')
    await alice.save(id, 'print:a', 'Only Alice')
    const path = '/api/boards/' + id
    expect((await app.request('/api/boards', { headers: headers('denied') })).status).toBe(403)
    for (const url of ['/api/boards', '/api/boards?item=print:a']) {
      expect(await (await app.request(url, { headers: headers('bob') })).json()).toMatchObject({ count: 0 })
    }
    for (const [method, suffix, body] of [
      ['GET', ''], ['PATCH', '', { name: 'Changed' }], ['DELETE', ''], ['GET', '/suggestions'],
      ['PUT', '/items/print:a', { note: 'Changed' }], ['DELETE', '/items/print:a'],
    ] as const) {
      const result = await app.request(path + suffix, { method, headers: headers('bob'), body: JSON.stringify(body) })
      expect(result.status, method + suffix).toBe(404)
    }
    const bob = boardsRepo(db, 'bob')
    await bob.update(id, { name: 'Changed', description: null })
    await bob.save(id, 'print:b', 'Changed')
    await bob.clearNote(id, 'print:a')
    await bob.unsave(id, 'print:a')
    await bob.remove(id)
    expect(await bob.items(id)).toEqual([])
    expect(await bob.refs(id)).toEqual([])
    expect(await alice.get(id)).toMatchObject({ name: 'Private', items: 1, entries: [{ note: 'Only Alice' }] })
  })

  it('pages timestamp ties in either list and carries the same cursors through tools and the browser', async () => {
    const db = await testDb()
    const app = api()
    await registerBoards(app, { db, ...config })
    const alice = createBoardsClient({ fetchImpl: (url, init) => Promise.resolve(app.request(String(url), init)), headers: headers('alice') })
    const { id } = await alice.create('One')
    const other = await alice.create('Two')
    for (const ref of ['print:a', 'print:b', 'print:c']) await alice.save(id, ref)
    await alice.save(other.id, 'print:a')
    const at = '2026-01-01T00:00:00Z'
    await db.update(boards).set({ updatedAt: at })
    await db.update(boardItems).set({ addedAt: at })
    const get = (path: string, key = 'alice') => app.request(path, { headers: headers(key) })
    const list = await (await get('/api/boards?item=print:a')).json()
    expect(list.count).toBe(1)
    const cursor = new URL(list._links.next.href).searchParams.get('cursor')!
    expect((await get('/api/boards?cursor=' + cursor)).status).toBe(400)
    expect((await get(list._links.next.href, 'bob')).status).toBe(400)
    expect((await get('/api/boards?limit=201')).status).toBe(400)
    const tools = boardTools({ noun: 'prints', label: item => item.ref })
    const tool = tools.find(t => t.name === 'list_boards')!
    expect(tool.summarize(list, {} as never)).toContain(cursor)
    expect(tool.call({ item: 'print:a', cursor } as never).query).toMatchObject({ item: 'print:a', cursor })
    const first = await (await get('/api/boards/' + id)).json()
    expect(first._embedded.items).toHaveLength(1)
    const next = new URL(first._links.next.href)
    expect((await get('/api/boards/' + other.id + next.search)).status).toBe(400)
    expect((await get('/api/boards' + next.search)).status).toBe(400)
    expect((await alice.list('print:a')).map(row => row.id)).toEqual([id, other.id].sort().reverse())
    expect((await alice.get(id)).entries?.map(entry => entry.ref)).toEqual(['print:c', 'print:b', 'print:a'])
  })

  it('keeps an explicit page size on cursor-only retries without changing unpaged responses', async () => {
    const db = await testDb()
    const app = api()
    await registerBoards(app, { ...config, db, pageSize: undefined })
    const repo = boardsRepo(db, 'alice')
    for (const name of ['One', 'Two', 'Three']) await repo.create({ name, description: null })
    const get = async (path: string) => (await app.request(path, { headers: headers('alice') })).json()
    expect((await get('/api/boards')).count).toBe(3)
    const page = await get('/api/boards?limit=1')
    const cursor = new URL(page._links.next.href).searchParams.get('cursor')
    expect((await get('/api/boards?cursor=' + cursor)).count).toBe(1)
  })

  it('reads next links on the original origin and rejects repeated cursors', async () => {
    const calls: string[] = []
    const client = createBoardsClient({
      fetchImpl: async (url) => {
        calls.push(String(url))
        return Response.json({ _links: { next: { href: 'https://other.invalid/private?cursor=abc' } }, _embedded: { boards: [] } })
      },
    })
    await expect(client.list('print:a')).rejects.toMatchObject({ status: 400 })
    expect(calls).toEqual(['/api/boards?item=print%3Aa', '/api/boards?item=print%3Aa&cursor=abc'])
  })
})
