import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono } from 'hono'
import { Pool } from 'pg'
import { createApp } from './app.js'
import { openDb } from './kit/index.js'
import { bossJobs } from './kit/jobs/node.js'
import { health, type Task } from './background.js'
import { objectsOf } from './bindings/object-store.js'
import { observerOf } from './bindings/observability.js'
import { processorOf } from './bindings/processing.js'
import { observe } from './kit/observability/index.js'
// kit:imports

const url = process.env.DATABASE_URL
if (!url) throw new Error('Set DATABASE_URL')
const pool = new Pool({ connectionString: url, max: 8 })
const db = await openDb({ postgres: pool })
const jobs = await bossJobs<Task>(pool, url, { onError: () => console.error('Job producer failed') })
const observer = observerOf('__name__', 'docker', {
  OTEL_EXPORTER_OTLP_ENDPOINT: process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
  OTEL_AUTHORIZATION: process.env.OTEL_AUTHORIZATION,
})
const objects = process.env.S3_ENDPOINT
  ? objectsOf({
      endpoint: process.env.S3_ENDPOINT,
      bucket: process.env.S3_BUCKET ?? '',
      accessKeyId: process.env.S3_ACCESS_KEY_ID ?? '',
      secretAccessKey: process.env.S3_SECRET_ACCESS_KEY ?? '',
      prefix: process.env.OBJECT_PREFIX,
      region: process.env.S3_REGION,
    })
  : undefined
const media = process.env.FORGERY_URL
  ? processorOf({ FORGERY_URL: process.env.FORGERY_URL, FORGERY_TOKEN: process.env.FORGERY_TOKEN ?? '' })
  : undefined
const env = { ...process.env, services: { jobs, observer, objects, media } }
const app = await createApp({ db, env, address: 'socket' })
const site = new Hono<{ Bindings: object }>()
const root = '.cloudflare/output/v1/workers/default/assets'
site.get('/_kit/health', () => health(pool, 'docker', process.env.REVISION))
site.get('/app', (c) => c.redirect('/app/'))
site.use('/app/assets/*', serveStatic({ root }))
site.get('/app/assets/*', (c) => c.notFound())
site.get('/app/*', serveStatic({ path: root + '/index.html' }))
site.all('*', (c) =>
  observe(
    observer,
    'http',
    async () => app.fetch(c.req.raw, c.env),
    (task) => void task,
  ),
)
const server = serve({ fetch: site.fetch, hostname: '0.0.0.0', port: Number(process.env.PORT ?? 4400) })
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () =>
    server.close(async () => {
      await jobs.stop()
      await pool.end()
    }),
  )
// kit:schedule
