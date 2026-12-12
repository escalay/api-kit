import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

const source = join(import.meta.dirname, '..')
const read = (root, file) => readFileSync(join(root, file), 'utf8')
const version = JSON.parse(read(source, 'package.json')).version
const starter = (preset) => {
  const root = mkdtempSync(join(tmpdir(), 'kit-bump-'))
  execFileSync(process.execPath, [join(source, 'cli.mjs'), 'init', 'demo', '--preset', preset, '--no-git', '--no-install'], { cwd: root })
  return join(root, 'demo')
}

it.each(['api', 'app'])('pins the CLI to the copied %s starter and groups its upgrades separately', (preset) => {
  const root = starter(preset)
  const manifest = JSON.parse(read(root, 'package.json'))
  expect(manifest.devDependencies['@escalay/kit']).toBe(version)
  expect(JSON.parse(read(root, 'src/kit/kit.json')).version).toBe(version)
  expect(manifest.scripts['kit:doctor']).toBe('pnpm exec kit doctor --json')
  expect(manifest.scripts['kit:update']).toBe('pnpm exec kit update')
  for (const file of ['AGENTS.md', 'README.md', 'src/app.ts']) expect(read(root, file)).not.toContain('npx @escalay/kit')
  const groups = read(root, '.github/dependabot.yml')
  expect(groups).toContain("kit:\n        patterns: ['@escalay/kit']")
  expect(groups).toContain("dependencies:\n        exclude-patterns: ['@escalay/kit']")
  const checks = read(root, '.github/workflows/ci.yml').split('\n  test:')[0]
  expect(checks).toContain('permissions:\n  contents: read')
  expect(checks).toContain('persist-credentials: false')
  expect(checks).toContain('uses: actions/upload-artifact@')
  expect(checks).not.toMatch(/pull_request_target|github\.(actor|head_ref)|: write|secrets\.|git push/)
})

/** Run the generated steps with a local CLI in a disposable repository. */
it('gives a pin-only PR a reviewable patch, fails a passing rehearsal and accepts a committed copy', () => {
  const cwd = starter('app')
  const isolated = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')))
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd, env: { PATH: process.env.PATH, HOME: cwd } })
  const pin = (value) => {
    const manifest = JSON.parse(read(cwd, 'package.json'))
    manifest.devDependencies['@escalay/kit'] = value
    manifest.scripts.gate = 'echo gate-passed'
    writeFileSync(join(cwd, 'package.json'), JSON.stringify(manifest))
  }
  const commit = () => {
    git('add', '--', 'package.json', 'src/kit', 'web/kit')
    git('commit', '-qm', 'test: record the starter')
  }
  git('init', '-q')
  pin('1.46.1')
  // Two files absent in the previous release, on each side of the kit.
  renameSync(join(cwd, 'src/kit/core/kv.ts'), join(cwd, 'unused-kv.ts'))
  renameSync(join(cwd, 'web/kit/browser/switches-client.ts'), join(cwd, 'unused-switches.ts'))
  const lock = JSON.parse(read(cwd, 'src/kit/kit.json'))
  delete lock.files['core/kv.ts']
  delete lock.files['@web/browser/switches-client.ts']
  writeFileSync(join(cwd, 'src/kit/kit.json'), JSON.stringify({ ...lock, version: '1.46.1' }))
  commit()
  pin(version)
  commit()
  mkdirSync(join(cwd, 'node_modules/.bin'), { recursive: true })
  mkdirSync(join(cwd, 'node_modules/@escalay'))
  symlinkSync(source, join(cwd, 'node_modules/@escalay/kit'), 'dir')
  symlinkSync(join(source, 'cli.mjs'), join(cwd, 'node_modules/.bin/kit'))
  const ci = read(cwd, '.github/workflows/ci.yml')
  const step = (name) => {
    const script = ci.split('name: ' + name)[1].split('run: |\n')[1].match(/^(?: {10}.+\n)+/)[0]
    const dir = mkdtempSync(join(tmpdir(), 'kit-artifact-'))
    const env = { ...isolated, RUNNER_TEMP: dir, GITHUB_OUTPUT: join(dir, 'outputs') }
    const result = spawnSync('bash', ['-eo', 'pipefail', '-c', script], { cwd, env, encoding: 'utf8' })
    return { ...result, dir }
  }
  const rehearsal = () => step('Rehearse a kit upgrade')
  const result = rehearsal()
  expect(result.status, result.stderr).toBe(0)
  expect(read(result.dir, 'outputs')).toContain('patch=true')
  const patch = read(result.dir, 'kit.patch')
  expect(patch).toContain('diff --git a/src/kit/kit.json b/src/kit/kit.json')
  expect(patch).toContain('+++ b/src/kit/core/kv.ts')
  expect(patch).toContain('+++ b/web/kit/browser/switches-client.ts')
  expect(patch).not.toContain('unused-')
  git('apply', '--check', '--reverse', join(result.dir, 'kit.patch'))
  const gate = step('Test the proposed copy')
  expect(gate.stdout).toContain('gate-passed')
  expect(gate.status).toBe(1)
  // The PR base still pins the older version when a maintainer commits the copy.
  pin('1.46.1')
  commit()
  pin(version)
  commit()
  const reviewed = rehearsal()
  expect(reviewed.status, reviewed.stderr).toBe(0)
  expect(read(reviewed.dir, 'kit.patch')).toBe('')
  pin('^' + version)
  expect(rehearsal().status).toBe(1)
}, 30_000)
