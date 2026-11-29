/**
 * Webhooks: events posted to a URL, signed (Standard Webhooks), retried with backoff from an outbox in the database,
 * so a delivery outlives a restart. Every event the events part stores is offered to each webhook that wants its type
 * and may see it; delivery runs through the kit's `Jobs` (`timerJobs` on Node, `queueJobs` on Workers).
 *
 * @example
 * const webhooks = await createWebhooks({ db, events, jobs: timerJobs((job) => webhooks.deliver(job.deliveryId)) })
 * const { webhook, secret } = await webhooks.subscribe({ url, types: ['build.ended'], owner: caller.name })
 */
import { and, desc, eq, inArray, isNull, lt, lte } from 'drizzle-orm'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { newId } from '../core/ids.js'
import type { Jobs } from '../core/jobs.js'
import { migrate, type Db } from '../db/index.js'
import type { AppEvent, Events } from '../events/index.js'
import { newWebhookSecret, signedHeaders } from './sign.js'

/**
 * The `webhooks` table: one row per subscribed URL, its secret included (it signs every delivery).
 *
 * @example
 * await db.select().from(webhooksTable).where(isNull(webhooksTable.disabledAt))
 */
export const webhooksTable = sqliteTable('webhooks', {
  id: text('id').primaryKey(),
  url: text('url').notNull(),
  /** The event types it wants, as JSON; [] for all. */
  types: text('types').notNull(),
  secret: text('secret').notNull(),
  owner: text('owner'),
  /** Deliveries in a row that failed every attempt; a success resets it. */
  failures: integer('failures').notNull(),
  createdAt: text('created_at').notNull(),
  disabledAt: text('disabled_at'),
})

/**
 * The `webhook_deliveries` table, the outbox: one row per event per webhook, with its attempts.
 *
 * @example
 * await db.select().from(deliveriesTable).where(eq(deliveriesTable.status, 'failed'))
 */
export const deliveriesTable = sqliteTable('webhook_deliveries', {
  id: text('id').primaryKey(),
  webhookId: text('webhook_id').notNull(),
  eventId: text('event_id').notNull(),
  type: text('type').notNull(),
  body: text('body').notNull(),
  status: text('status', { enum: ['pending', 'delivered', 'failed'] }).notNull(),
  attempt: integer('attempt').notNull(),
  nextAt: text('next_at'),
  responseStatus: integer('response_status'),
  lastError: text('last_error'),
  createdAt: text('created_at').notNull(),
  deliveredAt: text('delivered_at'),
})

/**
 * The part's migration steps, run by `createWebhooks` and written to D1 files by an app's `scripts/migrations.ts`.
 *
 * @example
 * await migrate(db, 'webhooks', WEBHOOKS_MIGRATIONS)
 */
export const WEBHOOKS_MIGRATIONS = [
  'create table if not exists webhooks (id text primary key, url text not null, types text not null, secret text not null, owner text, failures integer not null, created_at text not null, disabled_at text); create table if not exists webhook_deliveries (id text primary key, webhook_id text not null, event_id text not null, type text not null, body text not null, status text not null, attempt integer not null, next_at text, response_status integer, last_error text, created_at text not null, delivered_at text); create index if not exists deliveries_by_webhook on webhook_deliveries (webhook_id, created_at); create index if not exists deliveries_due on webhook_deliveries (status, next_at)',
] as const

/**
 * Seconds before each retry: 5 s, 30 s, 5 min, 30 min, 2 h, 5 h, 10 h, then the delivery has failed (8 attempts).
 *
 * @example
 * await createWebhooks({ db, events, jobs, backoffSeconds: BACKOFF_SECONDS.slice(0, 3) }) // 4 attempts
 */
export const BACKOFF_SECONDS = [5, 30, 300, 1800, 7200, 18_000, 36_000] as const

/**
 * Deliveries in a row that fail every attempt before a webhook is switched off.
 *
 * @example
 * await createWebhooks({ db, events, jobs, disableAfter: DISABLE_AFTER * 2 })
 */
export const DISABLE_AFTER = 8

/**
 * A webhook as stored. It carries `secret`: never answer a row whole.
 *
 * @example
 * const card = ({ secret: _secret, ...row }: WebhookRow) => row
 */
export type WebhookRow = typeof webhooksTable.$inferSelect

/**
 * One delivery as stored, `body` the exact JSON posted.
 *
 * @example
 * const view = ({ body: _body, ...row }: DeliveryRow) => row
 */
export type DeliveryRow = typeof deliveriesTable.$inferSelect

/**
 * What `jobs` carries: the delivery to attempt.
 *
 * @example
 * export default { queue: async (batch: MessageBatch<DeliveryJob>) => { for (const m of batch.messages) await webhooks.deliver(m.body.deliveryId) } }
 */
export type DeliveryJob = { deliveryId: string }

