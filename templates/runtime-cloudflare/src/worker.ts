/**
 * __title__ on Cloudflare Workers. D1 builds the app once per isolate.
 * Hyperdrive pools connections at the edge, so clients belong to a single invocation. // runtime:postgres
 */
import { drizzle } from 'drizzle-orm/d1'
import { Pool } from 'pg' // runtime:postgres
import { createApp, type Env } from './app.js'
import { openDb, keptForIsolate, type Db } from './kit/index.js'
// kit:imports

type Bindings = Env & { DB: D1Database } // runtime:sqlite
type Bindings = Env & ({ HYPERDRIVE: Hyperdrive } | { HYPERDRIVE?: undefined; DB: D1Database }) // runtime:postgres

const built = keptForIsolate<'app', Awaited<ReturnType<typeof createApp>>>()

/**
 * The app, built once per isolate; a scheduled handler gets it here too. The request that starts the build keeps it
 * running with `waitUntil`: Workers drops a promise whose request ended first, and a build that fails for a caller is
 * made again by the next.
 */
const appOf = (env: Bindings, ctx?: ExecutionContext) =>
  env.HYPERDRIVE // runtime:postgres
    ? openDb({ postgres: new Pool({ connectionString: env.HYPERDRIVE.connectionString, max: 1 }) }).then((db) => createApp({ db, env, address: { header: 'cf-connecting-ip' } })) // runtime:postgres
    : // runtime:postgres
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
