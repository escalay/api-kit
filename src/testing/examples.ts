/**
 * Examples a person or an agent can send as they are. A docs client (Scalar at `/docs`) fills its request body from the
 * body's `example` and shows each answer's; without one it makes them up from the schema (`""` for every string,
 * `{ "additionalProperty": "" }` for a record, every optional field set), and the API refuses what it made up.
 *   examplesCheck   every request body and every JSON 2xx answer has an example, and each one fits its schema
 *   examplesRun     every operation works sent as the document shows it: 2xx, and an answer that fits its schema
 *
 * @example
 * const doc = await (await app.request('/openapi.json')).json()
 * expect(examplesCheck(doc)).toEqual([])
 * expect(await examplesRun(app, doc, { headers })).toEqual([])
 */

type Schema = Record<string, unknown>
type Media = { schema?: Schema; example?: unknown; examples?: Record<string, { value?: unknown }> }
type Parameter = { name: string; in: string; example?: unknown; schema?: Schema; required?: boolean }
type Operation = { parameters?: Parameter[]; requestBody?: { content?: Record<string, Media> }; responses?: Record<string, { content?: Record<string, Media> }> }
type Document = { paths?: Record<string, Record<string, Operation>>; components?: { schemas?: Record<string, Schema> } }
type RequestableApp = { request: (path: string, init?: RequestInit) => Response | Promise<Response> }

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const
const isJson = (type: string) => /json/.test(type) && !/event-stream/.test(type)

/** The example a docs client shows for a body or an answer: the media's own, else its schema's (through `$ref`s). */
const exampleOf = (media: Media, doc: Document) => {
  if (media.example !== undefined) return { found: true, value: media.example }
  const first = media.examples && Object.values(media.examples)[0]
  if (first?.value !== undefined) return { found: true, value: first.value }
  let schema = media.schema
  for (let hops = 0; schema && typeof schema.$ref === 'string' && hops < 10; hops++) {
    if (schema.example !== undefined) break
    schema = doc.components?.schemas?.[(schema.$ref as string).split('/').pop()!]
  }
  return schema?.example !== undefined ? { found: true, value: schema.example } : { found: false, value: undefined }
}

/** A schema's pattern as a RegExp; zod-openapi writes a flagged regex's flags after it (`^[^\\p{Cc}]*$/u`). */
const patternOf = (pattern: string) => {
  const flagged = /^(.*[$)\]])\/([dimsuvy]+)$/s.exec(pattern)
  return flagged ? new RegExp(flagged[1]!, flagged[2]!.includes('u') || flagged[2]!.includes('v') ? flagged[2] : `${flagged[2]}u`) : new RegExp(pattern, 'u')
}

const typeOf = (value: unknown) => (value === null ? 'null' : Array.isArray(value) ? 'array' : Number.isInteger(value) ? 'integer' : typeof value)

/**
 * Where `value` breaks `schema` (JSON Schema as zod-openapi writes it: `$ref`, `type`, `enum`, `const`, `anyOf`,
 * `oneOf`, `allOf`, `properties`, `required`, `additionalProperties`, `items`, lengths and bounds, `pattern`), `[]` when
 * it fits. Formats are not checked.
 *
 * @example
 * schemaGaps(doc, { type: 'object', required: ['name'], properties: { name: { type: 'string' } } }, {}) // ['name: missing']
 */
