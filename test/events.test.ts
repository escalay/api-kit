import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { testDb } from '../src/db/index.js'
import { createEvents, EVENTS_MIGRATIONS, eventsTable, followEvents, resumeAfter } from '../src/events/index.js'

/** Reads an SSE answer until `until` shows up, then hangs up. */
const readUntil = async (app: Hono, path: string, until: string, headers: Record<string, string> = {}) => {
  const controller = new AbortController()
  const res = await app.request(path, { headers, signal: controller.signal })
  const reader = res.body!.getReader()
  let text = ''
  while (!text.includes(until)) text += new TextDecoder().decode((await reader.read()).value)
  controller.abort()
  return { res, text }
}

describe('the events part', () => {
  it('numbers events in order and reads only those after a seq', async () => {
    const events = await createEvents(await testDb())
    const first = await events.emit('build.started', { subject: 'bld_1' })
    const ended = await events.emit('build.ended', { subject: 'bld_1', data: { status: 'done' } })
    expect(ended).toMatchObject({ seq: first.seq + 1, type: 'build.ended', subject: 'bld_1', scope: 'bld_1', owner: null, data: { status: 'done' } })
    expect(ended.id).toMatch(/^evt_/)
    const page = await events.read({ after: first.seq })
    expect(page.events.map((event) => [event.type, event.data])).toEqual([['build.ended', { status: 'done' }]])
    expect(page.nextAfter).toBe(ended.seq)
    expect(await events.read({ after: page.nextAfter })).toEqual({ events: [], nextAfter: ended.seq })
    expect(await events.latest()).toBe(ended.seq)
  })

  it('answers a waiting read the moment an event is stored, not at the end of the wait', async () => {
    const events = await createEvents(await testDb())
    const started = Date.now()
    const waiting = events.read({ after: 0 }, { waitSeconds: 10 })
    setTimeout(() => void events.emit('build.ended'), 50)
    expect((await waiting).events).toHaveLength(1)
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it('sees, while waiting, an event another instance stored, within pollMs', async () => {
    const db = await testDb()
    const reader = await createEvents(db, { pollMs: 50 })
    const writer = await createEvents(db)
    const waiting = reader.read({ after: 0 }, { waitSeconds: 10 })
    setTimeout(() => void writer.emit('order.shipped'), 50)
    const started = Date.now()
    expect((await waiting).events.map((event) => event.type)).toEqual(['order.shipped'])
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it('with pollMs 0, waits without re-reading the table until the deadline', async () => {
    const db = await testDb()
    const events = await createEvents(db, { pollMs: 0 })
    const started = Date.now()
    expect(await events.read({ after: 0 }, { waitSeconds: 0.2 })).toEqual({ events: [], nextAfter: 0 })
    expect(Date.now() - started).toBeGreaterThanOrEqual(150)
  })

  it('gives up a wait with nothing new, says where to resume, and stops when the signal aborts', async () => {
    const events = await createEvents(await testDb())
    await events.emit('build.started')
    expect(await events.read({ after: 1 }, { waitSeconds: 0.1 })).toEqual({ events: [], nextAfter: 1 })
    const gone = new AbortController()
    setTimeout(() => gone.abort(), 50)
    const started = Date.now()
    expect(await events.read({ after: 1 }, { waitSeconds: 10, signal: gone.signal })).toEqual({ events: [], nextAfter: 1 })
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it('filters by type, subject, scope and owner (an owner sees its own and everyone’s), and caps by limit', async () => {
    const events = await createEvents(await testDb())
    await events.emit('build.started', { subject: 'bld_1' })
    await events.emit('step.ended', { subject: 'stp_1', scope: 'bld_1', owner: 'team-a' })
    await events.emit('step.ended', { subject: 'stp_2', scope: 'bld_2', owner: 'team-b' })
    const subjects = async (query: Parameters<typeof events.read>[0]) => (await events.read(query)).events.map((event) => event.subject)
    expect(await subjects({ scope: 'bld_1' })).toEqual(['bld_1', 'stp_1'])
    expect(await subjects({ subject: 'stp_2' })).toEqual(['stp_2'])
    expect(await subjects({ types: ['step.ended'] })).toEqual(['stp_1', 'stp_2'])
    expect(await subjects({ owner: 'team-a' })).toEqual(['bld_1', 'stp_1'])
    expect(await subjects({ limit: 1 })).toEqual(['bld_1'])
  })

  it('tells listeners after storing, keeps going past one that throws, and stops telling one that left', async () => {
    const db = await testDb()
    const events = await createEvents(db)
    const heard: number[] = []
    events.on(() => {
      throw new Error('a broken listener')
    })
    const leave = events.on(async (event) => {
      expect(await db.select().from(eventsTable)).toHaveLength(event.seq)
      heard.push(event.seq)
    })
    await events.emit('a.happened')
    leave()
    await events.emit('b.happened')
    expect(heard).toEqual([1])
  })

  it('prunes past its row cap, oldest first, and past its days', async () => {
    const db = await testDb()
    const events = await createEvents(db, { maxRows: 2 })
    for (const type of ['a.happened', 'b.happened', 'c.happened']) await events.emit(type)
    await events.prune()
    expect((await events.read({})).events.map((event) => event.type)).toEqual(['b.happened', 'c.happened'])
    await db.update(eventsTable).set({ at: new Date(Date.now() - 8 * 86_400_000).toISOString() })
    await events.prune()
    expect((await events.read({})).events).toEqual([])
  })

  it('keeps its one migration step to plain statements', () => {
    for (const step of EVENTS_MIGRATIONS) expect(step).not.toMatch(/--|\/\*|['"`]/)
  })

  it('follows over SSE: open first, each id its seq, resuming after Last-Event-ID over ?after=, and new events as they come', async () => {
    const events = await createEvents(await testDb())
    for (const type of ['a.happened', 'b.happened', 'c.happened']) await events.emit(type)
    const app = new Hono().get('/events', (c) => followEvents(c, events, { after: resumeAfter(c, c.req.query('after') ? Number(c.req.query('after')) : undefined) }, { heartbeatMs: 100 }))
    const { res, text } = await readUntil(app, '/events', 'id: 3')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(text).toMatch(/^event: open\ndata: \{"after":0\}\nretry: 3000\n/)
    expect(text).toMatch(/event: a\.happened\ndata: .*\nid: 1\n[\s\S]*event: c\.happened\ndata: .*\nid: 3\n/)
    const resumed = await readUntil(app, '/events?after=0', 'id: 3', { 'last-event-id': '2' })
    expect(resumed.text).not.toContain('event: a.happened')
    expect(resumed.text).not.toContain('event: b.happened')
    setTimeout(() => void events.emit('d.happened'), 150)
    const live = await readUntil(app, '/events?after=3', 'id: 4')
    expect(live.text).toContain(': quiet')
    expect(live.text).toMatch(/event: d\.happened\ndata: .*\nid: 4\n/)
  })
})
