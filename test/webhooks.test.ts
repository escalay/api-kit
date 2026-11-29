import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { memoryJobs } from '../src/core/jobs.js'
import { testDb } from '../src/db/index.js'
import { createEvents } from '../src/events/index.js'
import { BACKOFF_SECONDS, createWebhooks, deliveriesTable, DISABLE_AFTER, newWebhookSecret, signature, signedHeaders, timerJobs, verifySignature, WEBHOOKS_MIGRATIONS, type DeliveryJob, type Webhooks } from '../src/webhooks/index.js'

/** A receiver that answers with the statuses given, in turn (then 200), and keeps what it got. */
const receiver = (statuses: number[]) => {
  const got: { headers: Headers; body: string; redirect?: RequestRedirect }[] = []
  let redirect: RequestRedirect | undefined
  const app = new Hono().post('/hook', async (c) => {
    got.push({ headers: c.req.raw.headers, body: await c.req.text(), redirect })
    const status = statuses[got.length - 1] ?? 200
    return status === 302 ? c.redirect('http://elsewhere.test/', 302) : c.body(null, status as 200)
  })
  return { got, fetch: (url: string, init: RequestInit) => ((redirect = init.redirect), Promise.resolve(app.request(url, init))) }
}

const setup = async (statuses: number[], options: { backoffSeconds?: number[]; disableAfter?: number; enabled?: () => Promise<boolean> } = {}) => {
  const db = await testDb()
  const events = await createEvents(db)
  const hook = receiver(statuses)
  const jobs = memoryJobs<DeliveryJob>()
  const webhooks = await createWebhooks({ db, events, jobs, fetch: hook.fetch, backoffSeconds: [0, 0], ...options })
  /** Runs every job sent so far, and those they send, as a queue would. */
  const drain = async () => {
    while (jobs.sent.length) await webhooks.deliver(jobs.sent.shift()!.job.deliveryId)
  }
  return { db, events, webhooks, hook, jobs, drain }
}

describe('Standard Webhooks signatures', () => {
  // The test vector in the Standard Webhooks specification
  it('signs as the specification’s example does', async () => {
    expect(await signature('whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw', 'msg_p5jXN8AQM9LWM0D4loKWxJek', 1614265330, '{"test": 2432232314}')).toBe('v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=')
  })

  it('verifies what it signed, and refuses another body, another secret, a stale or future timestamp', async () => {
    const secret = newWebhookSecret()
    expect(secret).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/)
    const timestamp = Math.floor(Date.now() / 1000)
    const headers = new Headers(await signedHeaders(secret, { id: 'evt_1', timestamp, body: '{}' }))
    expect(await verifySignature(secret, headers, '{}')).toBe(true)
    expect(await verifySignature(secret, headers, '{} ')).toBe(false)
    expect(await verifySignature(newWebhookSecret(), headers, '{}')).toBe(false)
    expect(await verifySignature(secret, headers, '{}', { now: (timestamp + 301) * 1000 })).toBe(false)
    expect(await verifySignature(secret, headers, '{}', { now: (timestamp - 301) * 1000 })).toBe(false)
    // A signature cut short, padded, or differing in its last character is refused like any other
    const real = headers.get('webhook-signature')!
    for (const forged of [real.slice(0, -1), `${real}=`, `${real.slice(0, -2)}${real.at(-2) === 'A' ? 'B' : 'A'}${real.at(-1)}`]) {
      headers.set('webhook-signature', forged)
      expect(await verifySignature(secret, headers, '{}')).toBe(false)
    }
    headers.set('webhook-signature', real)
    // A receiver given several signatures (a secret being rotated) takes any one that is ours
    headers.set('webhook-signature', `v1,bm90IGl0 ${headers.get('webhook-signature')}`)
    expect(await verifySignature(secret, headers, '{}')).toBe(true)
  })
})

