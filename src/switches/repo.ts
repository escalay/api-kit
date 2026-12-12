/** The stored switches' queries, and the provider that reads them. */
import { and, eq, inArray } from 'drizzle-orm'
import { keptForIsolate, recentlyUsed } from '../core/cache.js'
import { migrate, type Db } from '../db/index.js'
import type { FlagAnswer, FlagProvider } from './providers.js'
import { featureSwitches, SWITCH_MIGRATIONS, type FeatureSwitchRow } from './schema.js'

/** Reads and writes stored overrides. @example const rows = await switchesRepo(db).all() */
export const switchesRepo = (db: Db) => ({
  all: (): Promise<FeatureSwitchRow[]> => db.select().from(featureSwitches),
  forScopes: (scopes: string[], keys?: string[]) =>
    db.select().from(featureSwitches).where(and(inArray(featureSwitches.scope, scopes), keys && inArray(featureSwitches.key, keys))),
  put: (row: FeatureSwitchRow) =>
    db
      .insert(featureSwitches)
      .values(row)
      .onConflictDoUpdate({ target: [featureSwitches.key, featureSwitches.scope], set: { on: row.on, changedBy: row.changedBy, changedAt: row.changedAt } }),
  /** Removes a scope's switch under every name the feature had. */
  remove: (keys: string[], scope: string) => db.delete(featureSwitches).where(and(inArray(featureSwitches.key, keys), eq(featureSwitches.scope, scope))),
})

export type SwitchesRepo = ReturnType<typeof switchesRepo>

const replace = async (db: Db, row: FeatureSwitchRow, aliases: string[]) => {
  const repo = switchesRepo(db)
  if (!aliases.length) return repo.put(row)
  if ('batch' in db && typeof db.batch === 'function') {
    await db.batch([repo.put(row), repo.remove(aliases, row.scope)])
    return
  }
  await db.transaction(async (tx) => {
    const writer = switchesRepo(tx)
    await writer.put(row)
    await writer.remove(aliases, row.scope)
  })
}

/**
 * databaseProvider reads and writes switches in the app's own database: per feature, one for everyone and any number
 * for one person or one API key, the caller's own winning over everyone's. Only that caller's scopes are cached.
 *
 * @example
 * switches({ catalog: CATALOG, providers: [databaseProvider(db)] })
 */
export const databaseProvider = (db: Db, { cacheMs = 5000 }: { cacheMs?: number } = {}): FlagProvider => {
  const repo = switchesRepo(db)
  const cache = () => recentlyUsed<string, { at: number; rows: Map<string, FeatureSwitchRow> }>(500)
  let kept = cache()
  // Forgotten when it fails for a caller, so a request that ended mid-migration never blocks the next
  const migrated = keptForIsolate<'switches', void>()
  const ready = () => migrated('switches', () => migrate(db, 'switches', SWITCH_MIGRATIONS))
  const rowKey = (name: string, scope: string) => JSON.stringify([name, scope])
  const rows = async (keys: string[], scopes: string[], fresh = false) => {
    await ready()
    const id = JSON.stringify([keys, scopes])
    const target = kept
    const hit = target.get(id)
    const at = Date.now()
    if (!fresh && hit && at - hit.at < cacheMs) return hit.rows
    const index = new Map<string, FeatureSwitchRow>()
    // D1 permits 100 parameters per statement, including the scopes.
    const size = 100 - scopes.length
    for (let start = 0; start < keys.length; start += size) {
      const batch = await repo.forScopes(scopes, keys.slice(start, start + size))
      for (const row of batch) index.set(rowKey(row.key, row.scope), row)
    }
    if (cacheMs > 0) target.set(id, { at, rows: index })
    return index
  }
  const namesOf = (key: string, oldNames: Readonly<Record<string, readonly string[]>> = {}) => [key, ...(oldNames[key] ?? [])]

  return {
    name: 'database',
    resolve: async (keys, context, { fresh, oldNames } = {}) => {
      const scopes = context.targetingKey ? ['everyone', context.targetingKey] : ['everyone']
      const stored = await rows(keys.flatMap((key) => namesOf(key, oldNames)), scopes, fresh)
      const answerFor = (key: string): FlagAnswer | undefined => {
        const names = namesOf(key, oldNames)
        const find = (scope: string) => names.map((name) => stored.get(rowKey(name, scope))).find(Boolean)
        const own = context.targetingKey ? find(context.targetingKey) : undefined
        const row = own ?? find('everyone')
        return row && { value: row.on, reason: own ? 'TARGETING_MATCH' : 'STATIC', scope: row.scope, by: row.changedBy, at: row.changedAt }
      }
      return Object.fromEntries(keys.map((key) => [key, answerFor(key)]))
    },
    write: async ({ key, scope, on, by }, { oldNames } = {}) => {
      await ready()
      if (on === null) await repo.remove(namesOf(key, oldNames), scope)
      else await replace(db, { key, scope, on, changedBy: by, changedAt: new Date().toISOString() }, [...(oldNames?.[key] ?? [])])
      kept = cache()
    },
    overrides: async ({ oldNames = {}, scopes } = {}) => {
      await ready()
      const renamed = new Map(Object.entries(oldNames).flatMap(([key, old]) => old.map((name) => [name, key] as const)))
      const visible = scopes ? await repo.forScopes(scopes) : await repo.all()
      return visible.map((row) => ({ ...row, key: renamed.get(row.key) ?? row.key }))
    },
  }
}
