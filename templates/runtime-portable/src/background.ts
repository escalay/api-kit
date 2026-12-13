import type { createApp } from './app.js'
import { pruneJobs, type JobDatabase } from './kit/jobs/index.js'
import type { ObjectStore } from './kit/object-store/index.js'
import type { Processor } from './kit/processing/index.js'
import type { Observer } from './kit/observability/index.js'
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
  (db: JobDatabase, appOf: () => Promise<Awaited<ReturnType<typeof createApp>>>) => async (task: Task, _id: string) => {
    if (task.type !== 'maintenance' || !schedules.includes(task.cron)) throw new Error('Unsupported job')
    if (task.cron === schedule) await pruneJobs(db)
    else {
      const app = await appOf()
      // kit:maintenance
      void app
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