/**
 * What `createWebhooks` needs and how it retries.
 *
 * @example
 * const options: WebhooksOptions = { db, events, jobs: queueJobs(env.JOBS), enabled: () => flags.isOn('webhooks') }
 */
export interface WebhooksOptions {
  db: Db
  events: Events
  jobs: Jobs<DeliveryJob>
  /** How deliveries are sent (tests pass the receiving app's `request`). */
  fetch?: (url: string, init: RequestInit) => Promise<Response>
  /** Seconds before each retry (default BACKOFF_SECONDS); its length plus one is the attempts a delivery gets. */
  backoffSeconds?: readonly number[]
  /** Failed deliveries in a row before a webhook is switched off (default DISABLE_AFTER). */
  disableAfter?: number
  /** How long one attempt may take (default 10,000 ms). */
  timeoutMs?: number
  /** Finished deliveries (delivered or failed) older than this many days go at `prune()` (default 7). */
  retainDays?: number
  /** Asked before an event is queued and before each send: false holds deliveries (a feature switch). */
  enabled?: () => Promise<boolean>
}

/**
 * Migrates the tables, offers every stored event to the webhooks that want it, and gives `subscribe`, `deliver`,
 * `sweep`, `prune` and the rest.
 *
 * @example
 * const webhooks: Webhooks = await createWebhooks({ db, events, jobs: timerJobs((job) => webhooks.deliver(job.deliveryId)) })
 * await webhooks.sweep() // at start: what was due while nothing ran
 */
