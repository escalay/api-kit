import { createRoute, z } from '@hono/zod-openapi'
import { describe, expect, it } from 'vitest'
import { applyExamples, createAgentApi, HAL_JSON, linksOf, LinksSchema, mintApiKey, originOf, parseApiKeys, problemResponses, ProblemError } from '../src/index.js'
import { examplesCheck, examplesRun, paramsOfTools, schemaGaps } from '../src/testing/index.js'

const { key, hash } = mintApiKey('test')
const headers = { authorization: `Bearer ${key}` }

/** A tiny notes API: make, read, tag, delete, upload; `broken` answers what its schema doesn't allow. */
const notesApi = ({ examples = true, broken = false, answerExample = true } = {}) => {
  const notes = new Map<string, { id: string; text: string; tags: Record<string, string> }>()
  const app = createAgentApi({
    title: 'Notes',
    version: '1.0.0',
    description: 'Notes.',
    tags: [{ name: 'Notes', description: 'Notes.' }],
    auth: { realm: 'notes', keys: parseApiKeys(`tester:${hash}`) },
  })
  const NoteSchema = z
    .object({ id: z.string(), text: z.string(), tags: z.record(z.string(), z.string()), _links: LinksSchema })
    .openapi('Note', { description: 'A note.', ...(answerExample ? { example: { id: 'nte_1', text: 'Buy milk', tags: { list: 'shopping' }, _links: { self: { href: 'https://api.example.com/api/v1/notes/nte_1' } } } } : {}) })
  const NoteInput = z.object({ text: z.string().min(1), tags: z.record(z.string(), z.string().regex(/^[a-z]+$/)).optional() }).openapi('NoteInput', { description: 'A new note.' })
  const id = z.string().openapi({ description: 'The note id.', example: 'nte_1' })
  const card = (c: Parameters<typeof originOf>[0], note: { id: string; text: string; tags: Record<string, string> }) => ({ ...note, ...(broken ? { text: 42 } : {}), _links: linksOf(originOf(c), { self: `/api/v1/notes/${note.id}` }) })
  const found = (noteId: string) => notes.get(noteId) ?? (() => { throw new ProblemError('not_found', { detail: `No note ${noteId}.` }) })()
  app.openapi(createRoute({ method: 'post', path: '/api/v1/notes', operationId: 'createNote', summary: 'Make a note', description: 'A new note.', tags: ['Notes'], request: { body: { required: true, content: { 'application/json': { schema: NoteInput, ...(examples ? { example: { text: 'Buy milk', tags: { list: 'shopping' } } } : {}) } } } }, responses: { 201: { description: 'Made.', content: { [HAL_JSON]: { schema: NoteSchema } } }, ...problemResponses(400, 401) } }), (c) => {
    const body = c.req.valid('json')
    const note = { id: notes.has('nte_1') ? `nte_${notes.size + 1}` : 'nte_1', text: body.text, tags: body.tags ?? {} }
    notes.set(note.id, note)
    return c.json(card(c, note) as never, 201)
  })
  app.openapi(createRoute({ method: 'get', path: '/api/v1/notes/{id}', operationId: 'getNote', summary: 'One note', description: 'A note by its id.', tags: ['Notes'], request: { params: z.object({ id }) }, responses: { 200: { description: 'The note.', content: { [HAL_JSON]: { schema: NoteSchema } } }, ...problemResponses(401, 404) } }), (c) => c.json(card(c, found(c.req.valid('param').id)) as never, 200))
  app.openapi(createRoute({ method: 'delete', path: '/api/v1/notes/{id}', operationId: 'deleteNote', summary: 'Delete a note', description: 'Deletes the note for good.', tags: ['Notes'], request: { params: z.object({ id }) }, responses: { 204: { description: 'Deleted.' }, ...problemResponses(401, 404) } }), (c) => {
    found(c.req.valid('param').id)
    notes.delete(c.req.valid('param').id)
    return c.body(null, 204)
  })
  app.openapi(createRoute({ method: 'put', path: '/api/v1/notes/{id}/file', operationId: 'putNoteFile', summary: 'Attach a file', description: 'Attaches a text file to the note.', tags: ['Notes'], request: { params: z.object({ id }), body: { required: true, content: { 'text/plain': { schema: z.string() } } } }, responses: { 200: { description: 'Attached.', content: { [HAL_JSON]: { schema: z.object({ bytes: z.number().int() }).openapi('Attached', { description: 'What was attached.', example: { bytes: 5 } }) } } }, ...problemResponses(400, 401, 404) } }), async (c) => {
    found(c.req.valid('param').id)
    const text = await c.req.text()
    if (!text) throw new ProblemError('bad_request', { detail: 'Send the file.' })
    return c.json({ bytes: text.length }, 200)
  })
  return app
}
const docOf = async (app: ReturnType<typeof notesApi>) => (await app.request('/openapi.json', { headers })).json()

