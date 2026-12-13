import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'

const root = join(import.meta.dirname, '..')
const create = () => {
  const generated = join(import.meta.dirname, '.generated')
  mkdirSync(generated, { recursive: true })
  const app = mkdtempSync(join(generated, 'wire-search-'))
  onTestFinished(() => rmSync(app, { recursive: true, force: true }))
  const run = (...args) => {
    const result = spawnSync(process.execPath, args, { cwd: app, encoding: 'utf8' })
    expect(result.status, result.stdout + result.stderr).toBe(0)
    return result.stdout
  }
  const kit = (...args) => run(join(root, 'cli.mjs'), ...args)
  kit('init', '.', '--runtime', 'node', '--no-install', '--no-git')
  return {
    kit,
    read: (path) => readFileSync(join(app, path), 'utf8'),
    check: (script) => run('--import', 'tsx', '--input-type=module', '--eval', script),
  }
}

it('wires a standalone local vector space without an image library or provider', () => {
  const { kit, check } = create()
  kit('add', 'vectors', '--wire', '--no-install')
  check(`
    import assert from 'node:assert/strict'
    import { wordSpace } from './src/features/vectors/words.ts'
    import { nearest } from './src/kit/index.ts'
    const { space, query } = wordSpace([{ id: 'a', text: 'Night garden' }, { id: 'b', text: 'Coffee' }], 'coffee')
    assert.deepEqual(nearest(space, query, { limit: 1 }), [{ key: 'b', score: 1 }])
  `)
})

it('preserves irregular and multi-word command names after formatting', () => {
  const { kit, check } = create()
  kit('feature', 'book-shelves', '--singular', 'book-shelf', '--fields', 'title:string')
  const wire = ['add', 'vector-search', '--items', 'book-shelves', '--wire', '--no-install']
  kit(...wire)
  check(`
    import assert from 'node:assert/strict'
    import { execFileSync } from 'node:child_process'
    import { TOOLS } from './src/app.ts'
    import { cliGaps } from './src/kit/testing/index.ts'
    execFileSync(${JSON.stringify(join(root, 'node_modules/.bin/oxfmt'))}, ['-c', '.oxfmtrc.json', 'src/features/vector-search/index.ts', 'src/features/vectors/words.ts'])
    assert.deepEqual(cliGaps({ tools: TOOLS }), [])
    assert.equal(TOOLS.find((tool) => tool.name === 'search_book_shelves').cli.name, 'book-shelf search')
    assert.equal(TOOLS.find((tool) => tool.name === 'similar_book_shelves').cli.name, 'book-shelf similar')
  `)
  expect(kit(...wire)).toContain('Wired already')
}, 20_000)

it('searches current authorized cards and respects the source feature switch', () => {
  const { kit, read, check } = create()
  kit('feature', 'recipes', '--switch', '--fields', 'title:string tags:string[]')
  const wire = ['add', 'vector-search', 'boards', '--items', 'recipes', '--wire', '--no-install']
  kit(...wire)
  const source = read('src/features/vector-search/index.ts')
  expect(kit(...wire)).toContain('Wired already')
  expect(read('src/features/vector-search/index.ts')).toBe(source)
  check(`
    import assert from 'node:assert/strict'
    import { createApp, TOOLS } from './src/app.ts'
    import { hashApiKey, testDb } from './src/kit/index.ts'
    const db = await testDb()
    const env = { API_KEYS: 'test:' + hashApiKey('test-key') }
    const app = await createApp({ db, env })
    const headers = { authorization: 'Bearer test-key', 'content-type': 'application/json' }
    const send = async (path, method, data) => {
      const response = await app.request(path, { headers, method, body: JSON.stringify(data) })
      assert.equal(response.ok, true, path)
      return response.json()
    }
    const search = (term) => send('/api/search?q=' + encodeURIComponent(term))
    globalThis.fetch = () => { throw new Error('Searching the local collection must stay in process') }
    assert.equal((await app.request('/api/search?q=coffee')).status, 401)
    assert.equal((await search('coffee')).count, 0)
    const first = await send('/api/recipes', 'POST', { title: 'Coffee', tags: ['Morning'] })
    const board = await send('/api/boards', 'POST', { name: 'Favorites' })
    const saved = '/api/boards/' + board.id
    await send(saved + '/items/recipe:' + first.id, 'PUT', {})
    assert.equal((await send(saved))._embedded.items[0].item.title, 'Coffee')
    assert.equal((await app.request(saved + '/items/other:' + first.id, { method: 'PUT', headers, body: '{}' })).status, 404)
    assert.equal((await search('vanilla')).count, 0)
    assert.equal((await search('COFFEE'))._embedded.results[0].item.id, first.id)
    const second = await send('/api/recipes', 'POST', { title: 'Tea', tags: ['Morning'] })
    const [tea, coffee] = await Promise.all([search('tea'), search('coffee')])
    assert.equal(tea._embedded.results[0].item.id, second.id)
    assert.equal(coffee._embedded.results[0].item.id, first.id)
    const similar = await send('/api/recipes/' + first.id + '/similar')
    assert.equal(similar._embedded.results[0].item.id, second.id)
    await send('/api/recipes/' + first.id, 'PATCH', { title: 'Café' })
    assert.equal((await search('coffee')).count, 0)
    assert.equal((await search('café')).count, 1)
    assert.ok(TOOLS.some((tool) => tool.name === 'search_recipes'))
    assert.ok(TOOLS.some((tool) => tool.name === 'similar_recipes'))
    assert.ok(!TOOLS.some((tool) => tool.name === 'search_recipes_by_image'))
    for (let n = 0; n < 100; n++) await send('/api/recipes', 'POST', { title: 'Bread', tags: ['Morning'] })
    assert.equal((await search('café')).count, 0)
    assert.equal((await app.request('/api/recipes/' + first.id + '/similar', { headers })).status, 404)
    const disabled = await createApp({ db, env: { ...env, FEATURES_OFF: 'recipes' } })
    assert.equal((await disabled.request(saved, { headers })).status, 403)
    assert.equal((await disabled.request('/api/search?q=tea', { headers })).status, 403)
    assert.equal((await disabled.request('/api/recipes/' + first.id + '/similar', { headers })).status, 403)
  `)
}, 20_000)
