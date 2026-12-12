/** Boards in the database: the only place they are queried, and nothing about HTTP. */
import { randomUUID } from 'node:crypto'
import { and, desc, eq, exists, isNull, lt, or, sql } from 'drizzle-orm'
import type { Db } from '../db/index.js'
import { boardItems, boards } from './schema.js'

export type BoardRow = Omit<typeof boards.$inferSelect, 'owner'> & { items: number }
type Page = { after?: { time: string; key: string }; limit?: number }

/** A single owner's boards, or the shared collection when omitted. @example boardsRepo(db, ownerId).list() */
export const boardsRepo = (db: Db, owner?: string) => {
  if (owner !== undefined && !owner.trim()) throw new Error('A board owner needs a non-empty ID')
  const columns = { id: boards.id, name: boards.name, description: boards.description, createdAt: boards.createdAt, updatedAt: boards.updatedAt, items: sql<number>`(select count(*) from ${boardItems} where ${boardItems.boardId} = ${boards.id})`.mapWith(Number) }
  const now = () => new Date().toISOString()
  const owned = owner === undefined ? isNull(boards.owner) : eq(boards.owner, owner)
  const at = (id: string) => and(eq(boards.id, id), owned)
  const onBoard = (id: string) => and(eq(boardItems.boardId, id), exists(db.select({ id: boards.id }).from(boards).where(at(id))))
  const touch = (id: string) => db.update(boards).set({ updatedAt: now() }).where(at(id))
  return {
    /** Every board, newest change first; with a ref, only those holding it. */
    list: async (holding?: string, { after, limit }: Page = {}): Promise<BoardRow[]> => {
      const query = db
        .select(columns)
        .from(boards)
        .where(and(
          owned,
          holding ? exists(db.select({ one: sql`1` }).from(boardItems).where(and(eq(boardItems.boardId, boards.id), eq(boardItems.ref, holding)))) : undefined,
          after ? or(lt(boards.updatedAt, after.time), and(eq(boards.updatedAt, after.time), lt(boards.id, after.key))) : undefined,
        ))
        .orderBy(desc(boards.updatedAt), desc(boards.id))
      return limit === undefined ? query : query.limit(limit + 1)
    },
    get: async (id: string): Promise<BoardRow | undefined> => (await db.select(columns).from(boards).where(at(id)))[0],
    /** Assigns a legacy board exactly once. @example await boardsRepo(db).assignOwner(boardId, ownerId) */
    assignOwner: async (id: string, ownerId: string) => {
      if (owner !== undefined || !ownerId.trim()) throw new Error('Use boardsRepo(db).assignOwner(id, ownerId) with a non-empty owner ID')
      return (await db.update(boards).set({ owner: ownerId }).where(at(id)).returning({ id: boards.id })).length === 1
    },
    create: async ({ name, description }: { name: string; description: string | null }) => {
      const id = randomUUID()
      const at = now()
      await db.insert(boards).values({ id, owner: owner ?? null, name, description, createdAt: at, updatedAt: at })
      return id
    },
    update: (id: string, { name, description }: { name: string; description: string | null }) => db.update(boards).set({ name, description, updatedAt: now() }).where(at(id)),
    remove: async (id: string) => {
      await db.delete(boards).where(at(id))
    },
    items: (id: string, { after, limit }: Page = {}) => {
      const query = db.select({ ref: boardItems.ref, note: boardItems.note, addedAt: boardItems.addedAt }).from(boardItems)
        .where(and(onBoard(id), after ? or(lt(boardItems.addedAt, after.time), and(eq(boardItems.addedAt, after.time), lt(boardItems.ref, after.key))) : undefined))
        .orderBy(desc(boardItems.addedAt), desc(boardItems.ref))
      return limit === undefined ? query : query.limit(limit + 1)
    },
    refs: async (id: string) => (await db.select({ ref: boardItems.ref }).from(boardItems).where(onBoard(id))).map((row) => row.ref),
    /**
     * Puts an item on a board, or sets its note (null keeps the one it has); 'added' or 'noted'. The insert decides, so
     * two saves at once add it once.
     */
    save: async (id: string, ref: string, note: string | null): Promise<'added' | 'noted'> => {
      const added = await db.insert(boardItems)
        .select(sql`select ${boards.id}, ${ref}, ${note}, ${now()} from ${boards} where ${at(id)}`)
        .onConflictDoNothing().returning({ ref: boardItems.ref })
      if (!added.length && note !== null) await db.update(boardItems).set({ note }).where(and(onBoard(id), eq(boardItems.ref, ref)))
      await touch(id)
      return added.length ? 'added' : 'noted'
    },
    clearNote: (id: string, ref: string) => db.update(boardItems).set({ note: null }).where(and(onBoard(id), eq(boardItems.ref, ref))),
    unsave: async (id: string, ref: string) => {
      await db.delete(boardItems).where(and(onBoard(id), eq(boardItems.ref, ref)))
      await touch(id)
    },
  }
}

export type BoardsRepo = ReturnType<typeof boardsRepo>
