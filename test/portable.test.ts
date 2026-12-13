import { it, expect, vi } from 'vitest'
import { memoryObjects, objectKey, s3Store, r2Store } from '../src/object-store/index.js'
import { forgery } from '../src/processing/index.js'
import { observe, otlp } from '../src/observability/index.js'

it('validates keys and enforces byte limits for memory, S3 and bindings, including a lying length', async () => {
  for (const key of ['../test', 'a/b//c', 'a/%2e%2e', '/abs', 'a?x', 'a\\b', 'https://domain'])
    expect(() => objectKey(key)).toThrow()
  const m = memoryObjects()
  const input = new Uint8Array([1, 2])
  await m.put('a', input, 'application/octet-stream')
  input[0] = 0
  expect(await m.get('a', 2)).toEqual(new Uint8Array([1, 2]))
  await expect(m.get('a', 1)).rejects.toThrow()
  await m.remove('a')
  expect(await m.get('a', 2)).toBeNull()
  const s3 = s3Store({
    endpoint: 'https://s3.invalid',
    accessKeyId: 'key',
    secretAccessKey: 'test',
    bucket: 'app',
    prefix: 'test',
    fetch: async (req) => {
      const request = req as Request
      expect(request.url).toBe('https://s3.invalid/app/test/photo')
      expect(request.headers.get('authorization')).toContain('AWS4-HMAC-SHA256')
      return new Response('1234', { headers: { 'content-length': '1' } })
    },
  })
  const r2 = r2Store(
    {
      async get(key) {
        expect(key).toBe('test/photo')
        return { size: 1, body: new Response('1234').body! }
      },
      async put() {},
      async delete() {},
    },
    'test',
  )
  for (const store of [r2, s3]) {
    await expect(store.get('photo', 3)).rejects.toThrow('too large')
    expect(await store.get('photo', 4)).toHaveLength(4)
  }
})
it('refuses redirects, untrusted locations and invalid processing receipts', async () => {
  const token = 'x'.repeat(32)
  expect(() => forgery({ url: 'http://untrusted.invalid', token })).toThrow()
  const client = forgery({
    url: 'https://renderer.invalid',
    token,
    fetch: async (url, init) => {
      expect(init?.redirect).toBe('manual')
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + token)
      return Response.json({ key: 'elsewhere', bytes: 12, sha256: 'f'.repeat(64) })
    },
  })
  await expect(client.pdf({ title: 'review', pages: [] })).rejects.toThrow('Invalid Forgery')
})
it('exports correlated traces, logs and metrics without payloads and tolerates a failed exporter', async () => {
  const bodies: Record<string, any> = {}
  const sink = otlp({
    endpoint: 'https://collector.invalid',
    runtime: 'docker',
    service: 'studio',
    fetch: async (path, init) => {
      bodies[String(path).split('/').pop()!] = JSON.parse(String(init?.body))
      return new Response(null, { status: 200 })
    },
  })
  await expect(
    observe(sink, 'http', async () => {
      throw new Error('private-link')
    }),
  ).rejects.toThrow('private-link')
  expect(JSON.stringify(bodies)).not.toContain('private-link')
  const span = bodies.traces.resourceSpans[0].scopeSpans[0].spans[0]
  expect(span.traceId).toHaveLength(32)
  expect(bodies.logs.resourceLogs[0].scopeLogs[0].logRecords[0].traceId).toBe(span.traceId)
  expect(bodies.metrics.resourceMetrics[0].scopeMetrics[0].metrics[0].sum.dataPoints[0].asDouble).toBe(1)
  await sink.record({ operation: 'job', start: 5, end: 9, status: 200, pending: 3, lag: 14, retries: 2, uncertain: 1 })
  const gauges = bodies.metrics.resourceMetrics[0].scopeMetrics[0].metrics.slice(2)
  expect(gauges.map(({ name, unit }: { name: string; unit: string }) => [name, unit])).toEqual([
    ['kit.jobs.pending', '{job}'],
    ['kit.jobs.lag', 's'],
    ['kit.jobs.retries', '{job}'],
    ['kit.jobs.uncertain', '{job}'],
  ])
  const record = vi.fn().mockRejectedValue(new Error('offline'))
  expect(await observe({ record }, 'pdf', async () => 42)).toBe(42)
  expect(record).toHaveBeenCalledOnce()
})
