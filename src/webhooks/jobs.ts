/**
 * The kit's `Jobs` on a timer, for a Node server with no queue: a job runs after its delay in this process. Nothing
 * survives a restart here, so what must (a delivery) is kept in the database too and sent again by `sweep()` at start.
 * On Workers, `queueJobs(env.JOBS)` takes its place: a timer there dies with the request.
 *
 * @example
 * const jobs = timerJobs<DeliveryJob>((job) => webhooks.deliver(job.deliveryId))
 */
import type { Jobs } from '../core/jobs.js'

/**
 * Jobs run by `setTimeout` in this process; `stop()` clears the ones still waiting.
 *
 * @example
 * const jobs = timerJobs<{ id: string }>((job) => resend(job.id))
 * await jobs.send({ id: 'dlv_1' }, { delaySeconds: 30 })
 */
export const timerJobs = <Job>(run: (job: Job) => Promise<void> | void): Jobs<Job> & { stop: () => void } => {
  const timers = new Set<ReturnType<typeof setTimeout>>()
  return {
    send: async (job, { delaySeconds = 0 } = {}) => {
      const timer = setTimeout(() => {
        timers.delete(timer)
        void Promise.resolve()
          .then(() => run(job))
          .catch((error) => console.error(`jobs: a job failed: ${error instanceof Error ? error.message : String(error)}`))
      }, delaySeconds * 1000)
      // On Node a waiting job never holds the process open
      ;(timer as { unref?: () => void }).unref?.()
      timers.add(timer)
    },
    stop: () => {
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
    },
  }
}
