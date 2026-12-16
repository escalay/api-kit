import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { availability, ready, submit, verify } from '../scripts/npm-release.mjs'

const digest = (value) => 'sha256:' + createHash('sha256').update(value).digest('hex')
const version = '1.50.1'
const tag = 'v' + version
const commit = 'a'.repeat(40)
const packages = ['@scope/kit', 'create-kit'].map((name) => ({
  name,
  version,
  file: name.replace(/^@/, '').replace('/', '-') + '-' + version + '.tgz',
  digest: digest(name),
}))
const [kit, starter] = packages
const manifest = { tag, commit, packages }
const sent = Date.parse('2026-12-13T22:32:29Z')
const hour = 3600_000

function fixture() {
  let time = sent
  const draft = { draft: true, tag_name: tag, id: 12, assets: [] }
  const visible = new Set()
  const advance = (ms) => {
    time += ms
  }
  const fetcher = vi.fn(async (input) => {
    const path = decodeURIComponent(new URL(input).pathname)
    const pkg = packages.find((p) => path === '/' + p.name || path.endsWith('/' + p.file))
    if (!pkg) throw new Error('Unexpected URL')
    if (path.endsWith('.tgz')) return new Response(pkg.name)
    const dist = { tarball: 'https://registry.npmjs.org/' + pkg.name + '/-/' + pkg.file }
    const versions = visible.has(pkg.name) ? { [version]: { name: pkg.name, version, dist } } : {}
    return Response.json({
      name: pkg.name,
      versions,
      'dist-tags': { latest: visible.has(pkg.name) ? version : '1.50.0' },
    })
  })
  const host = {
    fetch: fetcher,
    now: () => time,
    wait: vi.fn(advance),
    release: vi.fn(() => structuredClone(draft)),
    commit: vi.fn(() => commit),
    publish: vi.fn(() => ({ status: 0 })),
    upload: vi.fn((name) =>
      draft.assets.push({ name, digest: packages.find((p) => p.file === name).digest, state: 'uploaded' }),
    ),
    save: vi.fn((data) =>
      draft.assets.push({
        id: 8,
        name: 'npm-release.json',
        uploader: { login: 'github-actions[bot]' },
        state: 'uploaded',
        created_at: new Date(time).toISOString(),
        data,
      }),
    ),
    read: (asset) => asset.data,
    latest: vi.fn(() => 'v1.50.0'),
    smoke: vi.fn(),
    finish: vi.fn(() => {
      draft.draft = false
    }),
    block: vi.fn((asset) => {
      asset.label = 'Verification stopped'
    }),
  }
  return { draft, host, visible, advance }
}

