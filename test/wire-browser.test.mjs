import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'

const root = join(import.meta.dirname, '..')
const run = (cwd, command, ...args) => {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8' })
  expect(result.status, result.stdout + result.stderr).toBe(0)
  return result.stdout
}

const appWith = (...parts) => {
  const scratch = join(root, 'test/.generated')
  mkdirSync(scratch, { recursive: true })
  const folder = mkdtempSync(join(scratch, 'wire-browser-'))
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }))
  const app = join(folder, 'desk')
  const cli = (cwd, ...args) => run(cwd, process.execPath, join(root, 'cli.mjs'), ...args)
  cli(folder, 'init', 'desk', '--preset', 'app', '--no-install', '--no-git')
  const add = (...args) => cli(app, 'add', ...args, '--wire', '--no-install')
  const read = (file) => readFileSync(join(app, file), 'utf8')
  return { app, read, add, wire: () => add(...parts) }
}

it('mounts each requested block and connects clients and hooks to the generated API', () => {
  const { app, read, wire } = appWith('sharing-ui', 'switches-ui', 'vector-search-ui', 'boards-react', 'accounts-ui', 'accounts-expo', '--items', 'notes', '--spaces', 'notes')
  run(app, process.execPath, join(root, 'cli.mjs'), 'feature', 'digest', '--switch')
  wire()
  const records = JSON.parse(read('src/kit/kit.json'))
  const panel = read('web/panels/account.tsx')
  for (const binding of ['accounts.options()', 'WorkspacePanel', 'UsersPanel', 'providers=']) expect(panel.replace(/\s/g, '')).toContain(binding)
  const registry = JSON.parse(readFileSync(join(root, 'registry.json'), 'utf8'))
  const web = registry.items.filter(({ meta }) => meta?.web).map(({ name }) => name)
  expect(records.modules).toEqual(expect.arrayContaining(web))
  expect(records.webDir).toBe('../../web/kit')
  const sources = readdirSync(join(app, 'web'), { recursive: true }).filter((file) => /\.tsx?$/.test(file) && !file.startsWith('kit/')).map((file) => 'web/' + file)
  run(app, join(root, 'node_modules/.bin/oxfmt'), '-c', '.oxfmtrc.json', ...sources)
  const before = sources.map(read)
  expect(wire()).toContain('Wired already')
  expect(sources.map(read)).toEqual(before)
  run(app, join(root, 'node_modules/.bin/tsc'), '--noEmit', '-p', 'tsconfig.web.json')
  copyFileSync(join(root, 'test/fixtures/wired-browser.tsx'), join(app, 'web/wiring.test.tsx'))
  run(app, join(root, 'node_modules/.bin/vitest'), 'run', '--root', '.', '--project', 'web', 'web/wiring.test.tsx')
}, 60_000)

it('keeps existing components and never installs a panel for headless parts', () => {
  const { app, read, add, wire } = appWith('boards-react', '--items', 'notes')
  const home = read('web/routes/index.tsx')
  wire()
  expect(read('web/routes/index.tsx')).toBe(home)
  expect(readdirSync(join(app, 'web'))).not.toContain('components')
  const component = 'web/components/ui/button.tsx'
  mkdirSync(join(app, 'web/components/ui'), { recursive: true })
  const custom = 'export const Button = () => <button>Mine</button>\n'
  writeFileSync(join(app, component), custom)
  add('switches-ui')
  expect(read(component)).toBe(custom)
  expect(read('web/components/ui/switch.tsx')).toContain('role="switch"')
  expect(read('web/routes/index.tsx')).toContain('SwitchesPanel')
})
