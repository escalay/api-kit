/** The key routes as MCP tools. */
import { z } from '@hono/zod-openapi'
import { SCOPES } from '../core/auth.js'
import { CORE_TOOLSET, inToolset, mcpTool, toolsetsOf, type McpTool } from '../mcp/index.js'

type Card = { id: string; name: string; start: string; createdBy: string; lastUsedAt: string | null; scopes: string[] }
const line = (row: Card) => `${row.name} · id ${row.id} · may ${row.scopes.join(', ')} · starts ${row.start} · made by ${row.createdBy} · last used ${row.lastUsedAt ?? 'never'}`

/**
 * The MCP tools for the key routes: who am I, list, read, make and revoke.
 *
 * @example
 * mcpServerFactory({ tools: [...FEATURE_TOOLS, ...keyTools()], … })
 * keyTools({ toolset: 'admin' }) // in the admin set; who_am_i in core too
 */
export const keyTools = ({ path = '/api/keys', mePath = '/api/me', toolset }: { path?: string; mePath?: string; toolset?: string | readonly string[] } = {}): McpTool[] => {
  const id = z.string().describe('The key’s id (`key_…`), from list_keys.')
  return inToolset(toolset, [
    mcpTool({
      name: 'who_am_i',
      // Every connection can check its key: in `core` and in the keys' own set
      ...(toolset === undefined ? {} : { toolset: [...new Set([CORE_TOOLSET, ...toolsetsOf({ toolset })])] }),
      title: 'Who am I',
      description: 'Who you are calling as (which key, person or agent) and whether you may make and revoke keys. Use it to check that a key works.',
      input: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
      cli: { name: 'auth status', examples: [{ run: 'auth status', about: 'Which key, person or agent you call as' }] },
      call: () => ({ path: mePath }),
      summarize: (json: { kind: string; name: string; keyId: string | null; canManageKeys: boolean; scopes: string[] }) => `Calling as ${json.kind} ${json.name}${json.keyId ? ` (key id ${json.keyId})` : ''}, with ${json.scopes.join(', ')}. ${json.canManageKeys ? 'May' : 'May not'} make or revoke keys.`,
    }),
    mcpTool({
      name: 'list_keys',
      title: 'API keys',
      description: 'The API keys made through the API, with when each was last used, and the names of the keys set in the deployment. The keys themselves are never shown again.',
      input: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false },
      cli: { name: 'key list', examples: [{ run: 'key list', about: 'Every key, and when each was last used' }] },
      call: () => ({ path }),
      summarize: (json: { fixedKeys: string[]; _embedded: { keys: Card[] } }) => [`Set in the deployment: ${json.fixedKeys.join(', ') || 'none'}`, ...(json._embedded.keys.length ? json._embedded.keys.map(line) : ['No keys made through the API.'])].join('\n'),
    }),
    mcpTool({
      name: 'get_key',
      title: 'One API key',
      description: 'One API key made through the API: name, start, maker, last use. Never the key itself.',
      input: z.object({ id }),
      annotations: { readOnlyHint: true, openWorldHint: false },
      cli: { name: 'key view', examples: [{ run: 'key view key_a1b2c3', about: 'One key: its name, start and last use' }] },
      call: ({ id }) => ({ path: `${path}/${id}` }),
      summarize: (row: Card) => line(row),
    }),
    mcpTool({
      name: 'create_key',
      title: 'Make an API key',
      description: 'Makes an API key for one app, machine or person and returns it once: hand it to its holder, never keep it in a file or a message. Only a key set in the deployment or a signed-in person may make keys.',
      input: z.object({
        name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/).describe('Who or what holds it, e.g. `billing-app`: lowercase letters, digits and hyphens.'),
        scopes: z.array(z.enum(SCOPES)).min(1).optional().describe('What it may do. Left out: read and write. Add admin only for a holder that manages the service itself.'),
      }),
      annotations: { openWorldHint: false },
      cli: { name: 'key create', examples: [{ run: 'key create --name billing-app', about: 'A key for the billing app, shown once' }] },
      call: (body) => ({ method: 'POST', path, body }),
      summarize: (json: Card & { key: string }) => `Made key ${json.name} (id ${json.id}). The key, shown only now: ${json.key}`,
    }),
    mcpTool({
      name: 'delete_key',
      title: 'Revoke an API key',
      description: 'Revokes an API key at once: its next request is refused. Only a key set in the deployment or a signed-in person may revoke keys.',
      input: z.object({ id }),
      annotations: { destructiveHint: true, openWorldHint: false },
      cli: { name: 'key delete', examples: [{ run: 'key delete key_a1b2c3 --yes', about: 'Revoke a key at once' }] },
      call: ({ id }) => ({ method: 'DELETE', path: `${path}/${id}` }),
      summarize: (_json: unknown, { id }) => `Revoked key ${id}.`,
    }),
  ])
}
