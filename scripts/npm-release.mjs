/** Submit each tested archive once. Scheduled verification has no path to npm publish. */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const receipt = 'npm-release.json'
const blocked = 'Verification stopped'
const registry = 'https://registry.npmjs.org/'
const tagPattern = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const packagePattern = /^(?:@[a-z0-9_~-][a-z0-9._~-]*\/)?[a-z0-9_~-][a-z0-9._~-]*$/i
const hash = (bytes) => 'sha256:' + createHash('sha256').update(bytes).digest('hex')
const verificationWindow = 48 * 60 * 60_000
const isReceipt = (asset) =>
  asset.name === receipt && asset.state === 'uploaded' && asset.uploader?.login === 'github-actions[bot]'

function report(message) {
  console.log(message)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, message + '\n\n')
}

function validate(tag, packages) {
  if (!tagPattern.test(tag) || !Array.isArray(packages) || !packages.length) throw new Error('Invalid release manifest')
  const seen = new Set()
  for (const { name, version, file, digest } of packages) {
    if (
      typeof name !== 'string' ||
      !packagePattern.test(name) ||
      version !== tag.slice(1) ||
      file !== name.replace(/^@/, '').replace('/', '-') + '-' + version + '.tgz' ||
      !/^sha256:[a-f0-9]{64}$/.test(digest) ||
      seen.has(file)
    )
      throw new Error('Invalid or duplicate package in ' + tag)
    seen.add(file)
  }
}

function packed(directory) {
  return readFileSync(join(directory, 'order.txt'), 'utf8')
    .trim()
    .split('\n')
    .map((path) => {
      const { name, version } = JSON.parse(
        execFileSync('tar', ['-xOf', path, 'package/package.json'], { encoding: 'utf8' }),
      )
      return { name, version, file: basename(path), digest: hash(readFileSync(path)) }
    })
}

class Temporary extends Error {}

async function request(url, fetcher, metadata = false) {
  let response
  try {
    response = await fetcher(url, {
      ...(metadata && { headers: { accept: 'application/vnd.npm.install-v1+json' } }),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    })
  } catch {
    throw new Temporary('Could not reach npm')
  }
  if (response.ok) return response
  await response.body?.cancel()
  if (response.status === 404) return null
  if ([408, 429].includes(response.status) || response.status >= 500)
    throw new Temporary('Registry HTTP ' + response.status)
  throw new Error('Registry HTTP ' + response.status)
}

/** Only a valid package document can establish that a version is absent. @example await availability(pkg) */
export async function availability(pkg, fetcher = fetch) {
  const response = await request(registry + pkg.name.replace('/', '%2F'), fetcher, true)
  if (!response) throw new Temporary('Package document unavailable for ' + pkg.name)
  const doc = await response.json().catch(() => null)
  if (doc?.name !== pkg.name || typeof doc.versions !== 'object' || !doc.versions || Array.isArray(doc.versions))
    throw new Temporary('Invalid registry document for ' + pkg.name)
  const latest = 'v' + doc['dist-tags']?.latest
  if (!tagPattern.test(latest)) throw new Temporary('Missing stable latest tag for ' + pkg.name)
  if (!Object.hasOwn(doc.versions, pkg.version)) {
    if (older('v' + pkg.version, latest) || latest === 'v' + pkg.version) return 'pending'
    return 'absent'
  }
  const entry = doc.versions[pkg.version]
  if (entry?.version !== pkg.version || !entry.dist?.tarball)
    throw new Temporary('Incomplete version metadata for ' + pkg.name)
  const url = new URL(entry.dist.tarball)
  if (url.origin !== registry.slice(0, -1) || url.username || url.password)
    throw new Error('Untrusted tarball URL for ' + pkg.name)
  const archive = await request(url, fetcher)
  if (!archive) return 'pending'
  const digest = createHash('sha256')
  try {
    for await (const chunk of archive.body) digest.update(chunk)
  } catch {
    throw new Temporary('Interrupted download for ' + pkg.name)
  }
  if ('sha256:' + digest.digest('hex') !== pkg.digest)
    throw new Error('npm archive differs from the tested bytes for ' + pkg.name + '@' + pkg.version)
  return older(latest, 'v' + pkg.version) ? 'pending' : 'ready'
}

async function preflight(pkg, { fetch: fetcher, wait = sleep }) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await availability(pkg, fetcher)
    } catch (error) {
      if (!(error instanceof Temporary) || attempt === 2) throw error
      await wait(5000 * (attempt + 1))
    }
  }
}

function publish(file) {
  const env = { ...process.env }
  delete env.GH_TOKEN
  const result = spawnSync('npm', ['publish', file, '--access', 'public', '--provenance'], {
    env,
    encoding: 'utf8',
    timeout: 180_000,
    maxBuffer: 16 * 1024 * 1024,
  })
  process.stdout.write(result.stdout ?? '')
  process.stderr.write(result.stderr ?? '')
  if (result.error) throw result.error
  return result
}

