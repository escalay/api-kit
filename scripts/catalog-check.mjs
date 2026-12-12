#!/usr/bin/env node
/** Starts a local Compose test stack, compares protocols and verifies persistence across a restart. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'

const port = process.env.CATALOG_PORT || '4491'
if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw new Error('Invalid CATALOG_PORT')
const origin = 'http://localhost:' + port
const compose = (...args) =>
  execFileSync('docker', ['compose', '--env-file', '/dev/null', '-p', 'api-kit-integration', ...args], {
    env: { ...process.env, CATALOG_PORT: port },
    stdio: 'inherit',
  })

const signIn = async () => {
  const session = await fetch(origin + '/local/session', { method: 'POST', headers: { origin, 'x-forma': 'preview', connection: 'close' } })
  assert.equal(session.status, 204)
  return {
    connection: 'close',
    cookie: session.headers.get('set-cookie').split(';')[0],
    origin,
    'sec-fetch-site': 'same-origin',
    'content-type': 'application/json',
  }
}

try {
  compose('up', '-d', '--build', '--wait', '--wait-timeout', '90')
  let headers = await signIn()
  const call = async (path, body, extra = {}) => {
    const response = await fetch(origin + path, {
      method: body ? 'POST' : 'GET',
      headers: { ...headers, ...extra },
      body: body ? JSON.stringify(body) : undefined,
    })
    assert.equal(response.ok, true, path + ' ' + response.status)
    return response.json()
  }
  const name = 'smoke-' + randomUUID().slice(0, 8)
  const api = await call('/api/v1/search?q=orange')
  const { key, id } = await call('/api/keys', { name, scopes: ['read'] })
  try {
    const auth = { authorization: 'Bearer ' + key }
    const rpc = async (method, params = {}) =>
      (
        await call(
          '/mcp',
          {
            jsonrpc: '2.0',
            id: 1,
            method,
            params: {
              ...params,
              _meta: {
                'io.modelcontextprotocol/protocolVersion': '2026-07-28',
                'io.modelcontextprotocol/clientCapabilities': {},
              },
            },
          },
          {
            ...auth,
            accept: 'application/json, text/event-stream',
            'mcp-protocol-version': '2026-07-28',
            'mcp-method': method,
            ...(params.name ? { 'mcp-name': params.name } : {}),
          },
        )
      ).result
    const discover = await rpc('server/discover')
    const list = await rpc('tools/list')
    const tool = await rpc('tools/call', { name: 'search_prints', arguments: { q: 'orange' } })
    const task = await call(
      '/a2a',
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'SendMessage',
        params: { message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'orange' }] } },
      },
      { ...auth, 'a2a-version': '1.0' },
    )
    assert.deepEqual(api._embedded, tool.structuredContent._embedded)
    assert.deepEqual(api._embedded, task.result.task.artifacts[0].parts[1].data._embedded)
    console.log({
      protocol: discover.supportedVersions,
      tools: list.tools.length,
      restMcpAndA2A: api._embedded.results[0].item.title,
    })
  } finally {
    const revoked = await fetch(origin + '/api/keys/' + id, { headers, method: 'DELETE' })
    assert.equal(revoked.status, 204)
  }

  const board = await call('/api/boards', { name })
  compose('stop')
  compose('start', '--wait', '--wait-timeout', '90')
  headers = await signIn()
  assert.equal((await call('/api/boards/' + board.id)).name, name)
  console.log('The board survived a container restart.')
} finally {
  compose('stop')
}
