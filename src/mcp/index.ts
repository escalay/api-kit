/**
 * An MCP server (spec 2026-07-28, stateless Streamable HTTP; 2025-era clients served by the SDK's fallback) whose tools
 * are thin calls to the app's own HTTP routes, so the API and MCP can never disagree: same validation, same auth,
 * same problem details. A tool answers with a short text an agent reads first, the route's JSON as
 * `structuredContent` (matching `outputSchema` when given; see `structured` on `mcpServerFactory`), and
 * `resource_link`s for images. The skills folder is
 * served through the Skills extension (SEP-2640) and each playbook also as a prompt.
 *
 * @example
 * const tools = [mcpTool({ name: 'search_recipes', title: 'Search recipes', description: '…', input: z.object({ q: z.string() }),
 *   call: ({ q }) => ({ path: '/api/v1/search/recipes', query: { q } }), summarize: (page) => … })]
 * mountMcp(app, { factory: mcpServerFactory({ info, instructions, tools, callApi: inProcess(app) }), allowedHostnames: ['cookbook.example.com'] })
 * // a stdio client on a laptop: the same tools over HTTP with its own key (serveStdio is the SDK's:
 * // import { serveStdio } from '@modelcontextprotocol/server/stdio')
 * serveStdio(mcpServerFactory({ info, instructions, tools, callApi: overHttp(origin, process.env.COOKBOOK_API_KEY!) }))
 */
import { createMcpHandler, McpServer, MissingRequiredClientCapabilityError, originValidationResponse, ProtocolError, ProtocolErrorCode, ResourceTemplate, SERVER_INFO_META_KEY, SUPPORTED_PROTOCOL_VERSIONS, UriTemplate, type AuthInfo, type CallToolResult, type McpRequestContext, type McpServerFactory } from '@modelcontextprotocol/server'
import { SKILLS_EXTENSION_ID, type SkillCatalog } from '@modelcontextprotocol/server/ext/skills'
import { createHash } from 'node:crypto'
import { z } from '@hono/zod-openapi'
import type { Context, Hono } from 'hono'
import { CLI_META, cliOf, hintsOf, PENDING_META, PROBLEM_META, TOOLS_HASH_META, TOOLSETS_META, resourceCli, routeOf, templateVariables, type CallAt, type CliSpec } from '../core/cli.js'
import { attachSkills, instructionsWithSkills } from './skills.js'
import { ALL_TOOLSETS, checkToolsets, chooseToolsets, CORE_TOOLSET, requestedToolsets, toolsetsOf, toolsetSizes, toolsetsText, type ToolsetChoice } from './toolsets.js'
import { MODERN_PROTOCOL_VERSION, mountedOf, publicOriginOf, recordMounted, sendPublic, serverCard, SERVER_CARD_TYPE, WELL_KNOWN, type AgentBrand, type ServerIcon, type ToolsetSummary } from '../core/discovery.js'
import { neverKeep, readWithin } from '../core/guards.js'
import { randomLetters } from '../core/ids.js'
import { memoryStore, type KeyValueStore } from '../core/kv.js'
import { originOf, originOfRequest, pathWith } from '../core/hal.js'

type Query = Record<string, string | number | boolean | string[] | null | undefined>
export type ApiCall = { method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; path: string; query?: Query; body?: unknown }
export type CallApi = (call: ApiCall, auth: AuthInfo | undefined) => Promise<Response>

export type ToolAnnotations = { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean }
export type ResourceLinkOut = { uri: string; name: string; title?: string; description?: string; mimeType?: string }

export type McpTool<Input extends z.ZodObject = z.ZodObject> = {
  /** `snake_case`, 1–64 characters of `a-z0-9_`. */
  name: string
  title: string
  /** When to use it and what comes back — the model chooses tools by this. */
  description: string
  input: Input
  /** The route's 200 schema, when its shape is fixed: the JSON (sent as `structuredContent`) must match it. */
  output?: z.ZodTypeAny
  annotations?: ToolAnnotations
  /** `at.params`: the mount path's parameters (`/s/:space/mcp` → `{ space }`), decoded; encode each one put in a path. */
  call: (args: z.infer<Input>, at?: CallAt) => ApiCall
  /** The text an agent reads first: a few lines per result with ids and the links to follow. */
  summarize: (json: any, args: z.infer<Input>) => string
  /** Images or files worth attaching as `resource_link` blocks (at most a handful). */
  links?: (json: any) => ResourceLinkOut[]
  /** The route it calls, `GET /api/v1/recipes/{id}`, when `routeOf` can't read it from `call` (a path built in steps). */
  route?: string
  /** Its command, noun then verb (`'mail wait'`), with examples run without the bin (`'mail wait adr_1 --timeout 30'`). */
  cli?: CliSpec
  /** The toolsets it is in (`'flows'`, or several); `core` when left out. A client picks sets with `/mcp?tools=core,flows`. */
  toolset?: string | readonly string[]
}

/** Where a tool's route is published in its MCP listing, so a gateway can tell which tool a guide's route means. */
export const ROUTE_META = 'api-kit/route'

/** Keeps the input type when building a list of tools. */
export const mcpTool = <Input extends z.ZodObject>(tool: McpTool<Input>) => tool as unknown as McpTool

/**
 * A resource a client can attach (a recipe with its picture, a menu's courses): a URI template and the API calls whose
 * answers make it up — JSON as text, anything else (images) as a blob. Read through the routes with the caller's
 * credentials, like tools.
 */
export type McpResource = {
  name: string
  title: string
  description: string
  /** RFC 6570, e.g. `cookbook://recipes/{id}`. */
  uriTemplate: string
  /** The calls whose answers make up the resource, in order; an `optional` one (an image) is left out when it fails. */
  read: (variables: Record<string, string>, at?: CallAt) => (ApiCall & { optional?: boolean })[]
  /** Its command, noun then verb (`'mail headers'`); the template's path variables are its positional arguments. */
  cli?: CliSpec
}

/** Keeps a resource's shape checked when building the list. */
export const mcpResource = (resource: McpResource) => resource

export type McpPrompt = { name: string; title: string; description: string; arguments?: z.ZodObject; text: (args: Record<string, string>) => string }

