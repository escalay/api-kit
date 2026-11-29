/**
 * How long a request may wait, the way RFC 7240 says: `Prefer: wait=N` (or `respond-async` for no wait), with a
 * `?wait=N` query as the twin an agent can always send. The answer says what was applied (`Preference-Applied`).
 * Also `Retry-After` for work still going, and ETags so polling a thing that hasn't changed costs a 304.
 *
 * @example
 * const seconds = waitSeconds(c, c.req.valid('query').wait)
 * applyWait(c, seconds)
 */
import { z } from '@hono/zod-openapi'
import type { Context } from 'hono'

/**
 * The longest a request waits: under the ~30 s a proxy or client commonly gives up after.
 *
 * @example
 * waitSeconds(c, 99) === MAX_WAIT_SECONDS // 25
 */
export const MAX_WAIT_SECONDS = 25

/**
 * The `wait` query parameter: seconds to wait for a change before answering, 0 to `MAX_WAIT_SECONDS`.
 *
 * @example
 * request: { query: z.object({ ...readQuery, wait: waitQuery }) }
 */
export const waitQuery = z.coerce
  .number()
  .int()
  .min(0)
  .max(MAX_WAIT_SECONDS)
  .optional()
  .openapi({ description: `Seconds to wait for a change before answering (0 to ${MAX_WAIT_SECONDS}). \`Prefer: wait=N\` says the same.` })

/**
 * Seconds this request may wait: the query's, else `Prefer: wait=N`, else `fallback`; `respond-async` means 0.
 *
 * @example
 * const seconds = waitSeconds(c, c.req.valid('query').wait, 5) // ?wait=10 → 10, Prefer: wait=99 → 25, neither → 5
 */
export const waitSeconds = (c: Context, query: number | undefined, fallback = 0) => {
  const prefer = c.req.header('prefer') ?? ''
  const fromHeader = /(?:^|[,;\s])wait=(\d+)/i.exec(prefer)?.[1]
  const asked = query ?? (/respond-async/i.test(prefer) ? 0 : fromHeader !== undefined ? Number(fromHeader) : fallback)
  return Math.max(0, Math.min(MAX_WAIT_SECONDS, asked))
}

/**
 * Says how long the server was willing to wait (`Preference-Applied: wait=N`).
 *
 * @example
 * applyWait(c, seconds)
 */
export const applyWait = (c: Context, seconds: number) => c.header('preference-applied', `wait=${seconds}`)

/**
 * Tells a poller when to look again while the work goes on.
 *
 * @example
 * if (job.status === 'running') retryAfter(c, 2)
 */
export const retryAfter = (c: Context, seconds: number) => c.header('retry-after', String(seconds))

/**
 * A weak ETag over the parts of an answer that change.
 *
 * @example
 * etagOf(job.status, log.size) // 'W/"running-5120"'
 */
export const etagOf = (...parts: Array<string | number | null | undefined>) =>
  `W/"${parts.map((p) => p ?? '').join('-')}"`

/**
 * Sets the answer's ETag and is true when the caller already has it (`If-None-Match`): answer 304 then.
 *
 * @example
 * if (notModified(c, etagOf(job.status, log.size))) return c.body(null, 304)
 */
export const notModified = (c: Context, etag: string) => {
  c.header('etag', etag)
  return (c.req.header('if-none-match') ?? '')
    .split(',')
    .map((tag) => tag.trim())
    .includes(etag)
}
