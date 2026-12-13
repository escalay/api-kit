import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const kit = join(import.meta.dirname, '..')
const app = () => mkdtempSync(join(tmpdir(), 'kit-safety-'))
const cli = (cwd, ...args) => spawnSync(process.execPath, [join(kit, 'cli.mjs'), ...args], { cwd, encoding: 'utf8' })
const read = (root, path) => readFileSync(join(root, path), 'utf8')
const write = (root, file, text) => {
  mkdirSync(join(root, file, '..'), { recursive: true })
  writeFileSync(join(root, file), text)
}
const hash = (text) => createHash('sha256').update(text).digest('hex')
const snapshot = (root) => Object.fromEntries(readdirSync(root, { recursive: true }).filter((p) => statSync(join(root, p)).isFile()).map((p) => [p, hash(read(root, p))]))
const lock = (root) => JSON.parse(read(root, 'src/kit/kit.json'))
const record = (root, changes) => write(root, 'src/kit/kit.json', JSON.stringify({ ...lock(root), ...changes }))

it('keeps the portable Dockerfile on a scaffold refresh and protects customization', () => {
  const parent = app()
  expect(cli(parent, 'init', 'studio', '--preset', 'app', '--runtime', 'both', '--no-git', '--no-install').status).toBe(0)
  const root = join(parent, 'studio')
  const dockerfile = read(root, 'Dockerfile')
  expect(dockerfile).toContain('.cloudflare/output/v1/workers/default/assets')
  expect(cli(root, 'update', '--scaffold').status).toBe(0)
  expect(read(root, 'Dockerfile')).toBe(dockerfile)
  write(root, 'Dockerfile', dockerfile + '# local\n')
  expect(cli(root, 'update', '--scaffold').status).toBe(0)
  expect(read(root, 'Dockerfile')).toBe(dockerfile + '# local\n')
})

// Two changes in the kit, with a local edit either on the same line or well away from it.
const diverged = (conflict = false) => {
  const root = app()
  expect(cli(root, 'add', 'core').status).toBe(0)
  const base = app()
  const files = lock(root).files
  for (const file of ['core/api.ts', 'core/hal.ts']) {
    const original = read(root, 'src/kit/' + file).replace(/^.*\n/, '// prior version\n')
    files[file] = hash(original)
    write(base, file, original)
    const ours = conflict ? original.replace('// prior version', '// our version') : original + '// our addition\n'
    write(root, 'src/kit/' + file, file === 'core/api.ts' ? ours : original)
  }
  record(root, { files, version: '1.0.0' })
  return { root, base }
}