export type McpServerInfo = { name: string; version: string; title?: string; description?: string; websiteUrl?: string; icons?: ServerIcon[] }

/**
 * The server's identity with the brand's title, description, website and icons where `info` leaves them out, for the
 * origin it is served at. `inline: false` leaves the data icon out (what rides on every answer); no brand, `info` as it is.
 *
 * @example
 * serverInfoOf({ name: 'cookbook', version: '1.0.0' }, brand, 'https://cookbook.example.com').icons?.[0].src // 'data:image/png;base64,…'
 */
export const serverInfoOf = (info: McpServerInfo, brand: AgentBrand | undefined, origin: string | null, { inline = true }: { inline?: boolean } = {}): McpServerInfo => {
  if (!brand) return info
  const websiteUrl = info.websiteUrl ?? brand.websiteUrl
  const icons = info.icons ?? brand.icons(origin, { inline })
  return { ...info, title: info.title ?? brand.title, description: info.description ?? brand.description, ...(websiteUrl ? { websiteUrl } : {}), ...(icons.length ? { icons } : {}) }
}

const HOUR = 3_600_000

/** A problem+json body (or anything else) as one line an agent can act on. */
export const problemText = (json: any, status: number, retryAfter?: string | null) => {
  const title = json && typeof json === 'object' && 'title' in json ? `${json.status ?? status} ${json.code ?? ''} ${json.title}: ${json.detail ?? ''}` : `HTTP ${status}`
  const fields = Array.isArray(json?.errors) ? json.errors.flatMap((issue: unknown) => {
    if (!issue || typeof issue !== 'object' || !('message' in issue) || typeof issue.message !== 'string') return []
    const path = 'path' in issue && typeof issue.path === 'string' ? issue.path : 'input'
    return [`${path}: ${issue.message}`]
  }) : []
  return [title, ...fields, ...(retryAfter ? [`Retry-After: ${retryAfter}`] : [])].join(' ').replace(/\s+/g, ' ').trim()
}