export const schemaGaps = (doc: Document, schema: Schema | undefined, value: unknown, at = ''): string[] => {
  if (!schema) return []
  const where = at || '(root)'
  if (typeof schema.$ref === 'string') return schemaGaps(doc, doc.components?.schemas?.[schema.$ref.split('/').pop()!], value, at)
  if (Array.isArray(schema.allOf)) {
    // zod-openapi writes a nullable named schema as allOf: [$ref, { type: [object, null] }]
    if (value === null && (schema.allOf as Schema[]).some((part) => ([] as unknown[]).concat(part.type ?? []).includes('null'))) return []
    return (schema.allOf as Schema[]).flatMap((part) => schemaGaps(doc, part, value, at))
  }
  for (const key of ['anyOf', 'oneOf'] as const)
    if (Array.isArray(schema[key])) {
      const tries = (schema[key] as Schema[]).map((part) => schemaGaps(doc, part, value, at))
      if (!tries.some((gaps) => gaps.length === 0)) return tries.sort((a, b) => a.length - b.length)[0] ?? [`${where}: fits none of ${key}`]
    }
  if (schema.const !== undefined && value !== schema.const) return [`${where}: ${JSON.stringify(value)} is not ${JSON.stringify(schema.const)}`]
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) return [`${where}: ${JSON.stringify(value)} is not one of ${schema.enum.map((choice) => JSON.stringify(choice)).join(', ')}`]
  const types = schema.type === undefined ? undefined : ([] as string[]).concat(schema.type as string | string[])
  if (schema.nullable === true && value === null) return []
  const actual = typeOf(value)
  if (types && !types.includes(actual) && !(actual === 'integer' && types.includes('number'))) return [`${where}: a ${actual}, not ${types.join(' or ')}`]
  const gaps: string[] = []
  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) gaps.push(`${where}: shorter than ${schema.minLength}`)
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) gaps.push(`${where}: longer than ${schema.maxLength}`)
    if (typeof schema.pattern === 'string' && !patternOf(schema.pattern).test(value)) gaps.push(`${where}: ${JSON.stringify(value)} doesn't match ${schema.pattern}`)
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) gaps.push(`${where}: under ${schema.minimum}`)
    if (typeof schema.maximum === 'number' && value > schema.maximum) gaps.push(`${where}: over ${schema.maximum}`)
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) gaps.push(`${where}: not over ${schema.exclusiveMinimum}`)
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) gaps.push(`${where}: not under ${schema.exclusiveMaximum}`)
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) gaps.push(`${where}: fewer than ${schema.minItems} items`)
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) gaps.push(`${where}: more than ${schema.maxItems} items`)
    if (schema.items && typeof schema.items === 'object') value.forEach((item, index) => gaps.push(...schemaGaps(doc, schema.items as Schema, item, `${at}[${index}]`)))
  }
  if (actual === 'object') {
    const object = value as Record<string, unknown>
    const properties = (schema.properties ?? {}) as Record<string, Schema>
    for (const name of (schema.required ?? []) as string[]) if (!(name in object)) gaps.push(`${at ? `${at}.` : ''}${name}: missing`)
    for (const [name, field] of Object.entries(object)) {
      const path = at ? `${at}.${name}` : name
      if (properties[name]) gaps.push(...schemaGaps(doc, properties[name], field, path))
      else if (schema.additionalProperties === false) gaps.push(`${path}: not a field of this schema`)
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') gaps.push(...schemaGaps(doc, schema.additionalProperties as Schema, field, path))
    }
  }
  return gaps
}

/**
 * Operations a docs client can't show a working call or a real answer for: a request body (JSON) or a 2xx JSON answer
 * with no `example` (on the media, or on its schema: one on a named schema serves every operation that answers with it), or an example its own schema rejects. `[]` when every one is there and fits. A body that isn't JSON
 * (a file upload, a tar) and a stream (`text/event-stream`) are left out.
 *
 * @example
 * expect(examplesCheck(await (await app.request('/openapi.json')).json())).toEqual([])
 */
