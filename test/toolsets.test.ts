import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from '@hono/zod-openapi'
import { describe, expect, it } from 'vitest'
import { createAgentApi, mintApiKey, parseApiKeys, playbookToolsets, serveGuide, withToolsetsLine } from '../src/index.js'
import { keyTools } from '../src/keys/index.js'
import { teamTools } from '../src/people/index.js'
import { switchTools } from '../src/switches/index.js'
import { telemetryTools } from '../src/telemetry/index.js'
import { guideSkills, inProcess, inToolset, mcpServerFactory, mcpTool, mountMcp, toolsetGaps, toolsetSizes, toolsHashOf, type McpTool } from '../src/mcp/index.js'
import { checkToolsets, chooseToolsets, requestedToolsets, toolBytes, toolsetsOf } from '../src/mcp/toolsets.js'

const { key, hash } = mintApiKey('test')
const auth = { authorization: `Bearer ${key}` }
const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} }

const tool = (name: string, path: string, more: Partial<McpTool> = {}) =>
  mcpTool({ name, title: name, description: `Calls ${path}.`, input: z.object({ id: z.string().describe('An id.').optional() }), call: () => ({ path }), summarize: (json) => JSON.stringify(json), cli: { name: `${name.replace(/_/g, ' ')}`, examples: [] }, ...more })

/** Four tools: two in core (one untagged, one also in notes), one in browse, one in notes. */
const TOOLS = [
  tool('get_app', '/api/v1/apps/a1'),
  ...inToolset('browse', [tool('list_apps', '/api/v1/apps')]),
  tool('add_note', '/api/v1/notes', { toolset: 'notes' }),
  ...inToolset('notes', [tool('who_am_i', '/api/v1/me', { toolset: ['core', 'notes'] })]),
]

/** A skill whose playbook declares its toolsets, and one that declares none. */
const SKILL_FILES = {
  'skills/sample/SKILL.md': '---\nname: sample\ndescription: Use when finding apps.\n---\n\n# Sample\n',
  'skills/sample/references/take-notes.md': '---\ntoolsets: [core, notes]\n---\n\n# Take notes\n\nKeep a note on an app.\n\n1. `get_app`, then `add_note`.\n',
  'skills/sample/references/look-around.md': '# Look around\n\nSee what there is, every app\nand every note.\n\n1. `list_apps`.\n',
}

const sampleApi = async (tools: McpTool[] = TOOLS, mcpPath = '/mcp', files: Record<string, string> = {}) => {
  const dir = await mkdtemp(join(tmpdir(), 'toolsets-'))
  await mkdir(join(dir, 'agents'))
  await writeFile(join(dir, 'agents/mcp.md'), '# MCP\n\n{{mcp.toolsets}}\n')
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(dir, path, '..'), { recursive: true })
    await writeFile(join(dir, path), text)
  }
  const app = createAgentApi({ title: 'Sample', version: '1.0.0', description: 'A sample.', tags: [], auth: { realm: 'sample', keys: parseApiKeys(`tester:${hash}`) } })
  for (const path of ['/api/v1/apps/a1', '/api/v1/apps', '/api/v1/notes', '/api/v1/me']) app.get(path, (c) => c.json({ path }))
  serveGuide(app, { dir, vars: () => ({}), full: ['agents/*'] })
  const factory = mcpServerFactory({ info: { name: 'sample', version: '1.0.0', title: 'Sample' }, instructions: 'Find apps.', tools, callApi: inProcess(app) })
  mountMcp(app, { path: mcpPath, factory, allowedHostnames: ['localhost'] })
  const rpc = async (path: string, method: string, params: Record<string, unknown> = {}) =>
    (
      await app.request(path, {
        method: 'POST',
        headers: { ...auth, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2026-07-28', 'mcp-method': method, ...(method === 'tools/call' ? { 'mcp-name': String(params.name) } : {}) },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: meta } }),
      })
    ).json()
  const listed = async (path: string) => (await rpc(path, 'tools/list')).result.tools as { name: string; _meta: Record<string, unknown> }[]
  return { app, factory, rpc, listed }
}