describe('release recovery', () => {
  it('replays the delayed generator without a second publish or a long-running job', async () => {
    const { draft, host, visible, advance } = fixture()
    await submit(manifest, host)
    visible.add(kit.name)
    await verify(draft, host, true)
    expect(host.now() - sent).toBe(10 * 60_000)
    expect(host.smoke).not.toHaveBeenCalled()
    expect(draft.draft).toBe(true)
    advance(8 * hour)
    await submit(manifest, host)
    expect(host.publish).toHaveBeenCalledTimes(2)
    expect(host.save).toHaveBeenCalledOnce()
    await verify(draft, host)
    expect(host.finish).not.toHaveBeenCalled()
    advance(13.5 * hour)
    visible.add(starter.name)
    await verify(draft, host)
    await verify(draft, host)
    expect(host.smoke).toHaveBeenCalledExactlyOnceWith(manifest)
    expect(host.finish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 12 }), true)
    expect(host.publish).toHaveBeenCalledTimes(2)
  })

  it('reuses accepted packages when a later upload fails and never auto-finishes a partial release', async () => {
    const { draft, host } = fixture()
    host.publish.mockReturnValueOnce({ status: 0 }).mockReturnValueOnce({ status: 1, stderr: 'E403' })
    await expect(submit(manifest, host)).rejects.toThrow('npm publish failed')
    expect(draft.assets.map((a) => a.name)).toEqual([kit.file])
    await verify(draft, host)
    expect(host.smoke).not.toHaveBeenCalled()
    await submit(manifest, host)
    expect(host.publish.mock.calls.flat()).toEqual([kit.file, starter.file, starter.file])
  })

  it('handles an already staged version without granting approval or trusting the conflict as proof', async () => {
    const { draft, host, visible } = fixture()
    visible.add(kit.name)
    host.publish.mockReturnValue({
      status: 1,
      stderr: 'npm error code E409\nnpm error 409 Conflict - Cannot publish over previously staged version "1.50.1".',
    })
    await submit(manifest, host)
    await verify(draft, host)
    expect(host.publish).toHaveBeenCalledExactlyOnceWith(starter.file)
    expect(host.finish).not.toHaveBeenCalled()
    visible.add(starter.name)
    await verify(draft, host)
    expect(host.finish).toHaveBeenCalledOnce()
  })

  it.each(['E401', 'E409 unrelated', 'E409 Cannot publish over previously staged version "1.50.0".', 'E403'])(
    'fails on %s',
    async (stderr) => {
      const { host } = fixture()
      host.publish.mockReturnValue({ status: 1, stderr })
      await expect(submit(manifest, host)).rejects.toThrow('npm publish failed')
      expect(host.save).not.toHaveBeenCalled()
    },
  )

  it.each([401, 403, 404, 429, 500, 503])('never publishes after metadata HTTP %i', async (status) => {
    const { host } = fixture()
    host.fetch.mockImplementation(async () => new Response(null, { status }))
    await expect(submit(manifest, host)).rejects.toThrow()
    expect(host.publish).not.toHaveBeenCalled()
  })

  it('requires three consecutive successful downloads and resets the streak on a cache miss', async () => {
    const { host, visible } = fixture()
    visible.add(kit.name)
    const actual = host.fetch
    let count = 0
    host.fetch = async (input) =>
      String(input).endsWith('.tgz') && ++count === 3 ? new Response(null, { status: 404 }) : actual(input)
    expect(await ready([kit], { ...host, budget: 100_000 })).toBe(true)
    expect(count).toBe(6)
  })

  it('fails closed when the registry points elsewhere or returns a different archive', async () => {
    for (const tarball of ['https://example.org/pkg.tgz', 'https://registry.npmjs.org/pkg.tgz']) {
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({
            name: kit.name,
            'dist-tags': { latest: version },
            versions: { [version]: { version, dist: { tarball } } },
          }),
        )
        .mockResolvedValueOnce(new Response('different'))
      await expect(availability(kit, fetch)).rejects.toThrow(/Untrusted|differs/)
      expect(fetch).toHaveBeenCalledTimes(tarball.includes('example.org') ? 1 : 2)
    }
  })

  it('stops once at the deadline and allows a maintainer to resume after npm clears the delay', async () => {
    const { host, draft, advance, visible } = fixture()
    await submit(manifest, host)
    advance(48 * hour)
    await expect(verify(draft, host)).rejects.toThrow('48 hours')
    expect(host.block).toHaveBeenCalledOnce()
    for (const p of packages) visible.add(p.name)
    await verify(draft, host)
    expect(host.smoke).not.toHaveBeenCalled()
    await verify(draft, host, true)
    expect(host.finish).toHaveBeenCalledOnce()
  })

  it('skips unrelated drafts and never promotes an older version over a newer release', async () => {
    const { host, draft, visible } = fixture()
    await verify(draft, host)
    expect(host.fetch).not.toHaveBeenCalled()
    for (const p of packages) visible.add(p.name)
    await submit(manifest, host)
    host.latest.mockReturnValue('v1.50.10')
    await verify(draft, host)
    expect(host.finish).toHaveBeenCalledExactlyOnceWith(expect.anything(), false)
    expect(host.publish).not.toHaveBeenCalled()
  })

  it.each(['smoke', 'tag', 'archive', 'receipt'])('keeps the draft on a %s failure', async (failure) => {
    const { host, draft, visible } = fixture()
    await submit(manifest, host)
    for (const p of packages) visible.add(p.name)
    if (failure === 'smoke') host.smoke.mockRejectedValueOnce(new Error('broken app'))
    if (failure === 'tag') host.commit.mockReturnValue('b'.repeat(40))
    if (failure === 'archive') draft.assets[0].digest = digest('unexpected')
    if (failure === 'receipt') host.read = () => ({ ...manifest, packages: [] })
    await expect(verify(draft, host)).rejects.toThrow()
    expect(host.finish).not.toHaveBeenCalled()
    expect(host.block).toHaveBeenCalledOnce()
  })

  it('ignores a similarly named asset that a user uploaded', async () => {
    const { host, draft } = fixture()
    await submit(manifest, host)
    draft.assets.at(-1).uploader.login = 'someone'
    host.fetch.mockClear()
    await verify(draft, host)
    expect(host.fetch).not.toHaveBeenCalled()
    expect(host.finish).not.toHaveBeenCalled()
  })

  it('checks again when the registry recovers without resubmitting a known version', async () => {
    const { host, visible } = fixture()
    for (const pkg of packages) visible.add(pkg.name)
    host.fetch.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(Response.json({}))
    await submit(manifest, host)
    expect(host.wait).toHaveBeenCalledTimes(2)
    expect(host.publish).not.toHaveBeenCalled()
  })

  it('waits for the install tag even when the version already has an archive', async () => {
    const { host } = fixture()
    host.fetch
      .mockResolvedValueOnce(
        Response.json({
          name: kit.name,
          'dist-tags': { latest: '1.50.0' },
          versions: { [version]: { version, dist: { tarball: 'https://registry.npmjs.org/pkg.tgz' } } },
        }),
      )
      .mockResolvedValueOnce(new Response(kit.name))
    expect(await availability(kit, host.fetch)).toBe('pending')
  })

  it('verifies the draft once more after the smoke test', async () => {
    const { host, draft, visible } = fixture()
    for (const pkg of packages) visible.add(pkg.name)
    await submit(manifest, host)
    host.smoke.mockImplementation(() => {
      draft.assets[1].digest = digest('unexpected')
    })
    await expect(verify(draft, host)).rejects.toThrow('changed draft asset')
    expect(host.finish).not.toHaveBeenCalled()
  })

  it('rejects scheduled submission before interacting with either service', () => {
    const result = spawnSync(process.execPath, ['scripts/npm-release.mjs', 'submit'], {
      encoding: 'utf8',
      env: { GITHUB_EVENT_NAME: 'schedule' },
    })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Scheduled checks cannot publish')
    const yaml = readFileSync('.github/workflows/release.yml', 'utf8')
    expect(yaml.split('  verify:\n')[1]).not.toMatch(/id-token|environment: npm|npm publish/)
  })
})
