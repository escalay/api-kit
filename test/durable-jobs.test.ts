import { Pool } from 'pg'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { backlog, durableJobs, initializeJobs, Paused, consumeBatch, type Envelope } from '../src/jobs/index.js'
import { bossJobs } from '../src/jobs/node.js'
import { switchRuntime, type Deployment } from '../src/jobs/switch.js'

const url = process.env.PG_TEST_URL
async function fixture() {
  const schema = 'jobs_' + crypto.randomUUID().replaceAll('-', '')
  const db = new Pool({ connectionString: url, options: '-c search_path=' + schema })
  onTestFinished(() => db.end())
  await db.query('create schema ' + schema)
  await initializeJobs(db, 'docker')
  const out: Envelope<string>[] = []
  const transport = {
    async send(job: Envelope<string>) {
      out.push(job)
    },
  }
  const docker = durableJobs(db, 'docker', transport)
  const worker = durableJobs(db, 'cloudflare', transport)
  const actions: string[] = []
  const host: Deployment = {
    async prepare(t) {
      actions.push('prepare ' + t)
    },
    async route(t) {
      actions.push('route ' + t)
    },
    async probe(t, via) {
      actions.push(via + ' ' + t)
    },
    async stop(t) {
      actions.push('stop ' + t)
    },
  }
  return { db, out, docker, worker, actions, host }
}

describe.runIf(url)('one active runtime', () => {
  it('drains delays, running handlers and retries, fences producers, deduplicates cron and switches back', async () => {
    const { db, out, docker, worker, actions, host } = await fixture()
    await docker.send('photo', { delaySeconds: 30 })
    await expect(worker.send('wrong')).rejects.toBeInstanceOf(Paused)
    await expect(switchRuntime(db, host, 'cloudflare', { pollMs: 5, timeoutMs: 20 })).rejects.toThrow('1 delayed')
    expect(actions).toEqual(['prepare cloudflare', 'origin cloudflare'])
    await docker.send('pdf')
    expect(await docker.tick('sweep', '0 * * * *', 60000)).toBe(true)
    expect(await docker.tick('sweep', '0 * * * *', 60000)).toBe(false)
    let release!: () => void, opened!: () => void
    const slow = new Promise<void>((resolve) => {
      release = resolve
    })
    const started = new Promise<void>((resolve) => {
      opened = resolve
    })
    const work = docker.consume(out[0]!, async () => {
      opened()
      await slow
    })
    await started
    const switching = switchRuntime(db, host, 'cloudflare', { pollMs: 10 })
    await vi.waitFor(async () =>
      expect((await db.query('select draining from kit_runtime')).rows[0].draining).toBeTruthy(),
    )
    await expect(docker.send('blocked')).rejects.toBeInstanceOf(Paused)
    expect(await docker.tick('sweep', '0 * * * *', 120000)).toBe(false)
    await expect(
      docker.consume(out[1]!, async () => {
        throw new Error('again')
      }),
    ).rejects.toThrow('again')
    expect((await backlog(db, 'docker')).pending).toBe(3)
    const handler = vi.fn(async () => {})
    for (const item of out.slice(1)) await docker.consume(item, handler)
    expect(actions).not.toContain('route cloudflare')
    release()
    await work
    await switching
    expect(actions.slice(-3)).toEqual(['route cloudflare', 'public cloudflare', 'stop docker'])
    await docker.consume(out[1]!, handler)
    expect(handler).toHaveBeenCalledTimes(2)
    await worker.send('render')
    const ack = vi.fn(),
      retry = vi.fn()
    await consumeBatch({ messages: [{ body: out.at(-1)!, ack, retry }] }, worker, handler)
    expect(ack).toHaveBeenCalledOnce()
    expect(retry).not.toHaveBeenCalled()
    await switchRuntime(db, host, 'docker')
    await docker.send('accepted')
    expect(actions.slice(-3)).toEqual(['route docker', 'public docker', 'stop cloudflare'])
  })
  it('restores routing and admission on a failed public probe and blocks ambiguous sends', async () => {
    const { db, host, actions } = await fixture()
    const probe = host.probe
    host.probe = async (t, via) => {
      if (via === 'public' && t === 'cloudflare') throw new Error('probe')
      await probe(t, via)
    }
    await expect(switchRuntime(db, host, 'cloudflare')).rejects.toThrow('probe')
    expect(actions.slice(-2)).toEqual(['route docker', 'public docker'])
    const jobs = durableJobs(db, 'docker', {
      async send() {
        throw new Error('timeout')
      },
    })
    await expect(jobs.send('unknown')).rejects.toThrow('timeout')
    expect((await backlog(db, 'docker')).uncertain).toBe(1)
    await expect(switchRuntime(db, host, 'cloudflare', { timeoutMs: 1 })).rejects.toThrow('1 unconfirmed')
  })
  it('holds the fence when the old route cannot be verified', async () => {
    const { db, host, docker, worker } = await fixture()
    host.probe = async (_target, via) => {
      if (via === 'public') throw new Error('router offline')
    }
    await expect(switchRuntime(db, host, 'cloudflare')).rejects.toThrow('router offline')
    await expect(docker.send('blocked')).rejects.toBeInstanceOf(Paused)
    await expect(worker.send('blocked')).rejects.toBeInstanceOf(Paused)
    await expect(switchRuntime(db, host, 'cloudflare')).rejects.toThrow('already switching')
  })
  it('keeps the verified destination active if retiring the source fails', async () => {
    const { db, host, docker, worker } = await fixture()
    host.stop = async () => {
      throw new Error('host offline')
    }
    await expect(switchRuntime(db, host, 'cloudflare')).rejects.toThrow('host offline')
    await expect(docker.send('blocked')).rejects.toBeInstanceOf(Paused)
    await worker.send('delivered')
    expect((await backlog(db, 'cloudflare')).pending).toBe(1)
  })
  it('counts attempts once and samples the backlog after acknowledgement, even if the collector is down', async () => {
    const { db } = await fixture()
    const messages: Envelope<string>[] = []
    const record = vi.fn().mockRejectedValue(new Error('collector offline'))
    const jobs = durableJobs<string>(
      db,
      'docker',
      {
        async send(item) {
          messages.push(item)
        },
      },
      { record },
    )
    await jobs.send('retry')
    await expect(
      jobs.consume(messages[0]!, async () => {
        throw new Error('first')
      }),
    ).rejects.toThrow('first')
    await jobs.consume(messages[0]!, async () => {})
    await jobs.consume(messages[0]!, async () => {})
    expect(record).toHaveBeenCalledTimes(2)
    expect(record).toHaveBeenNthCalledWith(1, expect.objectContaining({ status: 500, pending: 1 }))
    expect(record).toHaveBeenNthCalledWith(2, expect.objectContaining({ status: 200, pending: 0, lag: 0 }))
  })
  it('recovers queued work after a pg-boss producer restart', async () => {
    const { db } = await fixture()
    const onError = vi.fn()
    const producer = await bossJobs<string>(db, url!, { onError })
    await producer.send('image')
    await producer.stop()
    const run = vi.fn(async () => {})
    const worker = await bossJobs<string>(db, url!, { onError, run, cron: { expression: '7 5 * * *', job: 'sweep' } })
    try {
      await vi.waitFor(() => expect(run).toHaveBeenCalledWith('image', expect.any(String)), { timeout: 10000 })
      await vi.waitFor(async () => expect((await backlog(db, 'docker')).pending).toBe(0), { timeout: 10000 })
      expect(onError).not.toHaveBeenCalled()
    } finally {
      await worker.stop()
    }
  }, 30000)
})
