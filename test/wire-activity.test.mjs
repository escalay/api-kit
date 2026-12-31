import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'

const root = join(import.meta.dirname, '..')
const generated = join(import.meta.dirname, '.generated')
const cli = join(root, 'cli.mjs')
const read = (app, path) => readFileSync(join(app, path), 'utf8')

const add = (cwd, ...parts) => execFileSync(process.execPath, [cli, 'add', ...parts, '--wire', '--no-install', ...(parts.includes('sharing') ? ['--spaces', 'notes'] : [])], { cwd, encoding: 'utf8' })

const wire = (part, runtime = 'both') => {
  mkdirSync(generated, { recursive: true })
  const folder = mkdtempSync(join(generated, 'activity-'))
  const cwd = join(folder, 'app')
  execFileSync(process.execPath, [cli, 'init', 'app', '--no-install', '--no-git', '--runtime', runtime], { cwd: folder })
  add(cwd, part)
  expect(add(cwd, part)).toContain('Wired already')
  return cwd
}

it.each([['sharing', 'webhooks'], ['webhooks', 'sharing']])('combines Worker schedules when adding %s then %s across formatting passes', (first, second) => {
  const cwd = wire(first)
  const format = () => execFileSync(join(root, 'node_modules/.bin/oxfmt'), ['-c', '.oxfmtrc.json', 'src/worker.ts', 'wrangler.jsonc'], { cwd })
  format()
  add(cwd, second)
  format()
  expect(add(cwd, second, first)).toContain('Wired already')
  const worker = read(cwd, 'src/worker.ts')
  expect(worker.match(/scheduled:/g)).toHaveLength(1)
  for (const call of ['eventsOf(app).prune()', 'maintainWebhooks(app)', 'sharing.sweep()']) expect(worker.split(call)).toHaveLength(2)
  const schedules = JSON.parse(read(cwd, 'wrangler.jsonc').match(/"crons": (\[.*?\])/)[1])
  expect(schedules.sort()).toEqual(['* * * * *', '17 * * * *'])
}, 30_000)