export const createWebhooks = async ({
  db,
  events,
  jobs,
  fetch = globalThis.fetch,
  backoffSeconds = BACKOFF_SECONDS,
  disableAfter = DISABLE_AFTER,
  timeoutMs = 10_000,
  retainDays = 7,
  enabled = async () => true,
}: WebhooksOptions) => {
  await migrate(db, 'webhooks', WEBHOOKS_MIGRATIONS)
  const now = () => new Date().toISOString()
  const typesOf = (row: WebhookRow) => JSON.parse(row.types) as string[]

  const get = async (id: string) => (await db.select().from(webhooksTable).where(eq(webhooksTable.id, id)))[0]

  /** Queues one event for one webhook: a delivery row first (the outbox), then the job. */
  const enqueue = async (webhook: WebhookRow, event: Omit<AppEvent, 'seq' | 'owner'> & { seq?: number; owner?: string | null }) => {
    const { owner: _owner, ...payload } = event
    const delivery: DeliveryRow = {
      id: newId('dlv'),
      webhookId: webhook.id,
      eventId: event.id,
      type: event.type,
      // Standard Webhooks' envelope; data is the event itself (its seq, subject, scope and what changed)
      body: JSON.stringify({ type: event.type, timestamp: event.at, data: payload }),
      status: 'pending',
      attempt: 0,
      nextAt: now(),
      responseStatus: null,
      lastError: null,
      createdAt: now(),
      deliveredAt: null,
    }
    await db.insert(deliveriesTable).values(delivery)
    await jobs.send({ deliveryId: delivery.id })
    return delivery
  }

  events.on(async (event) => {
    if (!(await enabled())) return
    const active = await db.select().from(webhooksTable).where(isNull(webhooksTable.disabledAt))
    for (const webhook of active) {
      const types = typesOf(webhook)
      const wanted = !types.length || types.includes(event.type)
      const visible = event.owner === null || webhook.owner === null || webhook.owner === event.owner
      if (wanted && visible) await enqueue(webhook, event)
    }
  })

  const settle = (deliveryId: string, change: Partial<DeliveryRow>) => db.update(deliveriesTable).set(change).where(eq(deliveriesTable.id, deliveryId))

  /**
   * One attempt: a 2xx delivers it; anything else (a redirect too) tries again later, until the attempts run out. A
   * delivery not yet due, or one another run has claimed, is left alone, so a second job or a sweep never sends it twice.
   */
  const deliver = async (deliveryId: string) => {
    const delivery = (await db.select().from(deliveriesTable).where(eq(deliveriesTable.id, deliveryId)))[0]
    if (!delivery || delivery.status !== 'pending' || !delivery.nextAt) return
    // A Queue's delay is rounded: a job up to a second early still runs
    if (Date.parse(delivery.nextAt) > Date.now() + 1_000) return
    // Switched off: it stays pending, and a sweep sends it once webhooks are on again
    if (!(await enabled())) return
    const webhook = await get(delivery.webhookId)
    if (!webhook || webhook.disabledAt) return void (await settle(deliveryId, { status: 'failed', nextAt: null, lastError: 'the webhook is off' }))
    // Claimed while the attempt runs: a sweep meanwhile finds it not due
    const claimed = await db
      .update(deliveriesTable)
      .set({ nextAt: new Date(Date.now() + timeoutMs + 5_000).toISOString() })
      .where(and(eq(deliveriesTable.id, deliveryId), eq(deliveriesTable.status, 'pending'), eq(deliveriesTable.attempt, delivery.attempt), eq(deliveriesTable.nextAt, delivery.nextAt)))
      .returning({ id: deliveriesTable.id })
    if (!claimed.length) return
    const timestamp = Math.floor(Date.now() / 1000)
    let status: number | null = null
    let error: string | null = null
    try {
      const response = await fetch(webhook.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(await signedHeaders(webhook.secret, { id: delivery.eventId, timestamp, body: delivery.body })) },
        body: delivery.body,
        // A redirect is the receiver's answer, never followed: it could point anywhere
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      })
      status = response.status
      await response.body?.cancel()
      if (!response.ok) error = `answered ${response.status}`
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause)
    }
    const attempt = delivery.attempt + 1
    if (!error) {
      await settle(deliveryId, { status: 'delivered', attempt, responseStatus: status, lastError: null, nextAt: null, deliveredAt: now() })
      if (webhook.failures) await db.update(webhooksTable).set({ failures: 0 }).where(eq(webhooksTable.id, webhook.id))
      return
    }
    const delay = backoffSeconds[attempt - 1]
    if (delay !== undefined) {
      await settle(deliveryId, { attempt, responseStatus: status, lastError: error, nextAt: new Date(Date.now() + delay * 1000).toISOString() })
      await jobs.send({ deliveryId }, { delaySeconds: delay })
      return
    }
    await settle(deliveryId, { status: 'failed', attempt, responseStatus: status, lastError: error, nextAt: null })
    const failures = webhook.failures + 1
    const off = failures >= disableAfter
    await db
      .update(webhooksTable)
      .set({ failures, ...(off ? { disabledAt: now() } : {}) })
      .where(eq(webhooksTable.id, webhook.id))
    if (off) await events.emit('webhook.disabled', { subject: webhook.id, owner: webhook.owner, data: { url: webhook.url, failures } })
  }

  /**
   * Sends again every pending delivery whose time has come: after a restart (one waiting on a retry too), a lost job,
   * or webhooks switched back on. Call it at start and on a schedule.
   */
  const sweep = async () => {
    const due = await db
      .select({ id: deliveriesTable.id })
      .from(deliveriesTable)
      .where(and(eq(deliveriesTable.status, 'pending'), lte(deliveriesTable.nextAt, now())))
    for (const { id } of due) await jobs.send({ deliveryId: id })
    return due.length
  }

  /** Drops delivered and failed deliveries older than `retainDays`; pending ones stay. */
  const prune = async () => {
    const cutoff = new Date(Date.now() - retainDays * 86_400_000).toISOString()
    await db.delete(deliveriesTable).where(and(inArray(deliveriesTable.status, ['delivered', 'failed']), lt(deliveriesTable.createdAt, cutoff)))
  }

  return {
    deliver,
    sweep,
    prune,
    get,
    /** A new webhook and its secret, which the caller shows this once (`showOnce`). */
    subscribe: async ({ url, types = [], owner = null }: { url: string; types?: string[]; owner?: string | null }) => {
      const row: WebhookRow = { id: newId('whk'), url, types: JSON.stringify(types), secret: newWebhookSecret(), owner, failures: 0, createdAt: now(), disabledAt: null }
      await db.insert(webhooksTable).values(row)
      return { webhook: row, secret: row.secret }
    },
    /** Every webhook, the newest first; with an owner, only that owner's. */
    list: (owner?: string) =>
      db
        .select()
        .from(webhooksTable)
        .where(owner === undefined ? undefined : eq(webhooksTable.owner, owner))
        .orderBy(desc(webhooksTable.createdAt)),
    /** Deletes a webhook and its deliveries. */
    remove: async (id: string) => {
      await db.delete(deliveriesTable).where(eq(deliveriesTable.webhookId, id))
      await db.delete(webhooksTable).where(eq(webhooksTable.id, id))
    },
    /** Switches a webhook on again after it was turned off for failing. */
    enable: (id: string) => db.update(webhooksTable).set({ disabledAt: null, failures: 0 }).where(eq(webhooksTable.id, id)),
    /** A webhook's last deliveries, the newest first. */
    deliveries: (webhookId: string, limit = 50) =>
      db.select().from(deliveriesTable).where(eq(deliveriesTable.webhookId, webhookId)).orderBy(desc(deliveriesTable.createdAt), desc(deliveriesTable.id)).limit(limit),
    /** A `webhook.test` delivery to one webhook, to check its receiver; undefined for an unknown id. */
    test: async (id: string) => {
      const webhook = await get(id)
      if (!webhook) return undefined
      return enqueue(webhook, { id: newId('evt'), type: 'webhook.test', subject: id, scope: id, at: now(), data: { webhook: id } })
    },
    typesOf,
  }
}

/**
 * The webhooks `createWebhooks` gives.
 *
 * @example
 * type Parts = { events: Events; webhooks: Webhooks }
 */
export type Webhooks = Awaited<ReturnType<typeof createWebhooks>>
