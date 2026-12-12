/** Starts __title__: opens the database, builds the app, listens on PORT. */
import { mkdirSync } from 'node:fs' // runtime:sqlite
import { join } from 'node:path' // runtime:sqlite
import { serve } from '@hono/node-server'
import { createApp } from './app.js'
import { openDb } from './kit/index.js'
// kit:imports

const stateDir = process.env.STATE_DIR ?? '.state' // runtime:sqlite
mkdirSync(stateDir, { recursive: true }) // runtime:sqlite
const db = await openDb(process.env.DATABASE_FILE ?? `file:${join(stateDir, 'state.sqlite')}`) // runtime:sqlite
const databaseUrl = process.env.DATABASE_URL // runtime:postgres
if (!databaseUrl || !/^postgres(?:ql)?:\/\//i.test(databaseUrl)) throw new Error('Set DATABASE_URL to a PostgreSQL connection string before starting the server.') // runtime:postgres
const db = await openDb(databaseUrl) // runtime:postgres
// The connection itself: nothing stands in front of the app. Behind a proxy that appends the caller to X-Forwarded-For,
// and with the app reachable only through it, `{ header: 'x-forwarded-for' }` instead (src/kit/core/README.md)
const app = await createApp({ db, env: process.env, address: 'socket' })
const port = Number(process.env.PORT ?? 4400)
// OAuth is off without its key, so a start says so rather than leave agents a bare 404
if (!process.env.OAUTH_SIGNING_KEY) console.log('OAuth is off: set OAUTH_SIGNING_KEY (`npx @escalay/kit env --write` makes .env with one, which `pnpm dev` reads) to let agents sign in')
serve({ fetch: app.fetch, hostname: '0.0.0.0', port }, (info) => console.log(`__name__ → http://localhost:${info.port} (/docs, /llms.txt, /mcp)`))
// kit:schedule
