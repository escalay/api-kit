import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { z } from '@hono/zod-openapi'
import { applyWait, createLog, etagOf, followLog, MAX_WAIT_SECONDS, notModified, readQuery, readSlice, resumeOffset, serveText, storedLog, utf8Boundary, waitQuery, waitSeconds } from '../src/streams/index.js'
import { nodeLogFile, nodeLogFileReader } from '../src/streams/node-file.js'

const bytes = (text: string) => new TextEncoder().encode(text)
const app = (log: ReturnType<typeof createLog>) => {
  const hono = new Hono()
  hono.get('/text', (c) => serveText(c, log))
  hono.get('/follow', (c) =>
    followLog(c, log, {
      offset: resumeOffset(c, Number(c.req.query('offset') ?? 0)),
      heartbeatMs: 50,
      end: () => ({ exitCode: 0 }),
    }),
  )
  hono.get('/wait', (c) => {
    const seconds = waitSeconds(c, c.req.query('wait') ? Number(c.req.query('wait')) : undefined, 5)
    applyWait(c, seconds)
    return c.json({ seconds })
  })
  hono.get('/status', (c) =>
    notModified(c, etagOf('running', log.size)) ? c.body(null, 304) : c.json({ size: log.size }),
  )
  return hono
}

/** The SSE events a stream sent, parsed. */
const eventsOf = (raw: string) =>
  raw
    .split('\n\n')
    .filter((block) => block.includes('event:'))
    .map((block) => ({
      event: /event: (.*)/.exec(block)?.[1],
      id: /id: (.*)/.exec(block)?.[1],
      data: JSON.parse(/data: (.*)/.exec(block)?.[1] ?? 'null'),
    }))

describe('a log read by byte offset', () => {
  it('tells caches never to store a live follow (no-store, not the no-cache streamSSE sets)', async () => {
    const log = createLog()
    log.append(bytes('done\n'))
    log.end()
    const res = await app(log).request('/follow')
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    await res.text()
  })

  it('gives the same bytes for the same offset, however often it is read', async () => {
    const log = createLog()
    log.append(bytes('hello world'))
    const first = await readSlice(log, { offset: 6, limit: 5 })
    const again = await readSlice(log, { offset: 6, limit: 5 })
    expect(first).toEqual(again)
    expect(first).toMatchObject({ text: 'world', offset: 6, nextOffset: 11, eof: false })
  })

  it('reads on across many small reads to exactly what was written', async () => {
    const log = createLog({ ringBytes: 64 })
    const written = Array.from({ length: 50 }, (_, i) => `line ${i}\n`).join('')
    for (let i = 0; i < written.length; i += 7) log.append(bytes(written.slice(i, i + 7)))
    log.end()
    let offset = 0
    let read = ''
    for (;;) {
      const slice = await readSlice(log, { offset, limit: 10 })
      read += slice.text
      offset = slice.nextOffset
      if (slice.eof) break
      if (slice.skipped) read = `[${slice.skipped} skipped]` + read
    }
    // Only the newest 64 bytes are kept in a ring this small without a file
    expect(read.endsWith(written.slice(-64))).toBe(true)
  })

  it('keeps every byte when a file holds what leaves the ring', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'log-'))
    const log = createLog({ ringBytes: 16, file: nodeLogFile(join(dir, 'a.log')) })
    const written = 'abcdefghijklmnopqrstuvwxyz0123456789'.repeat(20)
    for (let i = 0; i < written.length; i += 5) log.append(bytes(written.slice(i, i + 5)))
    log.end()
    let offset = 0
    let read = ''
    while (true) {
      const slice = await readSlice(log, { offset, limit: 33 })
      read += slice.text
      offset = slice.nextOffset
      if (slice.eof) break
    }
    expect(read).toBe(written)
  })

  it('says honestly how many bytes are gone when the start is no longer kept', async () => {
    const log = createLog({ ringBytes: 8 })
    log.append(bytes('0123456789ABCDEF'))
    expect(await readSlice(log, { offset: 2 })).toMatchObject({ offset: 8, skipped: 6, text: '89ABCDEF' })
  })

  it('never splits a UTF-8 character between two reads', async () => {
    const log = createLog()
    log.append(bytes('ab€cd'))
    const first = await readSlice(log, { offset: 0, limit: 3 })
    expect(first).toMatchObject({ text: 'ab', nextOffset: 2 })
    const second = await readSlice(log, { offset: first.nextOffset, limit: 3 })
    expect(second.text).toBe('€')
    expect(utf8Boundary(bytes('ab€').subarray(0, 4))).toBe(2)
  })

  it('waits for new bytes, and wakes as soon as they come', async () => {
    const log = createLog()
    setTimeout(() => log.append(bytes('late')), 30)
    const started = Date.now()
    const slice = await readSlice(log, { offset: 0, waitSeconds: 5 })
    expect(slice.text).toBe('late')
    expect(Date.now() - started).toBeLessThan(1_000)
  })

  it('says why an answer is empty and where to read next', async () => {
    const log = createLog()
    log.append(bytes('abc'))
    const slice = await readSlice(log, { offset: 3, waitSeconds: 0 })
    expect(slice).toMatchObject({ text: '', nextOffset: 3, eof: false })
    expect(slice.note).toContain('offset 3')
    log.end()
    expect((await readSlice(log, { offset: 3 })).note).toContain('complete')
  })

  it('reads a closed log left in a file after a restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'log-'))
    const file = nodeLogFile(join(dir, 'b.log'))
    file.append(bytes('kept across a restart'))
    expect(await readSlice(storedLog(nodeLogFile(join(dir, 'b.log'))), { offset: 5 })).toMatchObject({
      text: 'across a restart',
      eof: true,
    })
  })
})