describe('schemaGaps', () => {
  const doc = { components: { schemas: { Tag: { type: 'string', pattern: '^[a-z]+$' } } } }
  it('names what breaks a schema, through refs, unions and records', () => {
    const schema = { type: 'object', required: ['name', 'kind'], additionalProperties: false, properties: { name: { type: 'string', minLength: 1 }, kind: { enum: ['a', 'b'] }, tags: { type: 'object', additionalProperties: { $ref: '#/components/schemas/Tag' } }, size: { anyOf: [{ type: 'integer', minimum: 1 }, { type: 'null' }] } } }
    expect(schemaGaps(doc, schema, { name: 'x', kind: 'a', tags: { list: 'shop' }, size: null })).toEqual([])
    expect(schemaGaps(doc, schema, { name: '', kind: 'c', tags: { additionalProperty: '' }, size: 0, extra: 1 })).toEqual([
      'name: shorter than 1',
      'kind: "c" is not one of "a", "b"',
      'tags.additionalProperty: "" doesn\'t match ^[a-z]+$',
      'size: under 1',
      'extra: not a field of this schema',
    ])
    expect(schemaGaps(doc, schema, {})).toEqual(['name: missing', 'kind: missing'])
    expect(schemaGaps(doc, { type: 'array', items: { type: 'integer' } }, [1, 'two'])).toEqual(['[1]: a string, not integer'])
    expect(schemaGaps(doc, { allOf: [{ $ref: '#/components/schemas/Tag' }, { type: ['string', 'null'] }] }, null)).toEqual([])
    // zod-openapi writes a flagged regex with its flags after it
    expect(schemaGaps(doc, { type: 'string', pattern: '^[^\\p{Cc}]*$/u' }, 'Sam')).toEqual([])
    expect(schemaGaps(doc, { type: 'string', pattern: '^[^\\p{Cc}]*$/u' }, 'S\u0007m')).toHaveLength(1)
  })
})

describe('examplesCheck', () => {
  it('passes a document whose bodies and answers all have examples that fit', async () => {
    expect(examplesCheck(await docOf(notesApi()))).toEqual([])
  })

  it('names a body or an answer without an example, and one that breaks its schema', async () => {
    expect(examplesCheck(await docOf(notesApi({ examples: false, answerExample: false })))).toEqual([
      'POST /api/v1/notes: the request body has no example',
      'POST /api/v1/notes: the 201 answer has no example',
      'GET /api/v1/notes/{id}: the 200 answer has no example',
    ])
    const doc = await docOf(notesApi())
    doc.paths['/api/v1/notes'].post.requestBody.content['application/json'].example = { text: '', tags: { additionalProperty: '' } }
    expect(examplesCheck(doc)).toEqual([
      'POST /api/v1/notes: the request body example: text: shorter than 1',
      'POST /api/v1/notes: the request body example: tags.additionalProperty: "" doesn\'t match ^[a-z]+$',
    ])
  })
})

describe('examplesRun', () => {
  it('sends every operation as the document shows it, deletes last, a file from bodies', async () => {
    const app = notesApi()
    const answers: string[] = []
    expect(await examplesRun(app, await docOf(app), { headers, bodies: { 'PUT /api/v1/notes/{id}/file': { type: 'text/plain', body: 'hello' } }, onAnswer: (operation, status) => answers.push(`${operation} ${status}`) })).toEqual([])
    // The get and the upload ran on the note the example made, before the delete took it
    expect(answers).toEqual(['GET /api/health 200', 'POST /api/v1/notes 201', 'GET /api/v1/notes/{id} 200', 'PUT /api/v1/notes/{id}/file 200'])
  })

  it('fails an operation that answers anything but 2xx, or an answer its schema refuses', async () => {
    const app = notesApi()
    const failures = await examplesRun(app, await docOf(app), { headers, paramsFor: { '/api/v1/notes/{id}': { id: 'nte_9' } } })
    expect(failures).toEqual([
      expect.stringMatching(/^GET \/api\/v1\/notes\/\{id\}: answered 404/),
      "PUT /api/v1/notes/{id}/file: its body isn't JSON: pass one in bodies",
      expect.stringMatching(/^DELETE \/api\/v1\/notes\/\{id\}: answered 404/),
    ])
    const broken = notesApi({ broken: true })
    expect(await examplesRun(broken, await docOf(broken), { headers, bodies: { 'PUT /api/v1/notes/{id}/file': { type: 'text/plain', body: 'x' } } })).toEqual([
      "POST /api/v1/notes: its 201 answer doesn't fit its schema: text: a integer, not string",
      "GET /api/v1/notes/{id}: its 200 answer doesn't fit its schema: text: a integer, not string",
    ])
  })

  it('takes an exception only as written down in expect, with its status', async () => {
    const app = notesApi()
    expect(await examplesRun(app, await docOf(app), { headers, bodies: { 'PUT /api/v1/notes/{id}/file': { type: 'text/plain', body: '' } }, expect: { 'PUT /api/v1/notes/{id}/file': 400 } })).toEqual([])
  })
})

