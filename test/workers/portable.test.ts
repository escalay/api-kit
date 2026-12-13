import { expect, it } from 'vitest'
import { forgery } from '../../src/processing/index.js'
import { otlp } from '../../src/observability/index.js'

it('builds the processing and collector requests in workerd without forwarding credentials', async () => {
  const calls: string[] = []
  const transport: typeof fetch = async (input, init) => {
    const req = new Request(input, init)
    calls.push(new URL(req.url).pathname)
    expect(req.redirect).not.toBe('follow')
    const sha256 = 'd'.repeat(64)
    return Response.json({ sha256, key: 'processed/' + sha256 + '.pdf', bytes: 46 })
  }
  const renderer = forgery({ url: 'https://render.example.com', token: 'x'.repeat(36), fetch: transport })
  const pdf = await renderer.pdf({ title: 'Deck', pages: [] })
  expect(pdf.bytes).toBe(46)
  const sink = otlp({
    endpoint: 'https://collector.example.com',
    runtime: 'cloudflare',
    service: 'test',
    fetch: transport,
  })
  await sink.record({ start: 0, end: 10, status: 200, operation: 'pdf' })
  expect(calls.sort()).toEqual(['/v1/documents', '/v1/logs', '/v1/metrics', '/v1/traces'])
})
