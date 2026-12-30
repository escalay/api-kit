/** __Pascal__ in the database: the only place they are queried, and nothing about HTTP. */
import { randomUUID } from 'node:crypto'
import { and, desc, eq, lt, or } from 'drizzle-orm'
import type { Db } from '../../kit/index.js'
import { __camel__, type __Singular__Input } from './schema.js'

/** Where a page ends: the last __label__'s time and id, so two made at once never swap pages. */
export type __Singular__Position = { createdAt: string; id: string }

export const __camel__Repo = (db: Db) => {
  const now = () => new Date().toISOString()
  return {
    // Every query names the workspace: an id from another one finds nothing // feature:workspace
    /** The newest first, after `after`: `limit` and one more, which says there is a next page. */
    list: (__workspace_param__{ after, limit }: { after?: __Singular__Position; limit: number }) => // feature:flat
    list: (__workspace_param__{ after, limit, __parent_param__ }: { after?: __Singular__Position; limit: number; __parent_param__: string }) => // feature:under
      db
        .select()
        .from(__camel__)
        .where(__in_workspace_open__after ? or(lt(__camel__.createdAt, after.createdAt), and(eq(__camel__.createdAt, after.createdAt), lt(__camel__.id, after.id))) : undefined__in_workspace_close__) // feature:flat
        .where(and(__in_workspace__eq(__camel__.__parent_id__, __parent_param__), after ? or(lt(__camel__.createdAt, after.createdAt), and(eq(__camel__.createdAt, after.createdAt), lt(__camel__.id, after.id))) : undefined)) // feature:under
        .orderBy(desc(__camel__.createdAt), desc(__camel__.id))
        .limit(limit + 1),
    get: async (__workspace_param__id: string) => (await db.select().from(__camel__).where(__in_workspace_open__eq(__camel__.id, id)__in_workspace_close__))[0],
    create: async (input: __Singular__Input) => { // feature:shared
    create: async ({ workspace, user }: { workspace: string; user: string }, input: __Singular__Input) => { // feature:workspace
      const id = randomUUID()
      const at = now()
      await db.insert(__camel__).values({ ...input, id, __workspace_values__createdAt: at, updatedAt: at })
      return id
    },
    /** Sets only the fields `change` has: one left out stays as it is. */
    update: (__workspace_param__id: string, change: Partial<__Singular__Input>) => db.update(__camel__).set({ ...change, updatedAt: now() }).where(__in_workspace_open__eq(__camel__.id, id)__in_workspace_close__),
    remove: async (__workspace_param__id: string) => { await db.delete(__camel__).where(__in_workspace_open__eq(__camel__.id, id)__in_workspace_close__) }, // feature:remove
  }
}

export type __Pascal__Repo = ReturnType<typeof __camel__Repo>