describe('a finished log on disk', () => {
  it('reads a file another process left, holding no handle between reads', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'log-')), 'c.log')
    writeFileSync(path, 'build 42: ok\n')
    const log = storedLog(nodeLogFileReader(path))
    expect(await readSlice(log, { offset: 6 })).toMatchObject({ text: '42: ok\n', eof: true, size: 13 })
    expect(() => log.append(bytes('more'))).toThrow(/closed/)
  })
})

describe('the log over HTTP', () => {
  it('serves a byte range so a download can resume', async () => {
    const log = createLog()
    log.append(bytes('0123456789'))
    const res = await app(log).request('/text', { headers: { range: 'bytes=4-' } })
    expect(res.status).toBe(206)
    expect(res.headers.get('content-range')).toBe('bytes 4-9/*')
    expect(await res.text()).toBe('456789')
    expect((await app(log).request('/text', { headers: { range: 'bytes=50-' } })).status).toBe(416)
  })

  it('serves the whole log as text, and its total once it has ended', async () => {
    const log = createLog()
    log.append(bytes('0123456789'))
    const whole = await app(log).request('/text')
    expect([whole.status, whole.headers.get('accept-ranges'), await whole.text()]).toEqual([200, 'bytes', '0123456789'])
    log.end()
    expect((await app(log).request('/text', { headers: { range: 'bytes=2-4' } })).headers.get('content-range')).toBe('bytes 2-4/10')
  })

  it('refuses a range whose bytes are no longer kept, naming the first kept byte', async () => {
    const log = createLog({ ringBytes: 4 })
    log.append(bytes('0123456789'))
    const res = await app(log).request('/text', { headers: { range: 'bytes=0-' } })
    expect([res.status, res.headers.get('content-range'), res.headers.get('x-first-kept-byte')]).toEqual([416, 'bytes */*', '6'])
  })

  it('follows a log live and ends with the end event', async () => {
    const log = createLog()
    log.append(bytes('one\n'))
    setTimeout(() => log.append(bytes('two\n')), 30)
    setTimeout(() => log.end(), 120)
    const events = eventsOf(await (await app(log).request('/follow')).text())
    expect(events.map((e) => e.event)).toEqual(['open', 'output', 'output', 'end'])
    expect(
      events
        .filter((e) => e.event === 'output')
        .map((e) => e.data.text)
        .join(''),
    ).toBe('one\ntwo\n')
    expect(events.at(-1)?.data).toEqual({ exitCode: 0 })
  })

  it('resumes from Last-Event-ID without losing or repeating a byte', async () => {
    const log = createLog()
    log.append(bytes('first part,'))
    // Read until the first output event, then drop the connection the way a flaky client does
    const reader = (await app(log).request('/follow?offset=0')).body!.getReader()
    let raw = ''
    while (!raw.includes('event: output')) raw += new TextDecoder().decode((await reader.read()).value)
    await reader.cancel()
    const firstOutput = eventsOf(raw).find((e) => e.event === 'output')
    log.append(bytes(' second part'))
    log.end()
    const resumed = eventsOf(
      await (await app(log).request('/follow', { headers: { 'last-event-id': firstOutput?.id ?? '' } })).text(),
    )
    const text = resumed
      .filter((e) => e.event === 'output')
      .map((e) => e.data.text)
      .join('')
    expect(firstOutput?.data.text + text).toBe('first part, second part')
  })

  it('sends a heartbeat while nothing is written', async () => {
    const log = createLog()
    setTimeout(() => log.end(), 160)
    expect(await (await app(log).request('/follow')).text()).toContain(': still running')
  })

  it('reads the wait from the query or Prefer, caps it, and says what it applied', async () => {
    const hono = app(createLog())
    expect(await (await hono.request('/wait?wait=10')).json()).toEqual({ seconds: 10 })
    expect(await (await hono.request('/wait', { headers: { prefer: 'wait=99' } })).json()).toEqual({ seconds: 25 })
    expect(await (await hono.request('/wait', { headers: { prefer: 'respond-async' } })).json()).toEqual({ seconds: 0 })
    expect((await hono.request('/wait')).headers.get('preference-applied')).toBe('wait=5')
  })

  it('takes the wait and the read as query parameters, capped', () => {
    const query = z.object({ ...readQuery, wait: waitQuery })
    expect(query.parse({ offset: '10', limit: '5', wait: '3' })).toEqual({ offset: 10, limit: 5, wait: 3 })
    expect(query.safeParse({ wait: String(MAX_WAIT_SECONDS + 1) }).success).toBe(false)
    expect(query.safeParse({ offset: '-1' }).success).toBe(false)
  })

  it('answers 304 to a poll whose ETag still matches', async () => {
    const log = createLog()
    const hono = app(log)
    const etag = (await hono.request('/status')).headers.get('etag')!
    expect((await hono.request('/status', { headers: { 'if-none-match': etag } })).status).toBe(304)
    log.append(bytes('x'))
    expect((await hono.request('/status', { headers: { 'if-none-match': etag } })).status).toBe(200)
  })
})