type RoutedTool = { name: string; method: string; pattern: RegExp }
const routedOf = new WeakMap<readonly McpTool[], RoutedTool[]>()
/** `GET /api/models/{id}` as a test for a path written in text (`/api/models/m1` or `/api/models/{id}`). */
const routePattern = (path: string) => new RegExp(`^${path.split(/\{[^}]+\}/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^/]+')}/?$`)
/** A route in a sentence: `GET /api/models`, up to the first space, quote, bracket or closing punctuation. */
const ROUTE_IN_TEXT = /\b(GET|POST|PUT|PATCH|DELETE) (\/[^\s`'"(),;]*[^\s`'"(),;.:])/g

/**
 * Text an agent reads over MCP with each route in it named by the tool that calls it, so a problem written for HTTP
 * (`GET /api/models says what is missing`) tells an MCP client what to call: `GET /api/models (\`get_models\`) says …`.
 * A route already followed by a bracket, or that no tool calls, is left as it is. The answer over HTTP never changes.
 *
 * @example
 * withToolNames('Write it with POST /api/flows.', TOOLS) // → 'Write it with POST /api/flows (`create_flow`).'
 */
export const withToolNames = (text: string, tools: readonly McpTool[]) => {
  let routed = routedOf.get(tools)
  if (!routed) {
    routed = tools.flatMap((tool) => {
      const route = routeOf(tool)?.split(' ')
      return route?.length === 2 ? [{ name: tool.name, method: route[0]!, pattern: routePattern(route[1]!) }] : []
    })
    routedOf.set(tools, routed)
  }
  return text.replace(ROUTE_IN_TEXT, (whole, method: string, path: string, at: number) => {
    if (text.slice(at + whole.length).startsWith(' (')) return whole
    const tool = routed!.find((one) => one.method === method && one.pattern.test(path.split('?')[0]!))
    return tool ? `${whole} (\`${tool.name}\`)` : whole
  })
}

/**
 * An answer's body as an RFC 9457 problem that always has its `status`, also when the body was not a problem.
 *
 * @example
 * problemOf(null, 502) // → { type: 'about:blank', title: 'HTTP 502', status: 502 }
 */
export const problemOf = (json: any, status: number): Record<string, unknown> & { status: number } =>
  json && typeof json === 'object' && 'title' in json ? { ...json, status: typeof json.status === 'number' ? json.status : status } : { type: 'about:blank', title: `HTTP ${status}`, status }

/** How a slow call stands: its answer, or (`pending`, the run's id, and `location`, its path) a run still working. */
/** A call's outcome: its answer, or the run still pending (and where), or `failed` when the run itself failed. */
export type Waited = { response: Response; pending: string | null; location: string | null; failed?: boolean }

const POLL_MS = 3000

/**
 * The MCP Tasks extension (SEP-2663, protocol 2026-07-28): a slow tool call answers a task, polled with `tasks/get`.
 *
 * @example
 * discover.capabilities.extensions[TASKS_EXTENSION] // {}: this server takes tasks
 */
export const TASKS_EXTENSION = 'io.modelcontextprotocol/tasks'
const TASK_KIND = 'mcp-task'
const DAY = 86_400_000
/** How often a client polls a working task, unless the run's `Retry-After` says otherwise. */
const TASK_POLL_MS = 5000

/** Whether this request's client declared the Tasks extension (its `_meta` client capabilities, per request). */
const declaresTasks = (ctx: { mcpReq?: { envelope?: Record<string, unknown> } } | undefined) => {
  const capabilities = ctx?.mcpReq?.envelope?.['io.modelcontextprotocol/clientCapabilities'] as { extensions?: Record<string, unknown> } | undefined
  return Boolean(capabilities?.extensions?.[TASKS_EXTENSION])
}

/** Who a task belongs to: the caller `mountMcp` authenticated (an OAuth agent by its client and grant). */
const taskOwnerOf = (auth: AuthInfo | undefined) => auth?.extra?.keyId ? `stored-key:${auth.extra.keyId}` : `${auth?.clientId ?? 'anonymous'}/${String(auth?.extra?.grant ?? '-')}`

type StoredTask = {
  owner: string
  tool: string
  args: Record<string, unknown>
  location: string
  createdAt: string
  lastUpdatedAt: string
  ttlMs: number
  cancelRequested?: boolean
  /** The answer, once the run ended: read again from the store, never by running anything twice. */
  result?: CallToolResult
}

/** A call's answer, or the run it started when it answered 202 with a `Location`. */
const waitedOf = (response: Response): Waited => {
  const location = response.headers.get('location')
  return response.status === 202 && location ? { response, pending: location.split('/').pop()!, location } : { response, pending: null, location: null }
}

/** A path for `callApi` from a link's absolute `href`. */
const pathOf = (href: string) => {
  const url = new URL(href, 'http://localhost')
  return url.pathname + url.search
}

/**
 * The caller's auth for one JSON-RPC call: its Idempotency-Key gets the call's id, so the calls of one batch never
 * share a key, and a retried call (the same id) runs its route once.
 */
const perCallAuth = (auth: AuthInfo | undefined, id: string | number): AuthInfo | undefined => {
  const headers = (auth?.extra?.headers ?? {}) as Record<string, string>
  const key = headers['idempotency-key']
  return key && auth ? { ...auth, extra: { ...auth.extra, headers: { ...headers, 'idempotency-key': `${key}:${id}` } } } : auth
}

/** The caller's auth without its Idempotency-Key: a call made again after its run is done wants the result, not the 202 kept for that key. */
const freshCallOf = (auth: AuthInfo | undefined): AuthInfo | undefined => {
  const { 'idempotency-key': _key, ...headers } = (auth?.extra?.headers ?? {}) as Record<string, string>
  return auth && { ...auth, extra: { ...auth.extra, headers } }
}

/**
 * Polls a slow call's run (its `Location`) until `waitMs` has passed, looking at least once. Done: the answer is the
 * run's `_links.result` when it names one, else the call made once more (a slow route caches its answer: the
 * standard's 202 rule); a call that answers 202 again started another run, which is pending in turn. Failed: the
 * run's answer. It never makes the call again while the run works, so a call with side effects isn't repeated.
 *
 * @example
 * const { response, location } = await pollRun(callApi, tool.call(args), stored.location, auth, 0)
 */
export const pollRun = async (callApi: CallApi, call: ApiCall, location: string, auth: AuthInfo | undefined, waitMs: number): Promise<Waited> => {
  const until = Date.now() + waitMs
  for (;;) {
    const run = await callApi({ path: location }, auth)
    const { status, _links } = ((await run.clone().json().catch(() => null)) ?? {}) as { status?: string; _links?: { result?: { href?: string } } }
    if (status === 'done') {
      const result = _links?.result?.href
      return waitedOf(await callApi(result ? { path: pathOf(result) } : call, freshCallOf(auth)))
    }
    if (status === 'failed') return { response: run, pending: null, location: null, failed: true }
    if (Date.now() >= until) return { response: run, pending: location.split('/').pop()!, location }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
  }
}

/**
 * Makes a call; a slow route answers 202 with a run in `Location`, which `pollRun` polls (up to `waitMs`), so a client
 * sees one answer. Past the wait it says which run to check, and where.
 *
 * @example
 * const { response, pending, location } = await callWaiting(callApi, tool.call(args), auth, 60_000)
 */
export const callWaiting = async (callApi: CallApi, call: ApiCall, auth: AuthInfo | undefined, waitMs: number): Promise<Waited> => {
  const answered = waitedOf(await callApi(call, auth))
  return answered.location ? pollRun(callApi, call, answered.location, auth, waitMs) : answered
}

/**
 * A URI template whose query variables (`{?format}`) may be left out or given in part: the SDK's own match needs every
 * one, so `mail://messages/m1/body` would find no resource.
 */
const lenientTemplate = (template: string) => {
  const strict = new UriTemplate(template)
  const bare = template.replace(/\{[?&][^}]*\}/g, '')
  if (bare === template) return strict
  const plain = new UriTemplate(bare)
  const { query } = templateVariables(template)
  return Object.assign(strict, {
    match: (uri: string) => {
      const exact = UriTemplate.prototype.match.call(strict, uri)
      if (exact) return exact
      const [path = '', search = ''] = uri.split('?')
      const found = plain.match(path)
      return found && { ...found, ...Object.fromEntries([...new URLSearchParams(search)].filter(([name]) => query.includes(name))) }
    },
  })
}

/** A resource's command as `resources/templates/list` publishes it. */
const resourceMeta = (resource: McpResource) => {
  const { name, positional, examples } = resourceCli(resource)
  return { name, positional, examples }
}

/** The mount path's parameters `mountMcp` put in `authInfo`; none over stdio. */
const callAtOf = (auth: AuthInfo | undefined): CallAt => ({ params: (auth?.extra?.params ?? {}) as Record<string, string> })

const hashes = new WeakMap<McpTool[], string>()

/**
 * `tasks/get`, `tasks/update` and `tasks/cancel` (the Tasks extension) over the task store. A task is a run a tool's
 * route answered 202 for: `tasks/get` polls it once, never calling the tool again, and answers the tool's own result
 * once it ended (a run that failed is `completed` with an error result: `failed` is for protocol errors only).
 * `tasks/cancel` posts to the run's `_links.cancel` when it has one; cancelling is a request, not a promise.
 */
const registerTasks = (
  server: McpServer,
  { store, callApi, byName, structured, listed, named }: { store: KeyValueStore; callApi: CallApi; byName: Map<string, McpTool>; structured: 'always' | 'withOutput'; listed: Record<string, unknown>; named: (text: string) => string },
) => {
  const params = { params: z.object({ taskId: z.string().max(200) }).passthrough(), result: z.object({}).passthrough() }
  type Ctx = { http?: { authInfo?: AuthInfo }; mcpReq?: { envelope?: Record<string, unknown> } }
  const load = async (taskId: string, ctx: Ctx) => {
    if (!declaresTasks(ctx)) throw new MissingRequiredClientCapabilityError({ requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } } as never, `Declare the ${TASKS_EXTENSION} extension in this request's client capabilities to use tasks.`)
    const stored = (await store.get(TASK_KIND, taskId)) as StoredTask | null
    // Another caller's task reads as unknown, like one that expired
    if (!stored || stored.owner !== taskOwnerOf(ctx.http?.authInfo)) throw new ProtocolError(ProtocolErrorCode.InvalidParams, `No task ${taskId} (tasks are kept for ${Math.round((stored?.ttlMs ?? DAY) / 3_600_000)} h, for the caller that started them).`)
    return structuredClone(stored)
  }
  const save = (taskId: string, stored: StoredTask) => store.put(TASK_KIND, taskId, stored as never, Math.floor((Date.parse(stored.createdAt) + stored.ttlMs) / 1000))
  const shape = (taskId: string, stored: StoredTask) => ({ taskId, createdAt: stored.createdAt, lastUpdatedAt: stored.lastUpdatedAt, ttlMs: stored.ttlMs })

  server.server.setRequestHandler('tasks/get', params as never, (async ({ taskId }: { taskId: string }, ctx: Ctx) => {
    const stored = await load(taskId, ctx)
    const tool = byName.get(stored.tool)
    if (stored.result) return { ...shape(taskId, stored), status: stored.cancelRequested ? 'cancelled' : 'completed', ...(stored.cancelRequested ? {} : { result: stored.result }) }
    if (!tool) throw new ProtocolError(ProtocolErrorCode.InternalError, `The tool ${stored.tool} is gone from this server.`)
    const { response, pending, failed } = await pollRun(callApi, tool.call(stored.args as never, callAtOf(ctx.http?.authInfo)), stored.location, ctx.http?.authInfo, 0)
    const json = await response.json().catch(() => null)
    stored.lastUpdatedAt = new Date().toISOString()
    if (pending) {
      await save(taskId, stored)
      const retry = Number(response.headers.get('retry-after'))
      return { ...shape(taskId, stored), status: 'working', statusMessage: `Run ${pending} is working.`, pollIntervalMs: retry > 0 ? retry * 1000 : TASK_POLL_MS }
    }
    // A failed run is its route's problem (not a protocol error): the tool's error result, as its call would have given
    stored.result = toolAnswer(tool, response, json, stored.args, structured, listed, named, failed)
    await save(taskId, stored)
    if (stored.cancelRequested) return { ...shape(taskId, stored), status: 'cancelled' }
    return { ...shape(taskId, stored), status: 'completed', result: stored.result }
  }) as never)

  server.server.setRequestHandler('tasks/update', params as never, (async ({ taskId }: { taskId: string }, ctx: Ctx) => {
    // No task asks for input (yet): there is nothing to answer, only the acknowledgement
    await load(taskId, ctx)
    return {}
  }) as never)

  server.server.setRequestHandler('tasks/cancel', params as never, (async ({ taskId }: { taskId: string }, ctx: Ctx) => {
    const stored = await load(taskId, ctx)
    if (!stored.result) {
      const run = (await (await callApi({ path: stored.location }, ctx.http?.authInfo)).json().catch(() => null)) as { _links?: { cancel?: { href?: string } } } | null
      const cancel = run?._links?.cancel?.href
      if (cancel) await callApi({ method: 'POST', path: pathOf(cancel), body: {} }, ctx.http?.authInfo)
      stored.cancelRequested = true
      stored.lastUpdatedAt = new Date().toISOString()
      await save(taskId, stored)
    }
    return {}
  }) as never)
}