describe('paramsOfTools', () => {
  it('takes the ids the tools’ sample calls use, a delete’s only where nothing else named the path', async () => {
    const tool = (name: string, method: string, path: (args: { id: string }) => string) => ({ name, input: z.object({ id: z.string() }), call: (args: { id: string }) => ({ method, path: path(args) }) })
    const tools = [tool('delete_note', 'DELETE', ({ id }) => `/api/v1/notes/${id}`), tool('get_note', 'GET', ({ id }) => `/api/v1/notes/${id}`), tool('put_file', 'PUT', ({ id }) => `/api/v1/notes/${encodeURIComponent(id)}/file?x=1`)]
    const doc = await docOf(notesApi())
    expect(paramsOfTools(tools, { delete_note: { id: 'nte_doomed' }, get_note: { id: 'nte_1' }, put_file: { id: 'nte 2' } }, doc)).toEqual({ '/api/v1/notes/{id}': { id: 'nte_1' }, '/api/v1/notes/{id}/file': { id: 'nte 2' } })
    expect(paramsOfTools(tools, { delete_note: { id: 'nte_doomed' } }, doc)).toEqual({ '/api/v1/notes/{id}': { id: 'nte_doomed' } })
  })

  it('never takes a static route’s last word for a sibling’s id', () => {
    const doc = { paths: { '/api/flows/draft': { post: {} }, '/api/flows/{id}': { get: {} }, '/api/flows/{id}/try': { post: {} } } }
    const tool = (name: string, method: string, path: (args: { id: string }) => string) => ({ name, input: z.object({ id: z.string() }), call: (args: { id: string }) => ({ method, path: path(args) }) })
    // draft_flow comes first, as in an app's tool list: its path is a route of its own, not /api/flows/{id} with id `draft`
    const tools = [tool('draft_flow', 'POST', () => '/api/flows/draft'), tool('get_flow', 'GET', ({ id }) => `/api/flows/${id}`), tool('try_flow', 'POST', ({ id }) => `/api/flows/${id}/try`)]
    expect(paramsOfTools(tools, { draft_flow: { id: 'x' }, get_flow: { id: 'flw_1' }, try_flow: { id: 'flw_1' } }, doc as never)).toEqual({ '/api/flows/{id}': { id: 'flw_1' }, '/api/flows/{id}/try': { id: 'flw_1' } })
  })
})

describe('applyExamples', () => {
  it('puts examples on the document, and one on the route stays', async () => {
    const app = notesApi({ answerExample: false })
    const doc: any = applyExamples(await docOf(app), {
      'POST /api/v1/notes': { request: { text: 'from the map' }, answers: { 201: { id: 'nte_7', text: 'from the map', tags: {}, _links: { self: { href: 'https://api.example.com/api/v1/notes/nte_7' } } } } },
    })
    expect(doc.paths['/api/v1/notes'].post.requestBody.content['application/json'].example).toEqual({ text: 'Buy milk', tags: { list: 'shopping' } })
    expect(doc.paths['/api/v1/notes'].post.responses['201'].content[HAL_JSON].example).toMatchObject({ id: 'nte_7' })
  })

  it('serves createAgentApi({ examples }) in /openapi.json', async () => {
    const app = createAgentApi({ title: 'Ex', version: '1.0.0', description: 'Ex.', tags: [], auth: { realm: 'ex', keys: parseApiKeys(`tester:${hash}`) }, examples: { 'GET /api/health': { answers: { 200: { status: 'ok', version: '1.0.0' } } } } })
    const doc = await (await app.request('/openapi.json', { headers })).json()
    expect(doc.paths['/api/health'].get.responses['200'].content['application/json'].example).toEqual({ status: 'ok', version: '1.0.0' })
  })
})
