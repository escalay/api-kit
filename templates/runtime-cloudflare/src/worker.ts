/**
 * __title__ on Cloudflare Workers: the D1 binding through Drizzle, then the same `createApp` as on Node. The app is built
 * on the first request of each isolate (Workers allow no I/O or random values at global scope) and kept for the next.
 */
import { drizzle } from 'drizzle-orm/d1'
import { createApp, type Env } from './app.js'
import { openDb, keptForIsolate, type Db } from './kit/index.js'
// kit:imports

type Bindings = Env & { DB: D1Database }

const built = keptForIsolate<'app', Awaited<ReturnType<typeof createApp>>>()

/**
 * The app, built once per isolate; a scheduled handler gets it here too. The request that starts the build keeps it
 * running with `waitUntil`: Workers drops a promise whose request ended first, and a build that fails for a caller is
 * made again by the next.
 */
const appOf = (env: Bindings, ctx?: ExecutionContext) =>
  built('app', () => {
    // Cloudflare writes the caller's address into cf-connecting-ip, and nothing reaches a Worker any other way
    const building = openDb(drizzle(env.DB) as unknown as Db).then((db) => createApp({ db, env, address: { header: 'cf-connecting-ip' } }))
    ctx?.waitUntil(building.catch(() => undefined))
    return building
  })

export default {
  fetch: (request, env, ctx) => appOf(env, ctx).then((app) => app.fetch(request, env, ctx)),
  // kit:handlers
} satisfies ExportedHandler<Bindings>
