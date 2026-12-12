import { z } from '@hono/zod-openapi'
import { appendFile, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { createAgentApi, hashApiKey, memoryGuardStore, parseApiKeys } from '../src/index.js'
import { registerVectorSearch, type VectorSearchConfig } from '../src/vector-search/index.js'
import { appendLedger, createEmbedder, embedMissing, encodeVector, hashOf, nearest, readLedger, readVectorSpace, standouts, vectorOf, vectorSpace, type EmbeddingInput } from '../src/vectors/index.js'
import { along, auth, fakeEmbedder, KEY, look, png } from './logos-fixture.js'

const ledger = async () => join(await mkdtemp(join(tmpdir(), 'vector-limits-')), 'vectors.jsonl')
const items = Array.from({ length: 8 }, (_, i) => ({ key: String(i), content: 'item' + i }))
const result = (cost = 1) => ({ cost, tokens: 1, vectors: [along(0)] })

describe('vector ledger admission and recovery', () => {
  it('reserves the maximum cost before dispatch, then releases the unspent part', async () => {
    let active = 0
    let peak = 0
    const embed = vi.fn(async () => {
      peak = Math.max(peak, ++active)
      await new Promise((resolve) => setTimeout(resolve, 5))
      active--
      return result(1)
    })
    const run = await embedMissing({ file: await ledger(), items, embed, batchSize: 1, concurrency: 4, budget: 4, strictBudget: true, maxBatchCost: 2 })
    expect(peak).toBe(2)
    expect(embed).toHaveBeenCalledTimes(3)
    expect(run).toMatchObject({ embedded: 3, cost: 3, stopped: 'budget' })
  })

  it('stops strict jobs with no trustworthy bound or no room for one batch', async () => {
    const embed = vi.fn(async () => result())
    for (const maxBatchCost of [undefined, -1, NaN, Infinity, 2]) {
      const run = await embedMissing({ file: await ledger(), items, embed, budget: 1, batchSize: 1, strictBudget: true, maxBatchCost })
      expect(run).toMatchObject({ embedded: 0, cost: 0, stopped: 'budget' })
    }
    expect(embed).not.toHaveBeenCalled()
    const run = await embedMissing({ file: await ledger(), items, embed, batchSize: 1, concurrency: 4, budget: 1 })
    expect(run).toMatchObject({ embedded: 1, cost: 1, stopped: 'budget' })
    expect(embed).toHaveBeenCalledTimes(1)
  })

  it('keeps already paid results when the provider exceeds the declared bound and starts no more work', async () => {
    const file = await ledger()
    const embed = vi.fn(async () => result(3))
    await expect(embedMissing({ file, items, embed, batchSize: 1, budget: 10, concurrency: 1, strictBudget: true, maxBatchCost: 2 })).rejects.toThrow('maxBatchCost')
    expect(embed).toHaveBeenCalledTimes(1)
    expect((await readLedger(file)).size).toBe(1)
  })

  it('holds the ledger until pending paid work finishes after a failure, and schedules no more', async () => {
    const file = await ledger()
    let start!: () => void
    let resume!: () => void
    const started = new Promise<void>((done) => { start = done })
    const pending = new Promise<void>((done) => { resume = done })
    const embed = vi.fn(async (input: EmbeddingInput[]) => {
      if (input[0] === 'item0') {
        await started
        throw new Error('test failure')
      }
      start()
      await pending
      return result()
    })
    const job = expect(embedMissing({ file, items, embed, batchSize: 1, concurrency: 2 })).rejects.toThrow('test failure')
    await started
    await new Promise((resolve) => setTimeout(resolve, 10))
    try {
      expect(await readFile(file + '.lock', 'utf8')).toBe(String(process.pid))
      await expect(embedMissing({ file, items, embed })).rejects.toThrow('is being written')
    } finally {
      resume()
      await job
    }
    expect(embed).toHaveBeenCalledTimes(2)
    expect([...(await readLedger(file)).keys()]).toEqual(['1'])
    await expect(readFile(file + '.lock')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('coalesces overlapping queries and pictures, evicts failures and retries', async () => {
    let fail = true
    const fetchImpl = vi.fn(async () => fail ? new Response('bad', { status: 400 }) : Response.json({ data: [{ index: 0, embedding: [...along(0)] }] }))
    const embedder = createEmbedder({ apiKey: 'fixture', fetchImpl })
    const search = () => Promise.allSettled(['bird', ' bird ', 'BIRD'].map((term) => embedder.query(term)))
    expect((await search()).map(({ status }) => status)).toEqual(['rejected', 'rejected', 'rejected'])
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    fail = false
    expect((await search()).every(({ status }) => status === 'fulfilled')).toBe(true)
    await Promise.all([embedder.image('same'), embedder.image('same')])
    expect(fetchImpl).toHaveBeenCalledTimes(3)
  })

  it('packs a ledger with multi-byte keys across chunks, newest line per key, and repairs torn bytes', async () => {
    const file = await ledger()
    const first = Array.from({ length: 160 }, (_, n) => ({ key: '音' + n, hash: hashOf(String(n)), vector: encodeVector(along(n)) }))
    await appendLedger(file, first)
    await appendLedger(file, [{ ...first[0]!, vector: encodeVector(along(1)) }])
    const keep = (key: string) => key !== '音2'
    const space = await readVectorSpace(file, keep)
    expect(space).toEqual(vectorSpace(await readLedger(file), keep))
    expect(vectorOf(space, '音0')).toEqual(along(1))
    expect(space.keys[0]).toBe('音0')
    const length = (await readFile(file)).byteLength
    await appendFile(file, '{"key":"新\n\n')
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect((await readVectorSpace(file)).keys).toHaveLength(160)
      expect(spy).toHaveBeenCalledTimes(1)
      await embedMissing({ file, items: [], embed: async () => result() })
    } finally {
      spy.mockRestore()
    }
    expect((await readFile(file)).byteLength).toBe(length)
    await writeFile(file, '{\n\n' + JSON.stringify(first[0]) + '\n')
    await expect(readVectorSpace(file)).rejects.toThrow('line 1')
  })

  it('agrees with a full stable sort for ties, caps, filters and a global threshold', () => {
    const keys = Array.from({ length: 750 }, (_, index) => String(index))
    const rows = new Map(keys.map((key) => [key, { key, hash: key, vector: encodeVector(along(0, (Number(key) * 47) % 17)) }]))
    const space = vectorSpace(rows)
    const ordered = keys.filter((k) => Number(k) % 5).sort((a, b) => vectorOf(space, b)![0]! - vectorOf(space, a)![0]!)
    const groupOf = (k: string) => String(Number(k) % 11)
    for (const perGroup of [1, 3, 10, Infinity]) {
      const groups = new Map<string, number>()
      const accepted = ordered.filter((key) => {
        const group = groupOf(key)
        const count = (groups.get(group) ?? 0) + 1
        groups.set(group, count)
        return count <= perGroup
      })
      for (const limit of [0, 2, 20, 98]) {
        const pick = { limit, perGroup, groupOf, keep: (k: string) => Boolean(Number(k) % 5) }
        expect(nearest(space, along(0), pick).map((m) => m.key)).toEqual(accepted.slice(0, limit))
        expect(standouts(space, along(0), { ...pick, minZ: -Infinity, minScore: 0.3 }).map((m) => m.key)).toEqual(accepted.filter((k) => vectorOf(space, k)![0]! >= 0.3).slice(0, limit))
      }
    }
  })
})

const fixture = (options: Partial<VectorSearchConfig>) => {
  const app = createAgentApi({ title: 'Catalog', version: '1.0.0', description: 'Logos.', tags: [], auth: { realm: 'catalog', keys: parseApiKeys(`test:${hashApiKey(KEY)}`) } })
  const embedder = fakeEmbedder()
  registerVectorSearch(app, {
    path: '/api/search', similarPath: '/api/logos/{slug}/similar', name: 'Logo', noun: 'logos', tag: 'Search', item: z.object({ id: z.string() }),
    spaces: () => ({ look }), embedder: () => embedder, itemOf: (id) => ({ id }), imageHosts: ['assets.example.com'], ...options,
  })
  return app
}
const picture = (app: ReturnType<typeof fixture>, image = 'https://assets.example.com/fox.png') =>
  app.request('/api/search', { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ image }) })

describe('paid search limits', () => {
  it('shares one hourly limit across two instances and both paid routes without blocking likeness', async () => {
    const options = { guards: memoryGuardStore(), hourlyLimit: 1 }
    const one = fixture(options)
    const two = fixture(options)
    expect((await one.request('/api/search?q=fox', { headers: auth })).status).toBe(200)
    const refused = await picture(two, 'data:image/png;base64,' + (await png()).toString('base64'))
    expect(refused.status).toBe(429)
    expect(refused.headers.has('retry-after')).toBe(true)
    expect((await two.request('/api/logos/logo:fox/similar', { headers: auth })).status).toBe(200)
  })

  it('bounds a streamed upload without a length header before parsing', async () => {
    let sent = 0
    const cancel = vi.fn()
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(1024 * 1024))
        if (++sent === 18) controller.close()
      },
      cancel,
    })
    const init = { method: 'POST', headers: { ...auth, 'content-type': 'multipart/form-data; boundary=a' }, body, duplex: 'half' }
    const request = new Request('http://localhost/api/search', init)
    const response = await fixture({}).request(request)
    expect(response.status).toBe(413)
    expect(sent).toBeLessThan(18)
    expect(cancel).toHaveBeenCalled()
  })

  it('checks decoded lengths including padding at the 8 MiB boundary', async () => {
    const app = fixture({})
    const image = await png()
    const bytes = Buffer.alloc(8 * 1024 * 1024 + 1)
    image.copy(bytes)
    expect((await picture(app, 'data:image/png;base64,' + bytes.subarray(0, -1).toString('base64'))).status).toBe(200)
    expect((await picture(app, 'data:image/png;base64,' + bytes.toString('base64'))).status).toBe(413)
  })

  it('stops reading an oversized remote picture and aborts a stalled response', async () => {
    let sent = 0
    const cancel = vi.fn()
    const headers = { 'content-type': 'image/png' }
    const big = fixture({ fetchImpl: async () => new Response(new ReadableStream({
      pull(c) {
        c.enqueue(new Uint8Array(1024 * 1024))
        if (++sent === 15) c.close()
      },
      cancel,
    }), { headers }) })
    expect((await picture(big)).status).toBe(413)
    expect(sent).toBeLessThan(15)
    await vi.waitFor(() => expect(cancel).toHaveBeenCalled())
    const stalled = fixture({ imageTimeoutMs: 20, fetchImpl: async () => new Response(new ReadableStream({}), { headers }) })
    expect((await picture(stalled)).status).toBe(503)
    const noHeaders = fixture({ imageTimeoutMs: 20, fetchImpl: () => new Promise(() => {}) })
    expect((await picture(noHeaders)).status).toBe(503)
  })
})