/**
 * A tool's answer to a finished call: its summary (and JSON), or the problem as an error result; a run that failed
 * (`failed`) answers the run's own problem, never a summary of it.
 */
const toolAnswer = (tool: McpTool, response: Response, json: unknown, args: Record<string, unknown>, structured: 'always' | 'withOutput', listed: Record<string, unknown>, named: (text: string) => string, failed = false): CallToolResult => {
  if (failed) {
    // A run's body need not be a problem: say what it gives (a problem, an error, a detail, a message)
    const run = (json ?? {}) as { title?: string; detail?: unknown; error?: unknown; message?: unknown }
    const why = run.title ? problemText(json, 500) : [run.detail, run.error, run.message].find((part) => typeof part === 'string' && part) ?? 'no reason given'
    // A run's body that is no problem still says why in the problem, so a client reading only _meta has the reason
    return { isError: true, content: [{ type: 'text', text: named(`The run failed: ${String(why)}`) }], _meta: { [PROBLEM_META]: run.title ? problemOf(json, 500) : { type: 'about:blank', title: 'The run failed', detail: String(why), status: 500 }, ...listed } }
  }
  if (!response.ok) return { isError: true, content: [{ type: 'text', text: named(problemText(json, response.status, response.headers.get('retry-after'))) }], _meta: { [PROBLEM_META]: problemOf(json, response.status), ...(oversized.has(response) ? { truncated: true } : {}), ...listed } }
  return {
    content: [{ type: 'text', text: tool.summarize(json, args as never) }, ...(tool.links?.(json) ?? []).map((link) => ({ type: 'resource_link' as const, ...link }))],
    ...(json && typeof json === 'object' && (structured === 'always' || tool.output) ? { structuredContent: json as Record<string, unknown> } : {}),
    _meta: listed,
  }
}
/**
 * A short hash of what `tools/list` and `resources/templates/list` say: each tool's name, words, schemas, hints and
 * `_meta`, each resource's. Made once per tool list, on the first request (never at global scope, for Workers).
 *
 * @example
 * toolsHashOf(TOOLS, RESOURCES) // → '3f9a0c1e2b7d4a58'
 */
export const toolsHashOf = (tools: McpTool[], resources: McpResource[] = []) => {
  const known = hashes.get(tools)
  if (known) return known
  const listing = {
    tools: tools.map((tool) => ({ name: tool.name, title: tool.title, description: tool.description, input: z.toJSONSchema(tool.input, { io: 'input' }), output: tool.output ? z.toJSONSchema(tool.output, { io: 'output', unrepresentable: 'any' }) : null, hints: hintsOf(tool), route: routeOf(tool) ?? null, cli: cliOf(tool), toolset: tool.toolset })),
    resources: resources.map((resource) => ({ name: resource.name, title: resource.title, description: resource.description, uriTemplate: resource.uriTemplate, cli: resourceCli(resource) })),
  }
  const hash = createHash('sha256').update(JSON.stringify(listing)).digest('hex').slice(0, 16)
  hashes.set(tools, hash)
  return hash
}

