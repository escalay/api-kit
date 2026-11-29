/**
 * An event feed: what happened, in order, read after the last `seq` a reader saw (with a wait), or followed live over
 * Server-Sent Events. Runs on Node and Workers.
 *
 * @example
 * import { createEvents, followEvents, resumeAfter } from './kit/events/index.js'
 */
export * from './follow.js'
export * from './store.js'