describe('the webhooks part', () => {
  it('posts the events it wants, in the Standard Webhooks envelope, signed so the receiver can check them', async () => {
    const { events, webhooks, hook, drain } = await setup([])
    const { webhook, secret } = await webhooks.subscribe({ url: 'http://receiver.test/hook', types: ['build.ended'] })
    expect(webhook.secret).toBe(secret)
    await events.emit('build.started')
    const ended = await events.emit('build.ended', { subject: 'bld_1', data: { status: 'done' } })
    await drain()
    expect(hook.got).toHaveLength(1)
    const [{ headers, body }] = hook.got as [{ headers: Headers; body: string }]
    expect(JSON.parse(body)).toEqual({ type: 'build.ended', timestamp: ended.at, data: { seq: ended.seq, id: ended.id, type: 'build.ended', subject: 'bld_1', scope: 'bld_1', data: { status: 'done' }, at: ended.at } })
    expect(headers.get('content-type')).toBe('application/json')
    expect(headers.get('webhook-id')).toBe(ended.id)
    expect(await verifySignature(secret, headers, body)).toBe(true)
  })

  it('tries again at the backoff after a failure or a redirect, with the same webhook-id, and records each attempt', async () => {
    const { db, events, webhooks, hook, jobs } = await setup([500, 302], { backoffSeconds: [5, 30] })
    const { webhook } = await webhooks.subscribe({ url: 'http://receiver.test/hook' })
    await events.emit('build.ended')
    const first = jobs.sent[0]!
    await webhooks.deliver(jobs.sent.shift()!.job.deliveryId)
    expect(jobs.sent.map((sent) => sent.delaySeconds)).toEqual([5])
    expect((await webhooks.deliveries(webhook.id))[0]).toMatchObject({ status: 'pending', attempt: 1, responseStatus: 500, lastError: 'answered 500' })
    // A job run before its time (a duplicate, the first job again) sends nothing
    await webhooks.deliver(first.job.deliveryId)
    expect(hook.got).toHaveLength(1)
    const due = async () => void (await db.update(deliveriesTable).set({ nextAt: new Date(Date.now() - 1_000).toISOString() }))
    await due()
    await webhooks.deliver(jobs.sent.shift()!.job.deliveryId)
    expect(hook.got[1]!.redirect).toBe('manual')
    expect(jobs.sent.map((sent) => sent.delaySeconds)).toEqual([30])
    expect((await webhooks.deliveries(webhook.id))[0]).toMatchObject({ attempt: 2, responseStatus: 302, lastError: 'answered 302' })
    await due()
    await webhooks.deliver(jobs.sent.shift()!.job.deliveryId)
    expect(hook.got).toHaveLength(3)
    expect(new Set(hook.got.map((got) => got.headers.get('webhook-id'))).size).toBe(1)
    expect((await webhooks.deliveries(webhook.id))[0]).toMatchObject({ id: first.job.deliveryId, status: 'delivered', attempt: 3, responseStatus: 200, lastError: null, nextAt: null })
  })

  it('gives a delivery up after its attempts, and switches off a webhook that keeps failing, saying so as an event', async () => {
    const { events, webhooks, drain } = await setup(Array(6).fill(500), { disableAfter: 2 })
    const { webhook } = await webhooks.subscribe({ url: 'http://receiver.test/hook', types: ['build.ended'], owner: 'team-a' })
    await events.emit('build.ended')
    await drain()
    expect((await webhooks.deliveries(webhook.id))[0]).toMatchObject({ status: 'failed', attempt: 3, lastError: 'answered 500' })
    expect((await webhooks.get(webhook.id))?.disabledAt).toBeNull()
    await events.emit('build.ended')
    await drain()
    expect((await webhooks.get(webhook.id))?.disabledAt).not.toBeNull()
    expect((await events.read({ types: ['webhook.disabled'] })).events).toMatchObject([{ subject: webhook.id, owner: 'team-a', data: { url: 'http://receiver.test/hook', failures: 2 } }])
    // Off: new events are not offered to it; enable puts it back with its count at 0
    await events.emit('build.ended')
    expect(await webhooks.deliveries(webhook.id)).toHaveLength(2)
    await webhooks.enable(webhook.id)
    expect(await webhooks.get(webhook.id)).toMatchObject({ disabledAt: null, failures: 0 })
  })

  it('resets the count of failed deliveries on a success', async () => {
    const { events, webhooks, drain } = await setup([500, 500, 500])
    const { webhook } = await webhooks.subscribe({ url: 'http://receiver.test/hook' })
    await events.emit('build.ended')
    await drain()
    expect((await webhooks.get(webhook.id))?.failures).toBe(1)
    await events.emit('build.ended')
    await drain()
    expect((await webhooks.get(webhook.id))?.failures).toBe(0)
  })

  it('keeps one owner’s events from another’s webhook, and gives everyone’s to all', async () => {
    const { events, webhooks, hook, drain } = await setup([])
    await webhooks.subscribe({ url: 'http://receiver.test/hook', owner: 'team-a' })
    await events.emit('build.ended', { owner: 'team-b' })
    await events.emit('build.ended', { owner: 'team-a' })
    await events.emit('build.ended')
    await drain()
    expect(hook.got.map((got) => JSON.parse(got.body).data.seq)).toEqual([2, 3])
  })

  it('holds deliveries while switched off, and a sweep sends them once on again', async () => {
    let on = false
    const { events, webhooks, hook, jobs, drain } = await setup([], { enabled: async () => on })
    const { webhook } = await webhooks.subscribe({ url: 'http://receiver.test/hook' })
    await events.emit('build.ended')
    expect(jobs.sent).toEqual([])
    on = true
    await events.emit('build.ended')
    on = false
    await drain()
    expect(hook.got).toEqual([])
    expect((await webhooks.deliveries(webhook.id))[0]).toMatchObject({ status: 'pending', attempt: 0 })
    on = true
    expect(await webhooks.sweep()).toBe(1)
    await drain()
    expect(hook.got).toHaveLength(1)
  })

  it('sends again, after a restart, what was due', async () => {
    const db = await testDb()
    const hook = receiver([])
    // The first server stored the delivery and stopped before its job ran: the outbox still has it
    const events = await createEvents(db)
    const before = await createWebhooks({ db, events, jobs: memoryJobs(), fetch: hook.fetch })
    await before.subscribe({ url: 'http://receiver.test/hook' })
    await events.emit('build.ended')
    const jobs = memoryJobs<DeliveryJob>()
    const after = await createWebhooks({ db, events: await createEvents(db), jobs, fetch: hook.fetch })
    expect(await after.sweep()).toBe(1)
    await after.deliver(jobs.sent[0]!.job.deliveryId)
    expect(hook.got).toHaveLength(1)
    // Delivered: neither a second sweep nor a second run of the same job sends it again
    expect(await after.sweep()).toBe(0)
    await after.deliver(jobs.sent[0]!.job.deliveryId)
    expect(hook.got).toHaveLength(1)
  })

  it('sends, after a restart, a delivery that was waiting on a retry, once it is due', async () => {
    const db = await testDb()
    const hook = receiver([500])
    const events = await createEvents(db)
    const firstJobs = memoryJobs<DeliveryJob>()
    const before = await createWebhooks({ db, events, jobs: firstJobs, fetch: hook.fetch, backoffSeconds: [30] })
    await before.subscribe({ url: 'http://receiver.test/hook' })
    await events.emit('build.ended')
    await before.deliver(firstJobs.sent[0]!.job.deliveryId)
    // The server stops with the retry's job in its timer; the new one finds it not yet due
    const jobs = memoryJobs<DeliveryJob>()
    const after = await createWebhooks({ db, events: await createEvents(db), jobs, fetch: hook.fetch, backoffSeconds: [30] })
    expect(await after.sweep()).toBe(0)
    await db.update(deliveriesTable).set({ nextAt: new Date(Date.now() - 1_000).toISOString() })
    expect(await after.sweep()).toBe(1)
    await after.deliver(jobs.sent[0]!.job.deliveryId)
    expect(hook.got).toHaveLength(2)
    expect((await db.select().from(deliveriesTable))[0]).toMatchObject({ status: 'delivered', attempt: 2 })
  })

  it('claims a delivery while its attempt runs, so a sweep or a second job meanwhile sends nothing', async () => {
    const db = await testDb()
    const events = await createEvents(db)
    let posts = 0
    let answer!: () => void
    const slow = async () => {
      posts++
      await new Promise<void>((resolve) => (answer = resolve))
      return new Response(null, { status: 204 })
    }
    const jobs = memoryJobs<DeliveryJob>()
    const webhooks = await createWebhooks({ db, events, jobs, fetch: slow })
    await webhooks.subscribe({ url: 'http://receiver.test/hook' })
    await events.emit('build.ended')
    const id = jobs.sent[0]!.job.deliveryId
    const running = webhooks.deliver(id)
    while (!posts) await new Promise((resolve) => setTimeout(resolve, 5))
    expect(await webhooks.sweep()).toBe(0)
    await webhooks.deliver(id)
    answer()
    await running
    expect(posts).toBe(1)
    expect((await db.select().from(deliveriesTable))[0]).toMatchObject({ status: 'delivered', attempt: 1 })
  })

  it('sends a webhook.test to one webhook, lists by owner, and removes a webhook with its deliveries', async () => {
    const { db, webhooks, hook, drain } = await setup([])
    const { webhook } = await webhooks.subscribe({ url: 'http://receiver.test/hook', owner: 'team-a' })
    await webhooks.subscribe({ url: 'http://receiver.test/hook', owner: 'team-b' })
    expect(await webhooks.test('whk_unknown')).toBeUndefined()
    expect(await webhooks.test(webhook.id)).toMatchObject({ type: 'webhook.test', status: 'pending' })
    await drain()
    expect(JSON.parse(hook.got[0]!.body)).toMatchObject({ type: 'webhook.test', data: { subject: webhook.id, data: { webhook: webhook.id } } })
    expect((await webhooks.list('team-a')).map((row) => row.id)).toEqual([webhook.id])
    expect(await webhooks.list()).toHaveLength(2)
    expect(webhooks.typesOf(webhook)).toEqual([])
    await webhooks.remove(webhook.id)
    expect(await webhooks.get(webhook.id)).toBeUndefined()
    expect(await db.select().from(deliveriesTable)).toEqual([])
  })

  it('fails a delivery for a webhook removed before it ran', async () => {
    const { events, webhooks, jobs, db } = await setup([])
    const { webhook } = await webhooks.subscribe({ url: 'http://receiver.test/hook' })
    await events.emit('build.ended')
    await webhooks.remove(webhook.id)
    await webhooks.deliver(jobs.sent[0]!.job.deliveryId)
    expect(await db.select().from(deliveriesTable)).toEqual([])
  })

  it('prunes finished deliveries past their days and keeps pending ones', async () => {
    const { db, events, webhooks, drain } = await setup([])
    const { webhook } = await webhooks.subscribe({ url: 'http://receiver.test/hook' })
    await events.emit('build.ended')
    await drain()
    await events.emit('build.ended')
    await db.update(deliveriesTable).set({ createdAt: new Date(Date.now() - 8 * 86_400_000).toISOString() })
    await webhooks.prune()
    expect((await webhooks.deliveries(webhook.id)).map((row) => row.status)).toEqual(['pending'])
  })

  it('retries over 8 attempts and switches off after 8 failed deliveries by default', () => {
    expect(BACKOFF_SECONDS).toHaveLength(7)
    expect(DISABLE_AFTER).toBe(8)
    for (const step of WEBHOOKS_MIGRATIONS) expect(step).not.toMatch(/--|\/\*|['"`]/)
  })

  it('runs jobs on a timer after their delay, and stop clears those still waiting', async () => {
    const ran: string[] = []
    const jobs = timerJobs<string>((job) => void ran.push(job))
    await jobs.send('now')
    await jobs.send('later', { delaySeconds: 60 })
    await new Promise((resolve) => setTimeout(resolve, 50))
    jobs.stop()
    expect(ran).toEqual(['now'])
  })

  it('delivers through timerJobs end to end', async () => {
    const db = await testDb()
    const events = await createEvents(db)
    const hook = receiver([500])
    let webhooks!: Webhooks
    const jobs = timerJobs<DeliveryJob>((job) => webhooks.deliver(job.deliveryId))
    webhooks = await createWebhooks({ db, events, jobs, fetch: hook.fetch, backoffSeconds: [0.05] })
    await webhooks.subscribe({ url: 'http://receiver.test/hook' })
    await events.emit('build.ended')
    for (let tries = 0; hook.got.length < 2 && tries < 100; tries++) await new Promise((resolve) => setTimeout(resolve, 20))
    expect(hook.got).toHaveLength(2)
    jobs.stop()
  })
})
