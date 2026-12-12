#!/usr/bin/env node
/**
 * Makes one app per preset with `create-escalay` in the OS temp folder (which installs it) and runs its own CI's checks:
 * typecheck, lint, format check and tests for both, and for `api` a client made with `kit sdk` and its command line, built and run. For the `app` preset also the build (its files must land under /app/assets/, the one prefix
 * the Worker leaves to files, its brand's at the root), a dry-run deploy, and that a formatted app still takes a new feature and passes. The
 * `api` starter's brand is rendered with `kit brand` (its PNGs then served on Node and in workerd); the `app` starter
 * keeps the SVG-only brand a new app starts with, as the canaries and the release smoke test do. An `api` app also takes
 * people, setup, boards, sharing, keys, telemetry and A2A with `add --wire`, formatted, and passes its gate.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const create = fileURLToPath(new URL('../packages/create-escalay/index.mjs', import.meta.url))
const parent = mkdtempSync(join(tmpdir(), 'starter-'))
const run = (command, args, cwd) => {
  console.log(`$ ${command} ${args.join(' ')}`)
  const { status } = spawnSync(command, args, { cwd, stdio: 'inherit' })
  if (status !== 0) process.exit(status ?? 1)
}
// A release PR installs its unpublished pin from the tarball this checkout would publish.
run('pnpm', ['pack', '--pack-destination', parent], fileURLToPath(new URL('..', import.meta.url)))
const archive = readdirSync(parent).find((file) => file.endsWith('.tgz'))
process.env.pnpm_config_overrides = JSON.stringify({ '@escalay/kit': 'file:' + join(parent, archive) })
const kit = (app, ...args) => run('pnpm', ['exec', 'kit', ...args], app)
const RESVG = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).devDependencies['@resvg/resvg-js']
const check = (name, preset, more = [], { brand = false } = {}) => {
  const app = join(parent, name)
  // init installs, formats and writes migrations/ itself
  run(process.execPath, [create, name, '--preset', preset, '--yes'], parent)
  // The product's own words where the starter left its text (doctor fails on that), then what init's Brand line says:
  // the renderer, then the PNGs into src/brand.gen.ts
  if (brand) {
    const write = (path, from, to) => writeFileSync(join(app, path), readFileSync(join(app, path), 'utf8').replace(from, to))
    write(`guide/skills/${name}/SKILL.md`, /Replace this line with[^"\n]*/, 'For its notes: making, reading and changing them.')
    write('brand/brand.ts', /, an agent-ready API\./, ': notes, kept for your agents.')
    run('pnpm', ['guide'], app)
    run('pnpm', ['add', '-D', `@resvg/resvg-js@${RESVG}`], app)
    kit(app, 'brand')
  }
  // With no format or migrations run by hand: what the app's CI and its pre-push hook run, `pnpm gate`
  for (const args of [['gate'], ...more]) run('pnpm', args, app)
  const lock = join(app, 'src/kit/kit.json')
  const before = readFileSync(lock, 'utf8')
  run('pnpm', ['run', 'kit:update'], app)
  assert.equal(readFileSync(lock, 'utf8'), before, 'The pinned CLI changed its own fresh copy')
  // A feature that names Cloudflare is refused by lint; the same import in a binding is allowed
  const probe = (path) => join(app, path)
  writeFileSync(probe('src/features/provider-probe.ts'), "import { env } from 'cloudflare:workers'\nexport const probe = env\n")
  const refused = spawnSync('pnpm', ['lint'], { cwd: app, encoding: 'utf8' })
  rmSync(probe('src/features/provider-probe.ts'))
  // The file is named whatever the reporter (on GitHub Actions oxlint writes annotations without the rule's message)
  if (refused.status === 0 || !`${refused.stdout}${refused.stderr}`.includes('provider-probe.ts')) {
    console.error(`lint should refuse a feature that imports cloudflare:workers, but it said:\n${refused.stdout}${refused.stderr}`)
    process.exit(1)
  }
  mkdirSync(probe('src/bindings'), { recursive: true })
  writeFileSync(probe('src/bindings/provider-probe.ts'), "import { env } from 'cloudflare:workers'\nexport const probe = env\n")
  const allowed = spawnSync('pnpm', ['lint'], { cwd: app, encoding: 'utf8' })
  rmSync(probe('src/bindings'), { recursive: true })
  if (allowed.status !== 0) {
    console.error(`lint should allow cloudflare:workers inside src/bindings/, but it said:\n${allowed.stdout}${allowed.stderr}`)
    process.exit(1)
  }
  console.log(`${name}: lint refuses a feature that names Cloudflare, and allows it in src/bindings/`)
  // Ready for the Deploy to Cloudflare button as made
  kit(app, 'button', '--check')
  // A repository from the start, with git pointed at the hook by `pnpm install`
  const hooks = spawnSync('git', ['config', 'core.hooksPath'], { cwd: app, encoding: 'utf8' }).stdout.trim()
  if (hooks !== '.githooks') {
    console.error(`git should run .githooks/pre-push after install, but core.hooksPath is "${hooks}"`)
    process.exit(1)
  }
  return app
}
const api = check('starter-api', 'api', [], { brand: true })
// A typed client: made, generated, and every route covered from the start
kit(api, 'sdk')
for (const args of [['sdk:types'], ['typecheck'], ['lint'], ['test']]) run('pnpm', args, api)
// The command line as it is published: built into sdk/dist/cli, then run by node with the packaged commands
run('pnpm', ['--dir', 'sdk', 'exec', 'tsc', '-p', 'cli/tsconfig.json'], api)
// The kit's copy and the app's command names, both clean
run('pnpm', ['run', 'kit:doctor'], api)
run(process.execPath, ['sdk/dist/cli/bin.js', 'note', 'list', '--help'], api)
// people, setup, boards, sharing, keys, telemetry and A2A wired with `add --wire` into an installed (so formatted) app, beside a feature made
// --under another (--wire installs people's dependency itself): its whole gate, then --wire again changes nothing
const wired = join(parent, 'starter-wired')
run(process.execPath, [create, 'starter-wired', '--preset', 'api', '--yes'], parent)
kit(wired, 'feature', 'recipes', '--fields', 'name:string status:enum(new|done)')
kit(wired, 'feature', 'shelves', '--singular', 'shelf', '--fields', 'name:string')
kit(wired, 'feature', 'tips', '--under', 'recipes', '--fields', 'text:string')
const wire = ['add', 'people', 'setup', 'boards', 'sharing', 'keys', 'telemetry', 'a2a', '--wire', '--items', 'recipes', '--spaces', 'shelves', '--skills', 'recipes']
kit(wired, ...wire)
for (const args of [['format'], ['migrations'], ['gate']]) run('pnpm', args, wired)
const again = spawnSync('pnpm', ['exec', 'kit', ...wire], { cwd: wired, encoding: 'utf8' })
if (again.status !== 0 || !again.stdout.includes('Wired already')) {
  console.error(`add --wire a second time should change nothing, but it said:\n${again.stdout}${again.stderr}`)
  process.exit(1)
}
kit(wired, 'button', '--check')
console.log('starter-wired: wired by add --wire, gate green, and a second --wire changed nothing')
const app = check('starter-app', 'app', [['exec', 'oxfmt', '--check', 'web', 'vite.config.ts', 'tsconfig.web.json', 'index.html'], ['exec', 'wrangler', 'deploy', '--dry-run', '--assets', '.cloudflare/output/v1/workers/default/assets']])
const built = [...readFileSync(join(app, '.cloudflare/output/v1/workers/default/assets/index.html'), 'utf8').matchAll(/(?:src|href)="(\/[^"]+)"/g)].map(([, path]) => path)
// The brand's files are the Worker's, at the root, never built (the dev server leaves them there with vite-ignore)
const BRAND_PATHS = ['/favicon.ico', '/icon.svg', '/icon-dark.svg', '/icon-192.png', '/icon-512.png', '/icon-dark-192.png', '/icon-dark-512.png', '/apple-touch-icon.png', '/og.png', '/site.webmanifest']
const stray = built.filter((path) => !BRAND_PATHS.includes(path) && (!path.startsWith('/app/assets/') || !existsSync(join(app, '.cloudflare/output/v1/workers/default/assets', path))))
if (!built.some((path) => path.startsWith('/app/assets/')) || stray.length) {
  console.error(`the built page must load its files from /app/assets/: ${JSON.stringify(stray.length ? stray : 'no files')}`)
  process.exit(1)
}
// Generated code is written in the kit's long-line style: the first format rewrites it, and the app must still take a feature
run('pnpm', ['format'], app)
kit(app, 'feature', 'things', '--switch')
for (const args of [['migrations'], ['typecheck'], ['lint'], ['test']]) run('pnpm', args, app)
rmSync(parent, { recursive: true, force: true })
