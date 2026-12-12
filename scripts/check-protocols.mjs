#!/usr/bin/env node
/** Compare published standards with the revisions reviewed by the kit. */
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const mcpRepo = 'modelcontextprotocol/modelcontextprotocol'
const release = (name, repo, supported) => ({
  name, supported, source: `https://github.com/${repo}/releases/latest`, route: `repos/${repo}/releases/latest`,
  revision: (data) => data.tag_name?.replace(/^v/, ''),
})
const revisionOf = (name, repo, file, supported) => ({
  name, supported, source: `https://github.com/${repo}/blob/main/${file}`, route: `repos/${repo}/contents/${file}`, revision: (data) => data.sha,
})

const sources = [
  release('MCP', mcpRepo, '2026-07-28'),
  release('MCP TypeScript SDK', 'modelcontextprotocol/typescript-sdk', manifest.devDependencies['@modelcontextprotocol/server'].replace(/^\^/, '')),
  release('A2A', 'a2aproject/A2A', '1.0.1'),
  release('OpenAPI', 'OAI/OpenAPI-Specification', '3.2.1'),
  {
    name: 'Personal Agent Protocol', supported: '1.0', source: 'https://personalagentprotocol.org/docs/spec',
    route: 'repos/personal-agent-protocol/personal-agent-protocol/contents/content/versions/versions.json',
    revision: ({ content }) => JSON.parse(Buffer.from(content, 'base64').toString('utf8'))
      .filter((version) => version.published).sort((a, b) => b.published.localeCompare(a.published))[0]?.id,
  },
  revisionOf('MCP schema', mcpRepo, 'schema/2026-07-28/schema.json', '347f549a42ae859bd2c2d86f625a892a96e86012'),
  revisionOf('MCP tasks', mcpRepo, 'seps/2663-tasks-extension.md', '0e652d6a2a46d5d394484df09fb2d900d63ab732'),
  revisionOf('MCP skills', mcpRepo, 'seps/2640-skills-extension.md', '0c48d7c8cd0c32dff175653d973027cb0d0c225a'),
  revisionOf('MCP server card (experimental)', 'modelcontextprotocol/ext-server-card', 'schema.json', '7da60a1e772378092c939d846bcba96a5c6492e1'),
  revisionOf('Standard Webhooks', 'standard-webhooks/standard-webhooks', 'spec/standard-webhooks.md', '5cbb9034123d293736bb5a79eee672540e110522'),
  ...[9700, 9728, 8414, 8707, 8628, 9727, 9457, 8288].map((id) => ({
    name: `RFC ${id}`, supported: 'unchanged', source: `https://www.rfc-editor.org/rfc/rfc${id}.json`,
    revision: (data) => {
      if (data.doc_id !== 'RFC' + id || !Array.isArray(data.updated_by) || !Array.isArray(data.obsoleted_by)) return
      return [...data.updated_by, ...data.obsoleted_by].join(', ') || 'unchanged'
    },
  })),
]

const lookup = async ({ route, source }) => {
  if (route) return JSON.parse((await promisify(execFile)('gh', ['api', route], { timeout: 30_000 })).stdout)
  const response = await fetch(source, { signal: AbortSignal.timeout(20_000) })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return response.json()
}

/** One result per source, even if an upstream service is unavailable. @example await checkProtocols() */
export const checkProtocols = (read = lookup) => Promise.all(sources.map(async (source) => {
  const { name, supported, source: url } = source
  try {
    const current = source.revision(await read(source))
    if (typeof current !== 'string' || !current.trim()) throw new Error('Missing revision')
    return { name, supported, url, current, status: current === supported ? 'ok' : 'review' }
  } catch {
    return { name, supported, url, status: 'unavailable' }
  }
}))

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const rows = await checkProtocols()
  for (const { name, supported, current, status, url } of rows)
    console.log(`${status.padEnd(12)}${name}: ${supported}${status === 'ok' ? '' : ' → ' + (current ?? 'lookup failed')}  ${url}`)
  if (rows.some((row) => row.status !== 'ok')) process.exitCode = 1
}
