import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'

const root = join(import.meta.dirname, '..')
const parts = JSON.parse(readFileSync(join(root, 'registry.json'), 'utf8')).items.filter((item) => !item.meta?.root)
const cli = (cwd, ...args) => spawnSync(process.execPath, [join(root, 'cli.mjs'), ...args], { cwd, encoding: 'utf8' })
const success = (result) => {
  expect(result.status, result.stderr + result.stdout.slice(-600)).toBe(0)
  return result.stdout
}

const starter = (...args) => {
  const parent = join(root, 'test/.generated')
  mkdirSync(parent, { recursive: true })
  const folder = mkdtempSync(join(parent, 'parts-'))
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }))
  success(cli(folder, 'init', 'studio', '--no-install', '--no-git', ...args))
  const cwd = join(folder, 'studio')
  const read = (file) => readFileSync(join(cwd, file), 'utf8')
  const write = (file, value) => writeFileSync(join(cwd, file), value)
  const snapshot = () => Object.fromEntries(readdirSync(cwd, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const file = relative(cwd, join(entry.parentPath, entry.name))
      return [file, createHash('sha256').update(read(file)).digest('hex')]
    }))
  const wire = (...names) => cli(cwd, 'add', ...names, '--wire', '--no-install')
  return { cwd, read, write, wire, snapshot, modules: () => JSON.parse(read('src/kit/kit.json')).modules }
}

it.each([
  ['api', []],
  ['worker', ['--runtime', 'cloudflare']],
  ['app', ['--preset', 'app']],
  ['portable', ['--preset', 'app', '--runtime', 'both']],
  ['node', ['--runtime', 'node']],
])('keeps the WebSocket override specific to Cloudflare tooling in the %s starter', (kind, flags) => {
  const { read } = starter(...flags)
  const workspace = read('pnpm-workspace.yaml')
  expect(workspace).not.toContain('runtime:')
  expect(workspace.includes("'ws@>=8 <8.23.4': '^8.23.4'")).toBe(kind !== 'node')
  expect(workspace.match(/^overrides:/gm) ?? []).toHaveLength(kind === 'node' ? 0 : 1)
  expect(workspace).toContain('workerd: false')
})

it('accounts for every part in init or an explicit wiring recipe, with a usable command in kit list', () => {
  const api = starter()
  const app = starter('--preset', 'app')
  const listing = success(cli(app.cwd, 'list'))
  const included = app.modules()
  expect(api.modules()).toHaveLength(9)
  expect(included).toHaveLength(11)
  for (const { name, meta } of parts) {
    expect(Boolean(meta?.wiring?.wire), name).toBe(!included.includes(name))
    if (meta?.wiring?.wire) expect(listing).toContain('kit add ' + name + ' --wire')
  }
  expect(listing).toContain('kit add sharing-react --wire --spaces <feature>')
  const before = app.snapshot()
  expect(success(app.wire(...included))).toContain('Included by init:')
  expect(app.snapshot()).toEqual(before)
})

it.each([
  ['both', [], 28],
  ['node', ['--runtime', 'node'], 28],
  ['worker', ['--runtime', 'cloudflare'], 27],
  ['app', ['--preset', 'app'], 42],
  ['portable', ['--preset', 'app', '--runtime', 'both'], 42],
])('wires every compatible part on a fresh %s starter and changes nothing on a second pass', (kind, flags, count) => {
  const { read, wire, modules, snapshot } = starter(...flags)
  const original = modules()
  success(wire('--all'))
  const expected = parts.filter(({ name, meta }) => meta?.web ? ['app', 'portable'].includes(kind) : name !== 'web' || ['node', 'both'].includes(kind))
  expect(modules()).toHaveLength(count)
  expect(modules()).toEqual(expected.map((part) => part.name))
  const first = snapshot()
  expect(success(wire('--all'))).toContain('Wired already:')
  expect(snapshot()).toEqual(first)
  expect(success(wire(...modules().reverse(), '--items', 'notes', '--spaces', 'notes', '--skills', 'notes'))).toContain('Wired already:')
  expect(snapshot()).toEqual(first)
  expect(modules()).toEqual(expect.arrayContaining(original))
  expect(read('src/features/index.ts')).toContain('vectorSearch,')
  expect(read('src/app.ts')).toContain('get_note')
  expect(first['src/site/index.html'] !== undefined).toBe(['both', 'node'].includes(kind))
  expect(first['web/panels/search.tsx'] !== undefined).toBe(['app', 'portable'].includes(kind))
  if (kind !== 'node') expect(read('src/worker.ts').match(/^\s*scheduled[:,]/gm)).toHaveLength(1)
}, 30_000)

