import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'

const root = join(import.meta.dirname, '..')
const read = (dir, path) => readFileSync(join(dir, path), 'utf8')
const generate = (...args) => {
  const parent = join(root, 'test/.generated')
  mkdirSync(parent, { recursive: true })
  const cwd = mkdtempSync(join(parent, 'deployment-'))
  const result = spawnSync(process.execPath, [join(root, 'cli.mjs'), 'init', 'catalog', '--no-install', '--no-git', ...args], { cwd, encoding: 'utf8' })
  expect(result.status, result.stderr).toBe(0)
  return join(cwd, 'catalog')
}

const workflow = (name) => read(root, 'templates/app/github/workflows/' + name + '.yml')
const step = (name, title) => {
  const body = workflow(name).split('      - name: ' + title + '\n')[1].split('\n      - ')[0]
  return body.split('        run: |\n')[1].replace(/^          /gm, '')
}

const environment = JSON.stringify({
  deployment_branch_policy: { custom_branch_policies: true },
  protection_rules: [{ type: 'required_reviewers', prevent_self_review: true, reviewers: [{ type: 'User' }] }],
})
const fakes = `
  gh() {
    case "$2" in
      */environments/*) echo "$ENVIRONMENT" ;;
      */branches/*) echo "$BRANCH" ;;
      */matching-refs/*) echo "$TAGS" ;;
      create) echo "gh $*" ;;
      *) return 1 ;;
    esac
  }
  curl() { echo "$HEALTH"; }
  sleep() { :; }
  git() { echo "source"; }
  docker() {
    case "$1" in
      login|build) cat >/dev/null ;;
    esac
    echo "docker $*" >&2
  }
`
const run = (cwd, script, env = {}) => spawnSync('bash', ['-eo', 'pipefail', '-c', fakes + '\n' + script], {
  cwd,
  encoding: 'utf8',
  env: {
    PATH: process.env.PATH, HOME: cwd, RUNNER_TEMP: cwd, GITHUB_OUTPUT: join(cwd, 'output'), GITHUB_STEP_SUMMARY: join(cwd, 'summary'),
    GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF_TYPE: 'branch', GITHUB_REF_PROTECTED: 'true', GITHUB_REF_NAME: 'main',
    DEFAULT_BRANCH: 'main', GITHUB_SHA: 'abc', TARGET: 'staging', DEPLOY_ENVIRONMENT: 'staging', GITHUB_REPOSITORY: 'Owner/App',
    ENVIRONMENT: environment, BRANCH: '{"protected":true,"commit":{"sha":"abc"}}', TAGS: '[]',
    VERSION: '0.1.0', HEALTH: '{"status":"ok","version":"0.1.0"}', ...env,
  },
})

it.each(['app-release', 'image-release', 'deploy'])('%s only publishes checked commits on the protected default branch after review', (name) => {
  const cwd = generate()
  const file = workflow(name)
  expect(read(cwd, '.github/workflows/' + name + '.yml')).toBe(file)
  for (const trigger of ['workflow_dispatch', 'workflow_call']) {
    expect(file).toMatch(new RegExp(trigger + ':[\\s\\S]*?environment:[\\s\\S]*?default: staging'))
  }
  const [check, publish] = file.split('\n  publish:')
  expect(check).toContain('pnpm gate')
  expect(check).not.toMatch(/: write|secrets\.|github\.token/)
  expect(publish).toContain('needs: check')
  expect(publish).toContain('environment: $' + '{{ inputs.environment }}')
  for (const [, ref] of file.matchAll(/uses: (\S+)/g)) expect(ref).toMatch(/^actions\/[\w-]+@[0-9a-f]{40}$/)
  const request = step(name, 'Check the deployment request')
  expect(run(cwd, request).status).toBe(0)
  for (const bad of [{ GITHUB_EVENT_NAME: 'push' }, { GITHUB_REF_TYPE: 'tag' }, { GITHUB_REF_PROTECTED: 'false' }, { GITHUB_REF_NAME: 'feature' }, { TARGET: 'other' }])
    expect(run(cwd, request, bad).status).toBe(1)
  const approved = step(name, 'Verify the approved environment and commit')
  expect(run(cwd, approved).status).toBe(0)
  for (const bad of [{ DEPLOY_ENVIRONMENT: '' }, { TARGET: 'production' }, { ENVIRONMENT: '{}' }, { ENVIRONMENT: environment.replace('"prevent_self_review":true', '"prevent_self_review":false') }, { BRANCH: '{"protected":true,"commit":{"sha":"new"}}' }])
    expect(run(cwd, approved, bad).status).toBe(1)
})