export const examplesCheck = (doc: Document) => {
  const issues: string[] = []
  for (const [path, item] of Object.entries(doc.paths ?? {}))
    for (const method of METHODS) {
      const operation = item[method]
      if (!operation) continue
      const at = `${method.toUpperCase()} ${path}`
      const check = (media: Media, what: string) => {
        const { found, value } = exampleOf(media, doc)
        if (!found) return issues.push(`${at}: ${what} has no example`)
        for (const gap of schemaGaps(doc, media.schema, value).slice(0, 3)) issues.push(`${at}: ${what} example: ${gap}`)
      }
      for (const [type, media] of Object.entries(operation.requestBody?.content ?? {})) if (isJson(type)) check(media, 'the request body')
      for (const [status, response] of Object.entries(operation.responses ?? {}))
        if (/^2\d\d$/.test(status)) for (const [type, media] of Object.entries(response.content ?? {})) if (isJson(type)) check(media, `the ${status} answer`)
    }
  return issues
}

/**
 * Runs every operation in the document the way a person tries it in the docs client: its request example as it is,
 * path and query parameters from their examples (a query parameter without one is left out) (`paramsFor[path]` then `params` by name first, for ids a test
 * made: `{id}` names a different thing on different paths), the key in
 * `headers`. Each must answer 2xx, and its answer must fit the schema documented for that status. Deletes run last, the
 * deepest path first, so the ids they take stay usable before. Returns what failed, `[]` when every operation works as documented. An
 * operation that can't succeed in a test (a stream, a payment) is named in `expect` with the status it may answer
 * instead, so the exception is written down. Statuses without a JSON body (204, a file) are checked for status only.
 * A body that isn't JSON (a file) comes from `bodies`, by operation. `onAnswer` gets each JSON answer that fits, to keep as the operation's example (`createAgentApi({ examples })`).
 *
 * @example
 * const board = await (await app.request('/api/v1/boards', { method: 'POST', headers, body: '{"name":"Trip"}' })).json()
 * expect(await examplesRun(app, doc, { headers, params: { id: board.id }, expect: { 'GET /api/v1/events': 200 } })).toEqual([])
 */
export const examplesRun = async (app: RequestableApp, doc: Document, { headers = {}, params = {}, paramsFor = {}, bodies = {}, expect = {}, onAnswer }: { headers?: Record<string, string>; params?: Record<string, string>; paramsFor?: Record<string, Record<string, string>>; bodies?: Record<string, { type: string; body: BodyInit }>; expect?: Record<string, number>; onAnswer?: (operation: string, status: number, body: unknown) => void } = {}) => {
  const failures: string[] = []
  const operations = Object.entries(doc.paths ?? {}).flatMap(([path, item]) => METHODS.filter((method) => item[method]).map((method) => ({ path, method, operation: item[method]! })))
  // Deletes last, the deepest path first: an item goes before the board it is on
  const depth = (path: string) => path.split('/').length
  operations.sort((a, b) => Number(a.method === 'delete') - Number(b.method === 'delete') || (a.method === 'delete' ? depth(b.path) - depth(a.path) : 0))
  for (const { path, method, operation } of operations) {
    const at = `${method.toUpperCase()} ${path}`
    const raw = bodies[at]
    const entry = raw ? undefined : Object.entries(operation.requestBody?.content ?? {}).find(([type]) => isJson(type))
    const body = entry ? exampleOf(entry[1], doc) : undefined
    if (!raw && operation.requestBody && !entry) {
      failures.push(`${at}: its body isn't JSON: pass one in bodies`)
      continue
    }
    if (entry && !body!.found) {
      failures.push(`${at}: the request body has no example`)
      continue
    }
    const valueOf = (parameter: Parameter) => paramsFor[path]?.[parameter.name] ?? params[parameter.name] ?? parameter.example ?? parameter.schema?.example
    const missing: string[] = []
    const url = path.replace(/\{([^}]+)\}/g, (_, name: string) => {
      const parameter = operation.parameters?.find((one) => one.in === 'path' && one.name === name)
      const value = (parameter && valueOf(parameter)) ?? paramsFor[path]?.[name] ?? params[name]
      if (value === undefined) missing.push(name)
      return encodeURIComponent(String(value))
    })
    if (missing.length) {
      failures.push(`${at}: no example for the path parameter ${missing.join(', ')}`)
      continue
    }
    const query = new URLSearchParams()
    for (const parameter of operation.parameters ?? []) if (parameter.in === 'query' && valueOf(parameter) !== undefined) query.set(parameter.name, String(valueOf(parameter)))
    const response = await app.request(`${url}${query.size ? `?${query}` : ''}`, { method: method.toUpperCase(), headers: { accept: 'application/hal+json, application/json', ...(raw ? { 'content-type': raw.type } : entry ? { 'content-type': entry[0] } : {}), ...headers }, ...(raw ? { body: raw.body } : entry ? { body: JSON.stringify(body!.value) } : {}) })
    const wanted = expect[at]
    const text = await response.text()
    if (wanted !== undefined ? response.status !== wanted : !response.ok) {
      failures.push(`${at}: answered ${response.status}${wanted !== undefined ? ` (expected ${wanted})` : ''}: ${text.slice(0, 300)}`)
      continue
    }
    const type = response.headers.get('content-type') ?? ''
    const documented = operation.responses?.[String(response.status)]
    if (!documented) {
      failures.push(`${at}: answered ${response.status}, which the document doesn't list`)
      continue
    }
    if (!isJson(type) || !text) continue
    const media = Object.entries(documented.content ?? {}).find(([name]) => isJson(name))?.[1]
    const answer = JSON.parse(text) as unknown
    const gaps = schemaGaps(doc, media?.schema, answer)
    for (const gap of gaps.slice(0, 3)) failures.push(`${at}: its ${response.status} answer doesn't fit its schema: ${gap}`)
    if (!gaps.length) onAnswer?.(at, response.status, answer)
  }
  return failures
}

