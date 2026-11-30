import { z } from '@hono/zod-openapi'
import { describe, expect, it } from 'vitest'
import { createAgentApi, mintApiKey, parseApiKeys, ProblemError } from '../src/index.js'
import { inProcess, mcpServerFactory, mcpTool, mountMcp, withToolNames, type McpTool } from '../src/mcp/index.js'

const { key, hash } = mintApiKey('test')
const auth = { authorization: `Bearer ${key}` }
const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} }

const tool = (name: string, method: 'GET' | 'POST', path: (args: { id?: string }) => string, input: z.ZodObject = z.object({})) =>
  mcpTool({ name, title: name, description: `${method} ${name}.`, input, call: (args: Record<string, unknown>) => ({ method, path: path(args as { id?: string }), ...(method === 'GET' ? {} : { body: {} }) }), summarize: () => 'Done.', cli: { name: name.replace(/_/g, ' '), examples: [] } })

const TOOLS: McpTool[] = [
  tool('get_models', 'GET', () => '/api/models'),
  tool('create_flow', 'POST', () => '/api/flows'),
  tool('get_flow', 'GET', ({ id }) => `/api/flows/${id}`, z.object({ id: z.string().describe('The flow.') })),
  tool('draft_flow', 'POST', () => '/api/flows/draft'),
]

describe('tool errors name the tools for the routes they mention', () => {
  it('adds the tool after each route a tool calls, and leaves the rest', () => {
    expect(withToolNames('GET /api/models says what is missing. Meanwhile write the flow with POST /api/flows.', TOOLS)).toBe(
      'GET /api/models (`get_models`) says what is missing. Meanwhile write the flow with POST /api/flows (`create_flow`).',
    )
    // A path with an id, or written with its template, finds the tool that takes the id
    expect(withToolNames('See GET /api/flows/flw_1, or GET /api/flows/{id}: one flow.', TOOLS)).toBe('See GET /api/flows/flw_1 (`get_flow`), or GET /api/flows/{id} (`get_flow`): one flow.')
    // Already named, called by no tool, or another method: as it was
    expect(withToolNames('POST /api/flows (create_flow) and POST /api/other and DELETE /api/models.', TOOLS)).toBe('POST /api/flows (create_flow) and POST /api/other and DELETE /api/models.')
    // A query string still finds the route
    expect(withToolNames('GET /api/models?fresh=true then', TOOLS)).toBe('GET /api/models?fresh=true (`get_models`) then')
  })

  it('names the tools in a failed call’s text over MCP, and not in the HTTP answer', async () => {
    const app = createAgentApi({ title: 'Flows', version: '1.0.0', description: 'Flows.', tags: [], auth: { realm: 'flows', keys: parseApiKeys(`tester:${hash}`) } })
    const detail = 'No writing model is set up: GET /api/models says what is missing. Meanwhile write the flow with POST /api/flows.'
    app.post('/api/flows/draft', () => {
      throw new ProblemError('unavailable', { detail })
    })
    const factory = mcpServerFactory({ info: { name: 'flows', version: '1.0.0', title: 'Flows' }, instructions: 'Flows.', tools: TOOLS, callApi: inProcess(app) })
    mountMcp(app, { factory, allowedHostnames: ['localhost'] })
    const answer = await (
      await app.request('/mcp', {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call', 'mcp-name': 'draft_flow' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'draft_flow', arguments: {}, _meta: meta } }),
      })
    ).json()
    expect(answer.result.isError).toBe(true)
    expect(answer.result.content[0].text).toBe('503 unavailable Unavailable: No writing model is set up: GET /api/models (`get_models`) says what is missing. Meanwhile write the flow with POST /api/flows (`create_flow`).')
    // The problem itself, in _meta and over HTTP, stays the route's own words
    expect(answer.result._meta['api-kit/problem'].detail).toBe(detail)
    expect((await (await app.request('/api/flows/draft', { method: 'POST', headers: auth })).json()).detail).toBe(detail)
  })
})