type StandardJson = { target: string; libraryOptions?: Record<string, unknown> }
type StandardSchemaWithJson = { '~standard': { version: 1; vendor: string; validate: (value: unknown, options?: unknown) => unknown; jsonSchema: Record<'input' | 'output', (options: StandardJson) => Record<string, unknown>> } }
const listedSchemas = new WeakMap<object, StandardSchemaWithJson>()
/**
 * The schema as the SDK takes it, with its JSON Schema made once per isolate instead of for every server built (one
 * per request) and every `tools/list`; validation stays the schema's own. Made on first use, never at global scope.
 *
 * @example
 * server.registerTool(tool.name, { inputSchema: listedSchema(tool.input), … }, handler)
 */
const listedSchema = (schema: z.ZodTypeAny) => {
  const known = listedSchemas.get(schema)
  if (known) return known
  const standard = (schema as unknown as StandardSchemaWithJson)['~standard']
  const made = new Map<string, Record<string, unknown>>()
  const once = (io: 'input' | 'output') => (options: StandardJson) => {
    const key = `${io} ${JSON.stringify(options ?? {})}`
    if (!made.has(key)) made.set(key, standard.jsonSchema[io](options))
    return made.get(key)!
  }
  const listed: StandardSchemaWithJson = { '~standard': { version: 1, vendor: standard.vendor, validate: (value, options) => standard.validate(value, options), jsonSchema: { input: once('input'), output: once('output') } } }
  listedSchemas.set(schema, listed)
  return listed
}

/** pollerOf finds the tool that reads a run's location (`GET /api/v1/runs/{id}` → `get_run`) and the arguments for it. */
const pollerOf = (tools: McpTool[], location: string) => {
  const path = location.replace(/^https?:\/\/[^/]+/, '').split('?')[0]!
  for (const tool of tools) {
    const route = routeOf(tool)
    if (!route?.startsWith('GET ')) continue
    const parts = route.slice(4).split('?')[0]!.split(/\{(\w+)\}/)
    const names = parts.filter((_, i) => i % 2 === 1)
    const match = new RegExp(`^${parts.map((part, i) => (i % 2 ? '([^/]+)' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('')}$`).exec(path)
    if (match && names.length) return { tool: tool.name, args: Object.fromEntries(names.map((name, i) => [name, decodeURIComponent(match[i + 1]!)])) }
  }
  return undefined
}

/** What one connection lists: its tools (the same array for the same selection), the instructions for it, the tools-hash. */
const oversized = new WeakSet<Response>()

/** Bound the source before any polling or tool code clones or parses it. */
const cappedApi = (callApi: CallApi, maxBytes: number): CallApi => async (call, auth) => {
  const response = await callApi(call, auth)
  if (!response.body) return response
  const body = await readWithin(response.body, maxBytes)
  if (body) return new Response(body, response)
  const refusal = Response.json({ title: 'Result too large', status: 413, code: 'payload_too_large', detail: `The result exceeds ${maxBytes} bytes. Ask for a smaller page or fewer fields.` }, { status: 413 })
  oversized.add(refusal)
  return refusal
}

export type McpSelection = { tools: McpTool[]; instructions: string; hash: string; choice: ToolsetChoice | null }

/**
 * A factory that also carries its server info and tools, so `mountMcp` can publish the card and the guide can list the
 * tools. `select(url)` is what a request to `url` lists (its `tools` query picks toolsets); `toolsets()` each set with
 * its size, `[]` when every tool is in `core`.
 */
export type AgentMcpFactory = McpServerFactory & { extensions?: Record<string, object>; info: McpServerInfo; tools: McpTool[]; resources: McpResource[]; instructions?: string; prompts?: McpPrompt[]; brand?: AgentBrand; select: (url?: string) => McpSelection; toolsets: () => ToolsetSummary[] }

/**
 * The MCP server over the tools. `toolsTtlMs`: how long clients may cache `tools/list` (default an hour); shorter when
 * the tools change without a deploy. `structured`: when a tool's JSON answer rides as `structuredContent`: `'always'`
 * (the default; the app's CLI reads it for `--json`), or `'withOutput'`, only for a tool with an `output` schema, for
 * clients that show `structuredContent` instead of the text. `brand`: the server's title, description, website and icons
 * (`mountMcp` passes the app's own, from `createAgentApi({ brand })`, so give it here only for a stdio server). A request
 * whose URL asks for toolsets (`/mcp?tools=core,flows`) gets only their tools, and instructions that list every set; a
 * plain `/mcp` (and stdio) gets every tool.
 *
 * @example
 * mcpServerFactory({ info, instructions, tools, callApi: inProcess(app), structured: 'withOutput' })
 */
