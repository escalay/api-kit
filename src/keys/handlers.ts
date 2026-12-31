/** The key routes' handlers: request → repo → HAL answer. */
import type { RouteHandler } from '@hono/zod-openapi'
import type { Context } from 'hono'
import { DEFAULT_SCOPES, hasScope, mintApiKey, SCOPES, type Caller } from '../core/auth.js'
import { showOnce } from '../core/guards.js'
import { linksOf, originOf } from '../core/hal.js'
import { tellApp } from '../core/hooks.js'
import { newId } from '../core/ids.js'
import { ProblemError } from '../core/problem.js'
import type { KeysRepo } from './repo.js'
import type { KeyRoutes } from './routes.js'
import type { KeyRow } from './schema.js'

const NO_STORE = { 'cache-control': 'no-store' }

/**
 * holderOf names who is asking to make or revoke a key: a key set in the deployment (`API_KEYS`) or a signed-in
 * person. A key made through the API may not, so a leaked app key can't make itself a spare; nor may an OAuth token.
 */
export const holderOf = (caller: Caller | undefined, fixedKeys: string[]) => {
  if (caller?.kind === 'key' && !caller.keyId && fixedKeys.includes(caller.name)) return caller.name
  // A member of a team may not; a person with no role (an app without a team) keeps today's rights
  if (caller?.kind === 'person' && caller.role !== 'member') return caller.email
  throw new ProblemError('forbidden', { detail: 'Only a key set in the deployment (API_KEYS) or a signed-in person can make or revoke keys. Keys made through the API and OAuth tokens cannot: ask the owner.' })
}

/** A key made or deleted, for the app's log: its id and name and who did it, never its value. @example { id: 'key_1', name: 'ci', action: 'created', by: 'owner@example.com' } */
export type KeyChange = { id: string; name: string; action: 'created' | 'deleted'; by: string }

export const keyHandlers = (repo: KeysRepo, { path, mePath, fixedKeys, keyPrefix, onKeyChange }: { path: string; mePath: string; fixedKeys: string[]; keyPrefix: string; onKeyChange?: (change: KeyChange, c: Context) => void | Promise<void> }) => {
  const cardOf = (origin: string, { hash: _hash, scopes, ...row }: KeyRow) => ({ ...row, scopes: scopes.split(' ').filter(Boolean) as (typeof SCOPES)[number][], _links: linksOf(origin, { self: `${path}/${row.id}`, list: path }) })
  const missing = (id: string) => new ProblemError('not_found', { detail: `No key ${id}. GET ${path} lists them.` })

  const list: RouteHandler<KeyRoutes['list']> = async (c) => {
    const rows = await repo.list()
    const origin = originOf(c)
    return c.json({ count: rows.length, fixedKeys, _links: linksOf(origin, { self: path }), _embedded: { keys: rows.map((row) => cardOf(origin, row)) } }, 200, NO_STORE)
  }
  const get: RouteHandler<KeyRoutes['get']> = async (c) => {
    const { id } = c.req.valid('param')
    const row = await repo.get(id)
    if (!row) throw missing(id)
    return c.json(cardOf(originOf(c), row), 200, NO_STORE)
  }
  const me: RouteHandler<KeyRoutes['me']> = async (c) => {
    const caller = c.get('caller' as never) as Caller
    const name = caller.kind === 'person' || caller.kind === 'user' ? caller.email : caller.name
    const fixed = caller.kind === 'key' && !caller.keyId && fixedKeys.includes(name)
    const keyId = caller.kind === 'key' && !fixed ? caller.keyId ?? (await repo.named(name))?.id : null
    return c.json(
      { kind: caller.kind, name, keyId: keyId ?? null, canManageKeys: fixed || (caller.kind === 'person' && caller.role !== 'member'), role: caller.kind === 'person' ? (caller.role ?? null) : null, scopes: SCOPES.filter((scope) => hasScope(caller, scope)), _links: linksOf(originOf(c), { self: mePath, ...(keyId ? { key: `${path}/${keyId}` } : {}) }) },
      200,
      NO_STORE,
    )
  }
  const create: RouteHandler<KeyRoutes['create']> = async (c) => {
    const createdBy = holderOf(c.get('caller' as never), fixedKeys)
    const { name, scopes = [...DEFAULT_SCOPES] } = c.req.valid('json')
    if (fixedKeys.includes(name) || (await repo.named(name))) throw new ProblemError('conflict', { detail: `A key named ${name} already exists: pick another name.` })
    const { key, hash } = mintApiKey(keyPrefix)
    const row: KeyRow = { id: newId('key'), name, hash, start: key.slice(0, keyPrefix.length + 5), createdAt: new Date().toISOString(), createdBy, lastUsedAt: null, scopes: SCOPES.filter((scope) => scopes.includes(scope)).join(' ') }
    await repo.create(row)
    // The key is stored and shown once: a hook that throws must not hide it behind a 500
    await tellApp('onKeyChange', () => onKeyChange?.({ id: row.id, name, action: 'created', by: createdBy }, c))
    showOnce(c, `This Idempotency-Key already made the key ${name} (GET ${path}/${row.id}). The key itself was shown once, in that answer, and is never shown again. Lost it? Revoke it (DELETE ${path}/${row.id}) and make another with a new Idempotency-Key.`)
    return c.json({ ...cardOf(originOf(c), row), key }, 201, { location: `${path}/${row.id}`, ...NO_STORE })
  }
  const remove: RouteHandler<KeyRoutes['remove']> = async (c) => {
    const by = holderOf(c.get('caller' as never), fixedKeys)
    const { id } = c.req.valid('param')
    const row = await repo.get(id)
    if (!row) throw missing(id)
    await repo.remove(id)
    await tellApp('onKeyChange', () => onKeyChange?.({ id, name: row.name, action: 'deleted', by }, c))
    return c.body(null, 204)
  }
  return { list, get, me, create, remove }
}
