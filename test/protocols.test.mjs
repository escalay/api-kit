import { expect, it } from 'vitest'
import { checkProtocols } from '../scripts/check-protocols.mjs'

const versions = [{ id: '1.1' }, { id: '1.0', published: '2026-11-14' }]
const published = ({ name, route, supported }) => {
  if (!route) return { doc_id: name.replace(' ', ''), updated_by: [], obsoleted_by: [] }
  if (name === 'Personal Agent Protocol') return { content: Buffer.from(JSON.stringify(versions)).toString('base64') }
  return route.endsWith('/latest') ? { tag_name: 'v' + supported } : { sha: supported }
}

it('ignores unpublished drafts and accepts the reviewed revisions', async () => {
  const rows = await checkProtocols(published)
  expect(rows.every((row) => row.status === 'ok')).toBe(true)
  expect(rows.find((row) => row.name === 'Personal Agent Protocol').current).toBe('1.0')
})

it('distinguishes upstream changes from failed or malformed responses and checks the remaining sources', async () => {
  const rows = await checkProtocols((source) => {
    if (source.name === 'MCP') return { tag_name: '2027-01-01' }
    if (source.name === 'RFC 9700') return { ...published(source), updated_by: ['RFC12345'] }
    if (source.name === 'OpenAPI') throw new Error('offline')
    if (source.name === 'MCP schema') return {}
    return published(source)
  })
  expect(rows.filter((row) => row.status === 'review').map((row) => row.current)).toEqual(['2027-01-01', 'RFC12345'])
  expect(rows.filter((row) => row.status === 'unavailable').map((row) => row.name)).toEqual(['OpenAPI', 'MCP schema'])
  expect(rows.at(-1).status).toBe('ok')
})
