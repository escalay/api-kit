import { createRoute, type OpenAPIHono, z } from '@hono/zod-openapi'
import { HAL_JSON, linksOf, LinksSchema, originOf, problemResponses, type Db } from './kit/index.js'
import { createEvents, followEvents, resumeAfter } from './kit/events/index.js'
import {
  applyWait,
  createLog,
  followLog,
  readQuery,
  readSlice,
  resumeOffset,
  serveText,
  SliceSchema,
  waitQuery,
  waitSeconds,
} from './kit/streams/index.js'
import { createWebhooks, timerJobs, verifySignature, type DeliveryJob, type Webhooks } from './kit/webhooks/index.js'

export const registerActivity = async (app: OpenAPIHono, db: Db, enabled: () => Promise<boolean>) => {
  const events = await createEvents(db)
  const receiver = 'https://receiver.example.test/prints'
  let hooks: Webhooks
  const jobs = timerJobs<DeliveryJob>((job) => hooks.deliver(job.deliveryId))
  hooks = await createWebhooks({
    db,
    events,
    jobs,
    enabled,
    fetch: async (url, init) => {
      if (String(url) !== receiver) throw new Error('Only local delivery is available.')
      const valid = await verifySignature(subscription.secret, new Headers(init.headers), String(init.body))
      return new Response(null, { status: valid ? 204 : 401 })
    },
  })
  const subscription =
    (await hooks.list()).find((row) => row.url === receiver) ??
    (await hooks.subscribe({ url: receiver, types: ['proof.ready'] })).webhook
  await hooks.sweep()

  const output = createLog({ ringBytes: 8192 })
  const write = (value: string) => output.append(new TextEncoder().encode(value + '\n'))
  const proof = async () => {
    write('Loading the print collection')
    const event = await events.emit('proof.ready', { subject: 'collection', data: { format: 'digital' } })
    write('Proof ready, event ' + event.seq)
  }
  const done = proof().finally(() => output.end())

  const path = '/api/v1/events'
  const schema = z
    .object({
      events: z.array(z.object({ seq: z.number(), type: z.string(), at: z.string() }).passthrough()),
      nextAfter: z.number(),
      deliveries: z.array(z.object({ id: z.string(), status: z.string() })),
      _links: LinksSchema,
    })
    .openapi('Activity', { description: 'The event feed and recent local webhook delivery states.' })
  app.openapi(
    createRoute({
      path,
      method: 'get',
      operationId: 'listEvents',
      summary: 'Check recent activity',
      description: 'Read the next events and see the delivery state of the signed local webhook.',
      tags: ['Activity'],
      request: {
        query: z.object({
          after: z.coerce
            .number()
            .int()
            .min(0)
            .default(0)
            .openapi({ description: 'Resume after this sequence.', example: 0 }),
          wait: waitQuery,
        }),
      },
      responses: {
        200: {
          description: 'An event page or stream.',
          content: {
            [HAL_JSON]: { schema, example: { events: [], nextAfter: 0, deliveries: [], _links: {} } },
            'text/event-stream': { schema: z.string() },
          },
        },
        ...problemResponses(400, 401),
      },
    }),
    async (c) => {
      const query = c.req.valid('query')
      if (c.req.header('accept')?.includes('text/event-stream'))
        return followEvents(c, events, { after: resumeAfter(c, query.after) }) as never
      const seconds = waitSeconds(c, query.wait)
      applyWait(c, seconds)
      const page = await events.read({ after: query.after }, { waitSeconds: seconds, signal: c.req.raw.signal })
      const deliveries = (await hooks.deliveries(subscription.id)).map(({ id, status }) => ({ id, status }))
      return c.json(
        {
          ...page,
          deliveries,
          _links: linksOf(originOf(c), {
            self: path + '?after=' + query.after,
            next: path + '?after=' + page.nextAfter,
          }),
        },
        200,
      )
    },
  )

  app.openapi(
    createRoute({
      path: '/api/v1/proof/output',
      method: 'get',
      operationId: 'proofOutput',
      summary: 'Read the proof log',
      description: 'Read the startup print proof by byte offset, live stream or text range.',
      tags: ['Activity'],
      request: { query: z.object({ ...readQuery, wait: waitQuery }) },
      responses: {
        200: {
          description: 'Log output.',
          content: {
            'application/json': {
              schema: SliceSchema,
              example: { text: '', offset: 0, size: 0, nextOffset: 0, skipped: 0, eof: true },
            },
            'text/event-stream': { schema: z.string() },
            'text/plain': { schema: z.string() },
          },
        },
        ...problemResponses(400, 401),
      },
    }),
    async (c) => {
      c.header('cache-control', 'no-store')
      const accept = c.req.header('accept') ?? ''
      const query = c.req.valid('query')
      if (accept.includes('text/event-stream'))
        return followLog(c, output, { offset: resumeOffset(c, query.offset), end: () => ({ status: 'done' }) }) as never
      if (accept.includes('text/plain')) return serveText(c, output) as never
      const seconds = waitSeconds(c, query.wait)
      applyWait(c, seconds)
      return c.json(await readSlice(output, { ...query, waitSeconds: seconds, signal: c.req.raw.signal }), 200)
    },
  )
  await done
  return { sweep: hooks.sweep, prune: () => Promise.all([events.prune(), hooks.prune()]) }
}
