/**
 * Cursor paging for lists of any size: a page is HAL with its items under `_embedded.<name>`, `count` on the page,
 * `total` only when it is cheap, and `_links.next` until there is no more. The cursor is opaque (base64url JSON the
 * route chooses, usually the last row's sort key), so rows inserted mid-read never shift a page.
 *
 * @example
 * const after = decodeCursor(query.cursor, z.object({ id: z.string() }))
 * const rows = db.prepare('select … where id > ? order by id limit ?').all(after?.id ?? '', limit + 1)
 * return c.json(pageOf({ origin, path: c.req.path, query, name: 'recipes', items: rows.slice(0, limit).map(card),
 *   next: rows.length > limit ? { id: rows[limit - 1].id } : null }))
 */
import { createHash } from 'node:crypto'
import { z } from '@hono/zod-openapi'
import { EXAMPLE_ORIGIN, linksOf, LinksSchema, pathWith } from '../core/hal.js'
import { ProblemError } from '../core/problem.js'

/**
 * The `limit` query parameter: a page's size, `fallback` when left out, at most `max`.
 *
 * @example
 * request: { query: z.object({ limit: limitQuery({ fallback: 50, max: 100 }), cursor: cursorQuery }) }
 */
export const limitQuery = ({ fallback = 20, max = 200 } = {}) =>
  z.coerce.number().int().min(1).max(max).default(fallback).openapi({ description: `How many items per page (1–${max}, default ${fallback}).`, example: fallback })

/**
 * The `cursor` query parameter: where the next page starts, copied from `_links.next`.
 *
 * @example
 * request: { query: z.object({ limit: limitQuery(), cursor: cursorQuery }) }
 */
export const cursorQuery = z.string().max(2048).optional().openapi({ description: 'Where to continue: copy it from `_links.next`, never build it yourself.' })

/** The list a cursor belongs to. @example const scope: CursorScope = { path: '/api/recipes', sortBy: 'name', order: 'asc' } */
export type CursorScope = { path: string; sortBy: string; order?: 'asc' | 'desc'; filter?: string; owner?: string }

/** The digest keeps the owner and filters out of the URL. It does not authorize the request. */
const scopeOf = ({ path, sortBy, order, filter, owner }: CursorScope) =>
  createHash('sha256').update(JSON.stringify([path, sortBy, order, filter, owner])).digest('base64url')

/**
 * A cursor from the route's own position (usually the last row's sort key). Pass the same scope on both sides.
 *
 * @example
 * encodeCursor({ id: 'a2' }) // 'eyJpZCI6ImEyIn0'
 */
export const encodeCursor = (value: unknown, scope?: CursorScope) =>
  Buffer.from(JSON.stringify(scope ? { scope: scopeOf(scope), position: value } : value)).toString('base64url')

/**
 * The position a cursor holds, checked against `schema`; undefined without one. A cursor this API didn't issue is a 400.
 *
 * @example
 * const after = decodeCursor(query.cursor, z.object({ id: z.string() }))?.id ?? ''
 */
export const decodeCursor = <T>(cursor: string | undefined, schema: z.ZodType<T>, scope?: CursorScope): T | undefined => {
  if (!cursor) return undefined
  try {
    const data = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    if (scope && data?.scope !== scopeOf(scope)) throw new Error('Different list')
    return schema.parse(scope ? data.position : data)
  } catch {
    throw new ProblemError('bad_request', { detail: 'The cursor is not one this API issued (or it belongs to another list). Start again without `cursor`.', errors: [{ in: 'query', path: 'cursor', message: 'invalid cursor' }] })
  }
}

type Query = Record<string, string | number | boolean | string[] | null | undefined>

/**
 * `sortBy` (one of the documented fields) and `order` (`asc` or `desc`; omitted, each field's natural order), for a
 * list's query schema.
 *
 * @example
 * query: z.object({ ...sortQuery(['saves', 'name'], 'saves'), limit: limitQuery(), cursor: cursorQuery })
 */
export const sortQuery = <Field extends string>(fields: [Field, ...Field[]], fallback: Field) => ({
  sortBy: z.enum(fields).default(fallback as never).openapi({ description: `Order by: ${fields.join(', ')}.` }),
  order: z.enum(['asc', 'desc']).optional().openapi({ description: 'Ascending or descending; omitted, each field’s natural order (counts high to low, names A to Z).' }),
})

/**
 * A page as HAL: `count`, `total` when given, `_links.self` and `_links.next` (with `next` as its cursor), the items under `_embedded.<name>`.
 *
 * @example
 * pageOf({ origin, path: c.req.path, query: { limit }, name: 'recipes', items, next: more ? { id: items.at(-1)!.id } : null })
 */
export const pageOf = <Item>({ origin, path, query, name, items, next, total, scope }: { origin: string; path: string; query: Query; name: string; items: Item[]; next: unknown; total?: number; scope?: CursorScope }) => ({
  count: items.length,
  ...(total === undefined ? {} : { total }),
  _links: linksOf(origin, {
    self: pathWith(path, query),
    next: next === null || next === undefined ? null : pathWith(path, { ...query, cursor: encodeCursor(next, scope) }),
  }),
  _embedded: { [name]: items },
})

/**
 * The OpenAPI schema of a page whose items live under `_embedded.<name>`. With `example` (the list's path and an item
 * or two), the page carries its example, the one a docs client shows.
 *
 * @example
 * pageSchema('RecipePage', 'recipes', RecipeCardSchema, 'A page of recipes.', { path: '/api/v1/recipes', items: [soup] })
 */
export const pageSchema = <Item extends z.ZodTypeAny>(component: string, name: string, item: Item, description: string, example?: { path: string; items: z.input<Item>[] }) =>
  z
    .object({
      count: z.number().int().openapi({ description: 'Items on this page.' }),
      total: z.number().int().optional().openapi({ description: 'Items in the whole list, when it is cheap to count.' }),
      _links: LinksSchema.openapi({ description: '`self`, and `next` while there is more: keep following `next.href` until it is absent.' }),
      _embedded: z.object({ [name]: z.array(item) }),
    })
    .openapi(component, { description, ...(example ? { example: { count: example.items.length, _links: { self: { href: `${EXAMPLE_ORIGIN}${example.path}` } }, _embedded: { [name]: example.items } } } : {}) })
