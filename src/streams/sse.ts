/**
 * Following a log live with Server-Sent Events (WHATWG HTML): each `output` event's `id` is the offset after it, so
 * a reconnect with `Last-Event-ID` (browsers send it themselves) or `?offset=` picks up exactly where it stopped.
 * A comment every `heartbeatMs` keeps proxies from closing a quiet stream; `end` closes it when the log ends.
 *
 * @example
 * if (accept.includes('text/event-stream')) return followLog(c, log, { offset: resumeOffset(c, query.offset) })
 */
import type { Context } from 'hono'
import { streamSSE } from 'hono/streaming'
import type { Log } from './log.js'
import { DEFAULT_READ_BYTES, readSlice } from './read.js'

export interface FollowOptions {
  /** Where to start when the client names no `Last-Event-ID` (its `?offset=`, or 0). */
  offset?: number
  heartbeatMs?: number
  /** How long a browser waits before reconnecting, sent once as `retry:`. */
  retryMs?: number
  /** The `end` event's data, read when the log ends (an exit status, a summary). */
  end?: () => unknown
}

/**
 * The offset a follow resumes from: `Last-Event-ID` wins over the query, as a reconnecting browser sends both.
 *
 * @example
 * followLog(c, log, { offset: resumeOffset(c, c.req.valid('query').offset) })
 */
export const resumeOffset = (c: Context, query: number | undefined) => {
  const last = Number(c.req.header('last-event-id'))
  return Number.isInteger(last) && last >= 0 ? last : (query ?? 0)
}

/**
 * Streams the log from `offset` as `open`, `output` (`id` = the offset after it) and a final `end` event, with a
 * heartbeat comment while nothing comes. It stops when the client goes.
 *
 * @example
 * return followLog(c, log, { offset: resumeOffset(c, query.offset), end: () => ({ status: job.status, exitCode: job.exitCode }) })
 */
export const followLog = (
  c: Context,
  log: Log,
  { offset = 0, heartbeatMs = 15_000, retryMs = 3_000, end }: FollowOptions = {},
) => {
  c.header('x-accel-buffering', 'no') // nginx and proxies like it: pass events through as they come
  const response = streamSSE(c, async (stream) => {
    const quit = new AbortController()
    stream.onAbort(() => quit.abort())
    let at = offset
    await stream.writeSSE({ event: 'open', data: JSON.stringify({ offset: at, size: log.size }), retry: retryMs })
    while (!quit.signal.aborted) {
      const slice = await readSlice(log, {
        offset: at,
        limit: DEFAULT_READ_BYTES,
        waitSeconds: heartbeatMs / 1000,
        signal: quit.signal,
      })
      if (quit.signal.aborted) break
      if (slice.text || slice.skipped) {
        await stream.writeSSE({
          event: 'output',
          id: String(slice.nextOffset),
          data: JSON.stringify({ text: slice.text, offset: slice.offset, skipped: slice.skipped }),
        })
        at = slice.nextOffset
        continue
      }
      if (slice.eof) {
        await stream.writeSSE({ event: 'end', id: String(at), data: JSON.stringify(end?.() ?? { size: log.size }) })
        break
      }
      await stream.write(': still running\n\n')
    }
  })
  // streamSSE sets no-cache; a live log is never stored (STANDARD §24)
  response.headers.set('cache-control', 'no-store')
  return response
}