export const mcpServerFactory = ({ info, instructions, tools, resources = [], prompts = [], skills, callApi: rawApi, maxBytes, waitMs = 60_000, toolsTtlMs = HOUR, structured = 'always', brand: ownBrand, tasks }: { info: McpServerInfo; instructions: string; tools: McpTool[]; resources?: McpResource[]; prompts?: McpPrompt[]; skills?: SkillCatalog; callApi: CallApi; maxBytes?: number; waitMs?: number; toolsTtlMs?: number; structured?: 'always' | 'withOutput'; brand?: AgentBrand; tasks?: false | { store?: KeyValueStore; ttlMs?: number } }): AgentMcpFactory => {
  if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 1)) throw new RangeError('maxBytes must be a positive integer')
  const callApi = maxBytes === undefined ? rawApi : cappedApi(rawApi, maxBytes)
  // Tasks outlive one request (the server is stateless): kept in a store, in memory unless the app gives one
  const taskStore = tasks === false ? null : (tasks?.store ?? memoryStore())
  const taskTtlMs = (tasks && tasks.ttlMs) || DAY
  const extensions = { ...(taskStore ? { [TASKS_EXTENSION]: {} } : {}), ...(skills ? { [SKILLS_EXTENSION_ID]: { directoryRead: true } } : {}) }
  if (taskStore && !(tasks && tasks.store) && globalThis.navigator?.userAgent === 'Cloudflare-Workers') console.warn('mcpServerFactory: MCP tasks are kept in memory; on Workers pass tasks: { store } in the database (dbOAuthStore(db) fits)')
  const byName = new Map(tools.map((tool) => [tool.name, tool]))
  // A problem written for HTTP names the tool for each route it mentions: every tool, also one outside the selection
  const named = (text: string) => withToolNames(text, tools)
  checkToolsets(tools)
  const said = instructionsWithSkills(instructions, skills)
  const grouped = tools.some((tool) => toolsetsOf(tool).some((name) => name !== CORE_TOOLSET))
  // One tools array per selection of existing sets (never per query string), so each keeps one hash
  const chosen = new Map<string, McpTool[]>()
  const select = (url?: string): McpSelection => {
    if (!grouped) return { tools, instructions: said, hash: toolsHashOf(tools, resources), choice: null }
    const sizes = toolsetSizes(tools)
    const choice = chooseToolsets(requestedToolsets(url), sizes.sets.map((set) => set.name))
    const key = choice.sets?.join(',') ?? ALL_TOOLSETS
    let listed = chosen.get(key)
    if (!listed) chosen.set(key, (listed = choice.sets ? tools.filter((tool) => toolsetsOf(tool).some((name) => choice.sets!.includes(name))) : tools))
    return { tools: listed, instructions: `${said}\n\n${toolsetsText(sizes, choice, url ? new URL(url).pathname : '/mcp')}`, hash: toolsHashOf(listed, resources), choice }
  }
  return Object.assign((ctx?: McpRequestContext & { brand?: AgentBrand }) => {
  // Lists only change with a deploy: let clients cache them for an hour
  const cached = { ttlMs: HOUR, cacheScope: 'private' as const }
  // 2026-07-28 stamps serverInfo on every answer: the inline icon (kilobytes) rides only on discover; 2025's initialize takes it whole
  const brand = ctx?.brand ?? ownBrand
  // No request (stdio): this server is the connection's only identity, so it takes the whole of it
  const whole = ctx?.era !== 'modern' || !ctx.requestInfo || ctx.requestInfo.headers.get('mcp-method') === 'server/discover'
  const selection = select(ctx?.requestInfo?.url)
  const identity = serverInfoOf(info, brand, ctx?.requestInfo ? originOfRequest(ctx.requestInfo) : null, { inline: whole })
  const server = new McpServer(identity, { instructions: selection.instructions, cacheHints: { 'server/discover': cached, 'tools/list': { ...cached, ttlMs: toolsTtlMs }, 'prompts/list': cached, 'resources/list': cached, 'resources/templates/list': cached }, ...(taskStore && ctx?.era === 'modern' ? { capabilities: { extensions: { [TASKS_EXTENSION]: {} } } as never } : {}) })
  // Clients that cache the list learn from any answer that it changed
  const listed = { [TOOLS_HASH_META]: selection.hash }
  for (const tool of selection.tools) {
    const route = routeOf(tool)
    const cli = cliOf(tool)
    server.registerTool(
      tool.name,
      { title: tool.title, description: tool.description, inputSchema: listedSchema(tool.input) as unknown as typeof tool.input, ...(tool.output ? { outputSchema: listedSchema(tool.output) as unknown as typeof tool.output } : {}), annotations: { title: tool.title, ...hintsOf(tool) }, _meta: { ...(route ? { [ROUTE_META]: route } : {}), [CLI_META]: { name: cli.name, positional: cli.positional, examples: cli.examples }, ...(grouped ? { [TOOLSETS_META]: toolsetsOf(tool) } : {}), ...listed } },
      async (args: Record<string, unknown>, ctx): Promise<CallToolResult> => {
        // A client that takes tasks gets one at once for a slow call; any other waits up to waitMs, then is told how to poll
        const asTask = Boolean(taskStore) && declaresTasks(ctx as never)
        const { response, pending, location, failed } = await callWaiting(callApi, tool.call(args as never, callAtOf(ctx.http?.authInfo)), perCallAuth(ctx.http?.authInfo, ctx.mcpReq.id), asTask ? 0 : waitMs)
        const json = await response.json().catch(() => null)
        if (pending && location && asTask && taskStore) {
          const at = new Date().toISOString()
          // Random beyond the run id: a task id is a capability, and the run id is in its run's links
          const taskId = `tsk_${randomLetters(24)}`
          const stored: StoredTask = { owner: taskOwnerOf(ctx.http?.authInfo), tool: tool.name, args, location, createdAt: at, lastUpdatedAt: at, ttlMs: taskTtlMs }
          await taskStore.put(TASK_KIND, taskId, stored as never, Math.floor((Date.now() + taskTtlMs) / 1000))
          const retry = Number(response.headers.get('retry-after'))
          return { resultType: 'task', taskId, status: 'working', statusMessage: `Run ${pending} is working.`, createdAt: at, lastUpdatedAt: at, ttlMs: taskTtlMs, pollIntervalMs: retry > 0 ? retry * 1000 : TASK_POLL_MS, _meta: { [PENDING_META]: { run: pending, location }, ...listed } } as never
        }
        if (pending) {
          // An agent may have only the tools: name the one that polls, when there is one
          const poller = location ? pollerOf(selection.tools, location) : undefined
          const poll = poller ? `Call ${poller.tool} with ${JSON.stringify(poller.args)}` : `GET ${location}`
          // A run that links its result is read there: the same call again would start the work over
          const linked = Boolean((json as { _links?: { result?: unknown } } | null)?._links?.result)
          const then = linked
            ? `, then follow its _links.result for the answer. Do not call ${tool.name} again for it: that would start the work over.`
            : `, then call ${tool.name} again with the same arguments (it answers at once when done).`
          const text = `Still working: run ${pending}. ${poll} until its status is done (the run is also in _meta["${PENDING_META}"])${then}`
          return { content: [{ type: 'text', text }], _meta: { [PENDING_META]: { run: pending, location, ...(linked ? { result: true } : {}) }, ...listed } }
        }
        return toolAnswer(tool, response, json, args, structured, listed, named, failed)
      },
    )
  }
  if (taskStore) registerTasks(server, { store: taskStore, callApi, byName, structured, listed, named })
  for (const prompt of prompts) {
    server.registerPrompt(prompt.name, { title: prompt.title, description: prompt.description, ...(prompt.arguments ? { argsSchema: prompt.arguments } : {}) } as never, ((args: Record<string, string> = {}) => ({
      description: prompt.description,
      messages: [{ role: 'user' as const, content: { type: 'text' as const, text: prompt.text(args) } }],
    })) as never)
  }
  for (const resource of resources) {
    server.registerResource(
      resource.name,
      new ResourceTemplate(lenientTemplate(resource.uriTemplate), { list: undefined }),
      { title: resource.title, description: resource.description, cacheHint: cached, _meta: { [CLI_META]: resourceMeta(resource) } },
      async (uri, variables, ctx) => {
        const auth = ctx.http?.authInfo
        const values = Object.fromEntries(Object.entries(variables).map(([key, value]) => [key, Array.isArray(value) ? value[0]! : String(value)]))
        const contents = []
        let remaining = maxBytes
        for (const { optional, ...call } of resource.read(values, callAtOf(auth))) {
          const response = await rawApi(call, auth)
          if (!response.ok && optional) {
            void response.body?.cancel().catch(() => undefined)
            continue
          }
          const type = response.headers.get('content-type')?.split(';')[0] ?? 'application/octet-stream'
          const text = /json|text|markdown/.test(type)
          const limit = remaining === undefined || text || !response.ok ? remaining : Math.floor(remaining / 4) * 3
          const bytes = limit === undefined ? new Uint8Array(await response.arrayBuffer()) : await readWithin(response.body, limit)
          if (!bytes) return { contents, _meta: { truncated: true, maxBytes } }
          if (!response.ok) throw new Error(problemText(await new Response(bytes).json().catch(() => null), response.status, response.headers.get('retry-after')))
          const part = text ? { text: new TextDecoder().decode(bytes) } : { blob: Buffer.from(bytes).toString('base64') }
          contents.push({ uri: uri.href, mimeType: type, ...part })
          if (remaining !== undefined) remaining -= part.blob?.length ?? bytes.byteLength
        }
        return { contents }
      },
    )
  }
  if (skills) attachSkills(server, skills)
  return server
  }, { info, tools, resources, extensions, instructions: said, prompts, ...(ownBrand ? { brand: ownBrand } : {}), select, toolsets: () => (grouped ? toolsetSizes(tools).sets : []) })
}

