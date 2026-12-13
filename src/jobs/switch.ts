import { backlog, type JobDatabase, type Target } from './index.js'

/** Idempotent host operations. Probes must verify the runtime, revision and backing services. @example await host.probe('docker','origin') */
export interface Deployment {
  prepare(target: Target): Promise<void>
  probe(target: Target, via: 'origin' | 'public'): Promise<void>
  route(target: Target): Promise<void>
  stop(target: Target): Promise<void>
}

/** Fence admissions, drain the source, verify the public origin and retire the old runtime. @example await switchRuntime(pool,host,'cloudflare') */
export async function switchRuntime(
  db: JobDatabase,
  host: Deployment,
  target: Target,
  options: { timeoutMs?: number; pollMs?: number } = {},
) {
  const timeout = options.timeoutMs ?? 300_000
  const poll = options.pollMs ?? 1000
  if (!Number.isSafeInteger(timeout) || timeout < 1 || !Number.isSafeInteger(poll) || poll < 1)
    throw new Error('Invalid drain timeout')
  const id = crypto.randomUUID()
  const state = async () => (await db.query('select active,draining from kit_runtime where singleton')).rows[0]
  const initial = await state()
  if (!initial || initial.draining) throw new Error('Runtime missing or already switching')
  const from = initial.active as Target
  await host.prepare(target)
  await host.probe(target, 'origin')
  const claim = await db.query(
    'update kit_runtime set draining=$1,changed_at=now() where singleton and active=$2 and draining is null returning active',
    [id, from],
  )
  if (!claim.rows.length) throw new Error('Runtime changed during preparation')
  const activate = async (next: Target) => {
    const done = await db.query(
      'update kit_runtime set active=$2,draining=null,changed_at=now() where singleton and draining=$1 returning active',
      [id, next],
    )
    if (!done.rows.length) throw new Error('Switch lost ownership')
  }
  let routing = false
  try {
    const until = Date.now() + timeout
    while (from !== target) {
      const pending = await backlog(db, from)
      if (!pending.pending) break
      const left = until - Date.now()
      if (left <= 0)
        throw new Error(
          'Drain timed out with ' +
            pending.pending +
            ' unfinished jobs (' +
            pending.delayed +
            ' delayed, ' +
            pending.uncertain +
            ' unconfirmed)',
        )
      await new Promise((resolve) => setTimeout(resolve, Math.min(left, poll)))
    }
    routing = true
    await host.route(target)
    await host.probe(target, 'public')
    await activate(target)
  } catch (error) {
    if ((await state())?.draining !== id) throw error
    if (routing && from !== target) {
      await host.route(from)
      await host.probe(from, 'public')
    }
    await activate(from)
    throw error
  }
  if (from !== target) await host.stop(from)
  return { from, target }
}