/** A successful upload is durable even when the version isn't visible yet. @example await submit(manifest, host) */
export async function submit(manifest, host) {
  const { tag, packages, commit } = manifest
  validate(tag, packages)
  const release = await host.release(tag)
  if (release.tag_name !== tag || (await host.commit(tag)) !== commit)
    throw new Error('Expected a matching tag for ' + tag)
  if (!release.draft) {
    if (
      packages.every((pkg) =>
        release.assets.some((a) => a.name === pkg.file && a.digest === pkg.digest && a.state === 'uploaded'),
      )
    )
      return
    throw new Error('Refusing to change an existing release ' + tag)
  }
  const previous = release.assets.find((a) => a.name === receipt)
  if (previous && (!isReceipt(previous) || JSON.stringify(await host.read(previous)) !== JSON.stringify(manifest)))
    throw new Error('Unexpected release manifest for ' + tag)
  for (const pkg of packages) {
    const saved = release.assets.find((a) => a.name === pkg.file)
    if (saved) {
      if (saved.digest !== pkg.digest || saved.state !== 'uploaded')
        throw new Error('Draft archive mismatch for ' + pkg.file)
      host.report?.('Reusing the submitted archive for ' + pkg.file)
      continue
    }
    const state = await preflight(pkg, host)
    if (state === 'absent') {
      const result = await host.publish(pkg.file)
      if (result.status !== 0) {
        const staged =
          result.stderr?.includes('E409') &&
          result.stderr.includes('Cannot publish over previously staged version "' + pkg.version + '"')
        if (!staged) throw new Error('npm publish failed for ' + pkg.file)
        host.report?.('npm already staged ' + pkg.file + '. Check for a maintainer review if it stays pending.')
      }
    }
    await host.upload(pkg.file)
  }
  if (!previous) await host.save(manifest)
  host.report?.('All submissions recorded for ' + tag + '. Registry verification follows.')
}

/** All packages must be available together on three consecutive checks. @example await ready(packages, options) */
export async function ready(packages, { fetch: fetcher, wait = sleep, now = Date.now, budget = 0 } = {}) {
  const deadline = now() + budget
  let streak = 0
  for (;;) {
    const waiting = []
    for (const pkg of packages) {
      try {
        if ((await availability(pkg, fetcher)) !== 'ready') waiting.push(pkg.file)
      } catch (error) {
        if (!(error instanceof Temporary)) throw error
        waiting.push(pkg.file + ' (' + error.message + ')')
      }
    }
    if (!waiting.length) {
      if (++streak === 3) return true
    } else {
      streak = 0
      console.log('Waiting for', waiting.join(', '))
      if (now() >= deadline) return false
    }
    await wait(streak ? 10_000 : 30_000)
  }
}

function older(tag, latest) {
  if (!tagPattern.test(latest)) return false
  const parts = latest.slice(1).split('.').map(Number)
  for (const [i, value] of tag.slice(1).split('.').map(Number).entries()) {
    if (value !== parts[i]) return value < parts[i]
  }
  return false
}

/** Verify only a recorded draft. Recovery never uploads or approves packages. @example await verify(draft, host) */
export async function verify(draft, host, immediate = false) {
  const asset = draft.assets.find(isReceipt)
  if (!draft.draft || (!immediate && (!asset || asset.label === blocked))) return
  if (!asset) throw new Error('Missing workflow receipt for ' + draft.tag_name)
  const tag = draft.tag_name
  function checkAssets(release, manifest) {
    if (
      release.id !== draft.id ||
      release.tag_name !== tag ||
      !release.assets.some((a) => isReceipt(a) && a.id === asset.id)
    )
      throw new Error('Release changed during verification')
    for (const pkg of manifest.packages) {
      if (!release.assets.some((a) => a.name === pkg.file && a.state === 'uploaded' && a.digest === pkg.digest))
        throw new Error('Missing or changed draft asset ' + pkg.file)
    }
  }
  try {
    const manifest = await host.read(asset)
    validate(tag, manifest.packages)
    if (manifest.tag !== tag || (await host.commit(tag)) !== manifest.commit)
      throw new Error('Tag no longer matches the recorded commit')
    checkAssets(draft, manifest)
    const expires = Date.parse(asset.created_at) + verificationWindow
    if (!Number.isFinite(expires)) throw new Error('Invalid receipt date')
    const expired = () => (host.now ?? Date.now)() >= expires
    const timeout = 'Verification stopped after 48 hours. Check npm staged packages and the registry before resuming.'
    if (!immediate && expired()) throw new Error(timeout)
    if (!(await ready(manifest.packages, { ...host, budget: immediate ? 10 * 60_000 : 0 }))) {
      if (expired()) throw new Error(timeout)
      host.report?.('Pending ' + tag + '. The hourly check will retry until ' + new Date(expires).toISOString() + '.')
      return
    }
    await host.smoke(manifest)
    const current = await host.release(tag)
    if (!current.draft) return
    checkAssets(current, manifest)
    if ((await host.commit(tag)) !== manifest.commit) throw new Error('Tag changed during verification')
    await host.finish(current, !older(tag, await host.latest()))
    host.report?.('Verified and released ' + tag)
  } catch (error) {
    if (!(error instanceof Temporary)) await host.block(asset)
    throw error
  }
}

