import { Pool } from 'pg'
import { bossJobs } from './kit/jobs/node.js'
import { createApp } from './app.js'
import { openDb } from './kit/index.js'
import { runTask, schedules, type Task } from './background.js'
import { observerOf } from './bindings/observability.js'

const url = process.env.DATABASE_URL
if (!url) throw new Error('Missing DATABASE_URL')
const db = new Pool({ connectionString: url, max: 2 })
const worker = await bossJobs<Task>(db, url, {
  run: runTask(
    db,
    'docker',
    async () => createApp({ db: await openDb({ postgres: db }), env: process.env, address: 'socket' }),
    observerOf('__name__', 'docker', process.env),
  ),
  onError: () => console.error('Job runner failed'),
  cron: schedules.map((expression) => ({ expression, job: { type: 'maintenance', cron: expression } })),
})
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, async () => {
    await worker.stop()
    await db.end()
  })