describe('diagnosis and upgrade safety', () => {
  it('prints only JSON on success and failure, without silently adopting or keeping files', () => {
    const root = app()
    const empty = cli(root, 'doctor', '--json')
    expect(empty.status).toBe(1)
    expect(JSON.parse(empty.stdout)).toMatchObject({ installedVersion: null, targetVersion: expect.any(String), files: [], findings: [expect.stringContaining('no record')] })
    expect(existsSync(join(root, 'src'))).toBe(false)
    const dir = 'packages/api/src/kit'
    const diagnosis = () => cli(root, 'doctor', '--dir', dir, '--json')
    expect(cli(root, 'add', 'core', 'boards-client', '--dir', dir, '--web-dir', '../../browser/kit').status).toBe(0)
    const clean = diagnosis()
    expect(clean.status).toBe(0)
    const state = JSON.parse(clean.stdout)
    expect(state.installedVersion).toBe(state.targetVersion)
    expect(state.findings).toEqual([])
    expect(state.files).toContainEqual(expect.objectContaining({ file: '@web/browser/boards-client.ts', state: 'unchanged' }))
    write(root, dir + '/core/kv.ts', '// edited\n')
    const before = snapshot(root)
    expect(cli(root, 'doctor', '--json', '--dir', dir, '--keep', 'core/kv.ts').status).toBe(1)
    expect(diagnosis().status).toBe(1)
    expect(snapshot(root)).toEqual(before)
    expect(cli(root, 'doctor', '--dir', dir, '--keep', 'core/kv.ts').status).toBe(0)
    expect(JSON.parse(diagnosis().stdout).files).toContainEqual(expect.objectContaining({ file: 'core/kv.ts', kept: true }))
  })

  it('distinguishes a new path from an existing, untracked app file in both directories', () => {
    const root = app()
    expect(cli(root, 'add', 'core', '--web-dir', '../../web/kit').status).toBe(0)
    for (const [part, path] of [['pagination', 'src/kit/pagination/index.ts'], ['boards-client', 'web/kit/browser/boards-client.ts']]) {
      write(root, path, '// mine\n')
      const before = snapshot(root)
      const trial = cli(root, 'update', part)
      expect(trial.status).toBe(1)
      expect(trial.stderr).toContain('untracked')
      expect(snapshot(root)).toEqual(before)
    }
    expect(cli(root, 'update', 'pagination', '--force').status).toBe(0)
    expect(read(root, 'src/kit/pagination/index.ts')).toEqual(read(kit, 'src/pagination/index.ts'))
  })

  it('still returns a readable report when the copy is incomplete or from a newer kit', () => {
    const root = app()
    for (const data of ['{', JSON.stringify({ modules: ['new-part'], files: {} }), JSON.stringify({ modules: ['core'], files: { '../outside': 'bad path' } })]) {
      write(root, 'src/kit/kit.json', data)
      const report = cli(root, 'doctor', '--json')
      expect(report.status).toBe(1)
      expect(JSON.parse(report.stdout).findings[0]).toContain('kit.json')
      expect(read(root, 'src/kit/kit.json')).toBe(data)
    }
  })

  it('preserves the base when adding another part, including a partial update', () => {
    const { root } = diverged()
    const old = lock(root)
    expect(cli(root, 'add', 'pagination').status).toBe(0)
    const mixed = lock(root)
    expect(mixed.version).toBe(old.version)
    expect(mixed.files['core/api.ts']).toBe(old.files['core/api.ts'])
    expect(mixed.files['core/hal.ts']).not.toBe(old.files['core/hal.ts'])
    expect(mixed.fileVersions['core/hal.ts']).toBe(JSON.parse(read(kit, 'package.json')).version)
    expect(cli(root, 'diff').stdout).toMatch(/both changed\s+core\/api.ts/)
    expect(cli(root, 'update').status).toBe(1)
    expect(lock(root).fileVersions).toEqual(mixed.fileVersions)
  })

  it('previews all changes without writing and applies a clean merge once, retaining the edit', () => {
    const { root, base } = diverged()
    const before = snapshot(root)
    const preview = cli(root, 'update', '--merge', 'core', '--base', base)
    expect(preview.stderr).toMatch(/^Upgrade notes for core after kit 1\.0\.0/)
    expect(preview.stderr).not.toMatch(/^(?:kit: |error\b)/m)
    expect(preview.stdout).not.toContain('Upgrade notes')
    expect(preview.status, preview.stderr).toBe(0)
    expect(preview.stdout).toContain('core/api.ts')
    expect(preview.stdout).toContain('core/hal.ts')
    expect(snapshot(root)).toEqual(before)
    const patch = join(base, 'preview.patch')
    writeFileSync(patch, preview.stdout.slice(0, -30))
    expect(cli(root, 'update', '--merge', 'core', '--apply', patch).status).toBe(1)
    expect(snapshot(root)).toEqual(before)
    writeFileSync(patch, preview.stdout)
    const applied = cli(root, 'update', '--merge', 'core', '--apply', patch)
    expect(applied.status, applied.stderr).toBe(0)
    expect(read(root, 'src/kit/core/api.ts')).toBe(read(kit, 'src/core/api.ts') + '// our addition\n')
    expect(read(root, 'src/kit/core/hal.ts')).toBe(read(kit, 'src/core/hal.ts'))
    expect(cli(root, 'doctor').status).toBe(0)
    expect(lock(root).kept['core/api.ts']).toBe(hash(read(root, 'src/kit/core/api.ts')))
    expect(lock(root).fileVersions).toBeUndefined()
    const after = snapshot(root)
    expect(cli(root, 'update', '--merge', '--apply', patch).status).toBe(1)
    const second = cli(root, 'update', '--merge')
    expect(second.status).toBe(0)
    writeFileSync(patch, second.stdout)
    expect(cli(root, 'update', '--merge', '--apply', patch).status).toBe(0)
    expect(snapshot(root)).toEqual(after)
  })

  it('requires the exact base and rechecks every input before applying a resolved patch', () => {
    const { root, base } = diverged(true)
    const before = snapshot(root)
    const wrong = cli(root, 'update', '--merge', '--base', join(kit, 'src'))
    expect(wrong.status).toBe(1)
    expect(wrong.stderr).toContain('core/api.ts')
    const preview = cli(root, 'update', '--merge', '--base', base)
    expect(preview.status).toBe(1)
    expect(preview.stdout, preview.stderr).toContain('<<<<<<<')
    const patch = join(base, 'resolve.patch')
    writeFileSync(patch, preview.stdout)
    const apply = () => cli(root, 'update', '--merge', '--apply', patch)
    expect(apply().status).toBe(1)
    expect(snapshot(root)).toEqual(before)
    const resolved = preview.stdout.replace(/^\+<<<<<<<.*?^\+>>>>>>>[^\n]*$/ms, '+// agreed change')
    writeFileSync(patch, resolved)
    const other = read(root, 'src/kit/core/kv.ts')
    write(root, 'src/kit/core/kv.ts', other + '// changed after preview\n')
    const newer = snapshot(root)
    expect(apply().status).toBe(1)
    expect(snapshot(root)).toEqual(newer)
    write(root, 'src/kit/core/kv.ts', other)
    const applied = apply()
    expect(applied.status, applied.stderr).toBe(0)
    expect(read(root, 'src/kit/core/api.ts')).toContain('// agreed change')
  })

  it('rejects unknown and incompatible flags before any write', () => {
    const { root } = diverged()
    const before = snapshot(root)
    for (const args of [['--merg'], ['--merge', '--force'], ['--scaffold', '--merge'], ['--scaffold', 'core'], ['--apply', 'a.patch'], ['--merge', '--apply'], ['--merge', 'invalid-part']]) {
      expect(cli(root, 'update', ...args).status, args.join(' ')).toBe(1)
    }
    expect(snapshot(root)).toEqual(before)
  })
})