/**
 * The tools and resources `mountMcp` serves on an app, as they were given: for the CLI snapshot and `cliGaps`.
 *
 * @example
 * const { tools, resources } = mountedMcp(await createApp({ db: await testDb(), env: {} }))
 * expect(cliGaps({ tools, resources, jobs })).toEqual([])
 */
export const mountedMcp = (app: object) => {
  const mcp = mountedOf(app).mcp
  return { tools: (mcp?.tools ?? []) as unknown as McpTool[], resources: (mcp?.resources ?? []) as unknown as McpResource[] }
}

/** The caller's headers a tool's route gets: who is calling, and the Idempotency-Key, so a retried call runs once. */
export const FORWARDED = ['authorization', 'cf-access-jwt-assertion', 'idempotency-key'] as const

/** Tools run the app's routes in-process with the caller's own credentials: no network hop, same auth decision. */
export const inProcess = (app: { request: (input: string, init?: RequestInit) => Response | Promise<Response> }): CallApi => async (call, auth) => {
  const forwarded = (auth?.extra?.headers ?? {}) as Record<string, string>
  return app.request(pathWith(call.path, call.query), {
    method: call.method ?? 'GET',
    headers: { accept: 'application/json', ...(call.body === undefined ? {} : { 'content-type': 'application/json' }), ...forwarded },
    ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
  })
}