function command(file, args) {
  return execFileSync(file, args, { encoding: 'utf8', timeout: 60_000, maxBuffer: 32 * 1024 * 1024 }).trim()
}

function github() {
  const repo = process.env.GITHUB_REPOSITORY
  const directory = process.env.PACK_DIR
  const tag = process.env.TAG
  function api(path, args = []) {
    try {
      return command('gh', ['api', 'repos/' + repo + '/releases' + path, ...args])
    } catch (error) {
      if (/HTTP (?:408|429|5\d\d)|timed out|connection reset/i.test(String(error.stderr)))
        throw new Temporary('GitHub API unavailable')
      throw error
    }
  }
  const releases = () => JSON.parse(api('?per_page=100', ['--paginate', '--slurp'])).flat()
  const upload = (file) => command('gh', ['release', 'upload', tag, join(directory, file), '--repo', repo])
  const git = (...args) => command('git', args)
  return {
    report,
    drafts: () => releases().filter((r) => r.draft),
    release: (name) => {
      const release = releases().find((r) => r.tag_name === name)
      if (!release) throw new Error('Missing release for ' + name)
      return release
    },
    commit: (name) => git('rev-parse', '--verify', 'refs/tags/' + name + '^{commit}'),
    publish: (file) => publish(join(directory, file)),
    upload,
    save: (manifest) => {
      writeFileSync(join(directory, receipt), JSON.stringify(manifest, null, 2) + '\n')
      upload(receipt)
    },
    read: (asset) => JSON.parse(api('/assets/' + asset.id, ['-H', 'Accept: application/octet-stream'])),
    block: (asset) => api('/assets/' + asset.id, ['-X', 'PATCH', '-f', 'name=' + receipt, '-f', 'label=' + blocked]),
    latest: () =>
      releases()
        .filter((r) => !r.draft && !r.prerelease && tagPattern.test(r.tag_name))
        .map((r) => r.tag_name)
        .reduce((max, next) => (older(max, next) ? next : max), 'v0.0.0'),
    finish: (release, latest) => {
      const record = release.assets.find(isReceipt)
      if (record.label === blocked)
        api('/assets/' + record.id, ['-X', 'PATCH', '-f', 'name=' + receipt, '-f', 'label='])
      api('/' + release.id, ['-X', 'PATCH', '-F', 'draft=false', '-f', 'make_latest=' + latest])
    },
    smoke: (manifest) => {
      // Run the exact release's install check without a GitHub or publishing credential.
      git('merge-base', '--is-ancestor', manifest.commit, 'HEAD')
      const cwd = mkdtempSync(join(tmpdir(), 'release-smoke-'))
      git('worktree', 'add', '--detach', cwd, manifest.commit)
      const file = 'scripts/release-smoke.sh'
      if (!existsSync(join(cwd, file))) return
      const { PATH, HOME, CI, RUNNER_TEMP } = process.env
      execFileSync('bash', [file, manifest.tag.slice(1)], {
        cwd,
        env: { PATH, HOME, CI, RUNNER_TEMP },
        stdio: 'inherit',
        timeout: 15 * 60_000,
      })
    },
  }
}

async function main() {
  const host = github()
  const { TAG: tag, PACK_DIR: directory } = process.env
  const mode = process.argv[2]
  if (mode === 'submit') {
    if (process.env.GITHUB_EVENT_NAME === 'schedule') throw new Error('Scheduled checks cannot publish to npm')
    const commit = command('git', ['rev-parse', 'HEAD'])
    await submit({ tag, commit, packages: packed(directory) }, host)
    return
  }
  if (mode !== 'verify') throw new Error('Expected submit or verify')
  const drafts = tag ? [host.release(tag)] : host.drafts()
  const failures = []
  if (!tag && !drafts.some((draft) => draft.assets.some((asset) => isReceipt(asset) && asset.label !== blocked)))
    report('No pending npm releases.')
  for (const draft of drafts) {
    try {
      await verify(draft, host, Boolean(tag))
    } catch (error) {
      failures.push(error)
      console.error('::error::' + draft.tag_name + ': ' + error.message.split('\n')[0])
    }
  }
  if (failures.length) process.exitCode = 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main()
}
