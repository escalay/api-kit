/**
 * A stateless MCP 2026-07-28 client over HTTP: every request is one POST to `<url>/mcp` with the protocol's `_meta`
 * envelope, the `Mcp-Method` header and, for a call or a read, `Mcp-Name`. Failures become `CliError`s with the exit
 * code they stand for.
 */
import type { Problem } from './job.js'

export const PROTOCOL = '2026-07-28'
export const PROBLEM_META = 'api-kit/problem'
export const PENDING_META = 'api-kit/pending'
/** The MCP Tasks extension: declared on every request, so a server that offers it answers a slow call with a task. */
export const TASKS_EXTENSION = 'io.modelcontextprotocol/tasks'
/** The kit's hash of the server's tool list, on each listed tool and every call's result. */
export const TOOLS_HASH_META = 'api-kit/tools-hash'

/** The exit codes, stable for scripts and agents. */
export const EXIT = { ok: 0, usage: 1, signIn: 2, notFound: 3, refused: 4, server: 5, timeout: 6, interrupted: 130 } as const

/** The exit code an HTTP status stands for. */
export const exitFor = (status: number) => {
  if (status === 400) return EXIT.usage
  if (status === 401 || status === 403) return EXIT.signIn
  if (status === 404 || status === 410) return EXIT.notFound
  if (status === 408 || status === 504) return EXIT.timeout
  if (status >= 500 || status === 0) return EXIT.server
  return status >= 400 ? EXIT.refused : EXIT.ok
}

/** A failure with its exit code, and the problem behind it when there is one. */
export class CliError extends Error {
  readonly exitCode: number
  readonly problem?: Problem
  /** The line after a usage error, when the usual `Run help <command>` would point somewhere that doesn't exist. */
  hint?: string
  constructor(message: string, exitCode: number, problem?: Problem) {
    super(message)
    this.name = 'CliError'
    this.exitCode = exitCode
    this.problem = problem
  }
}

/** A problem as one line: `404 not_found Not found: No such app.` (as the kit's tools write it). */
export const problemLine = (problem: Problem) => `${problem.status} ${problem.code ?? ''} ${problem.title}: ${problem.detail ?? ''}`.replace(/\s+/g, ' ').replace(/:\s*$/, '').trim()

/** A task (the Tasks extension) as `tools/call` and `tasks/get` answer it. */
export type Task = { resultType?: 'task'; taskId: string; status: 'working' | 'input_required' | 'completed' | 'failed' | 'cancelled'; statusMessage?: string; pollIntervalMs?: number; result?: ToolResult; _meta?: Record<string, any> }
export type ToolResult = { content?: { type: string; text?: string; uri?: string; name?: string; title?: string }[]; structuredContent?: unknown; isError?: boolean; _meta?: Record<string, any> }
type Rpc = { result?: any; error?: { code: number; message: string; data?: unknown } }

/** Read up to the reply to our request, skipping progress notifications on the same stream. */
const answerOf = async (response: Response): Promise<Rpc> => {
  if (!response.headers.get('content-type')?.includes('event-stream')) return await response.json() as Rpc
  const reader = response.body?.getReader()
  if (!reader) throw new CliError('The server sent an empty event stream.', EXIT.server)
  const decoder = new TextDecoder()
  let pending = ''
  try {
    for (;;) {
      const { value, done } = await reader.read()
      const events = (pending + decoder.decode(value, { stream: !done })).split(/\r?\n\r?\n/)
      pending = done ? '' : events.pop()!
      for (const event of events) {
        const data = event.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n')
        if (!data) continue
        const message = JSON.parse(data) as Rpc & { id?: unknown }
        if (message.id === 1 || (message.id == null && message.error)) return message
      }
      if (done) throw new CliError('The server sent no answer in its event stream.', EXIT.server)
    }
  } finally {
    void reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

/**
 * The same envelope for unauthenticated discovery during sign-in and the authenticated client.
 * @example await fetch(endpoint, mcpRequest('server/discover', {}))
 */
export const mcpRequest = (method: string, params: Record<string, unknown>, token?: string, signal?: AbortSignal): RequestInit => ({
  method: 'POST',
  redirect: 'error',
  signal,
  headers: {
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': PROTOCOL,
    'mcp-method': method,
    ...(method === 'tools/call' ? { 'mcp-name': String(params.name) } : {}),
    ...(method === 'resources/read' ? { 'mcp-name': String(params.uri) } : {}),
    ...(method.startsWith('tasks/') ? { 'mcp-name': String(params.taskId) } : {}),
  },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: { 'io.modelcontextprotocol/protocolVersion': PROTOCOL, 'io.modelcontextprotocol/clientCapabilities': { extensions: { [TASKS_EXTENSION]: {} } } } } }),
})
export type McpClientOptions = {
  url: string
  /** The bearer to send; called again after `refresh` says it found a new one. */
  bearer: () => Promise<string | undefined>
  /** On a 401: try to get a new bearer; true to retry once. */
  refresh?: () => Promise<boolean>
  fetch: typeof fetch
  signIn: string
}