it('requires explicit feature names on bare starters and wires the selection in dependency order', () => {
  const { cwd, read, wire, modules, snapshot } = starter('--bare')
  const before = snapshot()
  expect(wire('--all').status).toBe(1)
  expect(snapshot()).toEqual(before)
  success(cli(cwd, 'feature', 'articles', '--fields', 'title:string'))
  success(wire('--all', '--items', 'articles', '--spaces', 'articles', '--skills', 'articles'))
  expect(read('src/app.ts')).toContain('get_article')
  expect(read('src/features/vector-search/index.ts')).toContain('../articles/')
  expect(modules()).toContain('people')
  const only = starter()
  success(only.wire('setup'))
  expect(only.read('src/features/index.ts')).toMatch(/people,\s+setup,/)
})

it('rejects unsupported runtimes, unsafe targets and non-starter layouts before copying', () => {
  const api = starter()
  const browser = starter('--preset', 'app')
  success(cli(api.cwd, 'feature', 'lines', '--under', 'notes', '--fields', 'name:string'))
  const before = api.snapshot()
  for (const names of [['boards-react', '--items', 'notes'], ['vector-search', '--items', 'lines'], ['--all', '--items', '../notes'], ['--all', '--force'], ['webhooks', 'missing']]) {
    expect(api.wire(...names).status, names.join(' ')).toBe(1)
    expect(api.snapshot()).toEqual(before)
  }
  const clean = browser.snapshot()
  for (const names of [['web'], ['people', '--web-dir', '../other'], ['sharing-ui', '--spaces', 'notes', '--web-dir', '../other']]) {
    expect(browser.wire(...names).status).toBe(1)
    expect(browser.snapshot()).toEqual(clean)
  }
})

it('keeps edited files, prior bindings, cron handlers and linked destinations intact on conflict', () => {
  const { cwd, wire, write, read, snapshot } = starter()
  const rejected = (...args) => {
    const before = snapshot()
    expect(wire(...args).status, args.join(' ')).toBe(1)
    expect(snapshot()).toEqual(before)
  }
  success(cli(cwd, 'feature', 'books', '--fields', 'name:string'))
  success(wire('a2a', '--skills', 'notes'))
  rejected('events', 'a2a', '--skills', 'books')
  write('src/worker.ts', read('src/worker.ts').replace('// kit:handlers', 'scheduled: () => {},\n  // kit:handlers'))
  rejected('webhooks')
  write('src/app.ts', read('src/app.ts').replace('// kit:mounts', '// keep this custom app'))
  rejected('setup')
  const app = starter('--preset', 'app')
  const target = join(app.cwd, 'web/lib/other.ts')
  writeFileSync(target, 'export const original = true\n')
  symlinkSync(target, join(app.cwd, 'web/lib/utils.ts'))
  const before = app.snapshot()
  expect(app.wire('switches-ui').status).toBe(1)
  expect(app.snapshot()).toEqual(before)
  expect(existsSync(join(app.cwd, 'web/components'))).toBe(false)
})

it('updates only the known old Worker list check when adding a route with a required query', () => {
  const { read, write, wire } = starter()
  const file = 'test/workers/api.test.ts'
  const loop = [
    '    for (const path of lists) {',
    '      expect((await exports.default.fetch(`https://api.test${path}`, { headers })).status, path).toBe(200)',
    '      expect((await exports.default.fetch(`https://api.test${path}`)).status, path).toBe(401)',
    '    }',
  ].join('\n')
  const old = 'type Paths = { get?: unknown }\n' + loop + '\n'
  write(file, old.replace('toBe(200)', 'toBe(204)'))
  expect(wire('vector-search', '--items', 'notes').status).toBe(1)
  expect(read(file)).toEqual(old.replace('toBe(200)', 'toBe(204)'))
  write(file, old)
  success(wire('vector-search', '--items', 'notes'))
  expect(read(file)).toContain("path === '/api/search' ? '?q=test' : ''")
  expect(success(wire('vector-search', '--items', 'notes'))).toContain('Wired already')
})

it('serves the Node landing page, protects the workspace and API, and keeps Markdown discovery', () => {
  const { cwd, read, wire } = starter('--runtime', 'node')
  success(wire('web', 'people'))
  assert.match(read('src/server.ts'), /pages: frontDoorOpen\(site\)[\s\S]+serveFrontDoor\(app, site\)/)
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', `
    import assert from 'node:assert/strict'
    import { createApp } from './src/app.ts'
    import { frontDoorOpen, serveFrontDoor, hashApiKey, testDb } from './src/kit/index.ts'
    const site = { dir: 'src/site' }
    const app = await createApp({ db: await testDb(), env: { API_KEYS: 'test:' + hashApiKey('test') }, pages: frontDoorOpen(site) })
    assert.ok(serveFrontDoor(app, site))
    assert.match(await (await app.request('/')).text(), /<h1>Studio<\\/h1>/)
    assert.equal((await app.request('/site.css')).status, 200)
    assert.match((await app.request('/', {headers: {accept:'text/markdown'}})).headers.get('content-type'), /markdown/)
    for (const path of ['/app/', '/api/notes']) assert.equal((await app.request(path)).status, 401, path)
    assert.match(await (await app.request('/app/', {headers:{authorization:'Bearer test'}})).text(), /Workspace/)
  `], { cwd, encoding: 'utf8' })
  success(result)
}, 20_000)
