/** Task pagination, expiration and compatibility with older key-value stores. */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { memoryStore, type KeyValueStore, type TaskRecord } from '../core/kv.js'

const KIND = 'a2a-task'
const INDEX = 'a2a-tasks'
const saving = new WeakMap<KeyValueStore, Promise<void>>()

/** Serializes legacy owner-index writes within one process. @example const index = taskIndex(store) */
export const taskIndex = (store: KeyValueStore): NonNullable<KeyValueStore['tasks']> => {
  if (store.tasks) return store.tasks
  const idsFor = async (owner: string) => ((await store.get(INDEX, owner))?.ids as string[] | undefined) ?? []
  return {
    save: async (row, expiry, terminal) => {
      const previous = saving.get(store) ?? Promise.resolve()
      const save = previous.then(async () => {
        const { id } = row.task
        const current = await store.get(KIND, id) as TaskRecord | null
        if (current && (row.owner !== current.owner || terminal.includes(current.task.status.state))) return current
        await store.put(KIND, id, row, expiry)
        const ids = await idsFor(row.owner)
        if (!ids.includes(id)) await store.put(INDEX, row.owner, { ids: [id, ...ids].slice(0, 500) }, Math.floor(Date.now() / 1000) + 86_400)
        return row
      })
      saving.set(store, save.then(() => {}, () => {}))
      return save
    },
    list: async (query) => {
      const page = memoryStore()
      const ids = await idsFor(query.owner)
      await Promise.all(ids.map(async (id) => {
        const row = await store.get(KIND, id)
        if (row && row.owner === query.owner) await page.put(KIND, id, row, Infinity)
      }))
      return page.tasks!.list(query)
    },
  }
}

const Params = z.object({
  pageSize: z.number().int().min(1).max(100).default(50),
  pageToken: z.string().max(2048).optional(),
  status: z.string().optional(),
  contextId: z.string().optional(),
  statusTimestampAfter: z.iso.datetime({ offset: true }).optional(),
  includeArtifacts: z.boolean().default(false),
  historyLength: z.number().int().nonnegative().default(0),
})
const Cursor = z.object({ key: z.string(), time: z.string(), id: z.string() })

/** A page token belongs to one owner and filter. @example const page = await listTasks(index, owner, params) */
export const listTasks = async (index: NonNullable<KeyValueStore['tasks']>, owner: string, params: unknown) => {
  const request = Params.safeParse(params ?? {})
  if (!request.success) return { error: request.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join(', ') }
  const { pageSize, pageToken, status, contextId, statusTimestampAfter, includeArtifacts, historyLength } = request.data
  const since = statusTimestampAfter && new Date(statusTimestampAfter).toISOString()
  const key = createHash('sha256').update(JSON.stringify([owner, status, contextId, since])).digest('base64url')
  let before
  if (pageToken) {
    try {
      before = Cursor.parse(JSON.parse(Buffer.from(pageToken, 'base64url').toString('utf8')))
      if (before.key !== key) return { error: 'The page token belongs to a different list. Start again without pageToken.' }
    } catch {
      return { error: 'Invalid pageToken. Start again without it.' }
    }
  }
  const { rows, total } = await index.list({ owner, status, contextId, since, before, limit: pageSize + 1, includeArtifacts, historyLength })
  const page = rows.slice(0, pageSize)
  const last = page.at(-1)?.task
  const nextPageToken = last && rows.length > pageSize
    ? Buffer.from(JSON.stringify({ key, time: last.status.timestamp, id: last.id })).toString('base64url')
    : ''
  return { page, includeArtifacts, historyLength, totalSize: total, nextPageToken, pageSize }
}
