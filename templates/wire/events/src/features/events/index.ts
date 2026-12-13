import { createRoute, z } from '@hono/zod-openapi'
import { HAL_JSON, linksOf, LinksSchema, originOf, pathWith, problemResponses } from '../../kit/index.js'
import { createEvents, EVENTS_MIGRATIONS, followEvents, resumeAfter, type Events } from '../../kit/events/index.js'
import { mcpTool } from '../../kit/mcp/index.js'
import { applyWait, waitQuery, waitSeconds } from '../../kit/streams/index.js'
import type { Feature } from '../index.js'
import { activityOwner } from '../streams/index.js'

const feeds = new WeakMap<object, Events>()
const path = '/api/v1/events'

/** The feed shared by this app's producers and webhook outbox. @example await eventsOf(app).emit('catalog.refreshed') */
export const eventsOf = (app: object) => {
  const events = feeds.get(app)
  if (!events) throw new Error('Register events before using the feed.')
  return events
}

const list = createRoute({
  method: 'get', path, operationId: 'listEvents', tags: ['Events'],
  summary: 'Read events since a sequence number',
  description: 'Read your events and public events in sequence. Follow the next link to wait, or request text/event-stream.',
  request: { query: z.object({
    after: z.coerce.number().int().min(0).default(0).openapi({ description: 'Resume after this sequence.', example: 0 }),
    limit: z.coerce.number().int().min(1).max(100).default(50).openapi({ description: 'Page size, up to 100 events.' }),
    wait: waitQuery,
  }) },
  responses: {
    200: { description: 'A page of events or a live feed.', content: {
      [HAL_JSON]: { schema: z.object({
        events: z.array(z.object({ id: z.string(), seq: z.number(), type: z.string(), at: z.string(), data: z.record(z.string(), z.unknown()) }).passthrough()),
        nextAfter: z.number(), _links: LinksSchema,
      }), example: { events: [], nextAfter: 0, _links: {} } },
      'text/event-stream': { schema: z.string() },
    } },
    ...problemResponses(400, 401, 403),
  },
})

/** Register the caller's event feed. @example FEATURES.push(feature) */
export const feature: Feature = {
  name: 'events',
  tag: { name: 'Events', description: 'Changes retained for seven days or 100,000 rows, whichever comes first.' },
  migrations: EVENTS_MIGRATIONS,
  register: async (app, { db }) => {
    const events = await createEvents(db)
    feeds.set(app, events)
    app.openapi(list, async (c) => {
      const { after, limit, wait } = c.req.valid('query')
      const filter = { after, limit, owner: activityOwner(c.get('caller' as never)) }
      if (c.req.header('accept')?.includes('text/event-stream')) return followEvents(c, events, { ...filter, after: resumeAfter(c, after) }) as never
      const seconds = waitSeconds(c, wait)
      applyWait(c, seconds)
      const page = await events.read(filter, { waitSeconds: seconds, signal: c.req.raw.signal })
      return c.json({ ...page, _links: linksOf(originOf(c), {
        self: pathWith(path, { after, limit }),
        next: pathWith(path, { after: page.nextAfter, limit, wait: 25 }),
      }) }, 200, { 'cache-control': 'no-store' })
    })
  },
  tools: [mcpTool({
    name: 'list_events', title: 'Recent events', toolset: 'activity',
    description: 'Read your events after a sequence number. Keep nextAfter for the next call.',
    annotations: { readOnlyHint: true, openWorldHint: false },
    input: z.object({ after: z.number().int().min(0).optional().describe('Read after this sequence number.') }),
    call: ({ after }) => ({ path, query: { after } }),
    cli: { name: 'event list', examples: [{ run: 'event list', about: 'Read the first event page' }] },
    summarize: (page: { events: unknown[]; nextAfter: number }) => page.events.length + ' events. Resume after ' + page.nextAfter + '.',
  })],
  samples: async () => ({ list_events: {} }),
}