describe('toolsets', () => {
  it('puts an untagged tool in core, a feature’s tools in its set, and keeps a tool’s own sets', () => {
    expect(TOOLS.map((one) => [one.name, toolsetsOf(one)])).toEqual([
      ['get_app', ['core']],
      ['list_apps', ['browse']],
      ['add_note', ['notes']],
      ['who_am_i', ['core', 'notes']],
    ])
    expect(() => checkToolsets([{ name: 'odd', toolset: 'all' }])).toThrow('tool odd: toolset "all"')
    expect(() => checkToolsets([{ name: 'odd', toolset: 'Flows' }])).toThrow('toolset "Flows"')
    expect(() => mcpServerFactory({ info: { name: 's', version: '1' }, instructions: '', tools: [tool('odd', '/x', { toolset: 'a b' })], callApi: async () => new Response() })).toThrow('toolset "a b"')
  })

  it('reads the selection from the tools query, comma-separated or repeated, and drops names that don’t exist', () => {
    expect(requestedToolsets('https://x.example/mcp')).toEqual([])
    expect(requestedToolsets('https://x.example/mcp?tools=Core,%20notes&tools=browse,,core')).toEqual(['core', 'notes', 'browse'])
    expect(chooseToolsets(['notes', 'core'], ['core', 'notes'])).toEqual({ sets: ['core', 'notes'], unknown: [] })
    expect(chooseToolsets(['core', 'nope'], ['core'])).toEqual({ sets: ['core'], unknown: ['nope'] })
    expect(chooseToolsets(['nope'], ['core'])).toEqual({ sets: null, unknown: ['nope'] })
    expect(chooseToolsets(['core', 'all'], ['core'])).toEqual({ sets: null, unknown: [] })
  })

  it('measures what a model reads of each tool and each set, core first, heaviest tool first', () => {
    const sizes = toolsetSizes(TOOLS)
    const one = JSON.stringify({ name: 'get_app', description: 'Calls /api/v1/apps/a1.', inputSchema: z.toJSONSchema(TOOLS[0]!.input, { io: 'input' }) })
    expect(toolBytes(TOOLS[0]!)).toBe(Buffer.byteLength(one))
    expect(sizes.sets.map((set) => [set.name, set.tools])).toEqual([
      ['core', ['get_app', 'who_am_i']],
      ['browse', ['list_apps']],
      ['notes', ['add_note', 'who_am_i']],
    ])
    expect(sizes.sets[0]!.bytes).toBe(toolBytes(TOOLS[0]!) + toolBytes(TOOLS[3]!))
    expect(sizes.all).toEqual({ tools: 4, bytes: TOOLS.reduce((sum, one) => sum + toolBytes(one), 0) })
    expect(sizes.tools.map((one) => one.bytes)).toEqual(sizes.tools.map((one) => one.bytes).sort((a, b) => b - a))
    expect(toolsetSizes(TOOLS)).toBe(sizes)
  })

  it('lists every tool on a plain /mcp, and only the selected sets with ?tools=', async () => {
    const { listed } = await sampleApi()
    const names = async (path: string) => (await listed(path)).map((one) => one.name)
    expect(await names('/mcp')).toEqual(['get_app', 'list_apps', 'add_note', 'who_am_i'])
    expect(await names('/mcp?tools=all')).toEqual(['get_app', 'list_apps', 'add_note', 'who_am_i'])
    expect(await names('/mcp?tools=core')).toEqual(['get_app', 'who_am_i'])
    expect(await names('/mcp?tools=notes,core')).toEqual(['get_app', 'add_note', 'who_am_i'])
    expect(await names('/mcp?tools=browse&tools=notes')).toEqual(['list_apps', 'add_note', 'who_am_i'])
    // Each tool names its sets
    expect((await listed('/mcp?tools=core'))[1]!._meta['api-kit/toolsets']).toEqual(['core', 'notes'])
  })

  it('ignores unknown sets and says so; with none left it lists every tool', async () => {
    const { rpc, listed } = await sampleApi()
    expect((await listed('/mcp?tools=core,nope')).map((one) => one.name)).toEqual(['get_app', 'who_am_i'])
    const partly = (await rpc('/mcp?tools=core,nope', 'server/discover')).result.instructions
    expect(partly).toContain('Unknown toolsets ignored: nope. Toolsets: this connection lists core (2 of 4 tools)')
    expect(await listed('/mcp?tools=nope')).toHaveLength(4)
    expect((await rpc('/mcp?tools=nope', 'server/discover')).result.instructions).toContain('Unknown toolsets ignored: nope. Toolsets: this connection lists every tool (4,')
  })

  it('says in its instructions which sets exist, how big each is, and how to connect with more', async () => {
    const { rpc } = await sampleApi()
    const text = (await rpc('/mcp?tools=core', 'server/discover')).result.instructions as string
    expect(text).toMatch(/^Find apps\.\n\nToolsets: this connection lists core \(2 of 4 tools\); a tool outside them can't be called on it\. Sets: core \(2 tools, ~\d+ KB\), browse \(1 tool, ~\d+ KB\), notes \(2 tools, ~\d+ KB\)\. Connect to \/mcp\?tools=core for what most jobs need/)
    expect((await rpc('/mcp', 'server/discover')).result.instructions).toContain('Toolsets: this connection lists every tool (4, ~')
    // The same words for an agent that opens with initialize
    expect((await rpc('/mcp?tools=core', 'initialize', { protocolVersion: '2026-07-28', capabilities: {}, clientInfo: { name: 'a', version: '1' } })).result.instructions).toContain('lists core (2 of 4 tools)')
  })

  it('keeps one tools array and one hash per selection, and the plain list’s hash as it was', async () => {
    const { factory, listed } = await sampleApi()
    const core = factory.select('http://localhost/mcp?tools=core')
    expect(factory.select('http://localhost/mcp?tools=core,nope').tools).toBe(core.tools)
    expect(factory.select('http://localhost/mcp?tools=notes,core').tools).toBe(factory.select('http://localhost/mcp?tools=core,notes').tools)
    expect(factory.select('http://localhost/mcp').tools).toBe(TOOLS)
    expect(factory.select('http://localhost/mcp').hash).toBe(toolsHashOf(TOOLS))
    const hashOf = async (path: string) => (await listed(path))[0]!._meta['api-kit/tools-hash']
    expect(await hashOf('/mcp?tools=core')).toBe(core.hash)
    expect(await hashOf('/mcp?tools=core')).toBe(await hashOf('/mcp?tools=core'))
    expect(await hashOf('/mcp?tools=core')).not.toBe(await hashOf('/mcp'))
    expect(await hashOf('/mcp')).toBe(toolsHashOf(TOOLS))
  })

  it('answers a call to a tool outside the selection as a failed call that says how to reach it', async () => {
    const { rpc } = await sampleApi()
    const called = (await rpc('/mcp?tools=core', 'tools/call', { name: 'get_app', arguments: {} })).result
    expect(called.content[0].text).toBe('{"path":"/api/v1/apps/a1"}')
    const refused = (await rpc('/mcp?tools=core', 'tools/call', { name: 'add_note', arguments: {} })).result
    expect(refused).toMatchObject({ isError: true, content: [{ type: 'text', text: "404 not_found Not found: add_note is in the notes toolset, which this connection didn't select (it lists core). Reconnect to /mcp?tools=core,notes, or to /mcp for every tool." }] })
    expect(refused._meta['api-kit/problem']).toMatchObject({ status: 404, code: 'not_found' })
    // The envelope the SDK gives any failed call on 2026-07-28
    expect(Object.keys(refused).sort()).toEqual(['_meta', 'content', 'isError', 'resultType'])
    expect(refused).toMatchObject({ resultType: 'complete', _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'sample' } } })
    expect(refused._meta['api-kit/tools-hash']).toBe(called._meta['api-kit/tools-hash'])
    // On a plain /mcp it runs
    expect((await rpc('/mcp', 'tools/call', { name: 'add_note', arguments: {} })).result.isError).toBeUndefined()
    // A name no set has is the SDK's own answer
    expect((await rpc('/mcp?tools=core', 'tools/call', { name: 'nothing', arguments: {} })).error).toMatchObject({ code: -32602, message: expect.stringContaining('Tool nothing not found') })
  })

  it('selects toolsets on an MCP mounted per space, naming that space’s endpoint', async () => {
    const { rpc, listed } = await sampleApi(TOOLS, '/s/:space/mcp')
    expect((await listed('/s/soups/mcp?tools=notes')).map((one) => one.name)).toEqual(['add_note', 'who_am_i'])
    expect((await listed('/s/soups/mcp')).map((one) => one.name)).toEqual(TOOLS.map((one) => one.name))
    const refused = (await rpc('/s/soups/mcp?tools=notes', 'tools/call', { name: 'get_app', arguments: {} })).result
    expect(refused.content[0].text).toContain('Reconnect to /s/soups/mcp?tools=notes,core, or to /s/soups/mcp for every tool.')
  })

  it('lists the sets in the Server Card and the guide', async () => {
    const { app } = await sampleApi()
    const card = await (await app.request('/mcp/server-card')).json()
    expect(card._meta['api-kit/toolsets']).toEqual([
      { name: 'core', tools: 2, bytes: expect.any(Number), url: 'http://localhost/mcp?tools=core' },
      { name: 'browse', tools: 1, bytes: expect.any(Number), url: 'http://localhost/mcp?tools=browse' },
      { name: 'notes', tools: 2, bytes: expect.any(Number), url: 'http://localhost/mcp?tools=notes' },
    ])
    const guide = await (await app.request('/agents/mcp.md', { headers: auth })).text()
    expect(guide).toMatch(/- \*\*`core`\*\* — 2 tools, ~\d+ KB: `http:\/\/localhost\/mcp\?tools=core` — get_app, who_am_i\n/)
    expect(guide).toContain('- **every tool** — 4 tools: `http://localhost/mcp` (or `?tools=all`)')
  })

  it('changes nothing for a server whose tools are all in core', async () => {
    const plain = TOOLS.map((one) => ({ ...one, toolset: undefined }))
    const { app, factory, rpc, listed } = await sampleApi(plain)
    expect((await rpc('/mcp?tools=browse', 'server/discover')).result.instructions).toBe('Find apps.')
    expect(await listed('/mcp?tools=browse')).toHaveLength(4)
    expect((await listed('/mcp'))[0]!._meta).not.toHaveProperty('api-kit/toolsets')
    expect(factory.toolsets()).toEqual([])
    expect(await (await app.request('/mcp/server-card')).json()).not.toHaveProperty('_meta')
    expect(await (await app.request('/agents/mcp.md', { headers: auth })).text()).toContain('One set: all 4 tools at `http://localhost/mcp`.')
  })
})

