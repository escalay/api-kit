import { drizzle } from 'drizzle-orm/d1'
import { Pool } from 'pg'
import { createApp, type Env } from './app.js'
import { openDb, keptForIsolate, type Db } from './kit/index.js'
import { consumeBatch, durableJobs, type Envelope } from './kit/jobs/index.js'
import { health, runTask, schedules, type Task } from './background.js'
import { objectsOf } from './bindings/object-store.js'
import { observerOf } from './bindings/observability.js'
import { processorOf } from './bindings/processing.js'
import { observe } from './kit/observability/index.js'
// kit:imports

type Bindings = Env & {
  DB: D1Database
  HYPERDRIVE?: Hyperdrive
  JOBS?: Queue<Envelope<Task>>
  MEDIA?: R2Bucket
  REVISION?: string
  OBJECT_PREFIX?: string
  FORGERY_URL?: string
  FORGERY_TOKEN?: string
  OTEL_EXPORTER_OTLP_ENDPOINT?: string
  OTEL_AUTHORIZATION?: string
}
const built = keptForIsolate<'app', Awaited<ReturnType<typeof createApp>>>()
const poolOf = (env: Bindings) => new Pool({ connectionString: env.HYPERDRIVE!.connectionString, max: 2 })
const jobsOf = (pool: Pool, env: Bindings) => {
  if (!env.JOBS) throw new Error('Missing queue')
  return durableJobs<Task>(pool, 'cloudflare', env.JOBS)
}
const appOf = async (env: Bindings, ctx?: ExecutionContext, pool?: Pool) => {
  if (!env.HYPERDRIVE)
    return built('app', async () =>
      createApp({ db: await openDb(drizzle(env.DB) as unknown as Db), env, address: { header: 'cf-connecting-ip' } }),
    )
  const client = pool ?? poolOf(env)
  const services = {
    jobs: jobsOf(client, env),
    observer: observerOf('__name__', 'cloudflare', env),
    objects: env.MEDIA ? objectsOf({ bucket: env.MEDIA, prefix: env.OBJECT_PREFIX }) : undefined,
    media: env.FORGERY_URL
      ? processorOf({ FORGERY_URL: env.FORGERY_URL, FORGERY_TOKEN: env.FORGERY_TOKEN ?? '' })
      : undefined,
  }
  return createApp({
    db: await openDb({ postgres: client }),
    env: { ...env, services },
    address: { header: 'cf-connecting-ip' },
  })
}
const scheduled = async (event: ScheduledController, env: Bindings, ctx: ExecutionContext) => {
  if (!env.HYPERDRIVE) return
  const pool = poolOf(env)
  try {
    if (schedules.includes(event.cron))
      await jobsOf(pool, env).tick({ type: 'maintenance', cron: event.cron }, event.cron, event.scheduledTime)
  } finally {
    ctx.waitUntil(pool.end())
  }
}
export default {
  async fetch(request, env, ctx) {
    const pool = env.HYPERDRIVE ? poolOf(env) : undefined
    try {
      if (pool && new URL(request.url).pathname === '/_kit/health')
        return await health(pool, 'cloudflare', env.REVISION)
      const handler = await appOf(env, ctx, pool)
      return await observe(
        observerOf('__name__', 'cloudflare', env),
        'http',
        async () => handler.fetch(request, env, ctx),
        (task) => ctx.waitUntil(task),
      )
    } finally {
      if (pool) ctx.waitUntil(pool.end())
    }
  },
  async queue(batch, env, ctx) {
    const pool = poolOf(env)
    try {
      await consumeBatch(
        batch,
        jobsOf(pool, env),
        runTask(pool, 'cloudflare', () => appOf(env, ctx, pool), observerOf('__name__', 'cloudflare', env)),
      )
    } finally {
      ctx.waitUntil(pool.end())
    }
  },
  scheduled,
  // kit:handlers
} satisfies ExportedHandler<Bindings, Envelope<Task>>
