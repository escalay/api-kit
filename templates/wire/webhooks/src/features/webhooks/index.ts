import { createRoute, z } from '@hono/zod-openapi'
import { HAL_JSON, linksOf, LinksSchema, originOf, ProblemError, problemResponses, showOnce } from '../../kit/index.js'
import { createWebhooks, WEBHOOKS_MIGRATIONS, type WebhookRow, type Webhooks, type WebhooksOptions } from '../../kit/webhooks/index.js'
import { eventsOf } from '../events/index.js'
import type { Feature } from '../index.js'
import { activityOwner } from '../streams/index.js'

type Receive = NonNullable<WebhooksOptions['fetch']>
const outboxes = new WeakMap<object, { hooks: Webhooks; receivers: Map<string, Receive> }>()
const path = '/api/v1/webhooks'

/** Approve one exact destination in this app. @example await allowReceiver(app, 'https://hooks.example.com/builds', fetch) */
export const allowReceiver = async (app: object, url: string, receive: Receive) => {
  const box = outboxes.get(app)
  if (!box) throw new Error('Register webhooks before adding receivers.')
  const target = new URL(url)
  if (target.protocol !== 'https:' || target.username || target.password || target.hash) throw new Error('Use an HTTPS receiver without credentials or a fragment.')
  box.receivers.set(url, receive)
  await box.hooks.sweep()
}

/** Retry due deliveries and prune finished rows. @example await maintainWebhooks(app) */
export const maintainWebhooks = async (app: object) => {
  const box = outboxes.get(app)
  if (!box) throw new Error('Register webhooks before running maintenance.')
  await box.hooks.sweep()
  await box.hooks.prune()
}

const Card = z.object({ id: z.string(), url: z.string(), types: z.array(z.string()), active: z.boolean(), _links: LinksSchema })
const example = { id: 'whk_example', url: 'https://receiver.example.test/events', types: ['build.ended'], active: true, _links: {} }
const tags = ['Webhooks']
const list = createRoute({
  method: 'get', path, tags, operationId: 'listWebhooks',
  summary: 'List your webhooks',
  description: 'List your subscriptions, their event types and whether delivery is active.',
  responses: {
    200: { description: 'Your webhooks.', content: { [HAL_JSON]: {
      schema: z.object({ count: z.number(), _links: LinksSchema, _embedded: z.object({ webhooks: z.array(Card) }) }),
      example: { count: 0, _links: {}, _embedded: { webhooks: [] } },
    } } },
    ...problemResponses(401, 403),
  },
})

const subscribe = createRoute({
  method: 'post', path, tags, operationId: 'createWebhook',
  summary: 'Subscribe to events at an approved URL',
  description: 'Only destinations approved by the app can subscribe. Save the signing secret from this response.',
  request: { body: { required: true, content: { 'application/json': {
    schema: z.object({ url: z.string().max(2048), types: z.array(z.string().min(1).max(128)).max(50).default([]) }),
    example: { url: example.url, types: example.types },
  } } } },
  responses: {
    201: { description: 'The subscription and its one-time signing secret.', content: { [HAL_JSON]: {
      schema: Card.extend({ secret: z.string() }), example: { ...example, secret: 'shown-once' },
    } } },
    ...problemResponses(400, 401, 403, 409),
  },
})

const unsubscribe = createRoute({
  method: 'delete', path: path + '/{id}', tags, operationId: 'deleteWebhook',
  summary: 'Stop one webhook',
  description: 'Remove a subscription you own, along with its pending deliveries.',
  request: { params: z.object({ id: z.string().openapi({ description: 'The webhook id from your subscriptions.', example: example.id }) }) },
  responses: { 204: { description: 'The subscription was removed.' }, ...problemResponses(401, 403, 404) },
})

/** Register subscriptions and the signed outbox. @example FEATURES.push(feature) */
export const feature: Feature = {
  name: 'webhooks',
  tag: { name: 'Webhooks', description: 'Deliver signed events to approved receivers.' },
  migrations: WEBHOOKS_MIGRATIONS,
  register: async (app, { db }) => {
    const receivers = new Map<string, Receive>()
    const hooks: Webhooks = await createWebhooks({
      db,
      events: eventsOf(app),
      enabled: async () => receivers.size > 0,
      fetch: async (url, init) => {
        const send = receivers.get(url)
        if (!send) throw new Error('Unapproved webhook destination.')
        return send(url, init)
      },
      // The outbox holds retries until the next sweep. No timers outlive a Worker request.
      jobs: { send: async ({ deliveryId }, options) => {
        if (!options?.delaySeconds) await hooks.deliver(deliveryId)
      } },
    })
    outboxes.set(app, { hooks, receivers })

    const card = (origin: string, row: WebhookRow) => ({
      id: row.id, url: row.url, types: hooks.typesOf(row), active: !row.disabledAt && receivers.has(row.url),
      _links: linksOf(origin, { self: path + '/' + row.id, list: path }),
    })
    app.openapi(list, async (c) => {
      const owned = await hooks.list(activityOwner(c.get('caller' as never)))
      const origin = originOf(c)
      return c.json({ count: owned.length, _links: linksOf(origin, { self: path }), _embedded: { webhooks: owned.map((row) => card(origin, row)) } }, 200, { 'cache-control': 'no-store' })
    })
    app.openapi(subscribe, async (c) => {
      const owner = activityOwner(c.get('caller' as never))
      const { url, types } = c.req.valid('json')
      if (!receivers.has(url)) throw new ProblemError('forbidden', { detail: 'Ask the operator to approve this exact webhook URL.' })
      if ((await hooks.list(owner)).length >= 10) throw new ProblemError('conflict', { detail: 'Remove a webhook before creating another. The limit is ten.' })
      const { webhook, secret } = await hooks.subscribe({ url, types, owner })
      const location = path + '/' + webhook.id
      showOnce(c, 'This key already created ' + location + '. The secret was shown once. Delete and recreate the webhook if lost.')
      return c.json({ ...card(originOf(c), webhook), secret }, 201, { location, 'cache-control': 'no-store' })
    })
    app.openapi(unsubscribe, async (c) => {
      const { id } = c.req.valid('param')
      if ((await hooks.get(id))?.owner !== activityOwner(c.get('caller' as never))) throw new ProblemError('not_found', { detail: 'No webhook with this id.' })
      await hooks.remove(id)
      return c.body(null, 204)
    })
  },
  tools: [],
  samples: async () => ({}),
  examples: { expect: { ['POST ' + path]: 403, ['DELETE ' + path + '/{id}']: 404 } },
}
