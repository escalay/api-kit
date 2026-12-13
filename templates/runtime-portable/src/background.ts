import type { createApp } from './app.js'
import { backlog, pruneJobs, type Target, type JobDatabase } from './kit/jobs/index.js'
import type { ObjectStore } from './kit/object-store/index.js'
import type { Processor } from './kit/processing/index.js'
import { observe, type Observer } from './kit/observability/index.js'
import type { Jobs } from './kit/core/jobs.js'

// kit:imports
export type Task = { type: 'maintenance'; cron: string }
export type Services = { jobs: Jobs<Task>; objects?: ObjectStore; media?: Processor; observer?: Observer }
const schedule = '13 4 * * *'
export const schedules = [
  schedule,
  // kit:crons
]
export const runTask =
  (
    db: JobDatabase,
    runtime: Target,
    appOf: () => Promise<Awaited<ReturnType<typeof createApp>>>,
    observer?: Observer,
  ) =>
  async (task: Task, _id: string) => {
    await observe(observer, 'job', async () => {
      if (task.type !== 'maintenance' || !schedules.includes(task.cron)) throw new Error('Unsupported job')
      if (task.cron === schedule) await pruneJobs(db)
      else {
        const app = await appOf()
        // kit:maintenance
        void app
      }
    })
    if (observer) {
      const now = Date.now()
      await observer
        .record({ operation: 'job', start: now, end: now, status: 200, ...(await backlog(db, runtime)) })
        .catch(() => undefined)
    }
  }
export async function health(db: JobDatabase, runtime: 'docker' | 'cloudflare', revision?: string) {
  try {
    const { rows } = await db.query('select identity from kit_runtime where singleton')
    if (!rows.length) throw new Error('Missing runtime')
    return Response.json(
      { runtime, revision, ok: true, database: rows[0]!.identity },
      { headers: { 'cache-control': 'no-store' } },
    )
  } catch {
    return Response.json({ ok: false }, { status: 503, headers: { 'cache-control': 'no-store' } })
  }
}