type CallingTool = { name: string; input: { parse: (args: unknown) => unknown }; call: (args: never) => { method?: string; path: string } }

/**
 * Real ids for `examplesRun`, from what the MCP tools' sample arguments call: each tool's call is matched to its
 * operation's path, and the ids in it become that path's `paramsFor`. A delete's ids are used only where nothing else
 * named the path (deletes run last). The same samples `toolsRun` takes, so an app writes them once.
 *
 * @example
 * const samples = Object.assign({}, ...(await Promise.all(FEATURES.map((feature) => feature.samples(request)))))
 * expect(await examplesRun(app, doc, { headers, paramsFor: paramsOfTools(TOOLS, samples, doc) })).toEqual([])
 */
export const paramsOfTools = (tools: CallingTool[], args: Record<string, Record<string, unknown>>, doc: Document) => {
  const templates = Object.keys(doc.paths ?? {}).map((template) => ({ template, names: [...template.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]!), pattern: new RegExp(`^${template.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\\?\{[^}]+\\?\}/g, '([^/]+)')}$`) }))
  const found: Record<string, Record<string, string>> = {}
  const calls = tools.flatMap((tool) => {
    if (!args[tool.name]) return []
    try {
      const { method = 'GET', path } = tool.call(tool.input.parse(args[tool.name]) as never)
      return [{ method: method.toUpperCase(), path: path.split('?')[0]! }]
    } catch {
      return []
    }
  })
  calls.sort((a, b) => Number(a.method === 'DELETE') - Number(b.method === 'DELETE'))
  // A path fills only the templates it matches best, those with the most literal segments: `/api/flows/draft` is its
  // own static route, never `/api/flows/{id}` with the id `draft`
  const literals = (template: string) => template.split('/').filter((part) => part && !part.includes('{')).length
  for (const { path } of calls) {
    const matching = templates.flatMap((one) => {
      const match = one.pattern.exec(path)
      return match ? [{ ...one, match }] : []
    })
    const best = Math.max(...matching.map((one) => literals(one.template)))
    for (const { template, names, match } of matching) {
      if (literals(template) < best || !names.length || found[template]) continue
      found[template] = Object.fromEntries(names.map((name, at) => [name, decodeURIComponent(match[at + 1]!)]))
    }
  }
  return found
}
