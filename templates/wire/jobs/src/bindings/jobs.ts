import { durableJobs, type JobDatabase, type Envelope } from '../kit/jobs/index.js'
export const queueOf = <T>(
  db: JobDatabase,
  queue: { send(data: Envelope<T>, options: { delaySeconds: number }): Promise<unknown> },
) => durableJobs(db, 'cloudflare', queue)
export const runnerOf = async <T>(db: JobDatabase, url: string, run: (job: T, id: string) => Promise<void>) => {
  const { bossJobs } = await import('../kit/jobs/node.js')
  return bossJobs(db, url, { run, onError: () => console.error('Job runner failed') })
}
