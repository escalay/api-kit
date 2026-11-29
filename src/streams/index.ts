/**
 * Following slow work's output: one append-only log addressed by byte offset, read three ways with the same offsets
 * (a cursor read with long-polling, live Server-Sent Events, the raw text with HTTP Range), plus `Prefer: wait`.
 * `node-file.ts` (Node only) is left out, so the folder runs on Workers: import it from `./kit/streams/node-file.js`.
 *
 * @example
 * import { createLog, followLog, readSlice, serveText, waitSeconds } from './kit/streams/index.js'
 */
export * from './log.js'
export * from './prefer.js'
export * from './read.js'
export * from './sse.js'
