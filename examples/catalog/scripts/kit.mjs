import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const root = new URL('../../../', import.meta.url)
const registry = JSON.parse(readFileSync(new URL('registry.json', root), 'utf8'))
const parts = registry.items.filter((part) => !part.meta?.root).map((part) => part.name)
const run = (...args) =>
  execFileSync(process.execPath, [fileURLToPath(new URL('cli.mjs', root)), ...args], { stdio: 'inherit' })

run('add', ...parts, '--web-dir', '../../web/kit')
run('diff')
