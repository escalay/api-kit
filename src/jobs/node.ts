import { PgBoss } from 'pg-boss'
import { durableJobs, type Handler, type Envelope, type JobDatabase, type JobObserver } from './index.js'

/** Start a PostgreSQL producer or a separate worker with the same handler as the Queue consumer. @example const worker=await bossJobs(pool,url,{run,onError}) */
export async function bossJobs<T>(
  db: JobDatabase,
  url: string,
  options: {
    run?: Handler<T>
    observer?: JobObserver
    cron?: { expression: string; job: T } | Array<{ expression: string; job: T }>
    onError: (error: Error) => void
  },
) {
  const queue = 'kit-jobs'
  const schedule = 'kit-ticks'
  const boss = new PgBoss({
    connectionString: url,
    max: 3,
    schedule: Boolean(options.run),
    supervise: Boolean(options.run),
  })
  boss.on('error', options.onError)
  await boss.start()
  try {
    await boss.createQueue(queue, { retryLimit: 6, retryDelay: 15, retryBackoff: true, expireInSeconds: 600 })
    const jobs = durableJobs<T>(
      db,
      'docker',
      {
        async send(data, { delaySeconds }) {
          const id = await boss.send(queue, data, { startAfter: delaySeconds })
          if (!id) throw new Error('Job was not accepted')
        },
      },
      options.observer,
    )
    const run = options.run
    if (run) {
      await boss.work<Envelope<T>>(queue, { pollingIntervalSeconds: 1 }, async (items) => {
        for (const item of items) await jobs.consume(item.data, run)
      })
      const entries = Array.isArray(options.cron) ? options.cron : options.cron ? [options.cron] : []
      const byCron = new Map(entries.map((item) => [item.expression, item]))
      if (byCron.size !== entries.length) throw new Error('Provide one handler per cron expression')
      await boss.createQueue(schedule)
      const keys = new Set<string>()
      for (const [index, { expression }] of entries.entries()) {
        const key = 'timer-' + index
        keys.add(key)
        await boss.schedule(schedule, expression, { expression }, { tz: 'UTC', key })
      }
      for (const previous of await boss.getSchedules(schedule)) {
        if (!keys.has(previous.key)) await boss.unschedule(schedule, previous.key)
      }
      if (entries.length)
        await boss.work<{ expression: string }, void, { includeMetadata: true }>(
          schedule,
          { includeMetadata: true },
          async (items) => {
            for (const item of items) {
              const cron = byCron.get(item.data.expression)
              if (cron) await jobs.tick(cron.job, cron.expression, item.createdOn.getTime())
            }
          },
        )
    }
    return { ...jobs, stop: () => boss.stop({ graceful: true, timeout: 60000 }) }
  } catch (error) {
    await boss.stop()
    throw error
  }
}