describe('toolsets in the guide', () => {
  it('reads the toolsets a playbook declares in its frontmatter', () => {
    expect(playbookToolsets('---\ntoolsets: [core, Flows]\n---\n# Sort')).toEqual(['core', 'flows'])
    expect(playbookToolsets("---\nname: x\ntoolsets: core, 'admin'\n---\n")).toEqual(['core', 'admin'])
    expect(playbookToolsets('# No frontmatter\n\ntoolsets: [core]\n')).toBeUndefined()
    expect(playbookToolsets('---\nname: x\n---\n')).toBeUndefined()
  })

  it('adds the line that says how to connect, with the URL or, over MCP, the query', () => {
    const playbook = SKILL_FILES['skills/sample/references/take-notes.md']
    expect(withToolsetsLine(playbook, 'https://x.example/mcp')).toBe(
      '---\ntoolsets: [core, notes]\n---\n\nConnect to `https://x.example/mcp?tools=core,notes` for this playbook\'s tools (the core, notes toolsets).\n\n# Take notes\n\nKeep a note on an app.\n\n1. `get_app`, then `add_note`.\n',
    )
    expect(withToolsetsLine(playbook)).toContain("\nThis playbook's tools are in the core, notes toolsets: connect to the MCP URL with `?tools=core,notes`.\n\n# Take notes")
    expect(withToolsetsLine(SKILL_FILES['skills/sample/references/look-around.md'], 'https://x.example/mcp')).toBe(SKILL_FILES['skills/sample/references/look-around.md'])
  })

  it('serves each playbook with its connect line, and the MCP prompt with the query, described by its first paragraph', async () => {
    const { app } = await sampleApi(TOOLS, '/mcp', SKILL_FILES)
    expect(await (await app.request('/skills/sample/references/take-notes.md', { headers: auth })).text()).toContain('Connect to `http://localhost/mcp?tools=core,notes`')
    expect(await (await app.request('/skills/sample/references/look-around.md', { headers: auth })).text()).toBe(SKILL_FILES['skills/sample/references/look-around.md'])
    const { prompts } = await guideSkills({ files: SKILL_FILES })
    const notes = prompts.find((one) => one.name === 'take-notes')!
    expect(notes).toMatchObject({ title: 'Take notes', description: 'Keep a note on an app.' })
    // A paragraph wrapped over lines is read whole
    expect(prompts.find((one) => one.name === 'look-around')).toMatchObject({ description: 'See what there is, every app and every note.' })
    expect(notes.text({})).toContain('connect to the MCP URL with `?tools=core,notes`')
  })

  it('names the query alone in a playbook when MCP is mounted per space', async () => {
    const { app } = await sampleApi(TOOLS, '/s/:space/mcp', SKILL_FILES)
    expect(await (await app.request('/skills/sample/references/take-notes.md', { headers: auth })).text()).toContain('connect to the MCP URL with `?tools=core,notes`')
  })

  it('finds what keeps the toolsets from serving agents: core over budget, unknown sets, tools outside a playbook’s sets, undeclared playbooks', () => {
    expect(toolsetGaps(TOOLS, SKILL_FILES)).toEqual(['skills/sample/references/look-around.md: declares no toolsets: add `toolsets: [core, …]` to its frontmatter, naming the sets its tools are in'])
    const files = {
      'llms.txt': 'Connect to /mcp?tools=core,flwos for most jobs; /mcp?tools=all lists every tool.',
      'skills/sample/references/take-notes.md': '---\ntoolsets: [core, nots]\n---\n\n# Take notes\n\n`get_app`, `list_apps`, then `add_note`; `not_a_tool` is ignored.\n',
    }
    expect(toolsetGaps(TOOLS, files)).toEqual([
      'llms.txt: ?tools= names "flwos", a toolset this app doesn\'t have (core, browse, notes)',
      'skills/sample/references/take-notes.md: toolsets: names "nots", a toolset this app doesn\'t have (core, browse, notes)',
      'skills/sample/references/take-notes.md: names `list_apps` (browse), outside its toolsets core, nots',
      'skills/sample/references/take-notes.md: names `add_note` (notes), outside its toolsets core, nots',
    ])
    expect(toolsetGaps(TOOLS, new Map(), { budget: { bytes: 100 } })).toEqual([expect.stringMatching(/^core: ~\d+ KB with 2 tools, over ~1 KB: move one job's tools to their own set/)])
    // The tool count is advice (`kit mcp size` notes it) unless an app holds itself to one
    expect(toolsetGaps(TOOLS, new Map(), { budget: { bytes: 30_000, tools: 1 } })).toEqual([expect.stringMatching(/^core: ~\d+ KB with 2 tools, over 1 tools:/)])
    expect(toolsetGaps([...TOOLS, ...Array.from({ length: 40 }, (_, at) => tool(`get_${at}`, '/api/v1/me'))], new Map())).toEqual([])
  })

  it('asks nothing of the playbooks while every tool is in core', () => {
    const plain = TOOLS.map((one) => ({ ...one, toolset: undefined }))
    const files = { ...SKILL_FILES, 'skills/sample/references/take-notes.md': '---\ntoolsets: [core]\n---\n\n# Take notes\n\n`add_note`\n' }
    expect(toolsetGaps(plain, files)).toEqual([])
  })
})

describe('toolsets on the kit’s own tools', () => {
  it('puts a part’s tools in the set it is given and leaves them in core without one', () => {
    expect(keyTools().every((one) => one.toolset === undefined)).toBe(true)
    const keys = keyTools({ toolset: 'admin' })
    expect(keys.map((one) => [one.name, toolsetsOf(one)])).toEqual([
      ['who_am_i', ['core', 'admin']],
      ['list_keys', ['admin']],
      ['get_key', ['admin']],
      ['create_key', ['admin']],
      ['delete_key', ['admin']],
    ])
    for (const tools of [teamTools({ toolset: 'admin' }), switchTools({ toolset: 'admin' }), telemetryTools({ toolset: ['admin', 'ops'] })])
      expect(tools.every((one) => toolsetsOf(one).includes('admin'))).toBe(true)
    expect(inToolset(undefined, TOOLS)).toEqual(TOOLS)
  })
})
