/**
 * A key-value store with expiry: what the OAuth server keeps (codes, tokens, registrations) and A2A's tasks. Values
 * are small JSON objects under a `kind` and an id; `expiresAt` is epoch seconds, and an expired value reads as null.
 * `memoryStore` is for tests and single-process scripts; `dbOAuthStore(db)` (`oauth`) keeps them in the app's database.
 *
 * @example
 * const store = memoryStore()
 * await store.put('a2a-task', id, task, Math.floor(Date.now() / 1000) + 86_400)
 */
export type KeyValueStore = {
  get: (kind: string, id: string) => Promise<Record<string, unknown> | null>
  put: (kind: string, id: string, value: Record<string, unknown>, expiresAt: number) => Promise<void>
  delete: (kind: string, id: string) => Promise<void>
  /** Native task storage avoids rewriting a shared array of IDs. */
  tasks?: {
    save: (row: TaskRecord, expiresAt: number, terminal: readonly string[]) => Promise<TaskRecord>
    list: (query: TaskQuery) => Promise<{ rows: TaskRecord[]; total: number }>
  }
}

/** Fields that an indexed store reads. @example const time = row.task.status.timestamp */
export type TaskRecord = { owner: string; task: { id: string; contextId: string; status: { state: string; timestamp: string } } }
/** A page for one owner, newest first. @example await store.tasks?.list({ owner, limit: 51 }) */
export type TaskQuery = {
  owner: string
  contextId?: string
  status?: string
  since?: string
  before?: { time: string; id: string }
  limit: number
  includeArtifacts?: boolean
  historyLength?: number
}
type Entry = { value: Record<string, unknown>; expiresAt: number }
const now = () => Math.floor(Date.now() / 1000)

/** A store in memory, optionally sharing OAuth's map. @example const store = memoryStore() */
export const memoryStore = (rows = new Map<string, Entry>()): KeyValueStore => {
  const owners = new Map<string, Set<string>>()
  let nextSweep = 0
  const remove = (key: string) => {
    const owner = rows.get(key)?.value.owner
    if (key.startsWith('a2a-task:') && typeof owner === 'string') {
      const ids = owners.get(owner)
      ids?.delete(key)
      if (!ids?.size) owners.delete(owner)
    }
    rows.delete(key)
  }
  const get = (key: string) => {
    const row = rows.get(key)
    if (row && row.expiresAt > now()) return row.value
    remove(key)
    return null
  }
  const put = (kind: string, id: string, value: Record<string, unknown>, expiresAt: number) => {
    const at = now()
    if (at >= nextSweep) {
      for (const [key, row] of rows) if (row.expiresAt <= at) remove(key)
      nextSweep = at + 60
    }
    const key = `${kind}:${id}`
    if (kind === 'a2a-task' && typeof value.owner === 'string') {
      remove(key)
      const ids = owners.get(value.owner) ?? new Set<string>()
      owners.set(value.owner, ids.add(key))
    }
    rows.set(key, { value, expiresAt })
  }
  return {
    get: async (kind, id) => get(`${kind}:${id}`),
    put: async (kind, id, value, expiresAt) => put(kind, id, value, expiresAt),
    delete: async (kind, id) => remove(`${kind}:${id}`),
    tasks: {
      save: async (row, expiresAt, terminal) => {
        const current = get(`a2a-task:${row.task.id}`) as TaskRecord | null
        if (current && (row.owner !== current.owner || terminal.includes(current.task.status.state))) return current
        put('a2a-task', row.task.id, row, expiresAt)
        return row
      },
      list: async ({ owner, contextId, status, since, before, limit }) => {
        const eligible: TaskRecord[] = []
        let total = 0
        for (const id of owners.get(owner) ?? []) {
          const row = get(id) as TaskRecord | null
          if (!row?.task || row.owner !== owner) continue
          const { task } = row
          const time = task.status.timestamp
          if ((contextId && task.contextId !== contextId) || (status && task.status.state !== status) || (since && time < since)) continue
          total++
          if (before && (time > before.time || (time === before.time && task.id >= before.id))) continue
          // Keep only the requested page while counting the matching rows.
          let lo = 0
          let hi = eligible.length
          while (lo < hi) {
            const mid = Math.floor((lo + hi) / 2)
            const other = eligible[mid]!.task
            if (other.status.timestamp > time || (other.status.timestamp === time && other.id > task.id)) lo = mid + 1
            else hi = mid
          }
          if (lo < limit) {
            eligible.splice(lo, 0, row)
            if (eligible.length > limit) eligible.pop()
          }
        }
        return { total, rows: eligible }
      },
    },
  }
}