const exercise = (cwd, script) => {
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', `
    import assert from 'node:assert/strict'
    import { createApp } from './src/app.ts'
    import { hashApiKey, testDb } from './src/kit/index.ts'
    import { activityOwner } from './src/features/streams/index.ts'
    const env = { API_KEYS: 'alice:' + hashApiKey('one') + ',bob:' + hashApiKey('two') }
    const app = await createApp({ db: await testDb(), env })
    const caller = { kind: 'key', name: 'alice' }
    const request = (url, token = 'one', init = {}) => app.request(url, { ...init, headers: { authorization: 'Bearer ' + token, ...init.headers } })
    ${script}
  `], { cwd, encoding: 'utf8', timeout: 20_000 })
  expect(result.status, result.stderr).toBe(0)
}

it.each([['events', 'accounts'], ['accounts', 'events']])('publishes a private audit reference after wiring %s then %s', (first, second) => {
  const cwd = wire(first, 'node')
  add(cwd, second)
  expect(add(cwd, first, second)).toContain('Wired already')
  exercise(cwd, `
    import { eventsOf } from './src/features/events/index.ts'
    const changed = await request('/api/features/sign-up', 'one', { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ on: false }) })
    assert.equal(changed.status, 200)
    const feed = eventsOf(app)
    const {events} = await feed.read({owner:'audit:operators'})
    assert.equal(events.length,1)
    assert.match(events[0].subject,/^aud_/)
    assert.deepEqual(events[0].data,{})
    assert.equal((await feed.read({owner:activityOwner(caller)})).events.length,0)
  `)
}, 30_000)

it('wires a bounded run reader with private byte offsets, ranges and SSE resumption', () => {
  const app = wire('streams', 'node')
  exercise(app, `
    import { startRun } from './src/features/streams/index.ts'
    const { log, output } = startRun(app, caller)
    log.append(new TextEncoder().encode('abc123'))
    log.end()
    assert.equal((await app.request(output)).status, 401)
    assert.equal((await request(output, 'two')).status, 404)
    const page = await (await request(output + '?limit=3')).json()
    assert.equal(page.text, 'abc')
    assert.equal(page.nextOffset, 3)
    const range = await request(output, 'one', { headers: { accept: 'text/plain', range: 'bytes=3-' } })
    assert.equal(range.status, 206)
    assert.equal(await range.text(), '123')
    const stream = await request(output, 'one', { headers: { accept: 'text/event-stream', 'last-event-id': '3' } })
    assert.match(await stream.text(), /"text":"123"/)
    for (let n = 0; n < 100; n++) startRun(app, caller)
    assert.equal((await request(output)).status, 404)
    assert.throws(() => startRun(app, caller), /unavailable|100 run logs/)
  `)
}, 30_000)

it('wires a feed on its own and keeps private events scoped across keys and grants', () => {
  const app = wire('events', 'cloudflare')
  expect(read(app, 'src/worker.ts')).toContain('eventsOf(app).prune()')
  exercise(app, `
    import { eventsOf } from './src/features/events/index.ts'
    const feed = eventsOf(app)
    assert.notEqual(activityOwner({ ...caller, keyId: 'old' }), activityOwner({ ...caller, keyId: 'new' }))
    const client = { kind: 'agent', name: 'same', client: 'id' }
    assert.notEqual(activityOwner({ ...client, grant: 'a' }), activityOwner({ ...client, grant: 'b' }))
    assert.throws(() => activityOwner(client))
    await feed.emit('catalog.refreshed')
    await feed.emit('build.ended', { owner: activityOwner(caller) })
    const path = '/api/v1/events'
    assert.equal((await app.request(path)).status, 401)
    const first = await (await request(path + '?limit=1')).json()
    assert.equal(first.events[0].type, 'catalog.refreshed')
    const second = await (await request(path + '?after=' + first.nextAfter)).json()
    assert.deepEqual(second.events.map(event => event.type), ['build.ended'])
    const other = await (await request(path, 'two')).json()
    assert.deepEqual(other.events.map(event => event.type), ['catalog.refreshed'])
    await feed.emit('catalog.published')
    const response = await request(path + '?after=0', 'two', {
      headers: { accept: 'text/event-stream', 'last-event-id': String(first.nextAfter) },
    })
    const reader = response.body.getReader()
    let text = ''
    while (!text.includes('catalog.published')) {
      const { done, value } = await reader.read()
      assert.equal(done, false)
      text += new TextDecoder().decode(value)
    }
    await reader.cancel()
    assert.ok(!text.includes('catalog.refreshed'))
    assert.ok(!text.includes('build.ended'))
  `)
}, 30_000)

it('wires webhooks with a signed, approved receiver, one-time secret and owner checks', () => {
  const app = wire('webhooks')
  for (const host of ['src/server.ts', 'src/worker.ts']) {
    expect(read(app, host)).toContain('maintainWebhooks(app)')
    expect(read(app, host)).toContain('eventsOf(app).prune()')
  }
  exercise(app, `
    import { eventsOf } from './src/features/events/index.ts'
    import { allowReceiver, maintainWebhooks } from './src/features/webhooks/index.ts'
    import { verifySignature } from './src/kit/webhooks/index.ts'
    const path = '/api/v1/webhooks'
    const url = 'https://receiver.example.test/events'
    const create = (target) => request(path, 'one', {
      method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': 'first' },
      body: JSON.stringify({ url: target, types: ['build.ended'] }),
    })
    assert.equal((await create(url)).status, 403)
    const received = []
    await allowReceiver(app, url, async (_, init) => {
      received.push(init)
      return new Response(null, { status: 204 })
    })
    assert.equal((await create(url + '/other')).status, 403)
    const made = await create(url)
    assert.equal(made.status, 201)
    const { secret, id } = await made.json()
    assert.ok(secret.startsWith('whsec_'))
    const retry = await create(url)
    assert.equal(retry.status, 409)
    assert.ok(!(await retry.text()).includes(secret))
    const mine = await (await request(path)).json()
    assert.equal(mine.count, 1)
    assert.ok(!JSON.stringify(mine).includes(secret))
    assert.equal((await (await request(path, 'two')).json()).count, 0)
    const events = eventsOf(app)
    await events.emit('build.ended', { owner: activityOwner({ kind: 'key', name: 'bob' }) })
    await events.emit('build.started', { owner: activityOwner(caller) })
    await events.emit('build.ended', { owner: activityOwner(caller), subject: 'a' })
    await maintainWebhooks(app)
    assert.equal(received.length, 1)
    const [post] = received
    assert.ok(await verifySignature(secret, new Headers(post.headers), post.body))
    assert.equal(JSON.parse(post.body).data.subject, 'a')
    assert.equal((await request(path + '/' + id, 'two', { method: 'DELETE' })).status, 404)
    assert.equal((await request(path + '/' + id, 'one', { method: 'DELETE' })).status, 204)
  `)
}, 30_000)