/** For a local stdio server: the same tools against the remote API with the client's own key. */
export const overHttp = (origin: string, key: string, fetchImpl: typeof fetch = fetch): CallApi => (call) =>
  fetchImpl(origin + pathWith(call.path, call.query), {
    method: call.method ?? 'GET',
    headers: { accept: 'application/json', authorization: `Bearer ${key}`, ...(call.body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
  })

/**
 * 2026-07-28 has no `initialize` (`server/discover` replaced it), so the SDK answers -32601, which reads to an agent as
 * a broken server. Agents still open with it out of habit: answer with what `server/discover` would, and say so.
 */
const modernInitialize = async (c: Context, factory: AgentMcpFactory, brand: AgentBrand | undefined) => {
  if (c.req.method !== 'POST' || c.req.header('mcp-protocol-version') !== MODERN_PROTOCOL_VERSION) return null
  const message = (await c.req.raw.clone().json().catch(() => null)) as { jsonrpc?: string; id?: string | number; method?: string } | null
  if (message?.method !== 'initialize' || message.id === undefined) return null
  const result = {
    protocolVersion: MODERN_PROTOCOL_VERSION,
    // As the server itself declares them: an app may announce changes on a listen stream (`handler.notify`)
    capabilities: {
      ...(factory.select(c.req.url).tools.length ? { tools: { listChanged: true } } : {}),
      ...(factory.prompts?.length ? { prompts: { listChanged: true } } : {}),
      ...(factory.resources.length || factory.extensions?.[SKILLS_EXTENSION_ID] ? { resources: { listChanged: true } } : {}),
      ...(factory.extensions && Object.keys(factory.extensions).length ? { extensions: factory.extensions } : {}),
    },
    serverInfo: serverInfoOf(factory.info, brand, originOf(c)),
    instructions: `${factory.select(c.req.url).instructions}\n\nThis server speaks MCP ${MODERN_PROTOCOL_VERSION}, which is stateless: no initialize or session is needed. Call tools/list or any method directly with the MCP-Protocol-Version and Mcp-Method headers (server/discover returns this same information).`.trim(),
  }
  return c.json({ jsonrpc: '2.0', id: message.id, result })
}

const SERVER_CARD_SUFFIX = '/server-card'

/**
 * A `tools/call` on a connection whose toolsets leave that tool out: the SDK would answer a bare protocol error, so
 * answer as a failed call that names the tool's sets and the URL that lists it, in the SDK's own result envelope.
 */
const unselectedCall = async (c: Context, factory: AgentMcpFactory, brand: AgentBrand | undefined) => {
  if (c.req.method !== 'POST' || !requestedToolsets(c.req.url).length) return null
  const { tools, choice, hash } = factory.select(c.req.url)
  if (!choice?.sets) return null
  const message = (await c.req.raw.clone().json().catch(() => null)) as { id?: string | number; method?: string; params?: { name?: unknown } } | null
  if (message?.method !== 'tools/call' || message.id === undefined) return null
  const tool = factory.tools.find((one) => one.name === message.params?.name)
  if (!tool || tools.includes(tool)) return null
  const sets = toolsetsOf(tool)
  const path = new URL(c.req.url).pathname
  const problem = {
    type: `${originOf(c)}/problems/not_found`,
    title: 'Not found',
    status: 404,
    code: 'not_found',
    detail: `${tool.name} is in the ${sets.join(' or ')} toolset, which this connection didn't select (it lists ${choice.sets.join(', ')}). Reconnect to ${path}?tools=${[...choice.sets, sets[0]].join(',')}, or to ${path} for every tool.`,
  }
  const modern = c.req.header('mcp-protocol-version') === MODERN_PROTOCOL_VERSION
  const result = { isError: true, content: [{ type: 'text', text: problemText(problem, 404) }], _meta: { [PROBLEM_META]: problem, [TOOLS_HASH_META]: hash, ...(modern ? { [SERVER_INFO_META_KEY]: serverInfoOf(factory.info, brand, originOf(c), { inline: false }) } : {}) }, ...(modern ? { resultType: 'complete' } : {}) }
  return c.json({ jsonrpc: '2.0', id: message.id, result })
}

/**
 * Serves MCP at `path` (POST; GET and DELETE answer 405 as the spec asks). Authentication has already run (the app's
 * `authenticate` guards this path like any other); the caller's credentials ride along in `authInfo` so tools reuse
 * them. Browsers' Origin is checked against `allowedHostnames`. A path with parameters (`/s/:space/mcp`) serves one
 * MCP per value: each tool's call gets them as `at.params`, and the guide, catalogs and the well-known card keep
 * describing the mount without parameters.
 *
 * @example
 * mountMcp(app, { factory: mcpServerFactory({ info, instructions, tools, callApi: inProcess(app) }), allowedHostnames })
 * mountMcp(app, { path: '/s/:space/mcp', factory: mcpServerFactory({ info, instructions, tools: shelfTools, callApi: inProcess(app) }), allowedHostnames })
 */
export const mountMcp = (app: Hono<any, any, any>, { path = '/mcp', factory, allowedHostnames }: { path?: string; factory: AgentMcpFactory; allowedHostnames: string[] }) => {
  // The app's brand (`createAgentApi({ brand })`) unless the factory was given its own
  const brandOf = () => factory.brand ?? mountedOf(app).brand
  const handler = createMcpHandler((ctx) => factory({ ...ctx, brand: brandOf() } as McpRequestContext), { responseMode: 'auto' })
  // The Server Card (SEP-2127): at its reserved place beside the endpoint, and where domain scanners look
  const card = (origin: string, endpoint = path) => serverCard(origin, endpoint, serverInfoOf(factory.info, brandOf(), origin), [MODERN_PROTOCOL_VERSION, ...SUPPORTED_PROTOCOL_VERSIONS], factory.toolsets())
  const sendCard = (c: Context, endpoint?: string) => sendPublic(c, JSON.stringify(card(publicOriginOf(app, c), endpoint), null, 2), SERVER_CARD_TYPE)
  const hasParameters = path.includes('/:')
  if (hasParameters) {
    // One MCP per value: its card names the endpoint as asked (`/s/soups/mcp`), still encoded
    app.get(path + SERVER_CARD_SUFFIX, (c: Context) => sendCard(c, new URL(c.req.url).pathname.slice(0, -SERVER_CARD_SUFFIX.length)))
  } else {
    recordMounted(app, { mcp: { path, card, tools: factory.tools, resources: factory.resources, toolsets: factory.toolsets } })
    for (const at of [path + SERVER_CARD_SUFFIX, WELL_KNOWN.serverCard]) app.get(at, (c: Context) => sendCard(c))
  }
  app.all(path, async (c: Context) => {
    // A tool's route keeps its own answer under the same Idempotency-Key; this one, holding it, is never kept
    neverKeep(c)
    const rejected = originValidationResponse(c.req.raw, [...allowedHostnames, ...(mountedOf(app).hostname ? [mountedOf(app).hostname!] : [])])
    if (rejected) return rejected
    const greeting = (await modernInitialize(c, factory, brandOf())) ?? (await unselectedCall(c, factory, brandOf()))
    if (greeting) return greeting
    const caller = c.get('caller' as never) as { kind: string; id?: string; name?: string; keyId?: string; email?: string; client?: string; grant?: string } | undefined
    const authInfo: AuthInfo = {
      token: (c.req.header('authorization') ?? '').replace(/^bearer\s+/i, ''),
      // An OAuth agent by its client_id: the name is the one it gave itself, for display
      clientId: caller?.client ?? (caller?.kind === 'user' ? `user:${caller.id}` : undefined) ?? caller?.name ?? caller?.email ?? 'anonymous',
      scopes: [],
      // A static key never expires; the SDK treats a missing expiry as expired
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      // Tools call the routes in-process: pass the caller's credentials, and the public origin so links stay absolute
      extra: {
        ...(caller?.keyId ? { keyId: caller.keyId } : {}),
        ...(caller?.grant ? { grant: caller.grant } : {}),
        ...(caller?.name ? { name: caller.name } : {}),
        // The mount path's parameters, read from the route: nothing a client sends can set them
        params: c.req.param() as Record<string, string>,
        headers: {
          ...Object.fromEntries(FORWARDED.flatMap((name) => (c.req.header(name) ? [[name, c.req.header(name)!]] : []))),
          'x-forwarded-proto': new URL(originOf(c)).protocol.replace(':', ''),
          'x-forwarded-host': new URL(originOf(c)).host,
        },
      },
    }
    return handler.fetch(c.req.raw, { authInfo })
  })
  return handler
}

export { guideSkillProblems, guideSkills } from './skills.js'
export { ALL_TOOLSETS, CORE_BUDGET, CORE_TOOLSET, inToolset, toolBytes, toolsetGaps, toolsetsOf, toolsetSizes, type ToolsetSizes, type ToolSize } from './toolsets.js'
export { CLI_META, cliOf, PENDING_META, PROBLEM_META, routeOf, TOOLS_HASH_META, TOOLSETS_META, type CallAt, type CliExample, type CliSpec } from '../core/cli.js'
