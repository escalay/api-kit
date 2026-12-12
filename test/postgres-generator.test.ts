import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { Pool } from 'pg'
import { expect, it } from 'vitest'

const root = join(import.meta.dirname, '..')
const cli = join(root, 'cli.mjs')
const scratch = () => {
  const parent = join(root, 'test/.generated')
  mkdirSync(parent, { recursive: true })
  return mkdtempSync(join(parent, 'database-'))
}
const read = (dir: string, file: string) => readFileSync(join(dir, file), 'utf8')
const generate = (...args: string[]) => {
  const cwd = scratch()
  const run = spawnSync(process.execPath, [cli, 'init', 'catalog', '--no-install', '--no-git', ...args], { cwd, encoding: 'utf8' })
  expect(run.status, run.stderr).toBe(0)
  return join(cwd, 'catalog')
}

it('keeps pg optional and rejects unknown database modes before creating an app', () => {
  const app = generate()
  expect(JSON.parse(read(app, 'package.json')).dependencies).not.toHaveProperty('pg')
  expect(read(app, 'src/server.ts')).toContain('DATABASE_FILE')
  expect(read(app, 'src/worker.ts')).not.toContain('HYPERDRIVE')
  expect(read(app, 'container/entrypoint.sh')).not.toContain('DATABASE_URL')
  for (const arg of [['--database', 'mysql'], ['--database']]) {
    const cwd = scratch()
    const result = spawnSync(process.execPath, [cli, 'init', 'invalid', ...arg, '--no-install', '--no-git'], { cwd, encoding: 'utf8' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('--database is sqlite or postgres')
    expect(existsSync(join(cwd, 'invalid'))).toBe(false)
  }
})

it('generates a PostgreSQL Node entrypoint without D1 or a URL in source control', () => {
  const dir = generate('--runtime', 'node', '--database', 'postgres')
  expect(read(dir, 'src/server.ts')).toContain('process.env.DATABASE_URL')
  expect(read(dir, 'src/server.ts')).not.toContain('DATABASE_FILE')
  expect(read(dir, 'container/entrypoint.sh')).toContain('DATABASE_URL')
  expect(read(dir, 'container/entrypoint.sh')).not.toContain('DATABASE_FILE')
  expect(read(dir, 'README.md')).not.toContain('HYPERDRIVE_ID')
  expect(existsSync(join(dir, 'src/worker.ts'))).toBe(false)
  const run = spawnSync(process.execPath, ['--import', 'tsx', 'src/server.ts'], { cwd: dir, env: { DATABASE_URL: '' }, encoding: 'utf8' })
  expect(run.status).toBe(1)
  expect(run.stderr).toContain('Set DATABASE_URL')
})

it.each(['app', 'api'])('uses local D1 and deploys a request-scoped Hyperdrive pool for %s', (preset) => {
  const dir = generate('--database=postgres', '--preset', preset)
  const pkg = JSON.parse(read(dir, 'package.json'))
  const kit = JSON.parse(read(root, 'package.json'))
  expect(pkg.dependencies.pg).toBe(kit.devDependencies.pg)
  expect(pkg.devDependencies['@types/pg']).toBe(kit.devDependencies['@types/pg'])
  expect(pkg.scripts.deploy).toBe('tsx scripts/deploy-env.ts')
  expect(read(dir, 'src/worker.ts')).toContain('env.HYPERDRIVE.connectionString')
  expect(read(dir, 'wrangler.jsonc')).toContain('"d1_databases"')
  expect(read(dir, 'README.md')).toContain('HYPERDRIVE_ID')
  expect(read(dir, 'README.md')).not.toContain('deploy-button')
  if (preset === 'app') expect(read(dir, 'cloudflare.config.ts')).toContain('bindings.d1(')
  const run = (id: string) => spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', `
    import childProcess from 'node:child_process'
    import { syncBuiltinESMExports } from 'node:module'
    childProcess.execFileSync = () => ''
    syncBuiltinESMExports()
    await import('./scripts/deploy-env.ts')
  `], { cwd: dir, encoding: 'utf8', env: { PATH: '', CLOUDFLARE_ACCOUNT_ID: '0'.repeat(32), HYPERDRIVE_ID: id } })
  expect(run('').stderr).toContain('HYPERDRIVE_ID is not set')
  const id = '1'.repeat(32)
  const result = run(id)
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout).not.toContain('d1 migrations apply')
  expect(result.stdout).toContain('wrangler deploy -c wrangler.deploy.jsonc')
  if (preset === 'app') expect(result.stdout).toContain('--assets .cloudflare/output/v1/workers/default/assets')
  const deployed = JSON.parse(read(dir, 'wrangler.deploy.jsonc').split('\n').slice(1).join('\n'))
  expect(deployed.hyperdrive).toEqual([{ binding: 'HYPERDRIVE', id }])
  expect(deployed.d1_databases).toEqual([])
})

it.runIf(process.env.PG_TEST_URL)('shares a generated feature between Node and a bundled Hyperdrive Worker', { timeout: 30_000 }, async () => {
  const dir = generate('--database', 'postgres')
  const feature = spawnSync(process.execPath, [cli, 'feature', 'recipes', '--fields', 'title:string count:int amount:number enabled:bool tags:string[]'], { cwd: dir, encoding: 'utf8' })
  expect(feature.status, feature.stderr).toBe(0)
  const out = join(dir, 'bundle')
  const build = spawnSync(join(root, 'node_modules/.bin/wrangler'), ['deploy', '--dry-run', '--outdir', out], {
    cwd: dir, env: { PATH: process.env.PATH, HOME: dir, WRANGLER_SEND_METRICS: 'false' }, encoding: 'utf8',
  })
  expect(build.status, build.stderr).toBe(0)
  const schema = 'starter_' + randomUUID().replaceAll('-', '')
  const url = new URL(process.env.PG_TEST_URL!)
  const admin = new Pool({ connectionString: url.href })
  try {
    await admin.query(`create schema ${schema}`)
  } finally { await admin.end() }
  if (!url.password) url.password = 'unused'
  const key = randomUUID()
  const env = { API_KEYS: 'local:' + createHash('sha256').update(key).digest('hex') }
  const headers = { authorization: 'Bearer ' + key, 'content-type': 'application/json' }
  const body = { title: 'One', count: 4_000_000_000, amount: 0.123456789012345, enabled: true, tags: ['test'] }

  // Use Wrangler's own Miniflare so the generated bundle and workerd run the same release.
  const { Miniflare, convertV4MiniflareOptions } = createRequire(createRequire(import.meta.url).resolve('wrangler'))('miniflare')
  const compatibilityDate = /"compatibility_date": "([\d-]+)"/.exec(read(dir, 'wrangler.jsonc'))![1]
  const worker = new Miniflare(convertV4MiniflareOptions({
    modulesRoot: out,
    modules: [
      // Only the schema changes. The worker keeps the Hyperdrive connection supplied by workerd.
      { type: 'ESModule', path: join(out, 'isolated.js'), contents: `import worker from './worker.js'
        export default { fetch(request, env, ctx) {
          const url = new URL(env.HYPERDRIVE.connectionString)
          url.searchParams.set('options', '-c search_path=${schema}')
          return worker.fetch(request, { ...env, HYPERDRIVE: { connectionString: url.href } }, ctx)
        }}` },
      { type: 'ESModule', path: join(out, 'worker.js') },
    ],
    compatibilityDate, compatibilityFlags: ['nodejs_compat'],
    hyperdrives: { HYPERDRIVE: url.href }, bindings: env,
  }))
  try {
    const created = await worker.dispatchFetch('http://localhost/api/recipes', { method: 'POST', headers, body: JSON.stringify(body) })
    expect(created.status, await created.text()).toBe(201)
    const listed = await worker.dispatchFetch('http://localhost/api/recipes', { headers })
    expect((await listed.json())._embedded.recipes).toMatchObject([body])
  } finally { await worker.dispose() }

  url.searchParams.set('options', '-c search_path=' + schema)
  const { createApp } = await import(join(dir, 'src/app.ts'))
  const { closeDb, openDb } = await import(join(dir, 'src/kit/index.ts'))
  const db = await openDb(url.href)
  try {
    const app = await createApp({ db, env, address: 'socket' })
    const response = await app.request('/api/recipes', { headers })
    expect((await response.json())._embedded.recipes).toMatchObject([body])
  } finally { await closeDb(db) }
})
