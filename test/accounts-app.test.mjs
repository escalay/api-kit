import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'

const root = join(import.meta.dirname, '..')
const run = (cwd, command, ...args) => {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8', env: { ...process.env, VITEST: undefined, NODE_ENV: 'test' } })
  expect(result.status, `${args.join(' ')}\n${(result.stdout + result.stderr).slice(-3000)}`).toBe(0)
  return result.stdout
}
const appWith = (...flags) => {
  const parent = join(root, 'test/.generated')
  mkdirSync(parent, { recursive: true })
  const folder = mkdtempSync(join(parent, 'accounts-'))
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }))
  const kit = (cwd, ...args) => run(cwd, process.execPath, join(root, 'cli.mjs'), ...args)
  kit(folder, 'init', 'studio', '--no-install', '--no-git', ...flags)
  const cwd = join(folder, 'studio')
  return {
    cwd,
    kit: (...args) => kit(cwd, ...args),
    bin: (name, ...args) => run(cwd, join(root, 'node_modules/.bin', name), ...args),
    edit: (file, from, to) => {
      const text = readFileSync(join(cwd, file), 'utf8')
      expect(text).toContain(from)
      writeFileSync(join(cwd, file), text.replace(from, to))
    },
  }
}

it('rejects generated column collisions without touching the feature list', () => {
  const app = appWith('--runtime', 'node')
  app.kit('add', 'accounts', '--wire', '--no-install')
  app.kit('feature', 'recipes', '--per-workspace')
  const index = join(app.cwd, 'src/features/index.ts')
  const before = readFileSync(index, 'utf8')
  for (const [field, ...args] of [['workspaceId', '--per-workspace'], ['createdBy', '--under', 'recipes'], ['recipeId', '--under', 'recipes']]) {
    const result = spawnSync(process.execPath, [join(root, 'cli.mjs'), 'feature', 'steps', '--fields', field + ':string', ...args], { cwd: app.cwd, encoding: 'utf8' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(field)
    expect(existsSync(join(app.cwd, 'src/features/steps'))).toBe(false)
    expect(readFileSync(index, 'utf8')).toBe(before)
  }
})

it('packages accounts in the SDK and CLI and supplies operator and feature playbooks', () => {
  const app = appWith('--runtime', 'node')
  app.kit('add', 'accounts', '--wire', '--no-install')
  app.kit('feature', 'recipes', '--per-workspace', '--toolset', 'kitchen')
  const guide = readFileSync(join(app.cwd, 'src/guide.gen.ts'), 'utf8')
  for (const name of ['list_users', 'list_audit', 'create_recipe', 'list_recipes']) expect(guide).toContain(name)
  app.kit('sdk')
  app.bin('tsx', 'scripts/openapi.ts')
  expect(readFileSync(join(app.cwd, 'sdk/cli/commands.json'), 'utf8')).toContain('list_users')
  expect(JSON.parse(readFileSync(join(app.cwd, 'sdk/openapi.json'), 'utf8')).paths).toHaveProperty('/api/account')
  writeFileSync(join(app.cwd, 'exercise.mjs'), readFileSync(join(root, 'test/fixtures/accounts-cli.mjs')))
  run(app.cwd, process.execPath, '--import', 'tsx', 'exercise.mjs')
}, 60_000)

it('gives an app users and features of their own that typecheck and pass their tests, on Node and Workers', () => {
  const app = appWith('--runtime', 'both')
  expect(spawnSync(process.execPath, [join(root, 'cli.mjs'), 'feature', 'recipes', '--per-workspace'], { cwd: app.cwd, encoding: 'utf8' }).stderr).toContain('kit add accounts --wire')
  // As the app is after its first `pnpm format`, which wraps the longest statements
  app.bin('oxfmt', '-c', '.oxfmtrc.json', 'src/app.ts', 'src/server.ts', 'src/worker.ts', 'test')
  app.kit('add', 'accounts', '--wire', '--no-install')
  expect(app.kit('add', 'accounts', '--wire', '--no-install')).toContain('Wired already')
  app.kit('feature', 'recipes', '--fields', 'title:string minutes:int? tags:string[]', '--per-workspace')
  // Inside a per-workspace feature it is one too, without being told
  app.kit('feature', 'steps', '--under', 'recipes', '--fields', 'text:text')
  app.kit('feature', 'drafts', '--per-workspace', '--no-remove')
  app.bin('tsx', 'scripts/migrations.ts')
  app.bin('tsc', '--noEmit')
  app.bin('vitest', 'run')
  // The same app with shared workspaces and terms: a word and a line, no other change
  app.edit('src/accounts.ts', "workspaces: 'personal'", "workspaces: 'shared',\n    terms: { version: '1', url: '/terms' }")
  app.bin('vitest', 'run', '--project', 'node')
}, 180_000)

it.each([[['sharing', 'accounts', 'people', 'setup']], [['people', 'setup', 'accounts', 'sharing']]])('wires beside %j, each keeping its own tags, OAuth hooks and tools', (order) => {
    const app = appWith('--runtime', 'node')
    for (const part of order) app.kit('add', part, '--wire', '--no-install', ...(part === 'sharing' ? ['--spaces', 'notes'] : []))
    const text = readFileSync(join(app.cwd, 'src/app.ts'), 'utf8')
    for (const one of ['...(sharing ? [SHARING_TAG] : [])', '...(accounts?.tags ?? [])', '...sharing.oauth', 'users: accounts.oauth', '...userTools()']) expect(text.split(one), one).toHaveLength(2)
    expect(text).toContain('session: sessionOf(db)')
    app.bin('tsc', '--noEmit')
    app.bin('vitest', 'run')
}, 120_000)

it('hands every setting to the containers Compose runs', () => {
  const app = appWith('--preset', 'app', '--runtime', 'both')
  app.kit('add', 'accounts', '--wire', '--no-install')
  const compose = readFileSync(join(app.cwd, 'compose.yaml'), 'utf8')
  expect(readFileSync(join(app.cwd, 'src/features/catalog.ts'), 'utf8')).toContain("'sign-up'")
  app.kit('add', 'events', '--wire', '--no-install')
  expect(app.kit('add', 'accounts', '--wire', '--no-install')).toContain('Wired already')
  expect(readFileSync(join(app.cwd, 'src/app.ts'), 'utf8')).toContain('audit.onEntry')
  for (const key of ['ACCOUNTS_SECRET', 'PUBLIC_ORIGIN', 'MAIL_KEY', 'MAIL_FROM', 'SIGN_UP', 'SIGN_UP_EMAILS', 'GOOGLE_CLIENT_ID', 'APPLE_BUNDLE_ID']) expect(compose.match(new RegExp(`^    ${key}:`, 'gm')), key).toHaveLength(1)
})