describe('starter configuration ownership', () => {
  it('tracks generated files after init and only refreshes unchanged tracked files on request', () => {
    const parent = app()
    const made = cli(parent, 'init', 'box', '--no-install', '--no-git')
    expect(made.status, made.stderr).toBe(0)
    const root = join(parent, 'box')
    const initial = lock(root)
    const files = initial.scaffold.files
    const hook = '.githooks/pre-push'
    const ci = '.github/workflows/ci.yml'
    const workflows = ['app-release', 'image-release', 'deploy'].map((name) => '.github/workflows/' + name + '.yml')
    for (const file of [hook, ci, ...workflows, '.github/dependabot.yml', 'Dockerfile', 'AGENTS.md']) expect(files[file], file).toBe(hash(read(root, file)))
    const mode = statSync(join(root, hook)).mode
    for (const file of [hook, ci]) {
      write(root, file, 'prior generated file\n')
      files[file] = hash(read(root, file))
    }
    record(root, { scaffold: initial.scaffold })
    write(root, 'AGENTS.md', 'local guide\n')
    write(root, 'Dockerfile', 'local Dockerfile\n')
    const report = JSON.parse(cli(root, 'doctor', '--json').stdout)
    expect(report.scaffold).toContainEqual(expect.objectContaining({ file: hook, state: 'behind' }))
    expect(report.scaffold).toContainEqual(expect.objectContaining({ file: 'Dockerfile', state: 'edited' }))
    expect(cli(root, 'update').status).toBe(0)
    expect(read(root, hook)).toBe('prior generated file\n')
    write(root, 'src/kit/core/hal.ts', '// keep\n')
    const applied = cli(root, 'update', '--scaffold')
    expect(applied.status, applied.stderr).toBe(0)
    expect(applied.stdout).toContain('AGENTS.md')
    expect(read(root, hook)).toBe(read(kit, 'templates/app/githooks/pre-push'))
    expect(read(root, ci)).toBe(read(kit, 'templates/app/github/workflows/ci.yml'))
    expect(statSync(join(root, hook)).mode).toBe(mode)
    expect(read(root, 'AGENTS.md')).toBe('local guide\n')
    expect(read(root, 'Dockerfile')).toBe('local Dockerfile\n')
    expect(read(root, 'src/kit/core/hal.ts')).toBe('// keep\n')
    const after = snapshot(root)
    expect(cli(root, 'update', '--scaffold').status).toBe(0)
    expect(snapshot(root)).toEqual(after)
  })

  it('adopts proven matches in a nested older app and never follows a linked Dockerfile', () => {
    const root = app()
    const repo = (...args) => spawnSync('git', args, { cwd: root })
    expect(repo('init', '-q').status).toBe(0)
    const sub = join(root, 'apps/api')
    write(sub, 'package.json', '{}')
    write(sub, 'src/app.ts', '// app\n')
    const ci = '.github/workflows/ci.yml'
    write(root, ci, read(kit, 'templates/app/github/workflows/ci.yml'))
    write(root, 'AGENTS.md', 'local root guide\n')
    write(sub, 'AGENTS.md', 'local app guide\n')
    const target = join(root, 'mine')
    cpSync(join(kit, 'templates/app/Dockerfile'), target)
    symlinkSync(target, join(sub, 'Dockerfile'))
    expect(cli(sub, 'add', 'core').status).toBe(0)
    const applied = cli(root, 'update', '--dir', 'apps/api/src/kit', '--scaffold')
    expect(applied.status, applied.stderr).toBe(0)
    expect(lock(sub).scaffold.files[ci]).toBe(hash(read(root, ci)))
    expect(lock(sub).scaffold.files.Dockerfile).toBeUndefined()
    expect(lock(sub).scaffold.files['AGENTS.md']).toBeUndefined()
    expect(read(root, 'mine')).toBe(read(kit, 'templates/app/Dockerfile'))
    expect(read(root, 'AGENTS.md')).toBe('local root guide\n')
  })
})
