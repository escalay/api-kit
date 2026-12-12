import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { serve } from '@hono/node-server'
import { openDb } from './kit/index.js'
import { createApp } from './app.js'

const dir = process.env.STATE_DIR ?? '.state'
mkdirSync(dir, { recursive: true })
const port = Number(process.env.PORT ?? 4400)
const publicOrigin = process.env.PUBLIC_ORIGIN ?? 'http://localhost:' + port
const db = await openDb(join(dir, 'catalog.sqlite'))
const { app, sweep } = await createApp({ db, publicOrigin, demo: true })
await sweep()
setInterval(() => void sweep().catch(console.error), 60_000).unref()
serve({ fetch: app.fetch, port, hostname: process.env.BIND_HOST ?? '127.0.0.1' }, () =>
  console.log('Forma at ' + publicOrigin + '/app/'),
)
