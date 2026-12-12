import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'

const kit = join(import.meta.dirname, '..')
// Keep Git's repository variables and user configuration out of the fixture, including during a pre-push hook.
const options = (cwd) => ({ cwd, env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8' })
const run = (cwd, script, ...args) => spawnSync(process.execPath, [script, ...args], options(cwd))
const guide = '# Upgrading\n\n## core\n\n### Unreleased (after 1.9.0): rollout\n\n- Update the manifest.\n\n```md\n### Unreleased (after 1.8.0)\n```\n'

/** An isolated release branch with a tagged predecessor and the files release-please would update. */
const release = () => {
  const generated = join(import.meta.dirname, '.generated')
  mkdirSync(generated, { recursive: true })
  const root = mkdtempSync(join(generated, 'upgrade-notes-'))
  onTestFinished(() => rmSync(root, { force: true, recursive: true }))
  const read = (file) => readFileSync(join(root, file), 'utf8')
  const write = (file, text) => writeFileSync(join(root, file), text)
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', ...args], options(root))
  const commit = (body) => git('commit', '--allow-empty', '-m', 'feat: update a part', '-m', body)
  git('init', '--quiet')
  commit('Upgrade: core: Already shipped.')
  git('tag', 'v1.9.0')
  mkdirSync(join(root, 'docs'))
  write('docs/upgrading.md', guide)
  write('package.json', JSON.stringify({ ...JSON.parse(readFileSync(join(kit, 'package.json'), 'utf8')), version: '1.10.0' }))
  write('CHANGELOG.md', '# Changelog\n\n## [1.10.0](https://github.com/escalay/api-kit/compare/v1.9.0...v1.10.0) (2026-12-01)\n')
  for (const file of ['registry.json', 'cli.mjs']) copyFileSync(join(kit, file), join(root, file))
  symlinkSync(join(kit, 'src'), join(root, 'src'), 'dir')
  const prepare = (...args) => run(root, join(kit, 'scripts/upgrade-notes.mjs'), ...args)
  mkdirSync(join(root, 'app'))
  const cli = (...args) => run(join(root, 'app'), join(root, 'cli.mjs'), ...args)
  return { root, read, write, commit, prepare, cli }
}

describe('published upgrade steps', () => {
  it('uses only Git trailers since the last tag and finalizes headings outside code fences', () => {
    const { root, read, write, commit, prepare } = release()
    commit('Upgrade: core: This line is in the body.\n\nAnother paragraph.')
    commit('Upgrade: db: Apply migrations.\nUpgrade: core: Use the new\n  request type.')
    commit('Upgrade: db: Apply migrations.\nUpgrade: core: Check the result.')
    expect(prepare('--check').status).toBe(1)
    expect(read('docs/upgrading.md')).toBe(guide)
    const result = prepare()
    expect(result.status, result.stderr).toBe(0)
    expect(read('docs/upgrading.md')).toBe(guide.replace('Unreleased (after 1.9.0)', '1.10.0'))
    const file = 'docs/upgrades/1.10.0.md'
    expect(read(file)).toBe('# Upgrade to 1.10.0\n\n## core\n\n- Use the new request type.\n- Check the result.\n\n## db\n\n- Apply migrations.\n')
    const [packed] = JSON.parse(execFileSync('npm', ['pack', '--offline', '--no-update-notifier', '--ignore-scripts', '--dry-run', '--json'], options(root)))
    expect(packed.files.map(({ path }) => path)).toEqual(expect.arrayContaining([file, 'docs/upgrading.md', 'cli.mjs']))
    expect(prepare('--check').status).toBe(0)
    expect(prepare().stdout).not.toContain('Updated')
    write(file, 'stale')
    expect(prepare('--check').stderr).toContain(file)
    expect(read(file)).toBe('stale')
  })

  it('finalizes the guide without creating an empty release file when there are no trailers', () => {
    const { root, read, prepare } = release()
    expect(prepare().status).toBe(0)
    expect(read('docs/upgrading.md')).toContain('### 1.10.0: rollout')
    expect(existsSync(join(root, 'docs/upgrades/1.10.0.md'))).toBe(false)
    expect(prepare('--check').status).toBe(0)
  })

  it('refuses missing history or an invalid part before changing either document', () => {
    const { root, read, write, commit, prepare } = release()
    commit('Upgrade: unknown: Update the app.')
    expect(prepare().stderr).toContain('unknown')
    write('CHANGELOG.md', read('CHANGELOG.md').replace('v1.9.0', 'v1.9.1'))
    expect(prepare().stderr).toContain('Missing v1.9.1')
    expect(read('docs/upgrading.md')).toBe(guide)
    expect(existsSync(join(root, 'docs/upgrades'))).toBe(false)
  })

  it('shows only installed parts and versions, with the original steps after an ordinary update', () => {
    const { read, write, commit, prepare, cli } = release()
    commit('Upgrade: core: Read the new header.\nUpgrade: search-client: Check matches.\nUpgrade: boards-client: Rebuild boards.\nUpgrade: oauth: Check consent.')
    expect(prepare().status).toBe(0)
    write('docs/upgrades/1.8.0.md', '## core\n\n- Already installed.\n')
    write('docs/upgrades/1.9.0.md', '# Upgrade to 1.9.0\n\n## core\n\n- Earlier step.\n')
    write('docs/upgrades/1.11.0.md', '## core\n\n- Future step.\n')
    const added = cli('add', 'core', 'search-client')
    expect(added.status, added.stderr).toBe(0)
    const lock = 'app/src/kit/kit.json'
    write(lock, JSON.stringify({ ...JSON.parse(read(lock)), version: '1.8.0' }))
    const steps = cli('upgrading').stdout
    for (const text of ['Update the manifest.', 'Read the new header.', 'Check matches.', 'Earlier step.']) expect(steps).toContain(text)
    for (const text of ['Already installed.', 'Future step.', 'Rebuild boards.', 'Check consent.', '# Upgrade to ']) expect(steps).not.toContain(text)
    expect(steps.indexOf('Read the new header.')).toBeLessThan(steps.indexOf('Earlier step.'))
    expect(cli('diff').stdout).toContain(steps)
    const patch = cli('diff', '--patch')
    expect(patch.stderr).toBe(steps)
    expect(patch.stdout).not.toContain('Read the new header.')
    expect(JSON.parse(cli('doctor', '--json').stdout).installedVersion).toBe('1.8.0')
    expect(cli('update').stdout).toContain(steps)
    expect(cli('update').stdout).not.toContain('Read the new header.')
    expect(cli('upgrading', '--from', '1.8.0').stdout).toBe(steps)
  })

  it('warns about fixes under local edits, keeps merge stdout clean and prints steps again on apply', () => {
    const { root, read, write, commit, prepare, cli } = release()
    const step = '**Fixed** response headers.'
    commit('Upgrade: core: ' + step)
    expect(prepare().status).toBe(0)
    const added = cli('add', 'core')
    expect(added.status, added.stderr).toBe(0)
    const file = 'core/hal.ts'
    const original = read('app/src/kit/' + file)
    const older = original.replace(/^.*\n/, '// older version\n')
    const lock = JSON.parse(read('app/src/kit/kit.json'))
    lock.files[file] = createHash('sha256').update(older).digest('hex')
    write('app/src/kit/kit.json', JSON.stringify({ ...lock, version: '1.9.0' }))
    mkdirSync(join(root, 'base/core'), { recursive: true })
    write('base/' + file, older)
    write('app/src/kit/' + file, older + '// local edit\n')
    expect(cli('upgrading').stdout).toContain('fix      core/hal.ts')
    const partial = cli('update')
    expect(partial.status).toBe(1)
    expect(partial.stdout).toContain(step)
    expect(JSON.parse(read('app/src/kit/kit.json')).version).toBe('1.9.0')
    const preview = cli('update', '--merge', '--base', '../base')
    expect(preview.status, preview.stderr).toBe(0)
    expect(preview.stderr).toContain(step)
    expect(preview.stdout).not.toContain(step)
    write('app/kit.patch', preview.stdout)
    const applied = cli('update', '--merge', '--apply', 'kit.patch')
    expect(applied.status, applied.stderr).toBe(0)
    expect(applied.stdout).toContain(step)
    expect(read('app/src/kit/' + file)).toBe(original + '// local edit\n')
    expect(JSON.parse(read('app/src/kit/kit.json')).version).toBe('1.10.0')
  })
})
