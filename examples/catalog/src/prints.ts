import { createRoute, type OpenAPIHono, z } from '@hono/zod-openapi'
import sharp from 'sharp'
import {
  boardRef,
  cursorQuery,
  decodeCursor,
  DIMENSIONS,
  encodeVector,
  HAL_JSON,
  limitQuery,
  LinksSchema,
  linksOf,
  originOf,
  pageOf,
  pageSchema,
  ProblemError,
  problemResponses,
  vectorSpace,
  type Embedder,
  type GuardStore,
} from './kit/index.js'
import { registerVectorSearch, vectorSearchTools } from './kit/vector-search/index.js'

const prints = [
  ['orbit', 'Solar orbit', 'Orange', 'Circle', '#ec512d'],
  ['current', 'Night current', 'Blue', 'Wave', '#2249ba'],
  ['sprout', 'First growth', 'Green', 'Leaf', '#598349'],
  ['pulse', 'Slow pulse', 'Pink', 'Stripe', '#e893ac'],
  ['noon', 'High noon', 'Yellow', 'Sun', '#efa822'],
  ['arc', 'Blue arch', 'Blue', 'Arch', '#4571cd'],
  ['grove', 'Palm grove', 'Green', 'Leaf', '#1d6950'],
  ['dusk', 'Dusk motif', 'Purple', 'Circle', '#8071b8'],
  ['field', 'Soft focus', 'Red', 'Stripe', '#cb3e32'],
  ['tide', 'Low tide', 'Teal', 'Wave', '#348c91'],
  ['rise', 'Daybreak', 'Pink', 'Sun', '#dc658a'],
  ['portal', 'The passage', 'Orange', 'Arch', '#d9752d'],
].map(([id, title, color, shape, ink]) => ({ id: id!, title: title!, color: color!, shape: shape!, ink: ink! }))

export const Print = z
  .object({
    id: z.string(),
    title: z.string(),
    color: z.string(),
    shape: z.string(),
    ink: z.string(),
    _links: LinksSchema,
  })
  .openapi('Print', { description: 'A geometric print, its motif and the primary ink.' })

const path = '/api/v1/prints'
const card = (print: (typeof prints)[number], origin: string) => ({
  ...print,
  _links: linksOf(origin, { self: path + '/' + print.id, similar: path + '/' + print.id + '/similar' }),
})

export const printOf = (ref: string, origin: string) => {
  const match = prints.find((print) => boardRef('print', print.id) === ref)
  return match && card(match, origin)
}

const first = card(prints[0]!, 'https://api.example.com')
export const printExample = { id: first.id, card: first }

// Text uses a small vocabulary. Pictures match the ink closest to their average color.
const words = (text: string) =>
  text
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter(Boolean)
const terms = (item: (typeof prints)[number]) => words([item.title, item.color, item.shape].join(' '))
const vocabulary = [...new Set(prints.flatMap(terms))]
const vector = (tags: string[]) => {
  const values = new Float32Array(DIMENSIONS)
  vocabulary.forEach((word, index) => {
    if (tags.includes(word)) values[index] = 1
  })
  const norm = Math.hypot(...values) || 1
  return values.map((value) => value / norm)
}
const space = (tags: typeof terms) =>
  vectorSpace(
    new Map(
      prints.map((print) => {
        const key = boardRef('print', print.id)
        return [key, { key, hash: print.id, vector: encodeVector(vector(tags(print))) }]
      }),
    ),
  )
const spaces = { look: space((print) => words([print.color, print.shape].join(' '))), meaning: space(terms) }
const picture = async (dataUrl: string) => {
  const pixel = await sharp(Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64'))
    .resize(1, 1)
    .removeAlpha()
    .toColourspace('srgb')
    .raw()
    .toBuffer()
  const distance = (ink: string) =>
    pixel.reduce((sum, channel, i) => sum + (channel - Number.parseInt(ink.slice(1 + 2 * i, 3 + 2 * i), 16)) ** 2, 0)
  return vector(words(prints.reduce((best, item) => (distance(item.ink) < distance(best.ink) ? item : best)).color))
}
const query = async (text: string) => vector(words(text))
const embedder: Embedder = {
  query,
  image: picture,
  documents: async (texts) => ({ vectors: await Promise.all(texts.map(query)), tokens: 0, cost: 0 }),
  images: async (urls) => ({ vectors: await Promise.all(urls.map(picture)), tokens: 0, cost: 0 }),
}
const search = { path: '/api/v1/search', similarPath: path + '/{id}/similar', noun: 'prints' }
export const searchTools = vectorSearchTools({ ...search, label: (print: typeof first) => print.title })
export const registerSearch = (app: OpenAPIHono, guards: GuardStore) =>
  registerVectorSearch(app, {
    ...search,
    guards,
    name: 'Print',
    tag: 'Prints',
    item: Print,
    itemOf: printOf,
    keyOf: (id) => boardRef('print', id),
    spaces: () => spaces,
    embedder: () => embedder,
    minZ: { picture: 0, meaning: 0, look: 0 },
    minScore: { look: 0.1, meaning: 0.1 },
    example: 'orange',
    itemExample: printExample,
  })

export const registerPrints = (app: OpenAPIHono) => {
  app.openapi(
    createRoute({
      path,
      method: 'get',
      operationId: 'listPrints',
      summary: 'Browse prints',
      description: 'Browse the numbered print collection. Follow the next link to continue.',
      tags: ['Prints'],
      request: { query: z.object({ limit: limitQuery({ fallback: 8, max: 12 }), cursor: cursorQuery }) },
      responses: {
        200: {
          description: 'A page of prints.',
          content: {
            [HAL_JSON]: {
              schema: pageSchema('PrintPage', 'prints', Print, 'A page in the collection.', { path, items: [first] }),
            },
          },
        },
        ...problemResponses(400, 401),
      },
    }),
    (c) => {
      const { cursor, limit } = c.req.valid('query')
      const scope = { path, sortBy: 'edition' }
      const after = decodeCursor(cursor, z.object({ offset: z.number().int().min(0).max(prints.length) }), scope)?.offset ?? 0
      const end = after + limit
      const origin = originOf(c)
      return c.json(
        pageOf({
          origin,
          path,
          scope,
          query: { cursor, limit },
          name: 'prints',
          items: prints.slice(after, end).map((p) => card(p, origin)),
          total: prints.length,
          next: end < prints.length ? { offset: end } : null,
        }),
        200,
      )
    },
  )
  app.openapi(
    createRoute({
      path: path + '/{id}',
      method: 'get',
      operationId: 'getPrint',
      summary: 'Open a print',
      description: 'Read one print by the id shown in the collection.',
      tags: ['Prints'],
      request: { params: z.object({ id: z.string().openapi({ description: 'A print id.', example: 'orbit' }) }) },
      responses: {
        200: { description: 'The print.', content: { [HAL_JSON]: { schema: Print, example: first } } },
        ...problemResponses(400, 401, 404),
      },
    }),
    (c) => {
      const found = printOf(boardRef('print', c.req.valid('param').id), originOf(c))
      if (!found) throw new ProblemError('not_found', { detail: 'Choose a print from GET /api/v1/prints.' })
      return c.json(found, 200)
    },
  )
}
