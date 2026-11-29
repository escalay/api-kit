/**
 * Following the feed live with Server-Sent Events (WHATWG HTML): each event's `id` is its `seq`, so a reconnect with
 * `Last-Event-ID` (browsers send it themselves) or `?after=` picks up after the last one it got, missing none.
 *
 * @example
 * if (accept.includes('text/event-stream')) return followEvents(c, events, { ...filter, after: resumeAfter(c, query.after) })
 */
import type { Context } from 'hono'
import { streamSSE } from 'hono/streaming'
import type { EventQuery, Events } from './store.js'

/**
 * Where a follow resumes: `Last-Event-ID` wins over the query, as a reconnecting browser sends both.
 *
 * @example
 * followEvents(c, events, { after: resumeAfter(c, c.req.valid('query').after) })
 */
export const resumeAfter = (c: Context, query: number | undefined) => {
  const last = Number(c.req.header('last-event-id'))
  return Number.isInteger(last) && last >= 0 ? last : (query ?? 0)
}

/**
 * How a live follow keeps a quiet stream open and tells a browser to come back.
 *
 * @example
 * followEvents(c, events, filter, { heartbeatMs: 10_000 })
 */
export interface FollowEventsOptions {
  /** How often a quiet stream gets a `: quiet` comment (default 15,000 ms). */
  heartbeatMs?: number
  /** How long a browser waits before reconnecting, sent once as `retry:` (default 3,000 ms). */
  retryMs?: number
}

/**
 * Streams matching events as they are stored: `open` first (`{ after }`), then one event each (`event: <type>`,
 * `id: <seq>`, the event as data), with a heartbeat comment while it is quiet. It stops when the client goes.
 *
 * @example
 * return followEvents(c, events, { after: resumeAfter(c, query.after), scope: query.build, owner: caller.name })
 */
export const followEvents = (c: Context, events: Events, filter: EventQuery, { heartbeatMs = 15_000, retryMs = 3_000 }: FollowEventsOptions = {}) => {
  c.header('x-accel-buffering', 'no') // nginx and proxies like it: pass events through as they come
  const response = streamSSE(c, async (stream) => {
    const quit = new AbortController()
    stream.onAbort(() => quit.abort())
    let after = filter.after ?? 0
    await stream.writeSSE({ event: 'open', data: JSON.stringify({ after }), retry: retryMs })
    while (!quit.signal.aborted) {
      const page = await events.read({ ...filter, after }, { waitSeconds: heartbeatMs / 1000, signal: quit.signal })
      if (quit.signal.aborted) break
      if (!page.events.length) {
        await stream.write(': quiet\n\n')
        continue
      }
      for (const event of page.events) await stream.writeSSE({ event: event.type, id: String(event.seq), data: JSON.stringify(event) })
      after = page.nextAfter
    }
  })
  // streamSSE sets no-cache; a live feed is never stored
  response.headers.set('cache-control', 'no-store')
  return response
}
