/** The board routes' handlers: request → repo → HAL answer; a missing board or item is a problem. No queries here. */
import { z, type RouteHandler } from '@hono/zod-openapi'
import type { Context } from 'hono'
import type { Caller } from '../core/auth.js'
import { linksOf, originOf, pathWith } from '../core/hal.js'
import { decodeCursor, encodeCursor, type CursorScope } from '../pagination/index.js'
import { ProblemError } from '../core/problem.js'
import type { BoardsConfig } from './index.js'
import { boardsRepo, type BoardRow, type BoardsRepo } from './repo.js'
import type { BoardRoutes } from './routes.js'

/** What a PUT does to the item's note: `keep` it, `clear` it, or set this text. */
type NoteChange = 'keep' | 'clear' | { text: string }

/** A PUT's note: none sent (or blank) keeps it, null clears it, text sets it. */
const noteChangeOf = (note: string | null | undefined): NoteChange => {
  if (note === null) return 'clear'
  const text = note?.trim()
  return text ? { text } : 'keep'
}

const position = z.object({ time: z.string(), key: z.string(), limit: z.number().int().min(1).max(200) })

export const boardHandlers = (config: BoardsConfig, shared: BoardsRepo) => {
  const path = config.path ?? '/api/boards'
  const forCaller = async (c: Context) => {
    if (!config.ownerOf) return { repo: shared, owner: undefined }
    const caller = c.get('caller') as Caller | undefined
    const owner = caller && await config.ownerOf(caller)
    if (!owner?.trim()) throw new ProblemError('forbidden', { detail: 'This caller has no board owner. Sign in with an account that has one.' })
    return { repo: boardsRepo(config.db, owner), owner }
  }
  const rowOf = async (repo: BoardsRepo, boardId: string) => {
    const row = await repo.get(boardId)
    if (!row) throw new ProblemError('not_found', { detail: `No board ${boardId}. GET ${path} lists them.` })
    return row
  }
  const boardOf = (origin: string, row: BoardRow) => ({
    id: row.id,
    name: row.name,
    description: row.description,
    items: row.items,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    _links: linksOf(origin, {
      self: `${path}/${row.id}`,
      item: { path: `${path}/${row.id}/items/{ref}`, templated: true, title: 'PUT to add, DELETE to remove' },
      suggestions: config.suggestions ? { path: `${path}/${row.id}/suggestions`, title: 'More like what is on it' } : null,
    }),
  })

  const list: RouteHandler<BoardRoutes['list']> = async (c) => {
    const { repo, owner } = await forCaller(c)
    const query = c.req.valid('query')
    const scope: CursorScope = { path, sortBy: 'updatedAt', order: 'desc', filter: query.item, owner }
    const after = decodeCursor(query.cursor, position, scope)
    const limit = query.limit ?? after?.limit ?? config.pageSize
    const rows = await repo.list(query.item, { limit, after })
    const last = limit && rows.length > limit ? rows[limit - 1] : undefined
    const origin = originOf(c)
    const boards = rows.slice(0, limit).map((row) => boardOf(origin, row))
    const next = last ? pathWith(path, { ...query, limit, cursor: encodeCursor({ time: last.updatedAt, key: last.id, limit }, scope) }) : null
    return c.json({ count: boards.length, _links: linksOf(origin, { self: pathWith(path, query), next, create: { path, title: 'POST { name } to make one' } }), _embedded: { boards } }, 200)
  }

  const create: RouteHandler<BoardRoutes['create']> = async (c) => {
    const { repo } = await forCaller(c)
    const { name, description } = c.req.valid('json')
    const boardId = await repo.create({ name: name.trim(), description: description?.trim() || null })
    return c.json(boardOf(originOf(c), await rowOf(repo, boardId)), 201, { location: `${path}/${boardId}` })
  }

  const get: RouteHandler<BoardRoutes['get']> = async (c) => {
    const { repo, owner } = await forCaller(c)
    const row = await rowOf(repo, c.req.valid('param').id)
    const query = c.req.valid('query')
    const scope: CursorScope = { path: `${path}/${row.id}`, sortBy: 'addedAt', order: 'desc', owner }
    const after = decodeCursor(query.cursor, position, scope)
    const limit = query.limit ?? after?.limit ?? config.pageSize
    const rows = await repo.items(row.id, { limit, after })
    const last = limit && rows.length > limit ? rows[limit - 1] : undefined
    const origin = originOf(c)
    const board = boardOf(origin, row)
    const items = await Promise.all(rows.slice(0, limit).map(async (item) => ({ ...item, item: (await config.itemOf(item.ref, origin, c)) ?? null })))
    const next = last ? pathWith(scope.path, { ...query, limit, cursor: encodeCursor({ time: last.addedAt, key: last.ref, limit }, scope) }) : null
    return c.json({ ...board, _links: { ...board._links, ...linksOf(origin, { self: pathWith(scope.path, query), next }) }, _embedded: { items } }, 200)
  }

  const update: RouteHandler<BoardRoutes['update']> = async (c) => {
    const { repo } = await forCaller(c)
    const { id: boardId } = c.req.valid('param')
    const { name, description } = c.req.valid('json')
    const row = await rowOf(repo, boardId)
    await repo.update(boardId, { name: name?.trim() || row.name, description: description === undefined ? row.description : description.trim() || null })
    return c.json(boardOf(originOf(c), await rowOf(repo, boardId)), 200)
  }

  const remove: RouteHandler<BoardRoutes['remove']> = async (c) => {
    const { repo } = await forCaller(c)
    const { id: boardId } = c.req.valid('param')
    await rowOf(repo, boardId)
    await repo.remove(boardId)
    return c.body(null, 204)
  }

  const save: RouteHandler<BoardRoutes['save']> = async (c) => {
    const { repo } = await forCaller(c)
    const { id: boardId, ref: itemRef } = c.req.valid('param')
    const { note } = ((await c.req.json().catch(() => ({}))) ?? {}) as { note?: string | null }
    await rowOf(repo, boardId)
    if ((await config.itemOf(itemRef, originOf(c), c)) == null) throw new ProblemError('not_found', { detail: `No item ${itemRef} in the catalog. Add items by the ref their search results and links give.` })
    const change = noteChangeOf(note)
    const saved = await repo.save(boardId, itemRef, typeof change === 'object' ? change.text : null)
    if (change === 'clear') await repo.clearNote(boardId, itemRef)
    return c.json(boardOf(originOf(c), await rowOf(repo, boardId)), saved === 'added' ? 201 : 200)
  }

  const unsave: RouteHandler<BoardRoutes['unsave']> = async (c) => {
    const { repo } = await forCaller(c)
    const { id: boardId, ref: itemRef } = c.req.valid('param')
    await rowOf(repo, boardId)
    await repo.unsave(boardId, itemRef)
    return c.body(null, 204)
  }

  const suggestions: RouteHandler<BoardRoutes['suggestions']> = async (c) => {
    const { repo } = await forCaller(c)
    const { id: boardId } = c.req.valid('param')
    await rowOf(repo, boardId)
    const refs = await repo.refs(boardId)
    const origin = originOf(c)
    const items = refs.length && config.suggestions ? config.suggestions(refs, c.req.valid('query').limit, origin) : []
    return c.json({ count: items.length, _links: linksOf(origin, { self: `${path}/${boardId}/suggestions`, board: `${path}/${boardId}` }), _embedded: { items } }, 200)
  }

  return { list, create, get, update, remove, save, unsave, suggestions }
}
