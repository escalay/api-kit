#!/usr/bin/env node
/** Prepare the release pull request's migration notes from the squash commits on main. */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const check = process.argv[2] === '--check'
const fail = (message) => {
  console.error(`upgrade-notes: ${message}`)
  process.exit(1)
}
if (process.argv.length > (check ? 3 : 2)) fail('Usage: node scripts/upgrade-notes.mjs [--check]')

const read = (file) => readFileSync(file, 'utf8')
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const { version } = JSON.parse(read('package.json'))
const [, target, previous, end] = /^## \[(\d+\.\d+\.\d+)\]\([^\n]*\/compare\/v(\d+\.\d+\.\d+)\.\.\.v(\d+\.\d+\.\d+)\)/m.exec(read('CHANGELOG.md')) ?? []
if (!target || target !== version || end !== version || target === previous)
  fail('Run this from the repository root after release-please updates package.json and CHANGELOG.md.')

const base = `v${previous}`
const tag = `v${version}`
if (!git('tag', '--merged', 'HEAD', '--list', base)) fail(`Missing ${base} in this branch's history. Fetch tags and full history from origin first.`)
const released = git('tag', '--list', tag)
if (released && !check) fail(`${tag} already exists. Prepare notes on the next release pull request.`)

const parts = JSON.parse(read('registry.json')).items.filter((item) => !item.meta?.root).map((item) => item.name)
const trailers = git('log', '--first-parent', '--reverse', '--format=%(trailers:key=Upgrade,unfold)', `refs/tags/${base}..${released ? 'refs/tags/' + tag : 'HEAD'}`)
const byPart = new Map()
for (const line of trailers.split('\n').filter(Boolean)) {
  const [, part, step] = /^Upgrade:\s*([\w-]+):\s+(.+)$/i.exec(line) ?? []
  if (!parts.includes(part) || !step?.trim()) fail(`Expected "Upgrade: <part>: <step>" with a part from kit list. Found "${line}".`)
  if (!byPart.has(part)) byPart.set(part, new Set())
  byPart.get(part).add(step.trim())
}

const guide = 'docs/upgrading.md'
const notes = join('docs/upgrades', version + '.md')
let fenced = false
const finalized = read(guide).split('\n').map((line) => {
  if (line.startsWith('```')) fenced = !fenced
  if (fenced) return line
  return line.replace(/^### Unreleased \(after (\d+\.\d+\.\d+)\)(?=: |$)/, (_, after) => {
    if (after !== previous) fail(`${guide} has an unreleased heading for ${after}. Expected ${previous}.`)
    return '### ' + version
  })
}).join('\n')
const outputs = new Map([[guide, finalized]])
if (byPart.size) {
  const sections = parts.filter((part) => byPart.has(part)).map((part) =>
    `## ${part}\n\n${[...byPart.get(part)].map((step) => '- ' + step).join('\n')}`)
  outputs.set(notes, `# Upgrade to ${version}\n\n${sections.join('\n\n')}\n`)
} else if (existsSync(notes)) fail(`${notes} exists but no Upgrade trailers were found. Check the release range before publishing.`)

for (const [file, text] of outputs) {
  if (existsSync(file) && read(file) === text) continue
  if (check) fail(`${file} is missing or stale. Run node scripts/upgrade-notes.mjs on the release branch.`)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
  console.log(`Updated ${file}`)
}
console.log(`${base} → ${tag}. Upgrade trailers for ${byPart.size} parts.`)
