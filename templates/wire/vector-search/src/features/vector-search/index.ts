import { dbGuardStore } from '../../kit/index.js'
import { registerVectorSearch, vectorSearchTools, type RequestVectorSearchConfig } from '../../kit/vector-search/index.js'
import type { Feature } from '../index.js'
import { feature as items } from '../__over_name__/index.js'
import { PATH, __over_Singular__Schema } from '../__over_name__/routes.js'
import { wordSpace } from '../vectors/words.js'

const search = {
  path: '/api/search',
  similarPath: PATH + '/{id}/similar',
  noun: '__over_labels__',
  pictures: false as const,
  offers: ['meaning' as const],
  description: 'Compare words in the newest 100 __over_labels__ visible to you. This local search makes no external requests.',
}

/** Local search over the same cards the caller can list. */
export const feature: Feature = {
  name: 'vector-search',
  switch: items.switch,
  tag: { name: 'Search', description: search.description },
  migrations: [],
  register: async (app, { db }) => {
    registerVectorSearch(app, {
      ...search,
      name: '__over_Singular__',
      tag: 'Search',
      item: __over_Singular__Schema,
      guards: await dbGuardStore(db),
      minZ: { meaning: -Infinity },
      minScore: { meaning: Number.EPSILON },
      catalogFor: async (c) => {
        const headers = new Headers()
        for (const name of ['authorization', 'cookie', 'cf-access-jwt-assertion']) {
          const value = c.req.header(name)
          if (value) headers.set(name, value)
        }
        const page = await app.request(new URL(PATH + '?limit=100', c.req.url), { headers, signal: c.req.raw.signal }, c.env)
        if (!page.ok) return page
        const { _embedded } = (await page.json()) as { _embedded: { __over_camel__: { id: string }[] } }
        const cards = new Map(_embedded.__over_camel__.map((card) => [card.id, card]))
        const documents = [...cards].map(([id, card]) => ({
          id,
          text: Object.entries(card).filter(([field]) => !['id', 'createdAt', 'updatedAt', '_links'].includes(field)).map(([, value]) => value).join(' '),
        }))
        const id = c.req.param('id')?.replace(/^[a-z][\w-]*:/, '')
        const focus = c.req.query('q') ?? documents.find((doc) => doc.id === id)?.text ?? ''
        const { space, query } = wordSpace(documents, focus)
        return { query, spaces: () => ({ meaning: space }), itemOf: (key) => cards.get(key) }
      },
    } satisfies RequestVectorSearchConfig)
  },
  tools: vectorSearchTools({
    ...search,
    singular: '__over_kebab_singular__',
    names: { search: 'search___over_snake__', similar: 'similar___over_snake__' },
    label: (item) => String(item.__over_first__),
  }),
  samples: async (request) => {
    const sample = (await items.samples(request)).create___over_snake_singular__!
    const { id } = (await (await request(PATH, { method: 'POST', body: JSON.stringify(sample) })).json()) as { id: string }
    return { search___over_snake__: { q: 'sample' }, similar___over_snake__: { id } }
  },
}