export const mcpClient = ({ url, bearer, refresh, fetch: send, signIn }: McpClientOptions) => {
  const endpoint = `${url.replace(/\/+$/, '')}/mcp`

  const post = async (method: string, params: Record<string, unknown>, signal: AbortSignal | undefined, retried = false): Promise<any> => {
    const token = await bearer()
    let response: Response
    try {
      response = await send(endpoint, mcpRequest(method, params, token, signal))
    } catch (error) {
      if (signal?.aborted) throw signal.reason instanceof CliError ? signal.reason : new CliError('Stopped.', EXIT.interrupted)
      throw new CliError(`Could not reach ${url}: ${error instanceof Error ? error.message : String(error)}`, EXIT.server)
    }
    if ([401, 403, 404].includes(response.status)) void response.body?.cancel().catch(() => undefined)
    if (response.status === 401 && !retried && refresh && (await refresh())) return post(method, params, signal, true)
    if (response.status === 401 || response.status === 403) throw new CliError(`${response.status === 401 ? 'Not signed in' : 'Not allowed'} at ${url}: ${signIn}`, EXIT.signIn, { title: 'Not signed in', status: response.status })
    if (response.status === 404) throw new CliError(`No MCP server at ${endpoint} (404): check the address`, EXIT.server)
    const answer = await answerOf(response).catch((error: unknown) => {
      if (signal?.aborted) throw signal.reason instanceof CliError ? signal.reason : new CliError('Stopped.', EXIT.interrupted)
      if (error instanceof CliError) throw error
      throw new CliError(`${endpoint} answered ${response.status} without a valid MCP response`, response.ok ? EXIT.server : exitFor(response.status))
    })
    if (!answer || typeof answer !== 'object' || ('id' in answer && answer.id !== 1 && !(answer.id == null && answer.error))) throw new CliError('The MCP response did not match the request.', EXIT.server)
    if (answer.error?.code === -32022) {
      const versions = (answer.error.data as { supported?: unknown } | undefined)?.supported
      const supported = Array.isArray(versions) ? versions.filter((v) => typeof v === 'string').join(', ') : ''
      throw new CliError(`This CLI speaks MCP ${PROTOCOL}. ${endpoint} supports ${supported || 'a different version'}. Install a compatible CLI.`, EXIT.server)
    }
    if (!response.ok && !answer.error) {
      const problem = answer as Partial<Problem>
      throw new CliError(problem.title ? problemLine({ ...problem, status: response.status } as Problem) : `${endpoint} answered ${response.status}`, exitFor(response.status), problem.title ? { ...problem, status: response.status } as Problem : undefined)
    }
    if (answer.error) {
      // A route's failure inside a read comes back as `404 not_found …` in the message
      const status = Number(answer.error.message.match(/^(\d{3}) /)?.[1] ?? 0)
      if (status) throw new CliError(answer.error.message, exitFor(status), { title: answer.error.message, status })
      throw new CliError(answer.error.message, answer.error.code === -32602 ? EXIT.usage : EXIT.server)
    }
    if (!answer.result || typeof answer.result !== 'object') throw new CliError(`${endpoint} sent no MCP result.`, EXIT.server)
    return answer.result
  }

  return {
    discover: (signal?: AbortSignal) => post('server/discover', {}, signal) as Promise<{ serverInfo?: { name: string; version: string } }>,
    listTools: (signal?: AbortSignal) => post('tools/list', {}, signal) as Promise<{ tools: any[]; ttlMs?: number; _meta?: Record<string, any> }>,
    listTemplates: (signal?: AbortSignal) => post('resources/templates/list', {}, signal) as Promise<{ resourceTemplates: any[]; ttlMs?: number }>,
    /** A tool's result, or the task a server that offers tasks answers a slow call with. */
    callTool: (name: string, args: Record<string, unknown>, signal?: AbortSignal) => post('tools/call', { name, arguments: args }, signal) as Promise<ToolResult | Task>,
    getTask: (taskId: string, signal?: AbortSignal) => post('tasks/get', { taskId }, signal) as Promise<Task>,
    readResource: (uri: string, signal?: AbortSignal) => post('resources/read', { uri }, signal) as Promise<{ contents: { uri: string; mimeType?: string; text?: string; blob?: string }[] }>,
  }
}

export type McpClient = ReturnType<typeof mcpClient>

/** A failed tool result's problem: the kit's `_meta`, else read from its text (`404 not_found …`). */
export const problemOfResult = (result: ToolResult): Problem => {
  const meta = result._meta?.[PROBLEM_META] as Problem | undefined
  if (meta) return meta
  const text = (result.content ?? []).map((part) => part.text ?? '').join('\n')
  const status = Number(text.match(/^(\d{3}) /)?.[1] ?? 0)
  // The SDK's own refusal of bad arguments, before the tool runs
  if (!status && /^Input validation error/i.test(text)) return { title: 'Invalid arguments', detail: text, status: 400 }
  return { title: text || 'The tool failed', status: status || 500 }
}
