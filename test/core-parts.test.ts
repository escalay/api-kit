import { describe, expect, it } from 'vitest'
import { keptForIsolate, memoryJobs, newId, originOfRequest, queueJobs, recentlyUsed, waitFor } from '../src/index.js'

describe('core parts', () => {
  it('keeps one promise per key for the isolate, shared by callers that arrive together', async () => {
    const kept = keptForIsolate<string, number>()
    let made = 0
    const make = async () => ++made
    expect(await Promise.all([kept('a', make), kept('a', make), kept('a', make)])).toEqual([1, 1, 1])
    expect(await kept('a', make)).toBe(1)
    expect(await kept('b', make)).toBe(2)
    expect(made).toBe(2)
  })

  it('forgets a kept promise as soon as awaiting it fails for a caller, and the next caller makes it again', async () => {
    const kept = keptForIsolate<string, string>()
    let calls = 0
    // What Workers does to a promise whose request ended: every caller awaiting it fails
    const dropped = () => (calls++, Promise.reject(new Error('This promise was created by a request that has since ended')))
    const waiters = await Promise.allSettled([kept('spec', dropped), kept('spec', dropped)])
    expect(waiters.map((one) => one.status)).toEqual(['rejected', 'rejected'])
    expect(calls).toBe(1)
    expect(await kept('spec', async () => (calls++, 'built'))).toBe('built')
    expect(await kept('spec', dropped)).toBe('built')
    // A promise only its waiters see fail, as Workers' is: kept as `make` returned it, it is forgotten all the same
    const pending = new Promise<string>(() => {})
    const ended = Object.assign(pending, { catch: (onRejected: (error: unknown) => unknown) => Promise.reject(new Error('This promise was created by a request that has since ended')).catch(onRejected) })
    const app = keptForIsolate<string, string>()
    await expect(app('app', () => ended)).rejects.toThrow('has since ended')
    expect(await app('app', async () => 'built again')).toBe('built again')
    // A make that throws before it returns a promise is a failure like any other
    const throws = keptForIsolate<string, string>()
    await expect(throws('x', () => { throw new Error('no') })).rejects.toThrow('no')
    expect(await throws('x', async () => 'again')).toBe('again')
    expect(calls).toBe(2)
  })

  it('keeps only the keys used last when bounded, in a cache keyed by what a caller names', async () => {
    const kept = keptForIsolate<string, string>({ max: 2 })
    const made: string[] = []
    const make = (key: string) => async () => (made.push(key), key)
    for (const key of ['a', 'b', 'a', 'c', 'a', 'b']) await kept(key, make(key))
    // b was let go when c came (a had been used since), then made again
    expect(made).toEqual(['a', 'b', 'c', 'b'])
    const used = recentlyUsed<string, number>(1)
    used.set('x', 0)
    expect(used.get('x')).toBe(0)
    used.set('y', 1)
    expect([used.get('x'), used.get('y')]).toEqual([undefined, 1])
  })

  it('makes ids that sort by when they were made, even in one millisecond', () => {
    const ids = Array.from({ length: 50 }, () => newId('adr'))
    expect(ids.every((id) => /^adr_[0-9a-z]{9}[a-z2-9]{10}$/.test(id))).toBe(true)
    expect([...ids].sort()).toEqual(ids)
  })

  it('waits until something turns up, or gives up after the timeout', async () => {
    let calls = 0
    expect(await waitFor(async () => (++calls >= 3 ? 'found' : undefined), 5, 1)).toBe('found')
    const started = Date.now()
    expect(await waitFor(async () => undefined, 0)).toBeUndefined()
    expect(Date.now() - started).toBeLessThan(50)
  })

  it('queues jobs with a delay Queues accept, and keeps them in memory for tests', async () => {
    const sent: unknown[] = []
    await queueJobs({ send: async (body, options) => void sent.push({ body, options }) }).send({ kind: 'x' }, { delaySeconds: 99_999.4 })
    expect(sent).toEqual([{ body: { kind: 'x' }, options: { delaySeconds: 43_200 } }])
    const jobs = memoryJobs<{ kind: string }>()
    await jobs.send({ kind: 'y' })
    expect(jobs.sent).toEqual([{ job: { kind: 'y' }, delaySeconds: 0 }])
  })

  it('takes a forwarded host only when it is a bare host[:port], and a forwarded proto only when http or https', () => {
    const originWith = (headers: Record<string, string>) => originOfRequest(new Request('http://10.0.0.2:8080/x', { headers }))
    const taken: [Record<string, string>, string][] = [
      [{}, 'http://10.0.0.2:8080'],
      [{ 'x-forwarded-host': 'cookbook.example.test' }, 'http://cookbook.example.test'],
      [{ 'x-forwarded-host': 'cookbook.example.test:8443', 'x-forwarded-proto': 'https' }, 'https://cookbook.example.test:8443'],
      [{ 'x-forwarded-host': 'app_1.internal' }, 'http://app_1.internal'],
      [{ 'x-forwarded-host': '203.0.113.7' }, 'http://203.0.113.7'],
      [{ 'x-forwarded-host': '[::1]:3000' }, 'http://[::1]:3000'],
      // A list: the first item (a client can set it when proxies append; a bare host only)
      [{ 'x-forwarded-host': 'first.example.test, second.example.test', 'x-forwarded-proto': 'HTTPS, http' }, 'https://first.example.test'],
    ]
    for (const [headers, origin] of taken) expect(originWith(headers), JSON.stringify(headers)).toBe(origin)
    const ignored = ['localhost/s/soups', 'localhost/s/soups, cookbook.example.test', 'localhost?x', 'localhost#x', 'someone@localhost', 'local host', 'localhost\\s', 'local%2fhost', 'localhost;x', '', ' ', '[::1', 'localhost:abc', 'localhost:99999', '999.1.1.1']
    for (const host of ignored) expect(originWith({ 'x-forwarded-host': host, 'x-forwarded-proto': 'https' }), host).toBe('https://10.0.0.2:8080')
    for (const proto of ['javascript', 'ftp', 'http://x/?', 'https:', '']) expect(originWith({ 'x-forwarded-proto': proto, 'x-forwarded-host': 'cookbook.example.test' }), proto).toBe('http://cookbook.example.test')
  })
})
