import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { memoryJobs, queueJobs, testDb } from '../../src/index.js'
import { createEvents, followEvents, resumeAfter } from '../../src/events/index.js'
import { createWebhooks, verifySignature, type DeliveryJob } from '../../src/webhooks/index.js'

// D1 keeps one database per test file: each test reads after the newest seq it found
describe('events and webhooks in workerd, on D1', () => {
  it('stores, reads after a seq with a wait, and follows over SSE with each id its seq', async () => {
    const events = await createEvents(await testDb(), { pollMs: 50 })
    const start = await events.latest()
    const first = await events.emit('build.started', { subject: 'bld_w1' })
    await events.emit('build.ended', { subject: 'bld_w1', data: { status: 'done' } })
    expect(first.seq).toBe(start + 1)
    expect((await events.read({ after: first.seq })).events.map((event) => event.type)).toEqual(['build.ended'])
    const waiting = events.read({ after: first.seq + 1 }, { waitSeconds: 5 })
    setTimeout(() => void events.emit('build.archived', { subject: 'bld_w1' }), 50)
    expect((await waiting).events.map((event) => event.type)).toEqual(['build.archived'])

    const app = new Hono().get('/events', (c) => followEvents(c, events, { after: resumeAfter(c, start), scope: 'bld_w1' }, { heartbeatMs: 100 }))
    const controller = new AbortController()
    const res = await app.request('/events', { headers: { 'last-event-id': String(first.seq) }, signal: controller.signal })
    const reader = res.body!.getReader()
    let text = ''
    while (!text.includes(`id: ${first.seq + 2}`)) text += new TextDecoder().decode((await reader.read()).value)
    controller.abort()
    expect(text).not.toContain('event: build.started')
    expect(text).toContain(`event: build.ended\ndata: `)
    expect(text).toContain(`id: ${first.seq + 1}\n`)
  })

  it('signs a delivery with Web Crypto, sends it through Jobs, and the receiver verifies it', async () => {
    const db = await testDb()
    const events = await createEvents(db)
    const got: { headers: Headers; body: string }[] = []
    const receiver = new Hono().post('/hook', async (c) => (got.push({ headers: c.req.raw.headers, body: await c.req.text() }), c.body(null, 204)))
    const jobs = memoryJobs<DeliveryJob>()
    const webhooks = await createWebhooks({ db, events, jobs, fetch: (url, init) => Promise.resolve(receiver.request(url, init)) })
    const { secret } = await webhooks.subscribe({ url: 'http://receiver.test/hook', types: ['order.shipped'] })
    const shipped = await events.emit('order.shipped', { subject: 'ord_1' })
    await webhooks.deliver(jobs.sent[0]!.job.deliveryId)
    expect(got).toHaveLength(1)
    expect(got[0]!.headers.get('webhook-id')).toBe(shipped.id)
    expect(await verifySignature(secret, got[0]!.headers, got[0]!.body)).toBe(true)
    expect(await webhooks.sweep()).toBe(0)
  })

  it('sends deliveries to a Cloudflare Queue through queueJobs, the delay within what Queues allow', async () => {
    const db = await testDb()
    const events = await createEvents(db)
    const queued: { body: DeliveryJob; delaySeconds?: number }[] = []
    const queue = { send: async (body: DeliveryJob, options?: { delaySeconds?: number }) => void queued.push({ body, ...options }) }
    const webhooks = await createWebhooks({ db, events, jobs: queueJobs(queue), fetch: async () => new Response(null, { status: 503 }) })
    await webhooks.subscribe({ url: 'http://receiver.test/down', types: ['order.cancelled'] })
    await events.emit('order.cancelled')
    expect(queued).toMatchObject([{ delaySeconds: 0 }])
    await webhooks.deliver(queued[0]!.body.deliveryId)
    expect(queued[1]).toMatchObject({ body: queued[0]!.body, delaySeconds: 5 })
  })
})
