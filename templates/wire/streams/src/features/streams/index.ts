import { createRoute, z } from '@hono/zod-openapi'
import { HAL_JSON, linksOf, LinksSchema, newId, originOf, pathWith, ProblemError, problemResponses, type Caller } from '../../kit/index.js'
import { applyWait, createLog, followLog, readQuery, readSlice, resumeOffset, serveText, SliceSchema, waitQuery, waitSeconds, type Log } from '../../kit/streams/index.js'
import type { Feature } from '../index.js'

const runs = new WeakMap<object, Map<string, { owner: string; log: Log }>>()
const path = '/api/v1/runs/{id}/output'

/** One identity per caller across streams, events and webhooks. @example activityOwner(caller) */
export const activityOwner = (caller: Caller | undefined) => {
  if (caller?.kind === 'person') return 'person:' + caller.email
  if (caller?.kind === 'user') return 'user:' + caller.id
  if (caller?.kind === 'key') return caller.keyId ? 'stored-key:' + caller.keyId : 'key:' + caller.name
  if (caller?.kind === 'agent' && caller.client && caller.grant) return JSON.stringify([caller.client, caller.grant])
  throw new ProblemError('forbidden', { detail: 'A personal session, key or OAuth grant is required.' })
}

/** Create a private output log in this app instance. @example const { log, output } = startRun(app, caller) */
export const startRun = (app: object, caller: Caller) => {
  const owner = activityOwner(caller)
  const active = runs.get(app)
  if (!active) throw new Error('Register the streams feature before starting a run.')
  if (active.size >= 100) {
    const finished = [...active].find(([, run]) => run.log.ended)
    if (!finished) throw new ProblemError('unavailable', { detail: 'All 100 run logs are in use. Try again when a run ends.' })
    active.delete(finished[0])
  }
  const id = newId('run')
  const log = createLog({ ringBytes: 64 * 1024 })
  active.set(id, { owner, log })
  return { id, log, output: path.replace('{id}', id) }
}

const output = createRoute({
  method: 'get', path, operationId: 'readRunOutput', tags: ['Streams'],
  summary: 'Read the output of one run',
  description: 'Read JSON from a byte offset, follow live with text/event-stream or download text/plain using a byte range.',
  request: {
    params: z.object({ id: z.string().openapi({ description: 'The run id returned by the job.', example: 'run_example' }) }),
    query: z.object({ ...readQuery, wait: waitQuery }),
  },
  responses: {
    200: {
      description: 'The output in the requested format.',
      content: {
        [HAL_JSON]: { schema: SliceSchema.extend({ _links: LinksSchema }), example: { text: '', offset: 0, size: 0, nextOffset: 0, skipped: 0, eof: true, _links: {} } },
        'text/event-stream': { schema: z.string() },
        'text/plain': { schema: z.string() },
      },
    },
    206: { description: 'The requested byte range.', content: { 'text/plain': { schema: z.string() } } },
    ...problemResponses(400, 401, 403, 404),
  },
})

/** Register the run reader. @example FEATURES.push(feature) */
export const feature: Feature = {
  name: 'streams',
  tag: { name: 'Streams', description: 'Private run logs in this app instance.' },
  migrations: [],
  register: async (app) => {
    runs.set(app, new Map())
    app.openapi(output, async (c) => {
      const { id } = c.req.valid('param')
      const run = runs.get(app)?.get(id)
      if (!run || run.owner !== activityOwner(c.get('caller' as never))) throw new ProblemError('not_found', { detail: 'No output for this run.' })
      const query = c.req.valid('query')
      const accept = c.req.header('accept') ?? ''
      c.header('cache-control', 'no-store')
      if (accept.includes('text/event-stream')) return followLog(c, run.log, { offset: resumeOffset(c, query.offset) }) as never
      if (accept.includes('text/plain') && !accept.includes('json')) return (await serveText(c, run.log)) as never
      const seconds = waitSeconds(c, query.wait)
      applyWait(c, seconds)
      const slice = await readSlice(run.log, { ...query, waitSeconds: seconds, signal: c.req.raw.signal })
      const self = path.replace('{id}', id)
      return c.json({ ...slice, _links: linksOf(originOf(c), {
        self: pathWith(self, { offset: slice.offset, limit: query.limit }),
        next: slice.eof ? null : pathWith(self, { offset: slice.nextOffset, limit: query.limit, wait: 25 }),
      }) }, 200)
    })
  },
  tools: [],
  samples: async () => ({}),
  examples: { expect: { ['GET ' + path]: 404 } },
}
