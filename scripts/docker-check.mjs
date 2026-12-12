#!/usr/bin/env node
/** Builds and boots the Node starter from the tarball users install. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'

const parent = mkdtempSync(join(tmpdir(), 'kit-container-'))
const run = (binary, args, cwd = parent) => execFileSync(binary, args, { cwd, stdio: 'inherit' })
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim()
run('pnpm', ['pack', '--pack-destination', parent], process.cwd())
const packages = readdirSync(parent).filter((file) => file.endsWith('.tgz'))
assert.equal(packages.length, 1)
run('tar', ['-xzf', packages[0]])
// Keep the generated version pin even on release PRs, before the package exists on npm.
const overrides = JSON.stringify({ '@escalay/kit': 'file:' + join(parent, packages[0]) })
process.env.pnpm_config_overrides = overrides
run(process.execPath, ['package/cli.mjs', 'init', 'box', '--runtime', 'node', '--no-git', '--yes'])
run('pnpm', ['exec', 'kit', 'add', '--wire', '--all'], join(parent, 'box'))
// Frozen installs check overrides, but --prod never needs this development tarball inside the image.
appendFileSync(join(parent, 'box/pnpm-workspace.yaml'), '\noverrides: ' + overrides + '\n')
const image = 'api-kit-starter:test'
run('docker', ['build', '-t', image, '.'], join(parent, 'box'))
const id = docker('run', '-d', '--label', 'project=api-kit-test', '-p', '127.0.0.1::80', image)
try {
  const address = docker('port', id, '80/tcp')
  const origin = `http://${address}`
  const deadline = Date.now() + 60_000
  for (;;) {
    const response = await fetch(origin + '/api/health', { signal: AbortSignal.timeout(2000) }).catch(() => null)
    if (response?.ok && (await response.json()).status === 'ok') break
    if (Date.now() >= deadline || docker('inspect', '-f', '{{.State.Running}}', id) !== 'true') throw new Error('Node starter did not become healthy')
    await wait(500)
  }
  for (const path of ['/docs', '/openapi.json', '/llms.txt', '/mcp/server-card']) assert.equal((await fetch(origin + path)).status, 200, path)
  const spec = await (await fetch(origin + '/openapi.json')).json()
  for (const path of ['/api/notes', '/api/search', '/api/v1/events', '/api/v1/webhooks', '/api/boards']) {
    assert.ok(spec.paths[path]?.get, path)
    assert.equal((await fetch(origin + path)).status, 401, path)
  }
  assert.match(await (await fetch(origin + '/')).text(), /<h1>Box<\/h1>/)
  assert.equal((await fetch(origin + '/site.css')).status, 200)
  assert.equal((await fetch(origin + '/app/')).status, 401)
  console.log('Packed Node starter passed health, discovery and access checks.')
} finally {
  docker('stop', id)
}
