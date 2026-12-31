/** The __labels__ routes' handlers: request → repo → HAL answer; a missing __label__ is a problem. No queries here. */
import { z, type RouteHandler } from '@hono/zod-openapi'
import { decodeCursor, linksOf, originOf, pageOf, ProblemError } from '../../kit/index.js'
import { requireWorkspace } from '../../kit/accounts/index.js' // feature:workspace
import type { __Pascal__Repo } from './repo.js'
import { PATH, type routes } from './routes.js' // feature:flat
import { PATH, pathUnder, type routes } from './routes.js' // feature:under
import type { __Singular__Row } from './schema.js'

type Routes = typeof routes

const PositionSchema = z.object({ createdAt: z.string(), id: z.string() })

export const __camel__Handlers = (repo: __Pascal__Repo) => { // feature:flat
export const __camel__Handlers = (repo: __Pascal__Repo, parents: { get: (__workspace_param__id: string) => Promise<unknown> }) => { // feature:under
  const rowOf = async (__workspace_param__id: string) => {
    const row = await repo.get(__workspace_arg__id)
    if (!row) throw new ProblemError('not_found', { detail: `No __label__ ${id}. GET ${PATH} lists them.` })
    return row
  }
  const cardOf = (origin: string, row: __Singular__Row) => ({ ...row, _links: linksOf(origin, { self: `${PATH}/${row.id}`, list: PATH }) }) // feature:flat
  const cardOf = (origin: string, row: __Singular__Row) => ({ ...row, _links: linksOf(origin, { self: `${PATH}/${row.id}`, list: pathUnder(row.__parent_id__), __parent_snake_singular__: `/api/__parent__/${row.__parent_id__}` }) }) // feature:under
  /** A __parent_label__ that isn't there is a 404, as one of its __labels__ would be. */ // feature:under
  const parentOf = async (__workspace_param____parent_param__: string) => { // feature:under
    if (!(await parents.get(__workspace_arg____parent_param__))) throw new ProblemError('not_found', { detail: `No __parent_label__ ${__parent_param__}. GET /api/__parent__ lists them.` }) // feature:under
  } // feature:under

  const list: RouteHandler<Routes['list']> = async (c) => {
    const query = c.req.valid('query')
    const { workspace } = requireWorkspace(c) // feature:workspace
    const { __parent_param__ } = c.req.valid('param') // feature:under
    await parentOf(__workspace_arg____parent_param__) // feature:under
    const scope = { path: c.req.path, sortBy: 'createdAt', order: 'desc' } as const // feature:shared
    const scope = { path: c.req.path, sortBy: 'createdAt', order: 'desc', filter: workspace } as const // feature:workspace
    const after = decodeCursor(query.cursor, PositionSchema, scope)
    const rows = await repo.list(__workspace_arg__{ after, limit: query.limit }) // feature:flat
    const rows = await repo.list(__workspace_arg__{ after, limit: query.limit, __parent_param__ }) // feature:under
    const last = rows[query.limit - 1]
    const origin = originOf(c)
    const next = rows.length > query.limit && last ? { createdAt: last.createdAt, id: last.id } : null
    return c.json(pageOf({ origin, path: scope.path, scope, query, name: '__camel__', items: rows.slice(0, query.limit).map((row) => cardOf(origin, row)), next }), 200)
  }
  const get: RouteHandler<Routes['get']> = async (c) => c.json(cardOf(originOf(c), await rowOf(__workspace_of__c.req.valid('param').id)), 200)
  const create: RouteHandler<Routes['create']> = async (c) => {
    const { id: user, workspace } = requireWorkspace(c) // feature:workspace
    const id = await repo.create(__made_by__c.req.valid('json')) // feature:flat
    const { __parent_param__ } = c.req.valid('param') // feature:under
    await parentOf(__workspace_arg____parent_param__) // feature:under
    const id = await repo.create(__made_by__{ ...c.req.valid('json'), __parent_id__: __parent_param__ }) // feature:under
    return c.json(cardOf(originOf(c), await rowOf(__workspace_arg__id)), 201, { location: `${PATH}/${id}` })
  }
  const update: RouteHandler<Routes['update']> = async (c) => {
    const { id } = c.req.valid('param')
    const { workspace } = requireWorkspace(c) // feature:workspace
    await rowOf(__workspace_arg__id)
    await repo.update(__workspace_arg__id, c.req.valid('json'))
    return c.json(cardOf(originOf(c), await rowOf(__workspace_arg__id)), 200)
  }
  const remove: RouteHandler<Routes['remove']> = async (c) => { // feature:remove
    const { id } = c.req.valid('param') // feature:remove
    const { workspace } = requireWorkspace(c) // feature:workspace // feature:remove
    await rowOf(__workspace_arg__id) // feature:remove
    await repo.remove(__workspace_arg__id) // feature:remove
    return c.body(null, 204) // feature:remove
  } // feature:remove
  return { list, get, create, update, remove } // feature:remove
  return { list, get, create, update } // feature:no-remove
}