it('rejects absent runtimes and mismatched versions before approval', () => {
  const node = generate('--runtime', 'node')
  const worker = generate('--runtime', 'cloudflare', '--database', 'postgres')
  const image = step('image-release', 'Check the app')
  const deploy = step('deploy', 'Check the app')
  expect(run(node, image).status).toBe(0)
  expect(run(node, deploy).stdout).toContain('Cloudflare runtime')
  expect(run(worker, image).stdout).toContain('Node runtime')
  expect(run(worker, deploy).status).toBe(0)
  expect(read(worker, 'output')).toContain('postgres=true')
  writeFileSync(join(worker, 'scripts/migrations.ts'), '// old migrations')
  expect(run(worker, deploy).stdout).toContain('Upgrade scripts/migrations.ts')
  writeFileSync(join(node, 'package.json'), '{"version":"1.0.0"}')
  expect(run(node, step('app-release', 'Check the app')).status).toBe(1)
})

it('isolates the staging Worker, gates deploys on D1 and detects stale health responses', () => {
  const cwd = generate('--preset', 'app')
  const settings = { TOKEN_SET: 'true', CLOUDFLARE_ACCOUNT_ID: 'account', D1_DB_ID: 'id', PUBLIC_HOST: 'app.example.com' }
  const check = step('deploy', 'Check Cloudflare settings')
  for (const bad of [{ TOKEN_SET: 'false' }, { CLOUDFLARE_ACCOUNT_ID: '' }, { D1_DB_ID: '' }, { POSTGRES: 'true' }, { PUBLIC_HOST: 'bad/path' }])
    expect(run(cwd, check, { ...settings, ...bad }).status).toBe(1)
  expect(run(cwd, check, { ...settings, TARGET: 'production' }).status).toBe(0)
  expect(read(cwd, 'wrangler.jsonc')).toContain('"name": "catalog"')
  expect(run(cwd, check, settings).status).toBe(0)
  expect(read(cwd, 'wrangler.jsonc')).toContain('"name": "catalog-staging"')
  const deploy = (fail) => spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', `
    import child from 'node:child_process'
    import { syncBuiltinESMExports } from 'node:module'
    child.execFileSync = (_, args) => {
      if (process.env.FAIL && args.includes('d1')) throw new Error('D1 refused')
      return ''
    }
    syncBuiltinESMExports()
    await import('./scripts/deploy-env.ts')
  `], { cwd, encoding: 'utf8', env: { ...settings, PATH: '', FAIL: fail } })
  const blocked = deploy('yes')
  expect(blocked.stderr).toContain('D1 refused')
  expect(blocked.stdout).not.toContain('wrangler deploy')
  const ok = deploy('')
  expect(ok.status, ok.stderr).toBe(0)
  expect(ok.stdout).toMatch(/d1 migrations apply DB --remote[\s\S]+wrangler deploy/)
  const smoke = step('deploy', 'Verify the deployed version')
  expect(run(cwd, smoke, settings).status).toBe(0)
  expect(run(cwd, smoke, { ...settings, HEALTH: '{"status":"ok","version":"old"}' }).status).toBe(1)
})

it('uses the feature and kit migration sets for PostgreSQL, closes the pool on error and leaves D1 files alone', () => {
  const cwd = generate('--database', 'postgres')
  writeFileSync(join(cwd, 'migrations/existing.sql'), '-- keep this step')
  const script = workflow('deploy')
  expect(script).toMatch(/if: needs\.check\.outputs\.postgres == 'true'[\s\S]+pnpm run migrations --apply-postgres[\s\S]+pnpm run deploy:env/)
  writeFileSync(join(cwd, 'src/kit/index.ts'), `
    export const GUARD_MIGRATIONS = ['guards']
    export const OAUTH_MIGRATIONS = ['oauth']
    export const openDb = async () => ({})
    export const closeDb = async () => console.log('closed')
    export const migrate = async (_, name, steps) => {
      console.log(name, steps[0])
      if (process.env.FAIL === name) throw new Error('migration failed')
    }
  `)
  writeFileSync(join(cwd, 'src/features/index.ts'), "export const FEATURES = [{ name: 'notes', migrations: ['feature'] }]")
  const migrate = (env, ...args) => spawnSync(process.execPath, ['--import', 'tsx', 'scripts/migrations.ts', '--apply-postgres', ...args], {
    cwd, encoding: 'utf8', env: { PATH: '', DATABASE_URL: 'postgres://fixture.invalid/catalog', ...env },
  })
  expect(migrate({ DATABASE_URL: 'file:catalog.sqlite' }).stderr).toContain('Set DATABASE_URL')
  expect(migrate({}, '--check').status).toBe(1)
  const ok = migrate({})
  expect(ok.status, ok.stderr).toBe(0)
  expect(ok.stdout.trim().split('\n')).toEqual(['oauth oauth', 'guards guards', 'notes feature', 'closed'])
  const failed = migrate({ FAIL: 'guards' })
  expect(failed.status).toBe(1)
  expect(failed.stdout.trim().split('\n')).toEqual(['oauth oauth', 'guards guards', 'closed'])
  expect(readdirSync(join(cwd, 'migrations'))).toEqual(['existing.sql'])
  expect(read(cwd, 'migrations/existing.sql')).toBe('-- keep this step')
})

it('marks staging releases as prereleases and refuses to reuse a tag', () => {
  const cwd = generate()
  const release = step('app-release', 'Publish the checked version')
  expect(run(cwd, release).stdout).toMatch(/release create v0\.1\.0-staging\.abc .*--target abc .*--prerelease/)
  const production = run(cwd, release, { TARGET: 'production' })
  expect(production.stdout).toContain('release create v0.1.0 --repo Owner/App --target abc')
  expect(production.stdout).not.toContain('--prerelease')
  const duplicate = run(cwd, release, { TARGET: 'production', TAGS: '[{"ref":"refs/tags/v0.1.0"}]' })
  expect(duplicate.status).toBe(1)
  expect(duplicate.stdout).not.toContain('release create')
})

it('smokes the image without a login and publishes the tested artifact under the environment and commit', () => {
  const cwd = generate('--runtime', 'node', '--database', 'postgres')
  const build = step('image-release', 'Build and verify the image')
  const failed = run(cwd, build, { HEALTH: '{"status":"unhealthy"}' })
  expect(failed.status).toBe(1)
  expect(failed.stderr).not.toMatch(/docker save|docker login/)
  const built = run(cwd, build)
  expect(built.status, built.stderr).toBe(0)
  expect(built.stderr).toMatch(/docker build[\s\S]+pg_isready[\s\S]+docker save app:checked/)
  const publish = run(cwd, step('image-release', 'Publish to GHCR'))
  expect(publish.status, publish.stderr).toBe(0)
  expect(publish.stderr).toMatch(/docker login ghcr.io[\s\S]+docker push ghcr.io\/owner\/app:staging-abc/)
  expect(read(cwd, 'summary')).toContain('ghcr.io/owner/app:staging-abc')
})
