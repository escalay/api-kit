import { MAX_DELAY_SECONDS, type Jobs } from '../core/jobs.js'

/** One active provider per application and database. @example const target: Target = 'docker' */
export type Target = 'docker' | 'cloudflare'
/** A minimal pg pool or checked-out client. @example const sql: JobDatabase = pool */
export type JobDatabase = { query(text: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> }
/** The ID survives a redelivery. @example const envelope = {id, job} */
export type Envelope<T> = { id: string; job: T }
/** Handlers should use the ID as their idempotency key. @example await run(job, id) */
export type Handler<T> = (job: T, id: string) => Promise<void>
/** Map this condition to a retryable 503. @example if(error instanceof Paused) return unavailable() */
export class Paused extends Error {
  constructor() {
    super('Job admission paused')
  }
}

/** Install the job ledger once during migrations. @example await initializeJobs(pool,'docker') */
export async function initializeJobs(db: JobDatabase, first: Target) {
  await db.query(`create table if not exists kit_runtime (
    singleton boolean primary key default true check(singleton),
    active text not null check(active in ('docker','cloudflare')),
    identity uuid not null default gen_random_uuid(), draining uuid, changed_at timestamptz not null default now()
  )`)
  await db.query('insert into kit_runtime(active) values($1) on conflict do nothing', [first])
  await db.query(`create table if not exists kit_delivery (
    id text primary key, target text not null, created_at timestamptz not null default now(),
    due_at timestamptz not null, completed_at timestamptz, dispatched_at timestamptz,
    attempts integer not null default 0, lease uuid, lease_until timestamptz
  )`)
  await db.query(
    'create index if not exists kit_delivery_pending on kit_delivery(target,due_at) where completed_at is null',
  )
}

/** Read the actual backlog, including delayed jobs and unconfirmed dispatch. @example await backlog(pool,'docker') */
export async function backlog(db: JobDatabase, target: Target) {
  const {
    rows: [row],
  } = await db.query(
    `select count(*)::int as pending,
    count(*) filter(where dispatched_at is null)::int as uncertain,
    count(*) filter(where due_at>now())::int as delayed,
    count(*) filter(where attempts>1)::int as retried,
    greatest(0,extract(epoch from now()-min(due_at)))::float8 as lag
    from kit_delivery where target=$1 and completed_at is null`,
    [target],
  )
  if (!row) throw new Error('No job ledger result')
  return row as { pending: number; uncertain: number; delayed: number; retried: number; lag: number }
}

/** Retain completed IDs longer than the provider redelivery window. @example await pruneJobs(pool) */
export async function pruneJobs(db: JobDatabase) {
  await db.query("delete from kit_delivery where completed_at < now()-interval '31 days'")
}

/** One measurement per handler attempt, after updating the receipt. @example const observer: JobObserver = otlp(config) */
export type JobObserver = {
  record(event: {
    operation: 'job'
    start: number
    end: number
    status: number
    pending: number
    lag: number
    retries: number
    uncertain: number
  }): Promise<void>
}

/** Share job admission and acknowledgement across the two providers. @example const jobs=durableJobs(pool,'cloudflare',env.JOBS) */
export function durableJobs<T>(
  db: JobDatabase,
  target: Target,
  transport: { send(envelope: Envelope<T>, options: { delaySeconds: number }): Promise<unknown> },
  observer?: JobObserver,
) {
  async function submit(job: T, delaySeconds: number, id: string, scheduled: boolean) {
    if (!Number.isInteger(delaySeconds) || delaySeconds < 0 || delaySeconds > MAX_DELAY_SECONDS)
      throw new RangeError('Invalid job delay')
    const envelope = { job, id }
    if (new TextEncoder().encode(JSON.stringify(envelope)).length > 120_000) throw new RangeError('Job exceeds 120 KB')
    const { rows } = await db.query(
      `insert into kit_delivery(id,target,due_at)
      select $1,active,now()+$3 * interval '1 second' from kit_runtime
      where singleton and active=$2 and draining is null for update
      on conflict do nothing returning id`,
      [id, target, delaySeconds],
    )
    if (!rows.length) {
      if (scheduled) return false
      throw new Paused()
    }
    // A timed-out send might still arrive. Keep its receipt pending until the handler finishes.
    await transport.send(envelope, { delaySeconds })
    await db.query('update kit_delivery set dispatched_at=now() where id=$1', [id])
    return true
  }
  const jobs: Jobs<T> = {
    async send(job, { delaySeconds = 0 } = {}) {
      await submit(job, delaySeconds, crypto.randomUUID(), false)
    },
  }
  async function tick(job: T, cron: string, scheduledTime: number) {
    if (!cron || cron.length > 128 || !Number.isSafeInteger(scheduledTime)) throw new Error('Invalid schedule')
    return submit(job, 0, 'cron:' + cron + ':' + Math.floor(scheduledTime / 60_000), true)
  }
  async function consume({ id, job }: Envelope<T>, handle: Handler<T>) {
    const lease = crypto.randomUUID()
    const { rows } = await db.query(
      `update kit_delivery set attempts=attempts+1,lease=$3,lease_until=now()+interval '10 minutes'
      where id=$1 and target=$2 and completed_at is null and (lease_until is null or lease_until<now()) returning id`,
      [id, target, lease],
    )
    if (!rows.length) {
      const completed = await db.query(
        'select 1 from kit_delivery where id=$1 and target=$2 and completed_at is not null',
        [id, target],
      )
      if (completed.rows.length) return
      throw new Error('Job pending or unknown')
    }
    const start = Date.now()
    let status = 500
    try {
      await handle(job, id)
      const done = await db.query(
        'update kit_delivery set completed_at=now(),lease=null,lease_until=null where id=$1 and lease=$2 returning id',
        [id, lease],
      )
      if (!done.rows.length) throw new Error('Lost job lease')
      status = 200
    } catch (error) {
      await db.query('update kit_delivery set lease=null,lease_until=null where id=$1 and lease=$2', [id, lease])
      throw error
    } finally {
      if (observer) {
        const end = Date.now()
        await backlog(db, target)
          .then(({ pending, retried, lag, uncertain }) =>
            observer.record({ operation: 'job', start, end, status, pending, retries: retried, lag, uncertain }),
          )
          .catch(() => undefined)
      }
    }
  }
  return { ...jobs, tick, consume }
}

/** Handle a native Queue batch with per-message retries. @example await consumeBatch(batch, jobs, run) */
export async function consumeBatch<T>(
  batch: { messages: readonly { body: Envelope<T>; ack(): void; retry(): void }[] },
  jobs: Pick<ReturnType<typeof durableJobs<T>>, 'consume'>,
  run: Handler<T>,
) {
  for (const message of batch.messages) {
    try {
      await jobs.consume(message.body, run)
      message.ack()
    } catch {
      message.retry()
    }
  }
}
